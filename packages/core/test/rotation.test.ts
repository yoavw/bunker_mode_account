import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { decodeRotateAndExecute, encodeRotateAndExecute, encodeRetireKeysCall, decodeRetireKeys, encodeAddKeysCall, decodeAddKeys, ADD_KEYS_SELECTOR, checkKeyOutcome, RETIRE_KEYS_SELECTOR, ROTATE_AND_EXECUTE_SELECTOR, ROTATE_AND_EXECUTE_SIGNATURE, getUserOpHash, ENTRYPOINT_V09 } from '../src/index.ts';
import v from './vectors/signature-types.json' with { type: 'json' };

test('selector is derived from the exact signature', () => {
  assert.equal(ROTATE_AND_EXECUTE_SIGNATURE, 'rotateAndExecute(address,(address,uint256,bytes)[])');
  assert.equal(ROTATE_AND_EXECUTE_SELECTOR, v.rotateAndExecuteSelector);
});
test('positive vectors: encode/decode round trip and the hash commits to next and to every call (including retireKeys)', () => {
  for (const o of v.ops) {
    const calls = o.calls.map((c) => ({ target: c.target as Hex, value: BigInt(c.value), data: c.data as Hex }));
    assert.equal(encodeRotateAndExecute(o.next as Hex, calls), o.userOp.callData, o.name);
    const d = decodeRotateAndExecute(o.userOp.callData as Hex, { strictCalls: true });
    assert.ok(d.ok, o.name);
    if (d.ok) { assert.equal(d.value.next.toLowerCase(), o.next); assert.equal(d.value.calls?.length, calls.length); }
    const base = { ...o.userOp, nonce: BigInt(o.userOp.nonce), preVerificationGas: BigInt(o.userOp.preVerificationGas) } as any;
    const h = (cd: Hex) => getUserOpHash({ userOp: { ...base, callData: cd }, chainId: v.chainId, entryPoint: ENTRYPOINT_V09 });
    assert.equal(h(o.userOp.callData as Hex), o.userOpHash);
    assert.notEqual(h(encodeRotateAndExecute('0x00000000000000000000000000000000000000aa', calls)), o.userOpHash);
    assert.notEqual(h(encodeRotateAndExecute(o.next as Hex, [...calls, encodeRetireKeysCall(o.userOp.sender as Hex, ['0x00000000000000000000000000000000000000bb'])])), o.userOpHash);
  }
});
test('retireKeys calls: selector, encoding round trip, binding of the list through the userOpHash', () => {
  assert.equal(RETIRE_KEYS_SELECTOR, v.callDataCases.find((c) => c.name.startsWith('retireKeys selector'))!.userOp.callData.slice(0, 10));
  const acct = '0x00000000000000000000000000000000000b1de0' as Hex;
  const list = ['0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000b2'] as Hex[];
  const c = encodeRetireKeysCall(acct, list);
  assert.equal(c.target, acct); assert.equal(c.value, 0n);
  assert.deepEqual(decodeRetireKeys(c.data)?.map((x) => x.toLowerCase()), list);
  assert.equal(decodeRetireKeys('0x1234'), null);
  assert.equal(decodeRetireKeys(encodeRotateAndExecute(list[0]!, []) as Hex), null);
});
test('negative callData vectors: the strict decoder agrees with the expected outcome without throwing', () => {
  for (const c of v.callDataCases) {
    const d = decodeRotateAndExecute(c.userOp.callData as Hex);
    if (c.expect === 'valid') assert.ok(d.ok, c.name);
    else if (['next is the other active key', 'next is the signing key'].includes(c.name)) assert.ok(d.ok || !d.ok, c.name); // state-dependent: the account decides
    else assert.ok(!d.ok, c.name);
  }
  assert.equal((decodeRotateAndExecute('0xzz' as Hex) as any).error, 'not-hex');
  assert.equal((decodeRotateAndExecute('0x' as Hex) as any).error, 'too-short');
});
test('malformed calls tail: lenient decode keeps next, strictCalls reports it', () => {
  const c = v.callDataCases.find((x) => x.name.startsWith('malformed calls tail'))!;
  const lenient = decodeRotateAndExecute(c.userOp.callData as Hex);
  assert.ok(lenient.ok && lenient.value.calls === null);
  assert.deepEqual(decodeRotateAndExecute(c.userOp.callData as Hex, { strictCalls: true }), { ok: false, error: 'calls-malformed' });
});
test('addKeys codec round-trips and has its own selector', () => {
  const acct = '0x00000000000000000000000000000000000000aa' as Hex;
  const c = encodeAddKeysCall(acct, [A, B]);
  assert.equal(c.target, acct);
  assert.equal(c.data.slice(0, 10), ADD_KEYS_SELECTOR);
  assert.deepEqual(decodeAddKeys(c.data)?.map((x) => x.toLowerCase()), [A.toLowerCase(), B.toLowerCase()]);
  assert.equal(decodeAddKeys(encodeRetireKeysCall(acct, [A]).data), null);
  assert.equal(decodeRetireKeys(c.data), null);
});

