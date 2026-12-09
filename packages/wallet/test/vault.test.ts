import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sealSecret, openSecret, vaultNeedsUpgrade, VaultError, MIN_PBKDF2_ITERATIONS, DEFAULT_PBKDF2_ITERATIONS } from '../src/vault.ts';

const secret = new Uint8Array(32).map((_, i) => i + 1);
test('vault: seal/open round trip with PBKDF2-SHA256 >= 600000 and versioned metadata; the plaintext is not in the record', async () => {
  const r = await sealSecret('correct horse', secret, 'eoa:0xabc');
  assert.equal(r.v, 1); assert.equal(r.kdf.name, 'PBKDF2-SHA256'); assert.ok(r.kdf.iterations >= 600_000); assert.equal(r.cipher.name, 'AES-256-GCM');
  assert.ok(!JSON.stringify(r).includes('0102030405'));
  assert.deepEqual(await openSecret('correct horse', r), secret);
  assert.equal(vaultNeedsUpgrade(r), false);
});
test('vault: wrong password, modified ciphertext, modified AAD (swap between accounts) all fail the same way', async () => {
  const r = await sealSecret('pw', secret, 'eoa:0xabc');
  const bad = (x: object) => assert.rejects(() => openSecret('pw', { ...r, ...x } as never), (e: unknown) => e instanceof VaultError && e.kind === 'wrong_password_or_tampered');
  await assert.rejects(() => openSecret('nope', r), (e: unknown) => e instanceof VaultError && e.kind === 'wrong_password_or_tampered');
  await bad({ aad: 'eoa:0xdef' }); await bad({ ct: `0x${r.ct.slice(2, -2)}00` });
});
test('vault: weak or absurd parameters and unknown versions are refused (no silent downgrade, no DoS)', async () => {
  await assert.rejects(() => sealSecret('pw', secret, 'a', MIN_PBKDF2_ITERATIONS - 1), (e: unknown) => e instanceof VaultError && e.kind === 'weak_parameters');
  await assert.rejects(() => sealSecret('', secret, 'a'), VaultError);
  const r = await sealSecret('pw', secret, 'a');
  await assert.rejects(() => openSecret('pw', { ...r, kdf: { ...r.kdf, iterations: 1000 } }), (e: unknown) => e instanceof VaultError && e.kind === 'weak_parameters');
  await assert.rejects(() => openSecret('pw', { ...r, kdf: { ...r.kdf, iterations: 10 ** 9 } }), (e: unknown) => e instanceof VaultError && e.kind === 'weak_parameters');
  await assert.rejects(() => openSecret('pw', { ...r, v: 2 } as never), (e: unknown) => e instanceof VaultError && e.kind === 'unsupported');
  await assert.rejects(() => openSecret('pw', { ...r, kdf: { ...r.kdf, name: 'argon2id' } } as never), (e: unknown) => e instanceof VaultError && e.kind === 'unsupported');
  assert.equal(DEFAULT_PBKDF2_ITERATIONS >= MIN_PBKDF2_ITERATIONS, true);
});
test('vault: a record with more iterations than today\'s default opens and is not flagged; fewer-than-default (but valid) records are flagged for upgrade', async () => {
  const hi = await sealSecret('pw', secret, 'a', DEFAULT_PBKDF2_ITERATIONS + 1000); assert.deepEqual(await openSecret('pw', hi), secret); assert.equal(vaultNeedsUpgrade(hi), false);
  assert.equal(vaultNeedsUpgrade({ ...hi, kdf: { ...hi.kdf, iterations: MIN_PBKDF2_ITERATIONS } }), MIN_PBKDF2_ITERATIONS < DEFAULT_PBKDF2_ITERATIONS);
});
