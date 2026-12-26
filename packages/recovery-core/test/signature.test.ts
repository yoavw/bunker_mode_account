import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, hexToBigInt, pad, slice, toHex, hashMessage, hexToBytes } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { fromPersonalSign, parseSignature, recoverSigner, SECP256K1_N, SignatureConversionError } from '../src/signature.ts';
import { userOpHash } from '../src/hash.ts';
import { coreVector } from './helpers.ts';

const S = coreVector('signature-types.json');
const kind = (v: number) => (v > 30 ? 'personal' : 'typed');
test('vectors: every signature case is accepted/refused as the account would (parse + recover)', async () => {
  for (const c of S.signatureCases) {
    const p = parseSignature(c.userOp.signature);
    const h = c.userOpHash;
    const rec = p.ok ? await recoverSigner(h, c.userOp.signature) : null;
    const active = new Set<string>([S.keys.rot.address.toLowerCase(), S.keys.emg.address.toLowerCase()]);
    const valid = rec !== null && active.has(rec.toLowerCase());
    assert.equal(valid ? 'valid' : 'failed', c.expect === 'valid' ? 'valid' : 'failed', c.name);
  }
});
test('vectors: signers of the ops recover for both signature kinds', async () => {
  for (const o of S.ops) for (const f of ['signatureTyped', 'signaturePersonal'] as const) assert.equal((await recoverSigner(o.userOpHash, o[f]))?.toLowerCase(), S.keys[o.signer].address.toLowerCase(), `${o.name} ${f}`);
});
const pk = '0xc15c987de5d4522c433c5d7085e02044eb2de604e823b784a63a536a3797a5fc';
const acct = privateKeyToAccount(pk);
const H = userOpHash({ userOp: { sender: '0x1111111111111111111111111111111111111111', nonce: 1n, initCode: '0x', callData: '0x', accountGasLimits: pad('0x01', { size: 32 }), preVerificationGas: 1n, gasFees: pad('0x01', { size: 32 }), paymasterAndData: '0x' }, chainId: 1 });
async function providerSig(v: 'raw' | 27 | 0, highS = false) {
  const s = await sign({ hash: hashMessage({ raw: hexToBytes(H) }), privateKey: pk, to: 'object' });
  let sn = hexToBigInt(s.s); let par = s.yParity ?? 0;
  if (highS) { sn = SECP256K1_N - sn; par ^= 1; }
  return concat([s.r, pad(toHex(sn), { size: 32 }), toHex(v === 0 ? par : 27 + par, { size: 1 })]);
}
test('fromPersonalSign: v 27/28 and 0/1 become 31/32, same signer', async () => {
  for (const v of [27, 0] as const) {
    const r = await fromPersonalSign(await providerSig(v), H, acct.address);
    assert.ok([31, 32].includes(Number(hexToBigInt(slice(r.signature, 64, 65)))));
    assert.equal(r.normalizedHighS, false);
    assert.equal(await recoverSigner(H, r.signature), acct.address);
    assert.equal(kind(31), 'personal'); assert.ok(parseSignature(r.signature).ok);
  }
});
test('fromPersonalSign: a high-s provider result is normalized (s flipped, parity flipped) and still recovers the same key', async () => {
  const hi = await providerSig(27, true);
  assert.equal(parseSignature(hi).ok, false); // as returned it is not valid for the account
  const r = await fromPersonalSign(hi, H, acct.address);
  assert.equal(r.normalizedHighS, true); assert.equal(await recoverSigner(H, r.signature), acct.address);
});
test('fromPersonalSign: refusals', async () => {
  const good = await providerSig(27);
  await assert.rejects(() => fromPersonalSign(good, H, '0x00000000000000000000000000000000000000a1'), (e: SignatureConversionError) => e.code === 'wrong-signer');
  await assert.rejects(() => fromPersonalSign(concat([good, '0x00']), H, acct.address), (e: SignatureConversionError) => e.code === 'not-65-bytes');
  await assert.rejects(() => fromPersonalSign(`0x${'ab'.repeat(130)}`, H, acct.address), (e: SignatureConversionError) => e.code === 'not-65-bytes');   // ERC-1271 style blob
  await assert.rejects(() => fromPersonalSign(slice(good, 0, 64), H, acct.address), (e: SignatureConversionError) => e.code === 'not-65-bytes');            // EIP-2098 compact
  await assert.rejects(() => fromPersonalSign(concat([slice(good, 0, 64), '0x1f']), H, acct.address), (e: SignatureConversionError) => e.code === 'bad-v'); // 31 is not a provider v
  await assert.rejects(() => fromPersonalSign(concat([`0x${'00'.repeat(32)}`, slice(good, 32, 64), '0x1b']), H, acct.address), (e: SignatureConversionError) => e.code === 'zero-component');
  await assert.rejects(() => fromPersonalSign('nope', H, acct.address), (e: SignatureConversionError) => e.code === 'not-hex');
  await assert.rejects(() => fromPersonalSign(good, `0x${'00'.repeat(31)}` as `0x${string}`, acct.address), /32 bytes/);
});
test('parseSignature: strict rules and never throws', () => {
  for (const bad of [undefined, null, 5, '0x', '0x12', `0x${'00'.repeat(65)}`, 'zz']) assert.equal(parseSignature(bad as never).ok, false);
  const base = concat([pad('0x01', { size: 32 }), pad('0x01', { size: 32 })]);
  for (const v of [27, 28, 31, 32]) assert.equal(parseSignature(concat([base, toHex(v, { size: 1 })])).ok, true);
  for (const v of [0, 1, 26, 29, 30, 33]) assert.equal((parseSignature(concat([base, toHex(v, { size: 1 })])) as { problem?: string }).problem, 'v');
  assert.equal((parseSignature(concat([pad('0x01', { size: 32 }), pad(toHex((SECP256K1_N >> 1n) + 1n), { size: 32 }), '0x1b'])) as { problem?: string }).problem, 'high-s');
});