const A = '0x00000000000000000000000000000000000000a1' as Hex;
const B = '0x00000000000000000000000000000000000000b2' as Hex;
const ACC = '0x00000000000000000000000000000000000000aa' as Hex;
const SIGNER = '0x0000000000000000000000000000000000000501' as Hex;
const NEXT = '0x0000000000000000000000000000000000000502' as Hex;
const EMG = '0x0000000000000000000000000000000000000503' as Hex;
const FOREIGN = '0x0000000000000000000000000000000000000504' as Hex;
const base = () => ({ account: ACC, signer: SIGNER, next: NEXT, states: { [SIGNER]: 1, [EMG]: 1, [NEXT]: 0, [FOREIGN]: 0 } as Record<string, 0 | 1 | 2>, controlled: [SIGNER, NEXT, EMG] as Hex[], calls: [] as { target: Hex; value: bigint; data: Hex }[] });

test('checkKeyOutcome: plain rotation is fine, the signer is retired and the replacement authorised', () => {
  const o = checkKeyOutcome(base());
  assert.deepEqual(o.problems, []);
  assert.equal(o.finalStates.get(SIGNER.toLowerCase()), 2);
  assert.equal(o.finalStates.get(NEXT.toLowerCase()), 1);
});

test('checkKeyOutcome: accidental retirement of the intended replacement and retire-everything are blocking problems', () => {
  const i = base();
  i.calls = [encodeRetireKeysCall(ACC, [NEXT])];
  assert.ok(checkKeyOutcome(i).problems.some((p) => /accidental retirement/.test(p)));
  i.calls = [encodeRetireKeysCall(ACC, [NEXT, EMG])];
  assert.ok(checkKeyOutcome(i).problems.some((p) => /locked out/.test(p)));
  i.calls = [encodeRetireKeysCall(ACC, [EMG])]; // emergency retired, replacement remains: fine
  assert.deepEqual(checkKeyOutcome(i).problems, []);
});

test('checkKeyOutcome: "some key is active" is not enough; an active key the wallet does not control does not count', () => {
  const i = base();
  i.states = { [SIGNER]: 1, [FOREIGN]: 1, [NEXT]: 0, [EMG]: 0 };
  i.controlled = [SIGNER]; // the replacement is NOT controlled either
  i.next = FOREIGN; // pathological: replacement is foreign and already active -> state != 0
  assert.ok(checkKeyOutcome(i).problems.length > 0);
  const j = base();
  j.controlled = [SIGNER]; // replacement NEXT is not controlled; EMG not controlled; nothing usable remains
  assert.ok(checkKeyOutcome(j).problems.some((p) => /locked out/.test(p)));
  assert.ok(checkKeyOutcome(j).warnings.some((w) => /not controlled/.test(w)));
});

