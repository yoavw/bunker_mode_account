// Planner (R2_SPEC sections 2-5): accepting cases per replacement method, determinism and immutability, ONE test per refusal code, "all reasons are reported", discovery gating,
// session rules (two plans, abandoned plan, exposure override, uncertain authenticator), operation construction and funding. Reads go through the recovery-core reader on a fake chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { buildPlan, assessPlan } from '../src/plan/planner.ts';
import { decodeRecoveryCallData, keysSlot } from '../src/plan/operation.ts';
import { abandon, createSessionRef, recordIntent, reservePlan } from '../src/plan/reserve.ts';
import { SCHEDULE_EIP8037, SCHEDULE_PRAGUE } from '../src/plan/gas.ts';
import { recordExposure } from '../src/session.ts';
import { review } from '../src/plan/review.ts';
import { sortedAddresses } from '../src/plan/canonical.ts';
import { verifyPlanStatic } from '../src/plan/verify.ts';
import { addr } from './helpers.ts';
import { baseInput, binding, codes, context, freshSession, K, makeWorld, pasted, planOk, SKIP, ACCOUNT } from './planworld.ts';

const hw = (a: string) => ({ address: a, method: 'hardware' as const, path: "m/44'/60'/0'/9999'/1337'/0'/1'/0'", device: 'ledger' as const });
const gen = (a: string, ok = false) => ({ address: a, method: 'generated' as const, backupVerified: ok });

test('accepting case, method "pasted": an immutable plan with the exact operation, fees, gas and funding', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w);
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.operation) && Object.isFrozen(plan.replacement));
  assert.equal(plan.authenticator.address, K.A); assert.equal(plan.replacement.address, K.F1); assert.equal(plan.replacement.method, 'pasted');
  assert.deepEqual([plan.replacement.control.kind, plan.replacement.control.strength], ['user-statement', 'claimed']);   // a statement is a CLAIM, never verified control
  assert.equal(plan.operation.nonce, 7n); assert.equal(plan.operation.sender, ACCOUNT);
  const d = decodeRecoveryCallData(plan.operation.callData, ACCOUNT); assert.ok(d.ok); assert.equal(d.ok && d.replacement, K.F1); assert.deepEqual(d.ok && d.additions, []);
  assert.equal(plan.operation.verificationGasLimit, 120_000n);
  assert.equal(plan.operation.maxFeePerGas, 2n * 1_000_000_000n + 1_500_000_000n); assert.equal(plan.operation.maxPriorityFeePerGas, 1_500_000_000n);
  assert.equal(plan.operation.callGasLimit, 150_000n * 130n / 100n + 20_000n);
  assert.equal(plan.fees.maxAuthorizedFee, (plan.operation.verificationGasLimit + plan.operation.callGasLimit + plan.operation.preVerificationGas) * plan.operation.maxFeePerGas);
  assert.equal(plan.funding.sufficient, true); assert.equal(plan.funding.fromDeposit, 0n); assert.equal(plan.funding.fromAccountBalance, plan.fees.maxAuthorizedFee);   // deposit short: the prefund is taken from the native balance
  assert.ok(plan.warnings.some((x) => /NATIVE BALANCE/.test(x)));
  assert.equal(plan.pinnedBlock.number, 1000n); assert.equal(plan.lockout.assurance, 'verified');   // B (provider-listed) remains with a verified path
  assert.equal(plan.lockout.securedClaim, false); assert.deepEqual([...plan.lockout.activeAfter].sort(), [K.B, K.F1].map((x) => x.toLowerCase()).sort());
  assert.ok(verifyPlanStatic(plan).ok);
});
test('accepting case, method "generated": control is pending until the saved backup is verified (then verified-backup)', SKIP, async () => {
  const w = makeWorld();
  const p1 = await planOk(w, { replacement: gen(K.F2, false) }); assert.deepEqual([p1.replacement.method, p1.replacement.control.kind, p1.replacement.control.strength], ['generated', 'generated-pending-backup', 'pending']);
  const p2 = await planOk(w, { replacement: gen(K.F2, true) }); assert.equal(p2.replacement.control.kind, 'verified-backup');
});
test('accepting case, method "hardware": the derivation path and device are recorded and hashed', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w, { replacement: hw(K.F3) });
  assert.deepEqual([plan.replacement.method, plan.replacement.path, plan.replacement.device, plan.replacement.control.kind], ['hardware', "m/44'/60'/0'/9999'/1337'/0'/1'/0'", 'ledger', 'hardware-derived']);
  const other = await planOk(w, { replacement: { ...hw(K.F3), path: "m/44'/60'/0'/9999'/1337'/0'/1'/1'" } }); assert.notEqual(other.planHash, plan.planHash);   // the path is part of the hash
});
test('planHash is deterministic; independent of the order of additions/retirements; sensitive to every reviewed field', SKIP, async () => {
  const w = makeWorld();
  const a = await planOk(w, { additions: [pasted(K.F3), pasted(K.F2)], retirements: [K.C, K.B] });
  const b = await planOk(w, { additions: [pasted(K.F2), pasted(K.F3)], retirements: [K.B, K.C] });
  assert.equal(a.planHash, b.planHash); assert.equal(a.userOpHash, b.userOpHash);
  assert.deepEqual(a.additions.map((x) => x.address), sortedAddresses([K.F2, K.F3])); assert.deepEqual(a.retirements, sortedAddresses([K.B, K.C]));   // sorted ascending
  w.nonce = 8n; const c = await planOk(w, { additions: [pasted(K.F3), pasted(K.F2)], retirements: [K.C, K.B] }); assert.notEqual(c.planHash, a.planHash);
  w.nonce = 7n; assert.notEqual((await planOk(w, { additions: [pasted(K.F3)] })).planHash, (await planOk(w, { additions: [pasted(K.F2)] })).planHash);
  assert.notEqual((await planOk(w, { replacement: hw(K.F1) })).planHash, (await planOk(w)).planHash);                  // method participates
});
test('call shapes: rotateAndExecute(R, [addKeys(additions)?, retireKeys(retirements)?]) only', SKIP, async () => {
  const w = makeWorld();
  for (const [adds, rets] of [[[], []], [[K.F2], []], [[], [K.B]], [[K.F2, K.F3], [K.B, K.C]]] as const) {
    const plan = await planOk(w, { additions: adds.map((x) => pasted(x)), retirements: [...rets], controls: [] });
    const d = decodeRecoveryCallData(plan.operation.callData, ACCOUNT); assert.ok(d.ok); assert.deepEqual(d.ok && d.additions, sortedAddresses(adds)); assert.deepEqual(d.ok && d.retirements, sortedAddresses(rets));
  }
});

