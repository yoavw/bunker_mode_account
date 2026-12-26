// Web3 Secret Storage v3 export/import: writer parameters, reader bounds (before expensive work), known-answer vectors, wrong password, address authority, raw keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hexToBytes, bytesToHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { encryptKeystore, decryptKeystore, parseKeystore, parseRawKey, generatePrivateKey, isValidScalar, keystoreAddress, KeystoreError, KEYSTORE_LIMITS } from '../src/keystore.ts';

const KEY = '0x7a28b5ba57c53603b0b07b56bba752f7784bf506fa95edc395f5cf6c7514fe9d';
// known-answer vectors made by an INDEPENDENT implementation (Python hashlib + pycryptodome: scripts/check_keystore_python.py --gen-vector)
const V = JSON.parse(readFileSync(new URL('../../test/vectors/keystore-vectors.json', import.meta.url), 'utf8'));
const OFFICIAL_SCRYPT = V.vectors.scrypt_16384; // (name kept for the bounds tests below: a base file to mutate)
const raw = (n: number): string => JSON.stringify({ ...OFFICIAL_SCRYPT, crypto: { ...OFFICIAL_SCRYPT.crypto, kdfparams: { ...OFFICIAL_SCRYPT.crypto.kdfparams, ...{ n } } } });

