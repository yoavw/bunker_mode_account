import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, pad, toHex } from 'viem';
import { parseUserOperation, userOpHash, paymasterSignatureLength, isEip7702InitCode, eip7702DelegateOfCode, ENTRYPOINT_V09, USEROP_LIMITS } from '../src/hash.ts';
import { coreVector } from './helpers.ts';

const V = coreVector('userop-hash.json');
for (const c of V.cases) {
  test(`userOpHash vector: ${c.name}`, () => {
    const op = { sender: c.userOp.sender, nonce: BigInt(c.userOp.nonce), initCode: c.userOp.initCode, callData: c.userOp.callData, accountGasLimits: c.userOp.accountGasLimits, preVerificationGas: BigInt(c.userOp.preVerificationGas), gasFees: c.userOp.gasFees, paymasterAndData: c.userOp.paymasterAndData };
    const delegate = isEip7702InitCode(op.initCode) ? c.eip7702Delegate : undefined;
    assert.equal(userOpHash({ userOp: op, chainId: c.chainId, entryPoint: V.entryPoint, eip7702Delegate: delegate }), c.userOpHash);
  });
}
test('default entry point is v0.9', () => assert.equal(ENTRYPOINT_V09, V.entryPoint));
test('EIP-7702 initCode without a delegate is refused, not hashed as plain bytes', () => {
  assert.throws(() => userOpHash({ userOp: { sender: '0x1111111111111111111111111111111111111111', nonce: 0n, initCode: '0x7702', callData: '0x', accountGasLimits: pad('0x01', { size: 32 }), preVerificationGas: 0n, gasFees: pad('0x01', { size: 32 }), paymasterAndData: '0x' }, chainId: 1 }), /EIP-7702/);
  assert.equal(eip7702DelegateOfCode(concat(['0xef0100', '0x5555555555555555555555555555555555555555'])), '0x5555555555555555555555555555555555555555');
  assert.equal(eip7702DelegateOfCode('0x6001'), undefined);
});
test('invalid paymaster signature length is an error', () => {
  const bad = concat([`0x${'11'.repeat(52)}`, '0x00ff', '0x22e325a297439656']);
  assert.throws(() => paymasterSignatureLength(bad), /invalid paymaster signature length/);
});

const unpacked = { sender: '0x1111111111111111111111111111111111111111', nonce: '0x5', callData: '0x1234', callGasLimit: '0x30d40', verificationGasLimit: '0x186a0', preVerificationGas: '0xc350', maxFeePerGas: '0x6fc23ac00', maxPriorityFeePerGas: '0x3b9aca00', signature: '0x' };
test('unpacked bundler form is re-packed exactly', () => {
  const p = parseUserOperation(unpacked);
  assert.equal(p.accountGasLimits, '0x000000000000000000000000000186a000000000000000000000000000030d40');
  assert.equal(p.gasFees, '0x0000000000000000000000003b9aca00000000000000000000000006fc23ac00');
  assert.equal(p.initCode, '0x'); assert.equal(p.paymasterAndData, '0x'); assert.equal(p.nonce, 5n);
});
test('packed form and decimal quantities are accepted; forms must not mix', () => {
  const p = parseUserOperation({ sender: unpacked.sender, nonce: '5', initCode: '0x', callData: '0x', accountGasLimits: pad('0x01', { size: 32 }), preVerificationGas: 7, gasFees: pad('0x02', { size: 32 }), paymasterAndData: '0x' });
  assert.equal(p.preVerificationGas, 7n);
  assert.throws(() => parseUserOperation({ ...unpacked, accountGasLimits: pad('0x01', { size: 32 }) }), /mixed/);
});
test('factory, factoryData and paymaster fields are packed like the EntryPoint does', () => {
  const p = parseUserOperation({ ...unpacked, factory: '0x2222222222222222222222222222222222222222', factoryData: '0xabcd', paymaster: '0x3333333333333333333333333333333333333333', paymasterVerificationGasLimit: '0x10', paymasterPostOpGasLimit: '0x20', paymasterData: '0xff' });
  assert.equal(p.initCode, '0x2222222222222222222222222222222222222222abcd');
  assert.equal(p.paymasterAndData, concat(['0x3333333333333333333333333333333333333333', pad(toHex(16), { size: 16 }), pad(toHex(32), { size: 16 }), '0xff']));
  const s = parseUserOperation({ ...unpacked, paymaster: '0x3333333333333333333333333333333333333333', paymasterData: '0xff', paymasterSignature: '0xaabb' });
  assert.ok(s.paymasterAndData.endsWith('aabb0002' + '22e325a297439656'));
  assert.equal(parseUserOperation({ ...unpacked, factory: '0x7702', factoryData: '0x00' }).initCode, '0x770200');
});
test('hostile / malformed operations are refused', () => {
  const bad: [unknown, RegExp][] = [
    ['not json', /bad-json|JSON/], [[], /object/], [null, /object/], [{ ...unpacked, extra: 1 }, /unknown/], [{ ...unpacked, sender: '0x1234' }, /address/],
    [{ ...unpacked, nonce: -1 }, /integer/], [{ ...unpacked, nonce: '1e3' }, /quantity/], [{ ...unpacked, callGasLimit: `0x${'f'.repeat(33)}` }, /maximum/],
    [{ ...unpacked, callData: '0xabc' }, /hex/], [{ ...unpacked, callData: `0x${'00'.repeat(USEROP_LIMITS.maxCallDataBytes + 1)}` }, /hex/],
    [{ ...unpacked, sender: undefined }, /missing/], [{ ...unpacked, factoryData: '0x00' }, /factoryData without factory/], [{ ...unpacked, paymasterData: '0x00' }, /without paymaster/],
    [{ ...unpacked, sender: '0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd' }, /checksum/],
  ];
  for (const [i, re] of bad) assert.throws(() => parseUserOperation(i), (e: Error) => re.test(e.message), JSON.stringify(i)?.slice(0, 60));
  assert.throws(() => parseUserOperation('x'.repeat(USEROP_LIMITS.maxJsonChars + 1)), /too large/);
  assert.equal(parseUserOperation(JSON.stringify(unpacked)).nonce, 5n);
});