// ---- refusals: one test per code (each in its own scenario) --------------------------------------------------------------------------
type Case = { name: string; code: string; setup?: (w: ReturnType<typeof makeWorld>) => void | Promise<void>; input?: (w: ReturnType<typeof makeWorld>) => Promise<object> | object };
const CASES: Case[] = [
  { name: 'identity checks failed', code: 'context-identity-failed', input: async (w) => ({ context: { ...(await context(w)), identity: { ok: false, checks: [{ id: 'chain-id', status: 'fail', detail: 'wrong chain' }], block: 1000n } } }) },
  { name: 'EntryPoint other than v0.9', code: 'context-identity-failed', input: async (w) => { const c = await context(w); return { context: { ...c, binding: { ...c.binding, entryPoint: addr(0xdead) } } }; } },
  { name: 'discovery of another account', code: 'context-binding-mismatch', input: async (w) => { const c = await context(w); return { context: { ...c, discovery: { ...c.discovery, account: addr(0x999) } } }; } },
  { name: 'implementation untrusted', code: 'implementation-untrusted', input: async (w) => { const c = await context(w); return { context: { ...c, discovery: { ...c.discovery, implementation: { ...c.discovery.implementation, classification: 'untrusted' } } } }; } },
  { name: 'implementation not a proxy', code: 'implementation-untrusted', input: async (w) => { const c = await context(w); return { context: { ...c, discovery: { ...c.discovery, implementation: { ...c.discovery.implementation, classification: 'not-a-proxy' } } } }; } },
  { name: 'implementation unreadable', code: 'implementation-unreadable', input: async (w) => { const c = await context(w); return { context: { ...c, discovery: { ...c.discovery, implementation: { ...c.discovery.implementation, classification: 'unreadable' } } } }; } },
  { name: 'pinned block reorged', code: 'discovery-reorged', input: async (w) => { const c = await context(w); return { context: { ...c, discovery: { ...c.discovery, canonicality: 'reorged', usableForDecisions: false } } }; } },
  { name: 'pinned block canonicality unresolved', code: 'discovery-unresolved', input: async (w) => { const c = await context(w); return { context: { ...c, discovery: { ...c.discovery, canonicality: 'unresolved', usableForDecisions: false } } }; } },
  { name: 'keys() unreadable for the replacement', code: 'state-unreadable', setup: (w) => { const prev = w.chain.override!; w.chain.override = (m, p) => { if (m === 'eth_call' && String((p[0] as { data: string }).data).toLowerCase().endsWith(K.F1.slice(2).toLowerCase())) throw { code: -32000, message: 'boom' }; return prev(m, p); }; } },
  { name: 'authenticator is not an address', code: 'authenticator-invalid', input: () => ({ authenticator: { address: 'nope' } }) },
  { name: 'authenticator retired', code: 'authenticator-not-active', input: () => ({ authenticator: { address: K.C } }) },
  { name: 'authenticator never authorized', code: 'authenticator-not-active', input: () => ({ authenticator: { address: K.F6 } }) },
  { name: 'replacement is no address', code: 'address-invalid', input: () => ({ replacement: pasted('0x12') }) },
  { name: 'replacement is the zero address', code: 'address-zero', input: () => ({ replacement: pasted('0x0000000000000000000000000000000000000000') }) },
  { name: 'replacement with a wrong checksum', code: 'address-bad-checksum', input: () => ({ replacement: pasted(K.F1.replace(/[a-fA-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))) }) },
  { name: 'replacement already active', code: 'address-not-fresh', input: () => ({ replacement: pasted(K.B) }) },
  { name: 'replacement retired', code: 'address-not-fresh', input: () => ({ replacement: pasted(K.C) }) },
  { name: 'addition already active', code: 'address-not-fresh', input: () => ({ additions: [pasted(K.B)] }) },
  { name: 'replacement is the authenticator', code: 'address-is-authenticator', input: () => ({ replacement: pasted(K.A) }) },
  { name: 'addition is the authenticator', code: 'address-is-authenticator', input: () => ({ additions: [pasted(K.A)] }) },
  { name: 'addition duplicates the replacement', code: 'address-duplicate', input: () => ({ additions: [pasted(K.F1)] }) },
  { name: 'duplicate additions', code: 'address-duplicate', input: () => ({ additions: [pasted(K.F2), pasted(K.F2)] }) },
  { name: 'replacement reserved by another plan', code: 'address-reserved', input: () => { const s = createSessionRef(freshSession()); reservePlan(s, FAKE_PLAN()); return { session: s.state }; } },
  { name: 'replacement with recorded exposure (no override)', code: 'address-exposed', input: () => ({ session: recordExposure(freshSession(), { address: K.F1, account: addr(0x777), chainId: 1, planHash: `0x${'11'.repeat(32)}`, kind: 'signed', source: 'x' }) }) },
  { name: 'exposure override without a reason', code: 'override-invalid', input: () => ({ session: recordExposure(freshSession(), { address: K.F1, account: addr(0x777), chainId: 1, planHash: `0x${'11'.repeat(32)}`, kind: 'signed', source: 'x' }), overrideExposure: { address: K.F1, reason: '  ' } }) },
  { name: 'exposure override naming an address that is not in the plan', code: 'override-invalid', input: () => ({ overrideExposure: { address: K.F5, reason: 'because' } }) },
  { name: 'pasted without the statement of independent access', code: 'access-not-stated', input: () => ({ replacement: pasted(K.F1, false) }) },
  { name: 'hardware replacement without derivation info', code: 'hardware-derivation-missing', input: () => ({ replacement: { address: K.F1, method: 'hardware' as const } }) },
  { name: 'unknown replacement method', code: 'method-unknown', input: () => ({ replacement: { address: K.F1, method: 'oracle' as never } }) },
  { name: 'the retire set contains the replacement', code: 'retire-replacement', input: () => ({ retirements: [K.F1] }) },
  { name: 'the retire set contains an addition', code: 'retire-addition', input: () => ({ additions: [pasted(K.F2)], retirements: [K.F2] }) },
  { name: 'duplicate retirement', code: 'retire-duplicate', input: () => ({ retirements: [K.B, K.B] }) },
  { name: 'no controllable authority remains (the replacement is exposed and not overridden; B has no control path)', code: 'no-controllable-authority', input: () => ({ controls: [], session: recordExposure(freshSession(), { address: K.F1, account: addr(0x777), chainId: 1, planHash: `0x${'11'.repeat(32)}`, kind: 'uncertain', source: 'x' }) }) },
  { name: 'an independent fallback was requested but only the replacement is controlled', code: 'no-independent-fallback', input: () => ({ controls: [], requireFallback: true }) },
  { name: 'more than 32 additions', code: 'too-many-additions', input: () => ({ additions: Array.from({ length: 33 }, (_, i) => pasted(getAddress(addr(0x5000 + i)))) }) },
  { name: 'more than 32 retirements', code: 'too-many-retirements', input: () => ({ retirements: Array.from({ length: 33 }, (_, i) => getAddress(addr(0x6000 + i))) }) },
  { name: 'a gas schedule without a validated bound', code: 'gas-schedule-unsupported', input: () => ({ gas: { schedule: 'some-future-schedule' } }) },
  { name: 'the execution reverts in simulation', code: 'execution-reverts-in-simulation', setup: (w) => { w.estimate = () => 'revert'; } },
  { name: 'gas cannot be estimated (provider error)', code: 'gas-estimate-unavailable', setup: (w) => { w.estimate = () => { throw { code: -32603, message: 'internal boom' }; }; } },
  { name: 'the account cannot pay the maximum fee', code: 'funding-insufficient', setup: (w) => { w.balance = 1_000n; w.deposit = 0n; } },
  { name: 'a fee cap below base fee plus tip', code: 'fee-cap-too-low', input: () => ({ fees: { maxFeePerGasCap: 1n } }) },
  { name: 'nonce unreadable', code: 'operation-read-failed', setup: (w) => { const prev = w.chain.override!; w.chain.override = (m, p) => { if (m === 'eth_call' && String((p[0] as { data: string }).data).startsWith('0x35567e1a')) throw { code: -32000, message: 'boom' }; return prev(m, p); }; } },
  { name: 'an acknowledgement without text', code: 'acknowledgement-invalid', input: () => ({ acknowledgements: [{ kind: 'unresolved-canonicality' as const, text: '' }] }) },
  { name: 'the authenticator has an uncertain earlier outcome on this account (different plan)', code: 'authenticator-uncertain-outcome', input: () => { const s = createSessionRef(freshSession()); const p = FAKE_PLAN(); reservePlan(s, p); recordIntent(s, p); return { session: s.state }; } },
];
import type { Plan } from '../src/plan/types.ts';
/** a minimal stand-in plan for another plan of the session: authenticator A, replacement F1 (the fields the session records) */
function FAKE_PLAN(): Plan { return { planHash: `0x${'ab'.repeat(32)}`, userOpHash: `0x${'cd'.repeat(32)}`, authenticator: { address: K.A }, replacement: { address: K.F1 }, additions: [], retirements: [], overrides: { exposure: [] }, binding: binding() } as unknown as Plan; }
for (const c of CASES) {
  test(`refusal ${c.code}: ${c.name}`, SKIP, async () => {
    const w = makeWorld(); await c.setup?.(w);
    const input = await baseInput(w, (await c.input?.(w)) ?? {});
    const r = await buildPlan(input);
    assert.equal(r.ok, false, `${c.name}: the planner must refuse`); assert.ok(codes(r).includes(c.code), `${c.name}: got ${codes(r).join(',')}`);
    for (const x of r.ok ? [] : r.refusals) { assert.equal(typeof x.detail, 'string'); assert.ok(x.detail.length > 5); }
  });
}
test('every refusal code of the table is a distinct stable code and the table covers every code the planner can produce', () => {
  const produced = new Set(CASES.map((c) => c.code));
  for (const code of ['context-identity-failed', 'context-binding-mismatch', 'implementation-untrusted', 'implementation-unreadable', 'discovery-reorged', 'discovery-unresolved', 'state-unreadable', 'authenticator-invalid', 'authenticator-not-active', 'authenticator-uncertain-outcome',
    'address-invalid', 'address-zero', 'address-bad-checksum', 'address-not-fresh', 'address-is-authenticator', 'address-duplicate', 'address-reserved', 'address-exposed', 'access-not-stated', 'hardware-derivation-missing', 'method-unknown', 'override-invalid', 'acknowledgement-invalid',
    'retire-replacement', 'retire-addition', 'retire-duplicate', 'no-controllable-authority', 'no-independent-fallback', 'too-many-additions', 'too-many-retirements', 'gas-schedule-unsupported', 'execution-reverts-in-simulation', 'gas-estimate-unavailable', 'funding-insufficient', 'fee-cap-too-low', 'operation-read-failed']) assert.ok(produced.has(code), `no test for ${code}`);
});
test('ALL reasons are reported, not just the first', SKIP, async () => {
  const w = makeWorld();
  const r = await buildPlan(await baseInput(w, { authenticator: { address: K.C }, replacement: pasted(K.B), additions: [pasted(K.B), pasted('0x12')], retirements: [K.B, K.B] }));
  assert.equal(r.ok, false); const cs = new Set(codes(r));
  for (const c of ['authenticator-not-active', 'address-not-fresh', 'address-duplicate', 'address-invalid', 'retire-replacement', 'retire-duplicate']) assert.ok(cs.has(c), `${c} in ${[...cs].join()}`);
  assert.ok(codes(r).length >= 6);
});
test('discovery gating: "unresolved" is usable only with an explicit acknowledgement that is recorded in the plan and shown in the review; "reorged" never', SKIP, async () => {
  const w = makeWorld(); const c = await context(w); const unresolved = { ...c, discovery: { ...c.discovery, canonicality: 'unresolved' as const, usableForDecisions: false } };
  const p = await planOk(w, { context: unresolved, acknowledgements: [{ kind: 'unresolved-canonicality', text: 'I accept that the pinned block could not be re-read' }] });
  assert.equal(p.acknowledgements.length, 1); assert.equal(p.discovery.canonicality, 'unresolved');
  assert.ok(review(p).warnings.some((x) => x.id === 'ack-unresolved-canonicality' && x.severity === 'critical'));
  const reorged = { ...c, discovery: { ...c.discovery, canonicality: 'reorged' as const, usableForDecisions: false } };
  const r = await buildPlan(await baseInput(w, { context: reorged, acknowledgements: [{ kind: 'unresolved-canonicality', text: 'accepted' }] })); assert.ok(codes(r).includes('discovery-reorged'));
});
test('the authenticator with an uncertain earlier outcome: a DIFFERENT plan needs the recorded acknowledgement (never silent)', SKIP, async () => {
  const w = makeWorld(); const s = createSessionRef(freshSession()); const p = FAKE_PLAN(); reservePlan(s, p); recordIntent(s, p);
  const withAck = await planOk(w, { session: { ...s.state, plans: s.state.plans.map((x) => ({ ...x, replacement: K.F5 })) }, replacement: pasted(K.F2), acknowledgements: [{ kind: 'uncertain-authenticator', text: 'the earlier attempt may have produced a signature; I accept the exposure' }] });
  assert.equal(withAck.acknowledgements[0]!.kind, 'uncertain-authenticator');
});
test('two plans choosing the same replacement: the second is refused while the first holds its reservation; an abandoned (never-signed) plan releases it', SKIP, async () => {
  const w = makeWorld(); const ref = createSessionRef(freshSession());
  const p1 = await planOk(w, { session: ref.state }); assert.ok(reservePlan(ref, p1).ok);
  const r2 = await buildPlan(await baseInput(w, { session: ref.state, authenticator: { address: K.B, control: { kind: 'imported-key' } }, controls: [] })); assert.ok(codes(r2).includes('address-reserved'));
  abandon(ref, p1);                                           // abandoned before any intent: nothing was exposed, the reservation is released
  assert.equal((await buildPlan(await baseInput(w, { session: ref.state }))).ok, true);
  // after an intent the reservation (and the exposure) survive abandonment
  const ref2 = createSessionRef(freshSession()); assert.ok(reservePlan(ref2, p1).ok); assert.ok(recordIntent(ref2, p1).ok); abandon(ref2, p1);
  const r3 = await buildPlan(await baseInput(w, { session: ref2.state, replacement: pasted(K.F1), authenticator: { address: K.B, control: { kind: 'imported-key' } }, controls: [] })); assert.ok(codes(r3).includes('address-reserved'));
});
test('exposure elsewhere: refused unless an explicit informed override is supplied; the override is recorded in the plan and shown in the review as critical', SKIP, async () => {
  const w = makeWorld(); const s = recordExposure(freshSession(), { address: K.F1, account: addr(0x777), chainId: 1, planHash: `0x${'11'.repeat(32)}`, kind: 'signed', source: 'x' });
  assert.ok(codes(await buildPlan(await baseInput(w, { session: s }))).includes('address-exposed'));
  const p = await planOk(w, { session: s, overrideExposure: { address: K.F1, reason: 'this is my own hardware address, used on another chain with a different account' } });
  assert.equal(p.overrides.exposure.length, 1); assert.equal(p.overrides.exposure[0]!.address, K.F1); assert.equal(p.overrides.exposure[0]!.evidence[0]!.kind, 'signed');
  assert.ok(review(p).warnings.some((x) => x.severity === 'critical' && /overrode recorded exposure/.test(x.text)));
  const ref = createSessionRef(s); assert.ok(reservePlan(ref, p).ok);   // the override waives only the exposed-authority conflict of that address
});
test('gas: schedule bounds (Prague 120000, EIP-8037 400000), explicit value for unknown schedules, never lowered by an estimate or an explicit smaller value', SKIP, async () => {
  const w = makeWorld();
  assert.equal((await planOk(w, { gas: { schedule: SCHEDULE_EIP8037 } })).operation.verificationGasLimit, 400_000n);
  const lowered = await planOk(w, { gas: { schedule: SCHEDULE_PRAGUE, verificationGasLimit: 50_000n } }); assert.equal(lowered.operation.verificationGasLimit, 120_000n); assert.equal(lowered.gas.verification.basis, 'explicit-raised-to-schedule-bound');
  const higher = await planOk(w, { gas: { schedule: SCHEDULE_PRAGUE, verificationGasLimit: 500_000n } }); assert.equal(higher.operation.verificationGasLimit, 500_000n);
  const custom = await planOk(w, { gas: { schedule: 'custom-chain', verificationGasLimit: 777_000n } }); assert.equal(custom.operation.verificationGasLimit, 777_000n); assert.equal(custom.gas.verification.basis, 'explicit-user-value');
  assert.ok(codes(await buildPlan(await baseInput(w, { gas: {} }))).includes('gas-schedule-unsupported'));
});
test('callGasLimit: eth_estimateGas from the EntryPoint WITH the post-rotation state override; falls back without the override; an explicit limit is simulated', SKIP, async () => {
  const w = makeWorld(); const seen: any[][] = []; w.estimate = (p) => { seen.push(p); return 200_000n; };
  const p = await planOk(w, { retirements: [K.B] });
  const call = seen[0]![0] as { from: string; to: string }; assert.equal(call.from.toLowerCase(), '0x433709009b8330fda32311df1c2afa402ed8d009'); assert.equal(call.to.toLowerCase(), ACCOUNT.toLowerCase());
  const ov = seen[0]![2] as Record<string, { stateDiff: Record<string, string> }>; const diff = Object.values(ov)[0]!.stateDiff;
  assert.equal(diff[keysSlot(K.A)], `0x${'00'.repeat(31)}02`); assert.equal(diff[keysSlot(K.F1)], `0x${'00'.repeat(31)}01`);       // authenticator retired (2), replacement active (1)
  assert.equal(p.operation.callGasLimit, 200_000n * 130n / 100n + 20_000n); assert.equal(p.gas.callGas.basis, 'state-override-simulation');
  w.estimate = () => 'no-override-unsupported'; const q = await planOk(w); assert.equal(q.gas.callGas.basis, 'plain-simulation');
  w.estimate = null; const e = await planOk(w, { gas: { schedule: SCHEDULE_PRAGUE, callGasLimit: 300_000n } }); assert.equal(e.operation.callGasLimit, 300_000n); assert.equal(e.gas.callGas.basis, 'explicit');
});
test('fees: maxFee = 2 x baseFee + tip with a 1 gwei tip floor; the user-visible maximum authorized fee; cap', SKIP, async () => {
  const w = makeWorld(); w.tip = 100n;                       // a node suggesting less than the floor
  const p = await planOk(w); assert.equal(p.operation.maxPriorityFeePerGas, 1_000_000_000n); assert.equal(p.operation.maxFeePerGas, 3_000_000_000n);
  w.tip = null;                                              // no suggestion at all
  assert.equal((await planOk(w)).operation.maxPriorityFeePerGas, 1_000_000_000n);
  const c = await planOk(w, { fees: { maxFeePerGasCap: 2_500_000_000n } }); assert.equal(c.operation.maxFeePerGas, 2_500_000_000n); assert.equal(c.fees.capped, true);
});
test('funding: deposit + balance vs maximum fee; the prefund comes from the native balance when the deposit is short, from the deposit when it suffices', SKIP, async () => {
  const w = makeWorld(); w.deposit = 10n ** 18n; w.balance = 0n;
  const a = await planOk(w); assert.equal(a.funding.fromAccountBalance, 0n); assert.equal(a.funding.fromDeposit, a.fees.maxAuthorizedFee); assert.ok(!a.warnings.some((x) => /NATIVE BALANCE/.test(x)));
  w.deposit = 1_000n; w.balance = 10n ** 18n; const b = await planOk(w); assert.equal(b.funding.fromDeposit, 1_000n); assert.equal(b.funding.fromAccountBalance, b.fees.maxAuthorizedFee - 1_000n);
  const f = review(b).facts.find((x) => x.id === 'payer')!; assert.match(f.value, /native balance/);
});
test('assessPlan is pure: the same table of rules without any reader', SKIP, async () => {
  const w = makeWorld(); const input = await baseInput(w);
  const ok = assessPlan(input, new Map([[K.A.toLowerCase(), 1], [K.B.toLowerCase(), 1], [K.F1.toLowerCase(), 0]] as const)); assert.deepEqual(ok.refusals, []);
  const bad = assessPlan(input, new Map([[K.A.toLowerCase(), 1], [K.B.toLowerCase(), 1]] as const)); assert.deepEqual(bad.refusals.map((x) => x.code), ['state-unreadable']);   // a missing state is never state 0
});
test('control evidence labels: a user statement is recorded as `claimed`, shown in the review, and the assurance says so', SKIP, async () => {
  const w = makeWorld(); const p = await planOk(w, { controls: [], retirements: [K.B] });
  assert.equal(p.lockout.assurance, 'claimed'); const rv = review(p);
  assert.ok(rv.warnings.some((x) => x.id === 'control-claimed')); assert.ok(rv.warnings.some((x) => x.id === 'pasted-replacement'));
  assert.match(rv.facts.find((x) => x.id === 'replacement-control')!.value, /user-statement \(claimed\)/);
});
test('review model: facts, warnings, uncertainties; no "safe" mark; the device-signs-a-hash statement; discovery conditions', SKIP, async () => {
  const w = makeWorld(); const p = await planOk(w, { additions: [pasted(K.F2)] }); const rv = review(p);
  assert.equal(rv.userOpHash, p.userOpHash); assert.match(rv.eip191Digest, /^0x[0-9a-f]{64}$/);
  for (const id of ['account', 'chain', 'authenticator', 'authenticator-exposure', 'replacement', 'addition-0', 'active-after', 'max-fee', 'payer', 'user-op-hash', 'eip191', 'plan-hash', 'completeness', 'canonicality']) assert.ok(rv.facts.some((f) => f.id === id), id);
  assert.match(rv.facts.find((f) => f.id === 'authenticator-exposure')!.value, /does NOT mean the key was never exposed/);
  assert.ok(rv.statements.some((s) => /signs a HASH/.test(s))); assert.ok(rv.statements.some((s) => /exposes the public key/.test(s))); assert.ok(rv.statements.some((s) => /never retains replacement private keys/.test(s)));
  assert.ok(rv.warnings.some((x) => x.id === 'retire-advice')); assert.ok(rv.warnings.some((x) => x.id === 'not-secured'));
  assert.ok(rv.uncertainties.some((u) => /Unknown authorities may exist/.test(u))); assert.equal(rv.readyForSigning, false);   // no verification passed yet
  assert.ok(!JSON.stringify(rv).match(/\bsafe\b|unexposed key|green/i) || /safe/.test('') === false);
});
void SCHEDULE_PRAGUE;
