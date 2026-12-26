// Portability cross-test (integration): artifacts EXPORTED BY THE PRIMARY WALLETS (CLI and extension) and the shared throw-away fixtures are read by the
// INDEPENDENT importers of @bunker/recovery-core, which share no code with the exporters (the wallet side uses packages/wallet/src/keystore.ts and the
// CLI/extension code; the recovery side uses recovery-core). No original wallet database, seed, journal or derivation metadata is available to the importer.
// All keys are throw-away test keys. Run: node --test tests/recovery-portability/cross.test.mjs (after `npm run build`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importKeystore, importRawKey, parseDescriptor, parseKeystore, computeCounterfactualAddress, wipe } from '@bunker/recovery-core';

const here = dirname(fileURLToPath(import.meta.url));
const fx = join(here, 'fixtures');
const manifest = JSON.parse(readFileSync(join(fx, 'manifest.json'), 'utf8'));
const read = (f) => readFileSync(join(fx, f), 'utf8');
const lc = (a) => a.toLowerCase();

test('every positive keystore (CLI, extension, TypeScript and Python writers, unicode passwords, extra fields) imports to the manifest address', async () => {
  let n = 0, fromWallets = 0;
  for (const k of manifest.keystores) {
    const imp = await importKeystore(read(k.file), k.password);
    assert.equal(lc(imp.address), lc(k.address), k.file);
    wipe(imp.privateKey); n++; if (k.file.startsWith('from-wallets/')) fromWallets++;
  }
  assert.ok(n >= 9, `only ${n} keystores in the manifest`); assert.ok(fromWallets >= 4, 'the wallet-written keystores are part of the cross test');
});

test('wallet-written keystores use the standard parameters (scrypt N=2^17, r=8, p=1, dklen 32) as the independent parser sees them', () => {
  for (const k of manifest.keystores.filter((x) => x.expectScrypt)) {
    const p = parseKeystore(read(k.file));
    assert.equal(p.kdf.kdf, 'scrypt', k.file);
    assert.deepEqual({ n: p.kdf.n, r: p.kdf.r, p: p.kdf.p, dklen: p.ox.crypto.kdfparams.dklen }, k.expectScrypt, k.file);
  }
});

test('a wrong password is refused for every wallet-written keystore (no partial output)', async () => {
  for (const k of manifest.keystores.filter((x) => x.file.startsWith('from-wallets/'))) await assert.rejects(() => importKeystore(read(k.file), `${k.password}-wrong`), undefined, k.file);
});

test('raw keys (CLI exports, shared fixtures) import to the manifest address, and a CLI keystore and raw export of the same key agree', () => {
  const byFile = Object.fromEntries(manifest.rawKeys.map((r) => [r.file, r]));
  for (const r of manifest.rawKeys) { const k = importRawKey(read(r.file)); assert.equal(lc(k.address), lc(r.address), r.file); wipe(k.privateKey); }
  const ks = manifest.keystores.find((k) => k.file === 'from-wallets/keystore-cli-emergency-export.json');
  assert.equal(lc(byFile['from-wallets/rawkey-cli-emergency-export.txt'].address), lc(ks.address), 'the CLI emergency export raw key and keystore are the same authority');
});

test('negative fixtures are refused, and KDF-bound violations are refused quickly (structural validation BEFORE the expensive KDF)', async () => {
  for (const n of manifest.negativeKeystores) {
    const text = read(n.file); const t0 = Date.now();
    if (n.kind === 'raw') assert.throws(() => importRawKey(text), undefined, n.file);
    else await assert.rejects(() => importKeystore(text, n.password ?? 'testpassword'), undefined, n.file);
    if (/kdf-|pbkdf2-c|oversized/.test(n.file)) assert.ok(Date.now() - t0 < 1500, `${n.file} must be refused before heavy work (${Date.now() - t0} ms)`);
  }
});

test('descriptors: valid fixtures parse, invalid fixtures are refused, wallet-exported descriptors parse and carry external authorities WITHOUT derivation metadata', () => {
  for (const f of ['valid-minimal.json', 'valid-derived-only.json', 'valid-external-emergency.json']) assert.ok(parseDescriptor(read(`descriptors/${f}`)).descriptor.account, f);
  for (const f of ['invalid-bad-checksum', 'invalid-deep-nesting', 'invalid-external-with-path', 'invalid-long-string', 'invalid-no-account', 'invalid-secret-field', 'invalid-too-many-authorities', 'invalid-too-many-keys', 'invalid-unknown-top-level', 'invalid-wrong-format']) assert.throws(() => parseDescriptor(read(`descriptors/${f}.json`)), (e) => !/compute 0x[0-9a-fA-F]{40}/.test(String(e.message)), `${f} must be refused for its OWN reason, not because the synthetic account does not recompute`);
  let externals = 0;
  for (const f of ['from-wallets/descriptor-cli.json', 'from-wallets/descriptor-extension.json']) {
    if (!existsSync(join(fx, f))) continue;
    const d = parseDescriptor(read(f)).descriptor;
    for (const a of d.authorities ?? []) if (a.kind === 'external') { externals++; assert.equal('path' in a && a.path !== undefined, false, `${f}: external authority must carry no derivation path`); assert.equal('derivation' in a && a.derivation !== undefined, false); }
    assert.ok(!/(privateKey|mnemonic|xpub|chainCode|signature|keystore)/i.test(read(f)), `${f}: no secret-looking field in a public descriptor`);
  }
  assert.ok(externals >= 1, 'at least one wallet-exported descriptor must represent an external emergency authority');
});

test('a descriptor whose counterfactual data DOES recompute to its account is accepted as a match, and a one-bit change is refused', () => {
  const base = JSON.parse(read('descriptors/valid-external-emergency.json'));
  const factory = '0x00000000000000000000000000000000000000fa', implementation = '0x000000000000000000000000000000000000001c';
  const account = computeCounterfactualAddress({ factory, implementation, initialKeys: base.counterfactual.initialKeys, salt: base.counterfactual.salt });
  const good = { ...base, account, implementation: { address: implementation } };
  const parsed = parseDescriptor(JSON.stringify(good));
  assert.equal(parsed.counterfactual, 'match');
  assert.throws(() => parseDescriptor(JSON.stringify({ ...good, counterfactual: { ...good.counterfactual, salt: `0x${'23'.repeat(32)}` } })), /counterfactual|compute/i);
});
