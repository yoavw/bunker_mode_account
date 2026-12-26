// ORACLE: keystore EXPORT compatibility. The recovery-core writer (src/replacement/keystoreExport.ts) and the primary wallet's writer/reader (packages/wallet/src/keystore.ts) read each
// other's files, and the Python checker (hashlib.scrypt + pycryptodome AES-CTR + keccak, scripts/check_keystore_python.py --manifest) decrypts what recovery-core wrote with the REAL parameters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex } from 'viem';
import * as wallet from '@bunker/wallet';
import { encryptKeystore, KEYSTORE_WRITE_PARAMS, randomPrivateKey } from '../../src/replacement/keystoreExport.ts';
import { importKeystore } from '../../src/keystore.ts';
import { REPO } from '../helpers.ts';

const PW = 'oracle test password 1';
test('the writer parameters equal the wallet\'s (FORMATS.md section 1)', () => assert.deepEqual({ ...KEYSTORE_WRITE_PARAMS }, { ...wallet.KEYSTORE_WRITE_PARAMS }));
test('a recovery-core keystore is read by the wallet, and a wallet keystore by recovery-core (same key, same address, wrong password refused both ways)', async () => {
  const key = randomPrivateKey(); const ours = encryptKeystore(key, PW, { role: 'replacement' }, { unsafeKdfN: 16384 });
  const w = wallet.decryptKeystore(ours.json, PW); assert.equal(bytesToHex(w.privateKey), bytesToHex(key)); assert.equal(w.address, ours.address);
  assert.throws(() => wallet.decryptKeystore(ours.json, `${PW}x`), /wrong password|MAC/i);
  const wk = wallet.encryptKeystore(key, PW, { role: 'replacement' }, { unsafeKdfN: 16384 }); const back = await importKeystore(wk.json, PW); assert.equal(bytesToHex(back.privateKey), bytesToHex(key)); assert.equal(back.address, wk.address);
  await assert.rejects(() => importKeystore(wk.json, `${PW}x`), /wrong password|corrupt/);
  // identical structure: same members and same x-bunker label members
  const a = JSON.parse(ours.json), b = JSON.parse(wk.json); assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort()); assert.deepEqual(Object.keys(a.crypto).sort(), Object.keys(b.crypto).sort()); assert.deepEqual(Object.keys(a.crypto.kdfparams).sort(), Object.keys(b.crypto.kdfparams).sort());
  assert.equal(a['x-bunker'].format, b['x-bunker'].format);
});
const pydeps = existsSync('/tmp/pydeps') ? '/tmp/pydeps' : undefined; const py = spawnSync('python3', ['-c', 'import Crypto, eth_keys, eth_hash'], { env: { ...process.env, ...(pydeps ? { PYTHONPATH: pydeps } : {}) } });
test('the Python checker decrypts recovery-core keystores written with the REAL parameters (N=2^17, r=8, p=1) and checks the writer parameters', { skip: py.status === 0 ? false : 'python3 with eth_keys/pycryptodome/eth_hash not available' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-')); const entries: object[] = [];
  for (let i = 0; i < 2; i++) { const k = randomPrivateKey(); const e = encryptKeystore(k, `${PW} ${i}`); writeFileSync(join(dir, `k${i}.json`), e.json); entries.push({ file: `k${i}.json`, password: `${PW} ${i}`, address: e.address, expectScrypt: { n: 131072, r: 8, p: 1, dklen: 32 } }); }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ keystores: entries }));
  const r = spawnSync('python3', [new URL('scripts/check_keystore_python.py', REPO).pathname, '--manifest', join(dir, 'manifest.json')], { env: { ...process.env, ...(pydeps ? { PYTHONPATH: pydeps } : {}) }, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`); assert.match(r.stdout, /PASS: 2 file/);
});
