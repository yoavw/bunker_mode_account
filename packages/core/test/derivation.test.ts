import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mnemonicToAccount } from 'viem/accounts';
import { bunkerPath, bunkerPathString, parseBunkerPath, formatPath, isOrdinaryWalletPath, DerivationError, accountSaltPreimage, HARDENED, MAX_INDEX, Role } from '../src/index.ts';
import vectors from './vectors/derivation.json' with { type: 'json' };

test('every component of a bunker path is hardened and depth is 8', () => {
  const p = bunkerPath({ chainId: 1, index: 0, role: Role.emergency, key: 0 });
  assert.equal(p.length, 8);
  assert.ok(p.every((x) => x >= HARDENED));
  assert.equal(formatPath(p), "m/44'/60'/0'/9999'/1'/0'/0'/0'");
});

test('derivation vectors from an INDEPENDENT implementation (foundry cast, Rust coins-bip32) match viem/@scure', () => {
  for (const v of vectors.vectors) {
    const path = bunkerPathString({ family: v.family, chainId: v.chainId, index: v.index, role: v.role as 0 | 1, key: v.key });
    assert.equal(path, v.path);
    const acct = mnemonicToAccount(vectors.mnemonic, { path: path as `m/44'/60'/${string}` });
    assert.equal(acct.address, v.address, path);
  }
});

test('distinct (family, chain, index, role, key) give distinct paths and addresses', () => {
  assert.equal(new Set(vectors.vectors.map((v) => v.address)).size, vectors.vectors.length);
  assert.equal(new Set(vectors.vectors.map((v) => v.path)).size, vectors.vectors.length);
});

test('parse is the inverse of build, and rejects anything outside the namespace', () => {
  for (const v of vectors.vectors) {
    const id = { family: v.family, chainId: v.chainId, index: v.index, role: v.role as 0 | 1, key: v.key };
    assert.deepEqual(parseBunkerPath(bunkerPath(id)), id);
  }
  const ok = bunkerPath({ chainId: 1, index: 0, role: 1, key: 0 });
  assert.equal(parseBunkerPath(ok.slice(0, 7)), null);                        // too short
  assert.equal(parseBunkerPath([...ok, HARDENED]), null);                      // too long
  assert.equal(parseBunkerPath(ok.map((x, i) => (i === 7 ? x - HARDENED : x))), null); // unhardened leaf
  assert.equal(parseBunkerPath(ok.map((x, i) => (i === 3 ? HARDENED + 10000 : x))), null); // other slot
  assert.equal(parseBunkerPath(ok.map((x, i) => (i === 6 ? HARDENED + 2 : x))), null);     // unknown role
  assert.equal(parseBunkerPath(ok.map((x, i) => (i === 4 ? HARDENED : x))), null);         // chain 0
});

test('chain ids >= 2^31 are rejected explicitly, never truncated or split (D1)', () => {
  assert.throws(() => bunkerPath({ chainId: 2n ** 31n, index: 0, role: 0, key: 0 }), (e: Error) => e instanceof DerivationError && /2\^31/.test(e.message));
  assert.throws(() => bunkerPath({ chainId: 0, index: 0, role: 0, key: 0 }), DerivationError);
  assert.doesNotThrow(() => bunkerPath({ chainId: MAX_INDEX, family: MAX_INDEX, index: MAX_INDEX, role: 1, key: MAX_INDEX }));
  assert.throws(() => bunkerPath({ chainId: 1, index: MAX_INDEX + 1, role: 0, key: 0 }), DerivationError);
  assert.throws(() => bunkerPath({ chainId: 1, index: 0, role: 0, key: -1 }), DerivationError);
  assert.throws(() => bunkerPath({ chainId: 1.5, index: 0, role: 0, key: 0 }), DerivationError);
  assert.throws(() => bunkerPath({ chainId: 1, index: 0, role: 2 as 0, key: 0 }), DerivationError);
});

test('the key family is an explicit parameter, defaults to 0, and the old 7-component namespace is not recognised', () => {
  assert.equal(bunkerPathString({ chainId: 1, index: 0, role: 1, key: 0 }), "m/44'/60'/0'/9999'/1'/0'/1'/0'");
  assert.equal(bunkerPathString({ family: 3, chainId: 1, index: 0, role: 1, key: 0 }), "m/44'/60'/3'/9999'/1'/0'/1'/0'");
  assert.equal(parseBunkerPath([44, 60, 9999, 1, 0, 1, 0].map((x) => x + HARDENED)), null);
  assert.equal(parseBunkerPath([44, 60, 0, 9998, 1, 0, 1, 0].map((x) => x + HARDENED)), null);
  assert.throws(() => bunkerPath({ family: -1, chainId: 1, index: 0, role: 0, key: 0 }), DerivationError);
  assert.throws(() => bunkerPath({ family: MAX_INDEX + 1, chainId: 1, index: 0, role: 0, key: 0 }), DerivationError);
});

test('bunker keys never coincide with ordinary wallet keys (different path, different address)', () => {
  const std = mnemonicToAccount(vectors.mnemonic, { path: "m/44'/60'/0'/0/0" }).address;
  assert.ok(!vectors.vectors.some((v) => v.address === std));
  assert.equal(isOrdinaryWalletPath([HARDENED + 44, HARDENED + 60, HARDENED, 0, 0]), true);
  assert.equal(isOrdinaryWalletPath(bunkerPath({ chainId: 1, index: 0, role: 0, key: 0 })), false);
});

test('derivation spec version is pinned (bump it, and docs/KEY_DERIVATION.md, with any change of shape or limits)', async () => {
  const { DERIVATION_SPEC_VERSION } = await import('../src/index.ts');
  assert.equal(DERIVATION_SPEC_VERSION, 2);
});

test('account salt convention: stable preimage per (family, index); range-checked', () => {
  assert.equal(accountSaltPreimage(0, 0), 'bunker-mode/account/v1/family=0/index=0');
  assert.equal(accountSaltPreimage(7, 3), 'bunker-mode/account/v1/family=7/index=3');
  assert.throws(() => accountSaltPreimage(-1, 0));
  assert.throws(() => accountSaltPreimage(0, 2 ** 31));
});
