import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, stringToHex } from 'viem';
import { canonicalJson, canonicalPlanBody, computePlanHash, planBodyJson, quantityHex, sortedAddresses } from '../src/plan/canonical.ts';
import type { PlanBody } from '../src/plan/canonical.ts';
import { addr } from './helpers.ts';

/** a FIXED plan body: the expected canonical text and hash below are recomputed independently by scripts/check_recovery_vectors.py */
export const FIXED_BODY: PlanBody = {
  binding: { chainId: 1337, genesisHash: `0x${'0a'.repeat(32)}`, entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', account: '0x0000000000000000000000000000000000AcC001', factory: '0x0000000000000000000000000000000000FaC001' },
  operation: { sender: '0x0000000000000000000000000000000000AcC001', nonce: 7n, callData: '0xdeadbeef', callGasLimit: 215_000n, verificationGasLimit: 120_000n, preVerificationGas: 60_000n, maxFeePerGas: 3_500_000_000n, maxPriorityFeePerGas: 1_500_000_000n },
  userOpHash: `0x${'11'.repeat(32)}`,
  replacements: [{ address: '0x00000000000000000000000000000000F1Ab1E01', method: 'pasted' }, { address: '0x00000000000000000000000000000000F1Ab1E02', method: 'hardware', path: "m/44'/60'/0'/9999'/1337'/0'/1'/0'" }],
  authenticator: '0x00000000000000000000000000000000a11CE001', additions: ['0x00000000000000000000000000000000F1Ab1E02'], retirements: ['0x00000000000000000000000000000000B0B00002'], pinnedBlock: 1000n, pinnedBlockHash: `0x${'22'.repeat(32)}`,
};
export const FIXED_CANONICAL = '{"binding":{"account":"0x0000000000000000000000000000000000acc001","chainId":1337,"entryPoint":"0x433709009b8330fda32311df1c2afa402ed8d009","factory":"0x0000000000000000000000000000000000fac001","genesisHash":"0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"},"format":"bunker-recovery-plan/1","operation":{"callData":"0xdeadbeef","callGasLimit":"0x347d8","initCode":"0x","maxFeePerGas":"0xd09dc300","maxPriorityFeePerGas":"0x59682f00","nonce":"0x7","paymasterAndData":"0x","preVerificationGas":"0xea60","sender":"0x0000000000000000000000000000000000acc001","verificationGasLimit":"0x1d4c0"},"plan":{"additions":["0x00000000000000000000000000000000f1ab1e02"],"authenticator":"0x00000000000000000000000000000000a11ce001","pinnedBlock":"0x3e8","pinnedBlockHash":"0x2222222222222222222222222222222222222222222222222222222222222222","replacements":[{"address":"0x00000000000000000000000000000000f1ab1e01","method":"pasted"},{"address":"0x00000000000000000000000000000000f1ab1e02","method":"hardware","path":"m/44\'/60\'/0\'/9999\'/1337\'/0\'/1\'/0\'"}],"retirements":["0x00000000000000000000000000000000b0b00002"]},"userOpHash":"0x1111111111111111111111111111111111111111111111111111111111111111"}';

test('canonical JSON: sorted members, no whitespace, array order kept, undefined omitted, only non-negative safe integers', () => {
  assert.equal(canonicalJson({ b: 1, a: [3, 2, { z: 'x', y: true }], c: undefined }), '{"a":[3,2,{"y":true,"z":"x"}],"b":1}');
  assert.equal(canonicalJson('a"b\\c\n'), JSON.stringify('a"b\\c\n'));
  for (const bad of [-1, 1.5, Number.NaN, 2 ** 60, null as never, 10n as never]) assert.throws(() => canonicalJson({ x: bad } as never));
  assert.throws(() => canonicalJson([undefined as never]));
  assert.equal(canonicalJson({ ü: 1, a: 2, B: 3 }), '{"B":3,"a":2,"ü":1}');           // UTF-16 code unit order
});
test('quantities are minimal lower-case hex; addresses lower-case', () => { assert.equal(quantityHex(0n), '0x0'); assert.equal(quantityHex(255n), '0xff'); assert.throws(() => quantityHex(-1n)); });
test('the fixed plan body has the documented canonical text and hash (the Python checker recomputes both)', () => {
  assert.equal(canonicalPlanBody(FIXED_BODY), FIXED_CANONICAL);
  assert.equal(computePlanHash(FIXED_BODY), keccak256(stringToHex(FIXED_CANONICAL)));
  assert.equal(computePlanHash(FIXED_BODY), computePlanHash({ ...FIXED_BODY, binding: { ...FIXED_BODY.binding, account: FIXED_BODY.binding.account.toLowerCase() as never } }));   // case of addresses does not matter
});
test('the hash covers every field of the body: changing any of them changes it', () => {
  const h = computePlanHash(FIXED_BODY);
  const variants: PlanBody[] = [
    { ...FIXED_BODY, binding: { ...FIXED_BODY.binding, chainId: 1 } }, { ...FIXED_BODY, binding: { ...FIXED_BODY.binding, genesisHash: `0x${'0b'.repeat(32)}` } }, { ...FIXED_BODY, binding: { ...FIXED_BODY.binding, entryPoint: addr(1) } },
    { ...FIXED_BODY, binding: { ...FIXED_BODY.binding, factory: undefined } as never },
    { ...FIXED_BODY, operation: { ...FIXED_BODY.operation, nonce: 8n } }, { ...FIXED_BODY, operation: { ...FIXED_BODY.operation, callData: '0xdeadbee0' } }, { ...FIXED_BODY, operation: { ...FIXED_BODY.operation, callGasLimit: 1n } },
    { ...FIXED_BODY, operation: { ...FIXED_BODY.operation, verificationGasLimit: 1n } }, { ...FIXED_BODY, operation: { ...FIXED_BODY.operation, preVerificationGas: 1n } }, { ...FIXED_BODY, operation: { ...FIXED_BODY.operation, maxFeePerGas: 1n } },
    { ...FIXED_BODY, operation: { ...FIXED_BODY.operation, maxPriorityFeePerGas: 1n } }, { ...FIXED_BODY, userOpHash: `0x${'12'.repeat(32)}` }, { ...FIXED_BODY, authenticator: addr(9) }, { ...FIXED_BODY, additions: [] }, { ...FIXED_BODY, retirements: [] },
    { ...FIXED_BODY, pinnedBlock: 1001n }, { ...FIXED_BODY, pinnedBlockHash: `0x${'23'.repeat(32)}` }, { ...FIXED_BODY, replacements: [{ ...FIXED_BODY.replacements[0]!, method: 'generated' }, FIXED_BODY.replacements[1]!] }, { ...FIXED_BODY, replacements: [FIXED_BODY.replacements[0]!] },
  ];
  for (const [i, v] of variants.entries()) assert.notEqual(computePlanHash(v), h, `variant ${i}`);
  assert.ok(typeof planBodyJson(FIXED_BODY) === 'object');
});
test('sortedAddresses is case-insensitive and stable', () => assert.deepEqual(sortedAddresses([addr(3), addr(1), addr(2)]), [addr(1), addr(2), addr(3)]));
