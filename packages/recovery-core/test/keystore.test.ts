import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keystore } from 'ox';
import { bytesToHex, hexToBytes } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { handleKdfMessage, importKeystore, KEYSTORE_LIMITS, KeystoreError, parseKeystore, runKdf, wipe } from '../src/keystore.ts';
import type { KdfWorkerRequest, KdfWorkerResponse, WorkerLike } from '../src/keystore.ts';
import { importRawKey, RawKeyError } from '../src/rawkey.ts';
import { SECP256K1_N } from '../src/signature.ts';
import { fixture } from './helpers.ts';

const files = {
  r8p1: { text: fixture('keystore-scrypt-r8p1.json'), pw: 'test-password-1', key: '7a' }, r1p4: { text: fixture('keystore-scrypt-r1p4.json'), pw: 'test-password-2', key: '7b' },
  n17: { text: fixture('keystore-scrypt-n17-r8p1.json'), pw: 'test-password-4', key: '7d' }, pbkdf2: { text: fixture('keystore-pbkdf2.json'), pw: 'test-password-3', key: '7c' },
};
for (const [name, f] of Object.entries(files)) {
  test(`Python-generated keystore ${name}: decrypts to the key, address derived and equal to the file's`, async () => {
    const k = await importKeystore(f.text, f.pw);
    assert.equal(bytesToHex(k.privateKey), `0x${f.key.repeat(32)}`); assert.equal(k.address, privateKeyToAddress(`0x${f.key.repeat(32)}`));
    assert.equal(k.fileAddress, JSON.parse(f.text).address.toLowerCase().replace(/^/, '0x'));
    wipe(k.privateKey); assert.ok(k.privateKey.every((b) => b === 0));
  });
}
test('wrong password and corrupted files fail with no partial output', async () => {
  await assert.rejects(() => importKeystore(files.r8p1.text, 'nope'), (e: KeystoreError) => e.code === 'mac-mismatch');
  for (const field of ['ciphertext', 'mac']) {
    const j = JSON.parse(files.r8p1.text); const v = j.crypto[field] as string; j.crypto[field] = (v[0] === '0' ? '1' : '0') + v.slice(1);
    await assert.rejects(() => importKeystore(JSON.stringify(j), files.r8p1.pw), (e: KeystoreError) => e.code === 'mac-mismatch', field);
  }
});
test('the address field is informational but a mismatch REFUSES the import; the derived address is authoritative', async () => {
  const j = JSON.parse(files.pbkdf2.text); j.address = '00'.repeat(20);
  await assert.rejects(() => importKeystore(JSON.stringify(j), files.pbkdf2.pw), (e: KeystoreError) => e.code === 'address-mismatch');
  delete j.address; const k = await importKeystore(JSON.stringify(j), files.pbkdf2.pw); assert.equal(k.fileAddress, undefined); assert.equal(k.address, privateKeyToAddress(`0x${files.pbkdf2.key.repeat(32)}`));
  j.address = `0x${privateKeyToAddress(`0x${files.pbkdf2.key.repeat(32)}`).slice(2).toUpperCase()}`; assert.ok(await importKeystore(JSON.stringify(j), files.pbkdf2.pw));   // 0x prefix / case tolerated
  j.address = 'zz'; await assert.rejects(() => importKeystore(JSON.stringify(j), files.pbkdf2.pw), (e: KeystoreError) => e.code === 'bad-address');
});
test('x-bunker metadata is returned as an untrusted label and never changes the outcome', async () => {
  const j = JSON.parse(files.pbkdf2.text); j['x-bunker'] = { format: 'bunker-recovery-key/1', account: '0xdead', role: 'emergency', chainId: 5, path: "m/44'/60'/0'", evil: { deep: 1 }, note: 'n' };
  const k = await importKeystore(JSON.stringify(j), files.pbkdf2.pw); assert.equal(k.metadata.role, 'emergency'); assert.equal((k.metadata as Record<string, unknown>).evil, undefined);
  j['x-bunker'] = { note: 'x'.repeat(5000) }; assert.throws(() => parseKeystore(JSON.stringify(j)), (e: KeystoreError) => e.code === 'bad-metadata');
  j['x-bunker'] = [1]; assert.throws(() => parseKeystore(JSON.stringify(j)), (e: KeystoreError) => e.code === 'bad-metadata');
  j.unknownTopLevel = { a: 1 }; delete j['x-bunker']; assert.ok(parseKeystore(JSON.stringify(j)));
});
test('structural bounds are validated BEFORE any expensive computation (no KDF is ever started)', async () => {
  let started = 0; const workerFactory = (): WorkerLike => { started++; throw new Error('must not start'); };
  const mut = (f: (j: any) => void) => { const j = JSON.parse(files.r8p1.text); f(j); return JSON.stringify(j); };
  const pbk = (f: (j: any) => void) => { const j = JSON.parse(files.pbkdf2.text); f(j); return JSON.stringify(j); };
  const bad: [string, string][] = [
    ['n too large', mut((j) => { j.crypto.kdfparams.n = 2 ** 21; })], ['n too small', mut((j) => { j.crypto.kdfparams.n = 2 ** 13; })], ['n not a power of two', mut((j) => { j.crypto.kdfparams.n = 20000; })], ['r too big', mut((j) => { j.crypto.kdfparams.r = 17; })], ['r zero', mut((j) => { j.crypto.kdfparams.r = 0; })],
    ['p too big', mut((j) => { j.crypto.kdfparams.p = 5; })], ['memory over 1 GiB', mut((j) => { j.crypto.kdfparams.n = 2 ** 20; j.crypto.kdfparams.r = 16; j.crypto.kdfparams.p = 1; })], ['dklen', mut((j) => { j.crypto.kdfparams.dklen = 64; })],
    ['salt short', mut((j) => { j.crypto.kdfparams.salt = 'ab'.repeat(7); })], ['salt long', mut((j) => { j.crypto.kdfparams.salt = 'ab'.repeat(65); })], ['n float', mut((j) => { j.crypto.kdfparams.n = 16384.5; })], ['n string', mut((j) => { j.crypto.kdfparams.n = '16384'; })],
    ['pbkdf2 c low', pbk((j) => { j.crypto.kdfparams.c = 99_999; })], ['pbkdf2 c high', pbk((j) => { j.crypto.kdfparams.c = 10_000_001; })], ['pbkdf2 prf', pbk((j) => { j.crypto.kdfparams.prf = 'hmac-sha512'; })],
    ['cipher', mut((j) => { j.crypto.cipher = 'aes-128-cbc'; })], ['version', mut((j) => { j.version = 1; })], ['unknown kdf', mut((j) => { j.crypto.kdf = 'argon2'; })], ['ciphertext length', mut((j) => { j.crypto.ciphertext = 'ab'.repeat(31); })],
    ['ciphertext non-hex', mut((j) => { j.crypto.ciphertext = 'zz'.repeat(32); })], ['iv length', mut((j) => { j.crypto.cipherparams.iv = 'ab'.repeat(15); })], ['mac length', mut((j) => { j.crypto.mac = 'ab'.repeat(31); })], ['no crypto', mut((j) => { delete j.crypto; })],
    ['no kdfparams', mut((j) => { delete j.crypto.kdfparams; })], ['array', '[]'], ['not json', '{'], ['too large', ' '.repeat(KEYSTORE_LIMITS.maxFileBytes + 1)],
  ];
  // R4a: no wall-clock assertion (it measured scheduler/CPU contention, not the property). The property is structural: every refusal happens in parseKeystore BEFORE a KDF is dispatched, which the
  // throwing worker factory proves deterministically (a dispatched KDF would call it and the rejection would not be a KeystoreError); the inline path is covered by passing the factory to every call.
  for (const [label, text] of bad) await assert.rejects(() => importKeystore(text, 'x', { workerFactory }), (e: unknown) => e instanceof KeystoreError, label);
  await assert.rejects(() => importKeystore(new Uint8Array(KEYSTORE_LIMITS.maxFileBytes + 1), 'x', { workerFactory }), KeystoreError); await assert.rejects(() => importKeystore(new Uint8Array([0xff]), 'x', { workerFactory }), KeystoreError);
  assert.equal(started, 0);
});
test('a decrypted value that is not a valid secp256k1 scalar is refused', async () => {
  for (const sk of ['0x' + '00'.repeat(32), '0x' + SECP256K1_N.toString(16), '0x' + 'ff'.repeat(32)] as const) {
    const [key, opts] = Keystore.pbkdf2({ password: 'p', iterations: 100_000, salt: ('0x' + 'ab'.repeat(16)) as `0x${string}` });
    const ks = Keystore.encrypt(sk as `0x${string}`, key, { id: 'x', kdf: 'pbkdf2', kdfparams: { ...opts.kdfparams } as never, iv: opts.iv } as never) as unknown as object;
    await assert.rejects(() => importKeystore(JSON.stringify(ks), 'p'), (e: KeystoreError) => e.code === 'bad-key', sk.slice(0, 10));
  }
});
test('the KDF can run in a worker (the factory is called, the worker terminated, errors surface); inline otherwise', async () => {
  let created = 0, terminated = 0; const reqs: KdfWorkerRequest[] = [];
  const mk = (fail = false): (() => WorkerLike) => () => {
    created++;
    const w: WorkerLike = { onmessage: null, onerror: null, terminate: () => { terminated++; }, postMessage: (m) => { reqs.push(m); queueMicrotask(() => { const r: KdfWorkerResponse = fail ? { id: m.id, ok: false, error: 'x' } : handleKdfMessage(m); w.onmessage?.({ data: r }); }); } };
    return w;
  };
  const k = await importKeystore(files.pbkdf2.text, files.pbkdf2.pw, { workerFactory: mk() });
  assert.equal(created, 1); assert.equal(terminated, 1); assert.equal(reqs[0]!.request.kdf, 'pbkdf2'); assert.equal(bytesToHex(k.privateKey), `0x${files.pbkdf2.key.repeat(32)}`);
  await assert.rejects(() => importKeystore(files.pbkdf2.text, files.pbkdf2.pw, { workerFactory: mk(true) }), (e: KeystoreError) => e.code === 'kdf-failed'); assert.equal(terminated, 2);
  const w = { onmessage: null, onerror: null, terminate() {}, postMessage() { queueMicrotask(() => (w as WorkerLike).onerror?.({})); } } as unknown as WorkerLike;
  await assert.rejects(() => importKeystore(files.pbkdf2.text, files.pbkdf2.pw, { workerFactory: () => w }), (e: KeystoreError) => e.code === 'kdf-failed');
});
test('ox 0.14.67 Keystore.scryptAsync ignores r and p; this package uses the synchronous scrypt (regression pin: if ox fixes it, revisit)', async () => {
  const salt = '0x' + 'ab'.repeat(16) as `0x${string}`;
  const sync = hexToBytes((Keystore.scrypt({ password: 'pw', salt, n: 2 ** 14, r: 8, p: 1, iv: '0x' + '00'.repeat(16) as never })[0] as () => `0x${string}`)());
  const asyncKey = hexToBytes((await Keystore.scryptAsync({ password: 'pw', salt, n: 2 ** 14, r: 8, p: 1 } as never) as unknown as [() => `0x${string}`])[0]());
  assert.notDeepEqual([...sync], [...asyncKey], 'ox scryptAsync returned the r=8,p=1 key: the upstream bug appears fixed');
  assert.deepEqual([...runKdf({ kdf: 'scrypt', password: 'pw', salt, n: 2 ** 14, r: 8, p: 1, dklen: 32 })], [...sync]);
});
test('raw private key import: forms accepted, everything else refused without echoing the input', () => {
  const hex = '1234567890abcdef'.repeat(4);
  for (const t of [hex, `0x${hex}`, `  0x${hex}\n`, hex.toUpperCase(), `0x${hex.toUpperCase()}`]) { const k = importRawKey(t); assert.equal(bytesToHex(k.privateKey), `0x${hex}`); assert.equal(k.address, privateKeyToAddress(`0x${hex}`)); wipe(k.privateKey); }
  for (const t of [hex.slice(1), `${hex}0`, `0x0x${hex}`, `0X${hex}`, `${hex} ${hex}`, `0x${'00'.repeat(32)}`, `0x${SECP256K1_N.toString(16)}`, `0x${'ff'.repeat(32)}`, 'my secret mnemonic words', '', 'g'.repeat(64), 'x'.repeat(5000)] as string[]) {
    assert.throws(() => importRawKey(t), (e: Error) => e instanceof RawKeyError && !e.message.includes(t.slice(0, 12)) || t === ''); }
  assert.throws(() => importRawKey(5 as never), RawKeyError);
});
test('handleKdfMessage is the worker body: it answers with the derived key or an error, never throws', () => {
  const ok = handleKdfMessage({ id: 3, request: { kdf: 'pbkdf2', password: 'p', salt: '0x' + 'ab'.repeat(16) as never, c: 100_000, dklen: 32 } }); assert.ok(ok.ok && ok.id === 3 && ok.derivedKey.length === 32);
  assert.equal(handleKdfMessage({ id: 4, request: { kdf: 'scrypt', password: 'p', salt: 'zz' as never, n: 3, r: 1, p: 1, dklen: 32 } }).ok, false);
});


