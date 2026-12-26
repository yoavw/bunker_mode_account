import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PKG } from './helpers.ts';

const mod = (await import(pathToFileURL(new URL('scripts/check-boundary.mjs', PKG).pathname).href)) as { checkBoundary(dir: string): string[] };

test('the package itself respects the boundary (imports, dependencies, oracle confinement)', () => {
  assert.deepEqual(mod.checkBoundary(new URL('./', PKG).pathname), []);
});
function scratch(files: Record<string, string>, pkg: object = { dependencies: { viem: '1' } }): string {
  const d = mkdtempSync(join(tmpdir(), 'bnd-'));
  mkdirSync(join(d, 'src')); mkdirSync(join(d, 'test', 'oracle'), { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify(pkg));
  for (const [f, t] of Object.entries(files)) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), t); }
  return d;
}
// specifiers are assembled at run time so that this file does not itself contain forbidden import text for the gate to find
const B = (n: string) => `@bunker/${n}`;
const imp = (spec: string, form = 'static') => (form === 'static' ? `import { x } from '${spec}';` : form === 'export' ? `export * from '${spec}';` : form === 'dynamic' ? `import('${spec}');` : `const r = require('${spec}');`);
test('the gate fails on every kind of forbidden import (negative tests on scratch packages)', () => {
  const bad: Record<string, string>[] = [
    { 'src/a.ts': imp(B('wallet')) }, { 'src/a.ts': imp(B('core'), 'export') }, { 'src/a.ts': imp(B('cli/io'), 'dynamic') }, { 'src/a.ts': imp(B('recovery'), 'require') },
    { 'src/a.ts': imp(B('verifier')) }, { 'src/a.ts': imp(B('signers-hw')) }, { 'src/a.ts': imp('../../core/src/index.ts') }, { 'src/a.ts': imp('node:fs') },
    { 'src/a.ts': imp('axios') }, { 'src/a.ts': imp(B('signer-trezor')) }, { 'src/a.ts': imp(B('wallet/node')) }, { 'src/a.ts': imp('ethers') }, { 'src/a.ts': imp(B('extension')) },
  ];
  for (const f of bad) assert.ok(mod.checkBoundary(scratch(f)).length > 0, JSON.stringify(f));
  assert.ok(mod.checkBoundary(scratch({ 'src/a.ts': '' }, { dependencies: { [B('wallet')]: '1' } })).length > 0);
  assert.ok(mod.checkBoundary(scratch({ 'src/a.ts': '' }, { dependencies: { [B('core')]: '1' } })).length > 0);
  assert.ok(mod.checkBoundary(scratch({ 'src/a.ts': '' }, { dependencies: { left: '1' } })).length > 0);
  assert.ok(mod.checkBoundary(scratch({ 'src/a.ts': '' }, { devDependencies: { [B('cli')]: '1' } })).length > 0);
  assert.deepEqual(mod.checkBoundary(scratch({ 'src/a.ts': '', 'test/oracle/w.test.ts': imp(B('wallet')) }, { devDependencies: { [B('wallet')]: '1' } })), []);   // the wallet is an ORACLE under test/oracle/ only
  assert.ok(mod.checkBoundary(scratch({ 'src/a.ts': '', 'test/x.test.ts': imp(B('core')) })).length > 0);
  assert.ok(mod.checkBoundary(scratch({ 'src/a.ts': '', 'test/x.test.ts': imp(B('wallet')) })).length > 0);
  assert.ok(mod.checkBoundary(scratch({ 'src/a.ts': imp(B('signer-trezor')) })).length > 0);
  assert.ok(mod.checkBoundary(scratch({ 'src/replacement/hardware.ts': imp(B('signer-trezor')) })).length > 0);
});
test('the gate confines signing identifiers to the designated modules (negative tests on scratch packages)', () => {
  const S = (f: Record<string, string>) => mod.checkBoundary(scratch(f));
  const id = (s: string) => s;   // assembled at run time: this test file contains no signing identifier text either
  const psign = ['personal', 'sign'].join('_'), tx = ['eth', 'sendTransaction'].join('_');
  assert.ok(S({ 'src/a.ts': `const m = '${psign}';` }).length > 0);                                   // restricted identifier in an ordinary module
  assert.ok(S({ 'src/sign/hardware.ts': `const m = '${psign}';` }).length === 0);                      // ... allowed in an allowlisted signing module
  assert.ok(S({ 'src/sign/rogue.ts': 'export {};' }).length > 0);                                      // an extra file in src/sign/ is refused until reviewed
  assert.ok(S({ 'src/a.ts': 'const k = signer.sign({ hash });' }).length > 0);
  assert.ok(S({ 'src/sign/local.ts': `const m = '${tx}';` }).length > 0);                              // forbidden everywhere, even in signing modules
  assert.ok(S({ 'src/a.ts': 'const k = generatePrivateKey();' }).length > 0);
  assert.ok(S({ 'src/sign/local.ts': 'const k = generatePrivateKey();' }).length > 0);                 // only dummy.ts may create the ephemeral key
  assert.ok(S({ 'src/sign/dummy.ts': 'const k = generatePrivateKey();' }).length === 0);
  assert.equal(id('x'), 'x');
});
test('the gate accepts the allowed imports and oracle imports under test/oracle/', () => {
  assert.deepEqual(mod.checkBoundary(scratch({ 'src/a.ts': `${imp('viem')} ${imp('ox')} ${imp('@scure/bip39/wordlists/english')} ${imp('./b.ts')}`, 'src/b.ts': '', 'src/hardware.ts': imp(B('signer-trezor')), 'test/oracle/o.test.ts': `${imp(B('core'))} ${imp(B('verifier'))}` }, { dependencies: { viem: '1', ox: '1' }, devDependencies: { [B('core')]: '1', [B('verifier')]: '1' } })), []);
});
