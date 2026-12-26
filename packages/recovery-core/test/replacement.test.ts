// The three replacement methods (R2_SPEC section 3): pasted (eligibility only), generated (CSPRNG key, keystore export, backup verification gate, secret release), hardware (derivation on a device).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, getAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { createFakeTrezor } from '@bunker/signer-trezor/testing';
import { GeneratedReplacement, BackupLedger, deriveHardwareReplacement, encryptKeystore, findFreshHardwareReplacement, KEYSTORE_WRITE_PARAMS, pastedChoice, randomPrivateKey, verifyBackup } from '../src/replacement/index.ts';
import { checkEligibility } from '../src/plan/eligibility.ts';
import { importKeystore, parseKeystore } from '../src/keystore.ts';
import { LedgerAccess, TrezorAccess } from '../src/hardware.ts';
import { MnemonicAccess } from '../src/local.ts';
import { createSessionRef, recordIntent, reservePlan } from '../src/plan/reserve.ts';
import { recordExposure } from '../src/session.ts';
import { addr } from './helpers.ts';
import { freshSession, K, makeWorld, planOk, ACCOUNT, SKIP } from './planworld.ts';

const FAST = { unsafeKdfN: 16384 };   // TESTS ONLY: the reader's default floor instead of 2^17 (one test below uses the real parameters)
const PW = 'correct horse battery staple';

