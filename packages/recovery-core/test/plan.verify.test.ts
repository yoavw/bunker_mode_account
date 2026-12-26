// Independent verification (R2_SPEC section 6): static re-decode/recompute checks and the FRESH chain read before signing. Every mismatch aborts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addKeysCall, encodeRotateAndExecute, retireKeysCall } from '../src/abi.ts';
import { review } from '../src/plan/review.ts';
import { computePlanHash } from '../src/plan/canonical.ts';
import { operationUserOpHash } from '../src/plan/operation.ts';
import { bodyOfPlan, verifyPlan, verifyPlanStatic } from '../src/plan/verify.ts';
import type { Plan } from '../src/plan/types.ts';
import { addr } from './helpers.ts';
import { ACCOUNT, K, makeWorld, planOk, SKIP } from './planworld.ts';
import { toHex } from 'viem';

const codesOf = (v: { failures: { code: string }[] }) => v.failures.map((f) => f.code);
const mutate = (p: Plan, over: Omit<Partial<Plan>, 'operation'> & { operation?: Partial<Plan['operation']> }): Plan => ({ ...p, ...over, operation: { ...p.operation, ...(over.operation ?? {}) } } as Plan);
const pasted = (a: string) => ({ address: a, method: 'pasted' as const, statedIndependentAccess: true });

