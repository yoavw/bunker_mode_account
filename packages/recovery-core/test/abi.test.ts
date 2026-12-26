import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, keccak256, pad, toHex } from 'viem';
import * as A from '../src/abi.ts';
import { coreVector } from './helpers.ts';

const a1 = '0x1111111111111111111111111111111111111111', a2 = '0x2222222222222222222222222222222222222222';
test('selectors and topics', () => {
  assert.equal(A.SELECTORS.rotateAndExecute, '0x122f67f2');
  assert.equal(A.SELECTORS.keys, keccak256(toHex('keys(address)')).slice(0, 10));
  assert.equal(A.TOPICS.KeyAuthorized, keccak256(toHex('KeyAuthorized(address)')));
  assert.equal(A.TOPICS.Upgraded, '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b');
  assert.equal(A.TOPICS.AccountCreated, keccak256(toHex('AccountCreated(address,address)')));
});
test('rotateAndExecute / retireKeys / addKeys round trip; calls tail malformed -> null', () => {
  const calls = [{ target: a1 as `0x${string}`, value: 5n, data: '0xabcd' as const }, A.retireKeysCall(a2, [a1]), A.addKeysCall(a2, [a1, a2])];
  const cd = A.encodeRotateAndExecute(a2, calls);
  const d = A.decodeRotateAndExecute(cd, { strictCalls: true });
  assert.ok(d.ok); assert.equal(d.value.next, a2); assert.deepEqual(d.value.calls, calls);
  assert.deepEqual(A.decodeRetireKeys(calls[1]!.data), [a1]); assert.deepEqual(A.decodeAddKeys(calls[2]!.data), [a1, a2]);
  assert.equal(A.decodeRetireKeys(calls[2]!.data), null); assert.equal(A.decodeAddKeys('0x1234'), null); assert.equal(A.decodeAddKeys(undefined), null);
  const truncated = cd.slice(0, 4 + 2 * 68 + 8) as `0x${string}`;
  const t = A.decodeRotateAndExecute(truncated); assert.ok(t.ok && t.value.calls === null);
  assert.deepEqual(A.decodeRotateAndExecute(truncated, { strictCalls: true }), { ok: false, error: 'calls-malformed' });
  assert.throws(() => A.encodeRotateAndExecute('0x0000000000000000000000000000000000000000', []), /zero/);
});
test('structure rules mirror the account (callData cases of the shared vectors)', () => {
  const S = coreVector('signature-types.json');
  const map: Record<string, string> = { 'too-short': 'revert', 'wrong-selector': 'revert', 'dirty-address-word': 'revert', 'not-hex': 'revert' };
  for (const c of S.callDataCases) {
    const r = A.decodeRotateAndExecute(c.userOp.callData);
    if (c.expect === 'revert') assert.ok(!r.ok && map[r.error], c.name);
    else if (!r.ok) assert.equal(r.error, 'zero-next', c.name); // stateless next != 0 rule (account: SIG_VALIDATION_FAILED)
  }
});
test('keys / address / uint decoders are strict', () => {
  assert.equal(A.decodeKeyState(pad('0x01', { size: 32 })), 1); assert.equal(A.decodeKeyState(pad('0x02', { size: 32 })), 2); assert.equal(A.decodeKeyState(pad('0x00', { size: 32 })), 0);
  for (const bad of [pad('0x03', { size: 32 }), '0x01', '0x', undefined, `0x${'00'.repeat(33)}`, concat([`0x01`, `0x${'00'.repeat(31)}`])]) assert.equal(A.decodeKeyState(bad), null);
  assert.equal(A.decodeAddressWord(pad(a1, { size: 32 })), a1); assert.equal(A.decodeAddressWord(`0x01${'00'.repeat(31)}`), null);
  assert.equal(A.decodeUint256(pad('0x05', { size: 32 })), 5n); assert.equal(A.decodeUint256('0x05'), null);
});
test('event decoders', () => {
  const t = (a: string) => pad(a as `0x${string}`, { size: 32 });
  assert.deepEqual(A.decodeKeyEvent({ topics: [A.TOPICS.KeyAuthorized, t(a1)], data: '0x' }), { kind: 'authorized', key: a1 });
  assert.deepEqual(A.decodeKeyEvent({ topics: [A.TOPICS.KeyRetired, t(a2)], data: '0x' }), { kind: 'retired', key: a2 });
  assert.equal(A.decodeKeyEvent({ topics: [A.TOPICS.KeyRetired, t(a2)], data: '0x00' }), null); assert.equal(A.decodeKeyEvent({ topics: [A.TOPICS.HashSigned, t(a2)], data: '0x' }), null);
  assert.equal(A.decodeUpgradedEvent({ topics: [A.TOPICS.Upgraded, t(a1)], data: '0x' }), a1);
  assert.deepEqual(A.decodeAccountCreated({ topics: [A.TOPICS.AccountCreated, t(a1), t(a2)], data: '0x' }), { account: a1, implementation: a2 });
  assert.equal(A.decodeAccountCreated({ topics: [A.TOPICS.AccountCreated, t(a1)], data: '0x' }), null);
  assert.equal(A.addressTopic(a1), t(a1));
});
test('EntryPoint and factory encoders have the documented selectors', () => {
  assert.equal(A.encodeGetNonce(a1, 0n).slice(0, 10), A.SELECTORS.getNonce); assert.equal(A.encodeBalanceOf(a1).slice(0, 10), A.SELECTORS.balanceOf); assert.equal(A.encodeDepositTo(a1).slice(0, 10), A.SELECTORS.depositTo);
  assert.equal(A.encodeFactoryGetAddress([a1], pad('0x01', { size: 32 })).slice(0, 10), A.SELECTORS.factoryGetAddress); assert.equal(A.encodeCreateAccount([a1], pad('0x01', { size: 32 })).slice(0, 10), A.SELECTORS.createAccount);
  assert.equal(A.encodeAccountImplementation(), A.SELECTORS.accountImplementation); assert.equal(A.encodeKeys(a1).slice(0, 10), A.SELECTORS.keys);
  assert.equal(A.encodeHandleOps([], a1).slice(0, 10), keccak256(toHex('handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)')).slice(0, 10));
});