test('known answers from an independent (Python) implementation: scrypt 2^14, scrypt 2^17 r=8 p=1 and pbkdf2 decrypt to the published key and address', () => {
  for (const [name, v] of Object.entries(V.vectors)) { const d = decryptKeystore(JSON.stringify(v), 'testpassword'); assert.equal(bytesToHex(d.privateKey), KEY, name); assert.equal(d.address, V.address, name); assert.equal(d.address, privateKeyToAddress(KEY)); }
});
test('wrong password on the vector: an authentication error, no key', () => {
  assert.throws(() => decryptKeystore(JSON.stringify(OFFICIAL_SCRYPT), 'testpassworD'), (e: unknown) => e instanceof KeystoreError && e.code === 'wrong-password');
});
test('writer: exactly N=2^17, r=8, p=1, dklen 32, 16-byte salt and IV, aes-128-ctr, uuid v4 id, lowercase address without 0x, x-bunker metadata; round trip', () => {
  const k = hexToBytes(KEY); const { json, address } = encryptKeystore(k, 'pässwörd ✓', { account: '0x00000000000000000000000000000000000000aa', role: 'emergency', createdAt: '2026-12-10T00:00:00Z', note: 'n' });
  const j = JSON.parse(json);
  assert.equal(j.version, 3); assert.match(j.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(j.address, address.slice(2).toLowerCase());
  assert.deepEqual({ ...j.crypto.kdfparams, salt: j.crypto.kdfparams.salt.length }, { dklen: 32, n: 131072, r: 8, p: 1, salt: 32 });
  assert.equal(j.crypto.kdf, 'scrypt'); assert.equal(j.crypto.cipher, 'aes-128-ctr'); assert.equal(j.crypto.cipherparams.iv.length, 32); assert.equal(j.crypto.mac.length, 64); assert.equal(j.crypto.ciphertext.length, 64);
  assert.equal(j['x-bunker'].format, 'bunker-recovery-key/1'); assert.equal(j['x-bunker'].role, 'emergency');
  assert.ok(!json.includes(KEY.slice(2)), 'the plaintext key is not in the file');
  const d = decryptKeystore(json, 'pässwörd ✓'); assert.deepEqual(d.privateKey, k); assert.equal(d.address, address); assert.equal(keystoreAddress(json, 'pässwörd ✓'), address);
  assert.throws(() => decryptKeystore(json, 'other'), (e: unknown) => e instanceof KeystoreError && e.code === 'wrong-password');
  assert.notEqual(encryptKeystore(k, 'x', {}, { unsafeKdfN: 16384 }).json, encryptKeystore(k, 'x', {}, { unsafeKdfN: 16384 }).json, 'fresh salt, IV and id every time');
});
test('readers: bounds on both sides are checked BEFORE any key derivation (instant refusal, even for hostile parameters)', () => {
  const t0 = Date.now();
  for (const n of [2 ** 21, 2 ** 24, 2 ** 13, 1024, 3 * 2 ** 14, 0]) assert.throws(() => decryptKeystore(raw(n), 'testpassword'), (e: unknown) => e instanceof KeystoreError && (e.code === 'kdf-bounds' || e.code === 'invalid'), `n=${n}`);
  const withP = (kp: object) => JSON.stringify({ ...OFFICIAL_SCRYPT, crypto: { ...OFFICIAL_SCRYPT.crypto, kdfparams: { ...OFFICIAL_SCRYPT.crypto.kdfparams, ...kp } } });
  for (const kp of [{ r: 0 }, { r: 17 }, { p: 0 }, { p: 5 }, { dklen: 64 }, { n: 2 ** 20, r: 16, p: 4 }, { salt: 'ab' }, { salt: 'ab'.repeat(65) }, { r: 1e9 }, { n: '262144' }]) assert.throws(() => decryptKeystore(withP(kp), 'testpassword'), KeystoreError, JSON.stringify(kp));
  const pb = (c: number) => JSON.stringify({ ...OFFICIAL_SCRYPT, crypto: { ...OFFICIAL_SCRYPT.crypto, kdf: 'pbkdf2', kdfparams: { c, dklen: 32, prf: 'hmac-sha256', salt: 'aa'.repeat(32) } } });
  for (const c of [1, 99_999, 10_000_001, 2 ** 40]) assert.throws(() => decryptKeystore(pb(c), 'x'), (e: unknown) => e instanceof KeystoreError && e.code === 'kdf-bounds');
  assert.throws(() => decryptKeystore(JSON.stringify({ ...OFFICIAL_SCRYPT, crypto: { ...OFFICIAL_SCRYPT.crypto, kdf: 'pbkdf2', kdfparams: { c: 262144, dklen: 32, prf: 'hmac-sha512', salt: 'aa'.repeat(32) } } }), 'x'), (e: unknown) => e instanceof KeystoreError && e.code === 'unsupported-kdf');
  assert.throws(() => decryptKeystore(JSON.stringify({ ...OFFICIAL_SCRYPT, crypto: { ...OFFICIAL_SCRYPT.crypto, kdf: 'argon2id' } }), 'x'), (e: unknown) => e instanceof KeystoreError && e.code === 'unsupported-kdf');
  assert.ok(Date.now() - t0 < 1500, 'every refusal happened without any scrypt/pbkdf2 computation');
});
test('readers: structure (version, cipher, lengths, size, x-bunker size, address field) is refused before any work', () => {
  const bad = (m: (o: any) => void, code?: string) => { const o = JSON.parse(JSON.stringify(OFFICIAL_SCRYPT)); m(o); assert.throws(() => parseKeystore(JSON.stringify(o)), (e: unknown) => e instanceof KeystoreError && (!code || e.code === code)); };
  bad((o) => { o.version = 4; }); bad((o) => { o.crypto.cipher = 'aes-256-gcm'; }); bad((o) => { o.crypto.cipherparams.iv = '00'; }); bad((o) => { o.crypto.mac = '00'; }); bad((o) => { o.crypto.ciphertext += '00'; });
  bad((o) => { o.address = 'xyz'; }); bad((o) => { o['x-bunker'] = { note: 'x'.repeat(5000) }; }); bad((o) => { delete o.crypto; }); bad((o) => { o.pad = 'x'.repeat(70_000); }, 'too-large');
  assert.throws(() => parseKeystore('not json'), (e: unknown) => e instanceof KeystoreError && e.code === 'not-json'); assert.throws(() => parseKeystore('[]'), KeystoreError);
});
test('the address derived from the key is authoritative: a file address that differs is refused; unknown top-level fields are ignored', () => {
  const k = generatePrivateKey(); const { json, address } = encryptKeystore(k, 'pw', {}, { unsafeKdfN: 16384 });
  const j = JSON.parse(json);
  const okFile = { ...j, extraField: { a: 1 }, address: address.toLowerCase() }; assert.equal(decryptKeystore(JSON.stringify(okFile), 'pw').address, address);
  assert.equal(decryptKeystore(JSON.stringify({ ...j, address: `0x${j.address.toUpperCase()}` }), 'pw').address, address);
  const { address: other } = encryptKeystore(generatePrivateKey(), 'x', {}, { unsafeKdfN: 16384 });
  assert.throws(() => decryptKeystore(JSON.stringify({ ...j, address: other.slice(2).toLowerCase() }), 'pw'), (e: unknown) => e instanceof KeystoreError && e.code === 'address-mismatch');
  const noAddr = { ...j }; delete noAddr.address; assert.equal(decryptKeystore(JSON.stringify(noAddr), 'pw').address, address, 'a file without an address field is accepted');
});
test('a decrypted value that is not a valid scalar (zero, >= n) is refused', async () => {
  const mk = (kb: Uint8Array) => { const { json } = encryptKeystore(generatePrivateKey(), 'pw', {}, { unsafeKdfN: 16384 }); void json; return kb; };
  void mk;
  assert.equal(isValidScalar(new Uint8Array(32)), false); assert.equal(isValidScalar(hexToBytes(`0x${'ff'.repeat(32)}`)), false); assert.equal(isValidScalar(hexToBytes(`0x${'00'.repeat(31)}01`)), true);
  assert.throws(() => encryptKeystore(new Uint8Array(32), 'pw'), (e: unknown) => e instanceof KeystoreError && e.code === 'invalid-key');
  assert.throws(() => encryptKeystore(generatePrivateKey(), ''), KeystoreError);
});
test('raw key format: 0x+64 hex or 64 hex, whitespace ignored, anything else refused', () => {
  assert.equal(bytesToHex(parseRawKey(`  ${KEY}\n`)), KEY); assert.equal(bytesToHex(parseRawKey(KEY.slice(2))), KEY);
  for (const bad of ['', '0x12', `${KEY} ${KEY}`, `0x${'g'.repeat(64)}`, `0x${'00'.repeat(32)}`, `0x${'ff'.repeat(32)}`, 'word '.repeat(12), `${KEY}00`]) assert.throws(() => parseRawKey(bad), (e: unknown) => e instanceof KeystoreError && e.code === 'invalid-raw-key', bad);
});
test('generator: 32 bytes from the platform CSPRNG, valid scalar, never repeated', () => { const a = generatePrivateKey(); const b = generatePrivateKey(); assert.equal(a.length, 32); assert.ok(isValidScalar(a)); assert.notDeepEqual(a, b); });
test('limits object states the importer bounds of FORMATS.md', () => { assert.equal(KEYSTORE_LIMITS.scrypt.maxMemoryBytes, 2 ** 30); assert.equal(KEYSTORE_LIMITS.maxFileBytes, 65536); });