// ---- F4: weak KDF identification and the advanced below-floor option (throw-away keystores generated here) -------------------------------------
const SK = new Uint8Array(32).fill(0x5c);
const hexN = (n: number, v: number) => `0x${v.toString(16).padStart(2, '0').repeat(n)}` as `0x${string}`;
function makeKs(kind: { scrypt: number; r?: number; p?: number } | { pbkdf2: number }, password = 'throw-away'): string {
  const iv = hexN(16, 0x11), salt = hexN(16, 0x22);
  const [key, o] = 'scrypt' in kind ? Keystore.scrypt({ password, n: kind.scrypt, r: kind.r ?? 8, p: kind.p ?? 1, salt, iv }) : Keystore.pbkdf2({ password, iterations: kind.pbkdf2, salt, iv });
  const ks = Keystore.encrypt(SK, key, { id: '00000000-0000-4000-8000-000000000000', iv: o.iv, kdf: o.kdf, kdfparams: o.kdfparams } as never);
  return JSON.stringify({ version: 3, id: ks.id, address: privateKeyToAddress(bytesToHex(SK)).slice(2).toLowerCase(), crypto: ks.crypto });
}
test('F4: accepted-but-weak KDFs are identified (scrypt N < 2^17, pbkdf2 c < 600 000); the approved parameters are not flagged', async () => {
  const weak = await importKeystore(files.r8p1.text, files.r8p1.pw);                        // N = 2^14: accepted, weak
  assert.equal(weak.weakKdf?.kdf, 'scrypt'); assert.deepEqual(weak.weakKdf?.params, { n: 16384, r: 8, p: 1 }); assert.equal(weak.weakKdf?.belowFloor, false); assert.match(weak.weakKdf!.reason, /below the approved N=2\^17/);
  const pb = await importKeystore(files.pbkdf2.text, files.pbkdf2.pw);                      // c = 100 000: accepted, weak
  assert.equal(pb.weakKdf?.kdf, 'pbkdf2'); assert.deepEqual(pb.weakKdf?.params, { c: 100000 }); assert.equal(pb.weakKdf?.belowFloor, false); assert.match(pb.weakKdf!.reason, /600,000/);
  assert.equal(parseKeystore(files.n17.text).weakKdf, undefined);                           // the approved writer parameters
  assert.equal(parseKeystore(JSON.stringify({ ...JSON.parse(files.pbkdf2.text), crypto: { ...JSON.parse(files.pbkdf2.text).crypto, kdfparams: { ...JSON.parse(files.pbkdf2.text).crypto.kdfparams, c: 600_000 } } })).weakKdf, undefined);
  wipe(weak.privateKey); wipe(pb.privateKey);
});
test('F4: a KDF below the default floors is refused by default, with a pointer to the advanced option; no KDF runs', async () => {
  let started = 0; const workerFactory = (): WorkerLike => { started++; throw new Error('must not start'); };
  for (const [label, text] of [['scrypt 2^12', makeKs({ scrypt: 2 ** 12 })], ['scrypt 2^10', makeKs({ scrypt: 2 ** 10 })], ['pbkdf2 50 000', makeKs({ pbkdf2: 50_000 })], ['pbkdf2 10 000', makeKs({ pbkdf2: 10_000 })]] as const) {
    await assert.rejects(() => importKeystore(text, 'throw-away', { workerFactory }), (e: KeystoreError) => e.code === 'kdf-below-floor' && /advanced/.test(e.message), label);
    await assert.rejects(() => importKeystore(text, 'throw-away', { workerFactory, allowBelowFloor: false }), (e: KeystoreError) => e.code === 'kdf-below-floor', label);
  }
  assert.equal(started, 0);
});
test('F4: the ADVANCED option accepts existing weak backups down to the hard floors, flags them, and leaves every other bound unchanged', async () => {
  const addr = privateKeyToAddress(bytesToHex(SK));
  for (const [label, text, params] of [['scrypt 2^10', makeKs({ scrypt: 2 ** 10 }), { n: 1024, r: 8, p: 1 }], ['scrypt 2^13 r1p2', makeKs({ scrypt: 2 ** 13, r: 1, p: 2 }), { n: 8192, r: 1, p: 2 }], ['pbkdf2 10 000', makeKs({ pbkdf2: 10_000 }), { c: 10_000 }], ['pbkdf2 99 999', makeKs({ pbkdf2: 99_999 }), { c: 99_999 }]] as const) {
    const k = await importKeystore(text, 'throw-away', { allowBelowFloor: true });
    assert.equal(k.address, addr, label); assert.equal(k.weakKdf?.belowFloor, true, label); assert.deepEqual(k.weakKdf?.params, params, label); assert.match(k.weakKdf!.reason, /below|brute|faster|easier/, label);
    await assert.rejects(() => importKeystore(text, 'wrong', { allowBelowFloor: true }), (e: KeystoreError) => e.code === 'mac-mismatch', label);   // a wrong password still fails
    wipe(k.privateKey);
  }
  // hard floors and the unchanged upper bounds / structure still apply with the option on
  const mutate = (text: string, f: (j: any) => void) => { const j = JSON.parse(text); f(j); return JSON.stringify(j); };
  const s = makeKs({ scrypt: 2 ** 10 }), pb = makeKs({ pbkdf2: 10_000 });
  const refused: [string, string][] = [['n 2^9', mutate(s, (j) => { j.crypto.kdfparams.n = 2 ** 9; })], ['n 2^21', mutate(s, (j) => { j.crypto.kdfparams.n = 2 ** 21; })], ['n not pow2', mutate(s, (j) => { j.crypto.kdfparams.n = 1500; })], ['r 17', mutate(s, (j) => { j.crypto.kdfparams.r = 17; })], ['p 5', mutate(s, (j) => { j.crypto.kdfparams.p = 5; })],
    ['memory', mutate(s, (j) => { j.crypto.kdfparams.n = 2 ** 20; j.crypto.kdfparams.r = 16; })], ['salt', mutate(s, (j) => { j.crypto.kdfparams.salt = 'ab'.repeat(7); })], ['dklen', mutate(s, (j) => { j.crypto.kdfparams.dklen = 64; })], ['cipher', mutate(s, (j) => { j.crypto.cipher = 'aes-256-ctr'; })],
    ['c 9 999', mutate(pb, (j) => { j.crypto.kdfparams.c = 9_999; })], ['c 10 000 001', mutate(pb, (j) => { j.crypto.kdfparams.c = 10_000_001; })], ['prf', mutate(pb, (j) => { j.crypto.kdfparams.prf = 'hmac-sha512'; })], ['ciphertext', mutate(s, (j) => { j.crypto.ciphertext = 'ab'.repeat(31); })]];
  let started = 0; const workerFactory = (): WorkerLike => { started++; throw new Error('must not start'); };
  for (const [label, text] of refused) await assert.rejects(() => importKeystore(text, 'x', { allowBelowFloor: true, workerFactory }), (e: unknown) => e instanceof KeystoreError && e.code !== 'kdf-below-floor', label);
  assert.equal(started, 0);
  assert.throws(() => parseKeystore(s), (e: KeystoreError) => e.code === 'kdf-below-floor'); assert.equal(parseKeystore(s, { allowBelowFloor: true }).weakKdf?.belowFloor, true);
});