test('a freshly built plan verifies statically and against a fresh chain read; the recomputed hash is the one to sign; review is then ready', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w, { additions: [pasted(K.F2)], retirements: [K.B] });
  const s = verifyPlanStatic(plan); assert.equal(s.ok, true, JSON.stringify(s.failures)); assert.equal(s.userOpHash, plan.userOpHash);
  const v = await verifyPlan(plan, w.reader, { requireFresh: true }); assert.equal(v.ok, true, JSON.stringify(v.failures)); assert.equal(v.freshBlock!.number, 1000n);
  for (const id of ['authenticator-active', 'nonce', 'implementation', 'funding', 'pinned-block', 'chain-id']) assert.ok(v.checks.some((c) => c.id === id && c.ok), id);
  assert.equal(review(plan, v).readyForSigning, true);
  assert.equal((await verifyPlan(plan, undefined, { requireFresh: true })).failures[0]!.code, 'reader-required');   // a signature request needs the fresh read
});
test('re-decode mismatches ABORT: a different replacement in the callData than the reviewed one', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w);
  const swapped = mutate(plan, { operation: { callData: encodeRotateAndExecute(K.F5, []) } });
  const v = verifyPlanStatic(swapped); assert.equal(v.ok, false); assert.ok(codesOf(v).includes('replacement-mismatch')); assert.ok(codesOf(v).includes('hash-mismatch')); assert.ok(codesOf(v).includes('plan-hash-mismatch'));
  // even when the attacker also fixes the userOpHash and the plan hash, the callData still names another replacement than the reviewed plan.replacement
  const op = swapped.operation; const hash = operationUserOpHash(op, swapped.binding); const consistent = { ...swapped, userOpHash: hash } as Plan; const fixed = { ...consistent, planHash: computePlanHash(bodyOfPlan(consistent)) } as Plan;
  assert.deepEqual(codesOf(verifyPlanStatic(fixed)), ['replacement-mismatch']);
});
test('re-decode mismatches ABORT: extra calls, other targets, value, reordering, additions/retirements that differ from the reviewed lists', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w, { additions: [pasted(K.F2)], retirements: [K.B] });
  const cases: [string, string, string][] = [
    ['a transfer call', encodeRotateAndExecute(plan.replacement.address, [{ target: addr(0x99) as never, value: 1n, data: '0x' }]), 'operation-shape'],
    ['an extra retirement', encodeRotateAndExecute(plan.replacement.address, [addKeysCall(ACCOUNT, [K.F2]), retireKeysCall(ACCOUNT, [K.B, K.C])]), 'retirements-mismatch'],
    ['an extra addition', encodeRotateAndExecute(plan.replacement.address, [addKeysCall(ACCOUNT, [K.F2, K.F3]), retireKeysCall(ACCOUNT, [K.B])]), 'additions-mismatch'],
    ['reordered calls', encodeRotateAndExecute(plan.replacement.address, [retireKeysCall(ACCOUNT, [K.B]), addKeysCall(ACCOUNT, [K.F2])]), 'operation-shape'],
    ['value on a call', encodeRotateAndExecute(plan.replacement.address, [{ ...addKeysCall(ACCOUNT, [K.F2]), value: 1n }, retireKeysCall(ACCOUNT, [K.B])]), 'operation-shape'],
  ];
  for (const [name, callData, code] of cases) { const v = verifyPlanStatic(mutate(plan, { operation: { callData: callData as `0x${string}` } })); assert.equal(v.ok, false, name); assert.ok(codesOf(v).includes(code), `${name}: ${codesOf(v)}`); }
});
test('field-by-field: altered nonce/fees/gas/hash/lists/invariants abort', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w, { additions: [pasted(K.F2)], retirements: [K.B] });
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { operation: { nonce: 8n } }))).includes('hash-mismatch'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { userOpHash: `0x${'33'.repeat(32)}` }))).includes('hash-mismatch'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { operation: { sender: addr(0x55) as never } }))).includes('sender-mismatch'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { fees: { ...plan.fees, maxAuthorizedFee: 1n } }))).includes('fee-arithmetic-mismatch'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { operation: { verificationGasLimit: 1n } }))).includes('verification-gas-below-bound'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { additions: [] }))).includes('additions-mismatch'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { retirements: [] }))).includes('retirements-mismatch'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { planHash: `0x${'44'.repeat(32)}` }))).includes('plan-hash-mismatch'));
  assert.ok(codesOf(verifyPlanStatic(mutate(plan, { binding: { ...plan.binding, entryPoint: addr(0x77) as never } }))).includes('binding-invalid'));
  // an invariant the contract/lock-out rules forbid: the replacement is also in the retire list (even with a consistent hash)
  const bad = { ...plan, retirements: [plan.replacement.address] } as Plan; assert.ok(codesOf(verifyPlanStatic(bad)).includes('invariant-violated'));
});
test('the fresh read: authenticator no longer active, nonce moved, replacement used, implementation changed, funding gone, other chain, reorged pinned block, block behind', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w, { additions: [pasted(K.F2)] });
  w.chain.keys.set(K.A.toLowerCase(), 2); assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('authenticator-not-active')); w.chain.keys.set(K.A.toLowerCase(), 1);
  w.nonce = 8n; assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('stale-nonce')); w.nonce = 7n;
  w.chain.keys.set(K.F1.toLowerCase(), 1); assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('replacement-no-longer-fresh')); w.chain.keys.set(K.F1.toLowerCase(), 0);
  w.chain.keys.set(K.F2.toLowerCase(), 2); assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('replacement-no-longer-fresh')); w.chain.keys.set(K.F2.toLowerCase(), 0);
  const code = w.chain.code.get(ACCOUNT.toLowerCase())!; w.chain.code.set(ACCOUNT.toLowerCase(), '0x6000'); assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('implementation-untrusted')); w.chain.code.set(ACCOUNT.toLowerCase(), code);
  w.balance = 0n; assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('funding-insufficient')); w.balance = 10n ** 18n;
  w.chain.chainId = 1n; assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('chain-mismatch')); w.chain.chainId = 1337n;
  const prev = w.chain.override!; w.chain.override = (m, p) => (m === 'eth_getBlockByNumber' && p[0] === '0x3e8' ? { number: '0x3e8', hash: `0x${'ee'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' } : prev(m, p));
  assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('pinned-block-changed')); w.chain.override = prev;
  const ok = await verifyPlan(plan, w.reader); assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  w.chain.head = 900n; assert.ok(codesOf(await verifyPlan(plan, w.reader)).includes('fresh-block-behind')); w.chain.head = 1000n;
});
test('the fresh read happens at ONE fresh block and uses it for every check (even while the chain moves)', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); w.chain.head = 1005n; const blocks = new Set<string>(); const prev = w.chain.override!;
  w.chain.override = (m, p) => { if (m === 'eth_call' && !(p[0] as { from?: string }).from) blocks.add(p[1]); if (m === 'eth_getBalance') blocks.add(p[1]); return prev(m, p); };
  const v = await verifyPlan(plan, w.reader); assert.equal(v.ok, true, JSON.stringify(v.failures)); assert.deepEqual([...blocks], [toHex(1005n)]); assert.equal(v.freshBlock!.number, 1005n);
});
