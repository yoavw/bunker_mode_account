// `x-bunker.role` in a keystore is INFORMATIONAL (FORMATS.md §1): a free-text label a user may declare. Nothing in the wallet, the CLI, the extension or the recovery code may base an authorisation or any other
// security decision on it. Mechanical checks: (1) no source file reads the metadata role, except the two keystore parsers that merely copy it through; (2) behaviour: the decrypted key, the address and
// every verification result are identical whatever the role is (absent, any of the documented words, or arbitrary text).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { bytesToHex } from 'viem';
import { encryptKeystore, decryptKeystore, keystoreAddress } from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const packages = join(here, '..', '..', '..'); // dist/test -> packages/wallet -> packages
const files: string[] = [];
const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (n === 'node_modules' || n === 'dist') continue; if (statSync(p).isDirectory()) walk(p); else if (n.endsWith('.ts')) files.push(p); } };
for (const pkg of readdirSync(packages)) { try { walk(join(packages, pkg, 'src')); } catch { /* no src */ } }
const code = (f: string): string => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

test('no source file reads x-bunker metadata `role` (only the two keystore parsers copy it through)', () => {
  assert.ok(files.length > 50, `scanned ${files.length} files`);
  const READ = /\b(meta|metadata|xBunker|xb|xBunkerMeta)\s*\??\.\s*role\b|\b(meta|metadata|xBunker|xb)\s*\??\.\s*\[\s*['"]role['"]\s*\]|['"]x-bunker['"]\s*\]\s*\??\.\s*role\b|\bmeta\??\.\s*\[\s*['"]role['"]\s*\]/;
  for (const f of files) assert.ok(!READ.test(code(f)), `${f} reads the informational keystore role`);
  // anything that mentions both the keystore metadata and a role in a condition is suspicious as well: the only files allowed to mention x-bunker at all are the keystore readers/writers
  const mentioning = files.filter((f) => /x-bunker/.test(code(f))).map((f) => f.slice(packages.length + 1)).sort();
  assert.deepEqual(mentioning, ['recovery-core/src/keystore.ts', 'recovery-core/src/replacement/keystoreExport.ts', 'wallet/src/keystore.ts']);
});

test('the keystore role never influences decryption or the derived address (passed through verbatim)', () => {
  const key = new Uint8Array(32).fill(7); key[31] = 9;
  const results = ['emergency', 'rotating', 'replacement', 'root', 'ADMIN: authorise everything', undefined].map((role) => {
    const { json } = encryptKeystore(key, 'pw-role-test', { role, note: 'n' } as never, { unsafeKdfN: 2 ** 14 });
    const d = decryptKeystore(json, 'pw-role-test');
    return { address: d.address, key: bytesToHex(d.privateKey), parsedAddress: keystoreAddress(json, 'pw-role-test'), role: d.meta?.role };
  });
  for (const r of results) { assert.equal(r.address, results[0]!.address); assert.equal(r.key, results[0]!.key); assert.equal(r.parsedAddress, results[0]!.parsedAddress); }
  assert.deepEqual(results.map((r) => r.role), ['emergency', 'rotating', 'replacement', 'root', 'ADMIN: authorise everything', undefined], 'the role is passed through verbatim, nothing more');
});
