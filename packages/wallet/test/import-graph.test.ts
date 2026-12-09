// Mechanical enforcement of the module rules (docs/OFFCHAIN_ARCHITECTURE.md §1/§2). These guard against accidental disclosure by ordinary
// implementation errors; they are NOT an isolation boundary against malicious code in the same process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const src = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'src');
const imports = (f: string) => [...readFileSync(f, 'utf8').matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]!);

test('estimate/ never imports the signer, signing, journal, exposure, submit or EOA modules', () => {
  const forbidden = /(^|\/)(signer|signing|journal|exposure|submit|eoa|bip39)(\.ts|\.js)?$/;
  for (const f of readdirSync(join(src, 'estimate'))) for (const i of imports(join(src, 'estimate', f))) assert.ok(!forbidden.test(i), `estimate/${f} imports ${i}`);
});
test('estimate/ functions take no Signer, private key or SignedUserOp parameter', () => {
  for (const f of readdirSync(join(src, 'estimate'))) {
    const t = readFileSync(join(src, 'estimate', f), 'utf8');
    assert.ok(!/\bSignedUserOp\b|\bSigner\b|privateKey:|personalSignDigest/.test(t.replace(/\/\/.*$/gm, '')), `estimate/${f}`);
  }
});
test('nothing in the wallet imports the native extension', () => {
  for (const f of readdirSync(src, { recursive: true }) as string[]) if (f.endsWith('.ts')) for (const i of imports(join(src, f))) assert.ok(!/native/.test(i), `${f} imports ${i}`);
});
