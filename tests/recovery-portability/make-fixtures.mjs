#!/usr/bin/env node
// Writes the THROW-AWAY fixtures for the cross-implementation (portability) tests of the independent recovery application, and manifest.json (files, passwords, expected addresses, expected outcomes).
// Everything here is public test data: the keys, passwords and mnemonic are worthless and must never be used for anything. Artifacts produced by the primary wallets themselves are in
// fixtures/from-wallets/ (written by `WRITE_FIXTURES=1 node tests/wallet/recovery-prep-e2e.mjs` and `WRITE_FIXTURES=1 node tests/extension/recovery-prep.mjs`) and are merged in when present.
//   node tests/recovery-portability/make-fixtures.mjs          then:   PYTHONPATH=/tmp/pydeps python3 scripts/check_keystore_python.py --manifest tests/recovery-portability/fixtures/manifest.json
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { bytesToHex, hexToBytes, getAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import * as W from '@bunker/wallet';
import { validateDescriptor } from './descriptor-validator.mjs';

const dir = new URL('./fixtures/', import.meta.url).pathname; mkdirSync(join(dir, 'negative'), { recursive: true }); mkdirSync(join(dir, 'descriptors'), { recursive: true });
const wr = (name, text) => { writeFileSync(join(dir, name), text); return name; };
const KEY = '0x7a28b5ba57c53603b0b07b56bba752f7784bf506fa95edc395f5cf6c7514fe9d'; const ADDR = privateKeyToAddress(KEY); const PW = 'testpassword';
const manifest = { description: 'THROW-AWAY recovery fixtures (public test data, worthless keys). See tests/recovery-portability/make-fixtures.mjs and docs/recovery/FORMATS.md.', generatedBy: 'make-fixtures.mjs', keystores: [], rawKeys: [], negativeKeystores: [], descriptors: [], invalidDescriptors: [], fromWallets: [] };
const key = hexToBytes(KEY);

// --- positive keystores
{ const k = W.encryptKeystore(key, PW, { role: 'emergency', createdAt: '2026-12-10T00:00:00Z', note: 'fixture' }); manifest.keystores.push({ file: wr('keystore-ts-scrypt-n17.json', k.json), password: PW, address: ADDR, writer: 'typescript (ox)', expectScrypt: { n: 131072, r: 8, p: 1, dklen: 32 } }); }
{ const k = W.encryptKeystore(key, 'pässwörd ✓ with spaces', {}, { unsafeKdfN: 16384 }); manifest.keystores.push({ file: wr('keystore-ts-scrypt-n14-unicode-password.json', k.json), password: 'pässwörd ✓ with spaces', address: ADDR, writer: 'typescript (ox), lowest accepted cost' }); }
{ const v = JSON.parse(readFileSync(new URL('../../packages/wallet/test/vectors/keystore-vectors.json', import.meta.url), 'utf8')); for (const [n, ks] of Object.entries(v.vectors)) manifest.keystores.push({ file: wr(`keystore-python-${n}.json`, JSON.stringify(ks, null, 1)), password: v.password, address: v.address, writer: 'python (hashlib + pycryptodome), fixed salt/IV' }); }
// --- raw keys
manifest.rawKeys.push({ file: wr('rawkey-0x.txt', `${KEY}\n`), address: ADDR, format: '0x + 64 hex' }, { file: wr('rawkey-bare.txt', `  ${KEY.slice(2)}  \n`), address: ADDR, format: '64 hex without prefix, surrounding whitespace' });
for (const [name, text, why] of [['rawkey-bad-short.txt', '0x1234\n', 'too short'], ['rawkey-bad-two-values.txt', `${KEY} ${KEY}\n`, 'two values'], ['rawkey-bad-zero.txt', `0x${'00'.repeat(32)}\n`, 'zero is not a valid scalar'], ['rawkey-bad-mnemonic.txt', 'test test test test test test test test test test test junk\n', 'a mnemonic is not a raw key (no mnemonic export in this milestone)']]) manifest.negativeKeystores.push({ file: wr(`negative/${name}`, text), kind: 'raw', expect: 'reject', why });
// --- negative keystores (a good base mutated)
const base = JSON.parse(manifest.keystores[0] && readFileSync(join(dir, manifest.keystores[0].file), 'utf8'));
const mut = (name, f, expect, why, password = PW) => { const o = structuredClone(base); f(o); manifest.negativeKeystores.push({ file: wr(`negative/${name}`, JSON.stringify(o, null, 1)), password, expect, why }); };
manifest.negativeKeystores.push({ file: manifest.keystores[0].file, password: `${PW}-wrong`, expect: 'wrong-password', why: 'a wrong password must fail with no partial output' });
mut('tampered-mac.json', (o) => { o.crypto.mac = (o.crypto.mac[0] === 'a' ? 'b' : 'a') + o.crypto.mac.slice(1); }, 'wrong-password', 'MAC mismatch');
mut('tampered-ciphertext.json', (o) => { o.crypto.ciphertext = (o.crypto.ciphertext[0] === 'a' ? 'b' : 'a') + o.crypto.ciphertext.slice(1); }, 'wrong-password', 'ciphertext modified: MAC mismatch');
mut('address-mismatch.json', (o) => { o.address = '00'.repeat(19) + '01'; }, 'address-mismatch', 'the file address differs from the address derived from the key: the derived address is authoritative, the import is refused');
mut('kdf-too-expensive-n2e21.json', (o) => { o.crypto.kdfparams.n = 2 ** 21; }, 'kdf-bounds', 'scrypt n above 2^20: refused BEFORE any key derivation');
mut('kdf-memory-over-1gib.json', (o) => { o.crypto.kdfparams.n = 2 ** 20; o.crypto.kdfparams.r = 16; o.crypto.kdfparams.p = 4; }, 'kdf-bounds', '128*n*r*p above 1 GiB: refused before work');
mut('kdf-too-cheap-n2e13.json', (o) => { o.crypto.kdfparams.n = 2 ** 13; }, 'kdf-bounds', 'scrypt n below 2^14: refused (lower bound)');
mut('kdf-p-too-high.json', (o) => { o.crypto.kdfparams.p = 5; }, 'kdf-bounds', 'scrypt p above 4');
mut('kdf-dklen-64.json', (o) => { o.crypto.kdfparams.dklen = 64; }, 'kdf-bounds', 'dklen must be 32');
mut('kdf-argon2.json', (o) => { o.crypto.kdf = 'argon2id'; }, 'unsupported-kdf', 'only scrypt and pbkdf2 (hmac-sha256)');
mut('pbkdf2-c-too-low.json', (o) => { o.crypto.kdf = 'pbkdf2'; o.crypto.kdfparams = { c: 1000, dklen: 32, prf: 'hmac-sha256', salt: 'aa'.repeat(32) }; }, 'kdf-bounds', 'pbkdf2 c below 100000');
mut('pbkdf2-c-too-high.json', (o) => { o.crypto.kdf = 'pbkdf2'; o.crypto.kdfparams = { c: 100_000_000, dklen: 32, prf: 'hmac-sha256', salt: 'aa'.repeat(32) }; }, 'kdf-bounds', 'pbkdf2 c above 10,000,000');
mut('bad-cipher.json', (o) => { o.crypto.cipher = 'aes-256-gcm'; }, 'invalid', 'cipher must be aes-128-ctr');
mut('wrong-version.json', (o) => { o.version = 4; }, 'invalid', 'only version 3');
mut('short-iv.json', (o) => { o.crypto.cipherparams.iv = '00'; }, 'invalid', 'IV must be 16 bytes');
mut('oversized.json', (o) => { o.pad = 'x'.repeat(70_000); }, 'too-large', 'larger than 64 KiB: refused before parsing work');
mut('xbunker-oversized.json', (o) => { o['x-bunker'] = { note: 'x'.repeat(5000) }; }, 'invalid', 'x-bunker above 4 KiB');
manifest.keystores.push({ file: manifest.keystores[0].file, password: PW, address: ADDR, note: 'unknown extra top-level fields are ignored but never trusted', variant: 'extra-fields' });
{ const o = structuredClone(base); o.unknownField = { a: 1 }; o['x-bunker'].format = 'something-else'; manifest.keystores.push({ file: wr('keystore-extra-fields.json', JSON.stringify(o, null, 1)), password: PW, address: ADDR, writer: 'typescript + unknown top-level fields and a foreign x-bunker format string (ignored)' }); }
// --- descriptors
const A = (n) => getAddress(`0x${n.toString(16).padStart(40, '0')}`); const P = (r, k) => `m/44'/60'/0'/9999'/1337'/0'/${r}'/${k}'`;
const D = { origin: { tool: 'fixture', version: '1' }, chainId: 1337, genesisHash: `0x${'11'.repeat(32)}`, entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', factory: A(0xfa), account: A(0xac), counterfactual: { salt: `0x${'22'.repeat(32)}`, initialKeys: [A(1), A(0xee)] }, derivation: { family: 0, index: 0 }, implementation: { codeHash: `0x${'33'.repeat(32)}` } };  // no implementation ADDRESS: with factory + counterfactual present an importer recomputes the account (CREATE2) and would refuse a synthetic mismatch; the consistent case is covered by the wallet-exported descriptors and cross.test.mjs
const okD = (name, extra, note) => { const t = W.descriptorJson({ ...D, ...extra }); if (!validateDescriptor(t).ok) throw new Error(`fixture ${name} does not validate`); manifest.descriptors.push({ file: wr(`descriptors/${name}`, t), account: D.account, note }); return JSON.parse(t); };
okD('valid-external-emergency.json', { authorities: [{ address: A(1), kind: 'derived', role: 'rotating', path: P(1, 0) }, { address: A(0xee), kind: 'external', label: 'cold storage' }], hints: { highWater: { rotating: 0 }, observedAtBlock: 12, complete: false } }, 'account with an external emergency authority: no derivation metadata for it');
okD('valid-minimal.json', { counterfactual: undefined, derivation: undefined, implementation: undefined, genesisHash: undefined, entryPoint: undefined, factory: undefined }, 'only account and chain id: a known account plus an externally controlled active signing address suffices');
okD('valid-derived-only.json', { authorities: [{ address: A(1), kind: 'derived', role: 'rotating', path: P(1, 0) }, { address: A(2), kind: 'derived', role: 'emergency', path: P(0, 0) }] }, 'ordinary derived account');
const good = JSON.parse(readFileSync(join(dir, 'descriptors/valid-external-emergency.json'), 'utf8'));
const badD = (name, f, reason) => { const o = structuredClone(good); f(o); manifest.invalidDescriptors.push({ file: wr(`descriptors/${name}`, JSON.stringify(o, null, 1)), reason }); };
badD('invalid-unknown-top-level.json', (o) => { o.surprise = 1; }, 'unknown top-level field');
badD('invalid-no-account.json', (o) => { delete o.account; }, 'account is required');
badD('invalid-bad-checksum.json', (o) => { o.account = '0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd'; }, 'mixed-case address with an invalid EIP-55 checksum');
badD('invalid-external-with-path.json', (o) => { o.authorities[1].path = P(0, 0); }, 'an external authority must carry no derivation metadata');
badD('invalid-too-many-keys.json', (o) => { o.counterfactual.initialKeys = Array.from({ length: 33 }, (_, i) => A(i + 1)); }, 'more than 32 initial keys');
badD('invalid-too-many-authorities.json', (o) => { o.authorities = Array.from({ length: 257 }, (_, i) => ({ address: A(i + 1), kind: 'external' })); }, 'more than 256 authorities');
badD('invalid-deep-nesting.json', (o) => { o.extensions = { a: { b: { c: { d: { e: { f: 1 } } } } } }; }, 'JSON nesting deeper than 6 (document root counts as level 1)');
badD('invalid-long-string.json', (o) => { o.extensions = { note: 'x'.repeat(2000) }; }, 'string longer than 1024');
badD('invalid-wrong-format.json', (o) => { o.format = 'bunker-recovery-descriptor/2'; }, 'unknown format version');
badD('invalid-secret-field.json', (o) => { o.extensions = { privateKey: `0x${'ab'.repeat(32)}` }; }, 'a descriptor must never carry key material');
// --- artifacts produced by the primary wallets themselves
const fw = join(dir, 'from-wallets');
if (existsSync(fw)) for (const f of readdirSync(fw).filter((x) => x.endsWith('.meta.json'))) {
  const m = JSON.parse(readFileSync(join(fw, f), 'utf8')); for (const e of Array.isArray(m) ? m : [m]) {
    const rel = `from-wallets/${e.file}`; if (!existsSync(join(dir, rel))) continue;
    if (e.password) manifest.keystores.push({ file: rel, password: e.password, address: e.address, writer: e.source, expectScrypt: { n: 131072, r: 8, p: 1, dklen: 32 } });
    else if (e.file.startsWith('rawkey')) manifest.rawKeys.push({ file: rel, address: e.address, format: e.source });
    else if (e.file.startsWith('descriptor')) { if (!validateDescriptor(readFileSync(join(dir, rel), 'utf8')).ok) throw new Error(`${rel} does not validate`); manifest.descriptors.push({ file: rel, account: e.account, note: e.source }); }
    manifest.fromWallets.push(rel);
  }
}
writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
// self-check of the positives with the wallet's own reader (the Python checker is the independent one)
for (const e of manifest.keystores) { const d = W.decryptKeystore(readFileSync(join(dir, e.file), 'utf8'), e.password); if (d.address !== e.address) throw new Error(`${e.file} derives ${d.address}`); }
for (const e of manifest.rawKeys) if (W.addressOfKey(W.parseRawKey(readFileSync(join(dir, e.file), 'utf8'))) !== e.address) throw new Error(e.file);
for (const e of manifest.negativeKeystores) {
  const t = readFileSync(join(dir, e.file), 'utf8'); let code = 'ACCEPTED';
  try { if (e.kind === 'raw') W.parseRawKey(t); else W.decryptKeystore(t, e.password); } catch (x) { code = x.code ?? 'error'; }
  if (e.kind === 'raw' ? code !== 'invalid-raw-key' : code !== e.expect) throw new Error(`negative fixture ${e.file}: expected ${e.expect}, got ${code}`);
}
for (const e of manifest.invalidDescriptors) if (validateDescriptor(readFileSync(join(dir, e.file), 'utf8')).ok) throw new Error(`invalid descriptor ${e.file} validates`);
console.log(`${manifest.keystores.length} keystores, ${manifest.rawKeys.length} raw keys, ${manifest.negativeKeystores.length} negative cases, ${manifest.descriptors.length} descriptors, ${manifest.invalidDescriptors.length} invalid descriptors (${manifest.fromWallets.length} from the wallets) -> ${join(dir, 'manifest.json')}`);
void bytesToHex; void copyFileSync;