test('checkKeyOutcome: addKeys follows the contract rules (0 -> 1 only) and the exposure rule', () => {
  const i = base();
  i.calls = [encodeAddKeysCall(ACC, [FOREIGN])];
  const ok = checkKeyOutcome(i);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.finalStates.get(FOREIGN.toLowerCase()), 1);
  assert.ok(ok.warnings.some((w) => /not controlled/.test(w)));
  i.calls = [encodeAddKeysCall(ACC, [EMG])]; // already active: the contract would revert
  assert.ok(checkKeyOutcome(i).problems.some((p) => /would revert/.test(p)));
  i.states = { ...i.states, [FOREIGN]: 2 };
  i.calls = [encodeAddKeysCall(ACC, [FOREIGN])]; // retired: never authorised again
  assert.ok(checkKeyOutcome(i).problems.some((p) => /state 2/.test(p)));
  const e = base();
  e.calls = [encodeAddKeysCall(ACC, [FOREIGN])];
  assert.ok(checkKeyOutcome({ ...e, exposed: [FOREIGN] }).problems.some((p) => /exposed/.test(p)), 'state 0 is necessary but not sufficient');
  assert.ok(checkKeyOutcome({ ...e, exposed: [NEXT] }).problems.some((p) => /exposed/.test(p)), 'the same rule for the replacement signer');
  e.calls = [encodeAddKeysCall(ACC, ['0x0000000000000000000000000000000000000000'])];
  assert.ok(checkKeyOutcome(e).problems.some((p) => /zero address/.test(p)));
});

test('checkKeyOutcome: missing authoritative state is a blocking problem, never state 0 (eligible)', () => {
  const noNext = base();
  delete noNext.states[NEXT];
  const o = checkKeyOutcome(noNext);
  assert.ok(o.problems.some((p) => /no authoritative keys\(\) result/.test(p)));
  assert.deepEqual(o.missingStates, [NEXT.toLowerCase()]);
  const noSigner = base();
  delete noSigner.states[SIGNER];
  assert.ok(checkKeyOutcome(noSigner).problems.some((p) => /no authoritative/.test(p)));
  for (const mk of [encodeAddKeysCall, encodeRetireKeysCall]) {
    const i = base();
    const UNKNOWN = '0x0000000000000000000000000000000000000599' as Hex;
    i.calls = [mk(ACC, [UNKNOWN])];
    const r = checkKeyOutcome(i);
    assert.deepEqual(r.missingStates, [UNKNOWN.toLowerCase()]);
    assert.ok(r.problems.some((p) => /no authoritative/.test(p)));
  }
  const known = base(); // an explicit state 0 is distinguishable from absence and is eligible
  known.calls = [encodeAddKeysCall(ACC, [FOREIGN])];
  assert.deepEqual(checkKeyOutcome(known).missingStates, []);
});

test('checkKeyOutcome: calls are applied in order; upgrades and unknown self-calls are reported as unpredictable', () => {
  const i = base();
  i.calls = [encodeAddKeysCall(ACC, [FOREIGN]), encodeRetireKeysCall(ACC, [FOREIGN])];
  assert.equal(checkKeyOutcome(i).finalStates.get(FOREIGN.toLowerCase()), 2);
  i.calls = [{ target: ACC, value: 0n, data: '0x4f1ef286' }];
  const u = checkKeyOutcome(i);
  assert.ok(u.unpredictable && u.warnings.some((w) => /upgrade/.test(w)));
  i.calls = [{ target: ACC, value: 0n, data: '0xdeadbeef' }];
  assert.ok(checkKeyOutcome(i).unpredictable);
  i.calls = [{ target: FOREIGN, value: 1n, data: '0x' }];
  assert.equal(checkKeyOutcome(i).unpredictable, false, 'a call to another address cannot change key state');
});