test('generated: a CSPRNG key, the keystore backup is a standard v3 file with the FORMATS.md parameters (real N=2^17) and decrypts to the same address with the independent importer', async () => {
  const g = GeneratedReplacement.create(); const b = g.exportKeystore(PW, { note: 'test', chainId: 1337 });
  const j = JSON.parse(b.json); assert.equal(j.version, 3); assert.equal(j.crypto.cipher, 'aes-128-ctr'); assert.equal(j.crypto.kdf, 'scrypt');
  assert.deepEqual({ n: j.crypto.kdfparams.n, r: j.crypto.kdfparams.r, p: j.crypto.kdfparams.p, dklen: j.crypto.kdfparams.dklen }, { n: 131072, r: 8, p: 1, dklen: 32 }); assert.deepEqual(KEYSTORE_WRITE_PARAMS, { n: 131072, r: 8, p: 1, dklen: 32 });
  assert.equal(j.crypto.kdfparams.salt.length, 32); assert.equal(j.crypto.cipherparams.iv.length, 32); assert.match(j.id, /^[0-9a-f-]{36}$/); assert.equal(j.address, g.address.slice(2).toLowerCase());
  assert.equal(j['x-bunker'].format, 'bunker-recovery-key/1'); assert.equal(j['x-bunker'].role, 'replacement'); assert.equal(b.file, `bunker-recovery-key-${g.address.slice(2, 10).toLowerCase()}.json`);
  assert.equal(parseKeystore(b.json).weakKdf, undefined);                                           // not weaker than the approved parameters
  const back = await importKeystore(b.json, PW); assert.equal(back.address, g.address); assert.equal(bytesToHex(back.privateKey), g.exportRawKey({ acknowledgeRisks: true }).privateKey);
});
test('generated: keys are distinct and valid; password policy; raw export needs the explicit acknowledgement and carries the warning; release drops the secret', () => {
  const a = GeneratedReplacement.create(), b = GeneratedReplacement.create(); assert.notEqual(a.address, b.address); assert.equal(randomPrivateKey().length, 32);
  assert.throws(() => a.exportKeystore('short', {}, FAST), /at least 8/); assert.throws(() => a.exportKeystore('', {}, FAST), /at least 8/);
  assert.throws(() => a.exportRawKey({} as never), /acknowledgement/); const raw = a.exportRawKey({ acknowledgeRisks: true }); assert.match(raw.privateKey, /^0x[0-9a-f]{64}$/); assert.match(raw.warning, /anyone who sees it controls/);
  assert.throws(() => encryptKeystore(randomPrivateKey(), PW, {}, { unsafeKdfN: 1024 }), /below the reader floor/); assert.throws(() => encryptKeystore(new Uint8Array(32), PW, {}, FAST), /valid secp256k1/);
  const secret = new Uint8Array(32).fill(7); const g = GeneratedReplacement.fromSecret(secret); g.release(); assert.ok(secret.every((x) => x === 0)); assert.equal(g.released, true); assert.throws(() => g.exportKeystore(PW, {}, FAST), /released/);
  assert.throws(() => g.exportRawKey({ acknowledgeRisks: true }), /released/); assert.equal(g.choice().method, 'generated'); assert.equal(g.choice().backupVerified, false);
});
test('backup verification gate: unsaved/absent, wrong file, wrong password, corrupt or hostile files are refused; the right saved file verifies, marks the ledger and RELEASES the secret', async () => {
  const g = GeneratedReplacement.create(); const ledger = new BackupLedger(); const saved = g.exportKeystore(PW, {}, FAST).json;
  const other = GeneratedReplacement.create().exportKeystore(PW, {}, FAST).json;
  const refused = async (file: string | Uint8Array, pw: string, code: string) => { const r = await verifyBackup(file, pw, g.address, { ledger, generated: g }); assert.equal(r.ok, false, code); assert.equal(r.ok === false && r.code, code); assert.equal(ledger.isVerified(g.address), false); assert.equal(g.released, false); };
  await refused('', PW, 'invalid-file'); await refused('not a keystore', PW, 'invalid-file'); await refused(saved, 'wrong password!!', 'wrong-password'); await refused(saved, '', 'password-empty');
  await refused(other, PW, 'address-mismatch');                                                  // a different key's backup (the right password): not this key
  await refused(saved.replace(/"mac": "[0-9a-f]{3}/, '"mac": "000'), PW, 'wrong-password');       // corrupted MAC
  await refused(JSON.stringify({ ...JSON.parse(saved), address: addr(0xbad).slice(2) }), PW, 'address-mismatch');   // the file's own address field disagrees with its key
  await refused(JSON.stringify({ ...JSON.parse(saved), crypto: { ...JSON.parse(saved).crypto, kdfparams: { ...JSON.parse(saved).crypto.kdfparams, n: 2 ** 22 } } }), PW, 'invalid-file');   // KDF bounds are checked before any KDF runs
  await refused(' '.repeat(70_000), PW, 'invalid-file');
  const ok = await verifyBackup(saved, PW, g.address, { ledger, generated: g });
  assert.equal(ok.ok, true); assert.equal(ledger.isVerified(g.address), true); assert.equal(g.released, true); assert.ok(ok.ok && ok.weakKdf !== undefined);   // N=2^14 here is below the approved N: flagged, still verified
  assert.equal(g.choice(ledger).backupVerified, true); assert.equal(ledger.record(g.address)!.weakKdf, true);
  assert.equal((await verifyBackup(new TextEncoder().encode(saved), PW, g.address)).ok, true);   // bytes (a File's contents) work too, without a ledger
});
test('pasted: only an address and a STATEMENT; no key, no derivation, no signature', () => {
  const c = pastedChoice(K.F1, { statedIndependentAccess: true, label: 'cold storage' }); assert.deepEqual(c, { address: K.F1, method: 'pasted', statedIndependentAccess: true, label: 'cold storage' });
  assert.ok(!('path' in c) && !('privateKey' in c));
});
test('eligibility of a candidate (pasted or any method): keys()==0 at the pinned block read through the reader, not authenticator, not existing, not reserved, exposure elsewhere, checksum', SKIP, async () => {
  const w = makeWorld(); const base = { reader: w.reader, account: ACCOUNT, block: 1000n, session: freshSession(), authenticator: K.A };
  const ok = await checkEligibility({ ...base, address: K.F1 }); assert.equal(ok.eligible, true); assert.equal(ok.state, 0); assert.match(ok.exposure!.statement, /does NOT mean/);
  const codes = async (address: string, o: object = {}) => (await checkEligibility({ ...base, address, ...o })).refusals.map((r) => r.code);
  assert.deepEqual(await codes(K.B), ['address-not-fresh']); assert.deepEqual(await codes(K.C), ['address-not-fresh']);
  assert.ok((await codes(K.A)).includes('address-is-authenticator')); assert.ok((await codes(K.A)).includes('address-not-fresh')); assert.deepEqual(await codes('0x12'), ['address-invalid']);
  assert.ok((await codes('0x0000000000000000000000000000000000000000')).includes('address-zero'));
  assert.deepEqual(await codes(K.F2, { otherCandidates: [K.F2] }), ['address-duplicate']);
  const ref = createSessionRef(freshSession()); const p = await planOk(w, { session: ref.state }); reservePlan(ref, p);
  assert.deepEqual(await codes(K.F1, { session: ref.state }), ['address-reserved']);
  const ex = recordExposure(freshSession(), { address: K.F3, account: addr(0x777), chainId: 1, planHash: `0x${'11'.repeat(32)}`, kind: 'signed', source: 'x' }); assert.deepEqual(await codes(K.F3, { session: ex }), ['address-exposed']);
  assert.equal((await checkEligibility({ ...base, address: K.F3, session: ex, overrides: [{ address: K.F3, reason: 'my own device' }] })).eligible, true);
  assert.deepEqual(await codes(K.F1.replace(/[a-fA-F]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))), ['address-bad-checksum']);
  // an unreadable state is refused, never read as 0
  const prev = w.chain.override!; w.chain.override = (m, p) => { if (m === 'eth_call' && String((p[0] as { data: string }).data).toLowerCase().endsWith(K.F4.slice(2).toLowerCase())) throw { code: -32000, message: 'x' }; return prev(m, p); };
  assert.deepEqual(await codes(K.F4), ['state-unreadable']);
});
test('hardware: the address is derived on the device (Ledger mock, Trezor fake) with the derivation info; Bunker v2 and user paths; Strict Trezor refuses the Bunker path without the Prompt workflow', async () => {
  const calls: unknown[][] = []; const l = new LedgerAccess({ getAddress: async (...a) => { calls.push(a); return { address: addr(0xdead0001) }; } });
  const h = await deriveHardwareReplacement(l, { family: 0, chainId: 1337, index: 2, role: 1, key: 0 });
  assert.equal(h.derivation.path, "m/44'/60'/0'/9999'/1337'/2'/1'/0'"); assert.equal(h.derivation.scheme, 'bunker-v2'); assert.deepEqual(h.choice, { address: getAddress(addr(0xdead0001)), method: 'hardware', path: "m/44'/60'/0'/9999'/1337'/2'/1'/0'", device: 'ledger' });
  assert.deepEqual(calls[0], ["44'/60'/0'/9999'/1337'/2'/1'/0'", false, false]); assert.ok(h.info.some((x) => /No key, seed, xpub or chain code/.test(x))); assert.ok(h.info.some((x) => /Keep this path/.test(x)));
  const u = await deriveHardwareReplacement(l, "m/44'/60'/0'/0/5"); assert.equal(u.derivation.scheme, 'user-path'); assert.equal(u.derivation.path, "m/44'/60'/0'/0/5");
  const fake = createFakeTrezor(); const t = await TrezorAccess.open(fake.usbInterface as never, {});
  const std = await deriveHardwareReplacement(t, "m/44'/60'/0'/0/5"); assert.equal(std.derivation.address, new MnemonicAccess('test test test test test test test test test test test junk').addressAtPath("m/44'/60'/0'/0/5")); assert.equal(std.choice.device, 'trezor');
  await assert.rejects(() => deriveHardwareReplacement(t, { family: 0, chainId: 1337, index: 0, role: 1, key: 0 }), /orbidden|path/);
  await assert.rejects(() => deriveHardwareReplacement(l, 'nonsense'), /path/);
});
test('hardware: findFreshHardwareReplacement derives successive keys until one passes the eligibility checks (bounded)', SKIP, async () => {
  const w = makeWorld(); const used = [K.B, K.C];                                     // the first two derived addresses are already authorities
  const seq = [...used, K.F5, K.F6]; let i = 0; const dev = new LedgerAccess({ getAddress: async () => ({ address: seq[i++ % seq.length]! }) });
  const r = await findFreshHardwareReplacement({ device: dev, start: { family: 0, chainId: 1337, index: 0, role: 1, key: 0 }, reader: w.reader, account: ACCOUNT, block: 1000n, session: freshSession() });
  assert.equal(r.found!.derivation.address, K.F5); assert.equal(r.tried.length, 3); assert.deepEqual(r.tried.map((x) => x.eligibility.eligible), [false, false, true]); assert.equal(r.found!.derivation.path, "m/44'/60'/0'/9999'/1337'/0'/1'/2'");
  const none = await findFreshHardwareReplacement({ device: new LedgerAccess({ getAddress: async () => ({ address: K.B }) }), start: { family: 0, chainId: 1337, index: 0, role: 1, key: 0 }, maxTries: 3, reader: w.reader, account: ACCOUNT, block: 1000n, session: freshSession() });
  assert.equal(none.found, undefined); assert.equal(none.tried.length, 3);
});
void privateKeyToAddress; void recordIntent;
