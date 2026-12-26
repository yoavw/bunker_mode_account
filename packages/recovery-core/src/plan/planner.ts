// The planner (R2_SPEC sections 2-5): from a VERIFIED context (chain identity, discovery at one pinned block), the user's EXPLICIT authenticator, replacement choices, additions and
// retirements, builds an immutable `Plan` (with a deterministic `planHash`) or returns a structured list of refusals (ALL reasons, each with a stable code).
//   * key states are read HERE through the recovery-core reader at the pinned block: nothing about states, freshness or implementation trust is taken from the caller's input,
//   * the authenticating authority is ALWAYS the caller's explicit choice: the planner never selects one, never falls back to another, never prefers an "emergency" authority,
//   * the planner constructs only the call shapes of R2_SPEC section 1 and never signs or sends anything. An operation reaches a signer only through sign/flow.ts after verify.ts.
import type { Address } from 'viem';
import { ENTRYPOINT_V09 } from '../hash.ts';
import { strictAddress, sameAddress } from '../hex.ts';
import type { ChainReader, RpcClient } from '../rpc.ts';
import { exposureReport } from '../session.ts';
import type { ChainBinding, SessionState } from '../session.ts';
import type { ChainIdentityReport } from '../chainIdentity.ts';
import { crossOutcome } from '../discovery.ts';
import type { DiscoveryResult } from '../discovery.ts';
import { bundlerEstimate } from './bundler.ts';
import { computePlanHash, sortedAddresses } from './canonical.ts';
import type { PlanBody, UnsignedOperation } from './canonical.ts';
import { checkAgainstSession, checkAuthenticatorOutcome, checkChoice, readKeyStatesFresh, validAck } from './eligibility.ts';
import { computeFees, fundingReport, GasPolicyError, maxAuthorizedFee, preVerificationGasBound, verificationGasLimit } from './gas.ts';
import type { FeePolicy, VerificationGas } from './gas.ts';
import { evaluateLockout } from './lockout.ts';
import { buildCallData, estimateCallGas, GasEstimateError, operationUserOpHash, readFunding, readNonce } from './operation.ts';
import { CONTROL_STRENGTH } from './types.ts';
import type { Acknowledgement, AuthorityFact, ControlEvidence, ControlKind, DiscoveryFacts, ExposureOverride, KeyState, Plan, PlanResult, PlannedAuthority, RecordedOverride, Refusal, ReplacementChoice } from './types.ts';

const lc = (a: string): string => a.toLowerCase();
export const MAX_LIST = 32;   // the session artifact limit for address lists

export interface VerifiedContext {
  binding: ChainBinding;
  /** result of `verifyChainIdentity` for this binding (must be ok) */
  identity: ChainIdentityReport;
  /** result of `discoverAuthorities` for this account; its pinned block is the block of every state read of the plan */
  discovery: DiscoveryResult;
}
export interface PlannerInput {
  reader: ChainReader; context: VerifiedContext; session: SessionState;
  /** the user's explicit choice (never selected by the application) */
  authenticator: { address: string; control?: ControlEvidence };
  replacement: ReplacementChoice;
  additions?: readonly ReplacementChoice[];
  retirements?: readonly string[];
  /** control evidence the user/application established for OTHER (existing) authorities that will remain active */
  controls?: readonly { address: string; kind: ControlKind; detail?: string }[];
  requireFallback?: boolean;
  overrideExposure?: ExposureOverride | readonly ExposureOverride[];
  acknowledgements?: readonly Acknowledgement[];
  gas?: { schedule?: string; verificationGasLimit?: bigint; callGasLimit?: bigint; preVerificationGas?: bigint; /** optional raise-only estimate: dummy signature only */ bundler?: RpcClient };
  fees?: FeePolicy;
}

type Parsed = { authenticator?: Address; authenticatorControl?: ControlEvidence; replacement?: PlannedAuthority; additions: PlannedAuthority[]; retirements: Address[]; controls: Map<string, ControlEvidence>; overrides: ExposureOverride[]; acks: Acknowledgement[]; refusals: Refusal[] };
function parseInput(i: PlannerInput): Parsed {
  const refusals: Refusal[] = [];
  const p: Parsed = { additions: [], retirements: [], controls: new Map(), overrides: [], acks: [], refusals };
  try { p.authenticator = strictAddress(i.authenticator?.address, 'authenticator'); } catch (e) { refusals.push({ code: 'authenticator-invalid', role: 'authenticator', detail: e instanceof Error ? e.message : 'invalid authenticator address' }); }
  if (i.authenticator?.control) p.authenticatorControl = i.authenticator.control;
  const r = checkChoice('replacement', i.replacement); refusals.push(...r.refusals); if (r.planned) p.replacement = r.planned;
  const adds = i.additions ?? [];
  if (adds.length > MAX_LIST) refusals.push({ code: 'too-many-additions', role: 'plan', detail: `at most ${MAX_LIST} additions per plan` });
  for (const c of adds.slice(0, MAX_LIST)) { const a = checkChoice('addition', c); refusals.push(...a.refusals); if (a.planned) p.additions.push(a.planned); }
  const rets = i.retirements ?? [];
  if (rets.length > MAX_LIST) refusals.push({ code: 'too-many-retirements', role: 'plan', detail: `at most ${MAX_LIST} retirements per plan` });
  for (const t of rets.slice(0, MAX_LIST)) { try { p.retirements.push(strictAddress(t, 'retirement')); } catch (e) { refusals.push({ code: /checksum/.test(String((e as Error).message)) ? 'address-bad-checksum' : 'address-invalid', role: 'retirement', detail: e instanceof Error ? e.message : 'invalid address' }); } }
  for (const c of i.controls ?? []) { try { p.controls.set(lc(strictAddress(c.address, 'control address')), { kind: c.kind, ...(c.detail ? { detail: c.detail } : {}) }); } catch { refusals.push({ code: 'address-invalid', role: 'plan', detail: 'a control-evidence address is invalid' }); } }
  p.overrides = i.overrideExposure === undefined ? [] : Array.isArray(i.overrideExposure) ? [...(i.overrideExposure as readonly ExposureOverride[])] : [i.overrideExposure as ExposureOverride];
  p.acks = [...(i.acknowledgements ?? [])];
  for (const a of p.acks) if (!validAck(a)) refusals.push({ code: 'acknowledgement-invalid', role: 'plan', detail: 'an acknowledgement needs a known kind and a non-empty text of at most 512 characters' });
  return p;
}

/** the discovery facts a plan records (shared with the resume analysis, R4b) */
export function discoveryFacts(d: DiscoveryResult): DiscoveryFacts {
  return { canonicality: d.canonicality, usableForDecisions: d.usableForDecisions, completeness: d.completeness, unknownAuthoritiesPossible: true, conditions: d.conditions.map((c) => c.text), incompleteReasons: [...d.incompleteReasons],
    upgradeEvidence: d.implementationChangeEvidence.upgradeEvidence, failedRanges: d.observedGaps.failedRanges.length, uncoveredRanges: d.observedGaps.uncoveredRanges.length, rpcDisagreements: d.observedGaps.rpcDisagreements.length, crossCheck: crossOutcome(d), statement: d.statement };
}
function contextRefusals(i: PlannerInput): { refusals: Refusal[]; warnings: string[]; facts: DiscoveryFacts; acknowledged: Acknowledgement[] } {
  const { binding, identity, discovery: d } = i.context; const refusals: Refusal[] = []; const warnings: string[] = []; const acknowledged: Acknowledgement[] = [];
  if (!identity.ok) refusals.push({ code: 'context-identity-failed', role: 'context', detail: `the chain identity checks did not pass: ${identity.checks.filter((c) => c.status === 'fail' || c.status === 'error').map((c) => `${c.id}: ${c.detail}`).join('; ').slice(0, 400)}` });
  if (!sameAddress(binding.entryPoint, ENTRYPOINT_V09)) refusals.push({ code: 'context-identity-failed', role: 'context', detail: `only EntryPoint v0.9 (${ENTRYPOINT_V09}) is supported` });
  if (!sameAddress(d.account, binding.account)) refusals.push({ code: 'context-binding-mismatch', role: 'context', detail: 'the discovery result belongs to another account than the binding' });
  if (!sameAddress(i.session.account, binding.account) || i.session.chainId !== binding.chainId) refusals.push({ code: 'context-binding-mismatch', role: 'context', detail: 'the session belongs to another account or chain than the binding' });
  const cls = d.implementation.classification;
  if (cls === 'unreadable') refusals.push({ code: 'implementation-unreadable', role: 'context', detail: `the account implementation could not be read: ${d.implementation.reasons.join('; ').slice(0, 300)}` });
  else if (cls !== 'trusted-current') refusals.push({ code: 'implementation-untrusted', role: 'context', detail: `the current implementation is classified "${cls}": key states cannot be interpreted with the Bunker rules and nothing is planned against it` });
  if (d.canonicality === 'reorged') refusals.push({ code: 'discovery-reorged', role: 'context', detail: 'the pinned block was reorganized away: this discovery is unusable' });
  else if (d.canonicality === 'unresolved') {
    const cc = crossOutcome(d);
    if (cc === 'disagreement') refusals.push({ code: 'discovery-cross-check-disagreement', role: 'context', detail: 'the second endpoint ANSWERED DIFFERENTLY from the primary: conflicting chain observations are never silently overridden and cannot be acknowledged away. Re-run discovery, or use another endpoint pair' });
    else if (cc === 'unavailable') {
      const ack = i.acknowledgements?.find((a) => a.kind === 'primary-alone' && validAck(a));
      if (ack) { acknowledged.push(ack); warnings.push('the configured second endpoint was UNAVAILABLE: the independent cross-check was NOT completed and the user chose to continue with the primary endpoint alone'); }
      else refusals.push({ code: 'discovery-unresolved', role: 'context', detail: 'the configured second endpoint could not complete its cross-check (unavailable, NOT a disagreement): retry, or explicitly continue with the primary endpoint alone (acknowledgement "primary-alone"); the independent cross-check will then not have been completed' });
    } else {
      const ack = i.acknowledgements?.find((a) => a.kind === 'unresolved-canonicality' && validAck(a));
      if (ack) { acknowledged.push(ack); warnings.push('the canonicality of the pinned block is UNRESOLVED (the re-check failed); the user accepted this condition'); }
      else refusals.push({ code: 'discovery-unresolved', role: 'context', detail: 'the pinned block could not be re-read after discovery (canonicality unresolved): re-run discovery, or accept the stated condition with an explicit acknowledgement' });
    }
  }
  const facts = discoveryFacts(d);
  if (d.completeness === 'incomplete') warnings.push('discovery is INCOMPLETE: undiscovered authorities cannot be excluded; retiring known authorities does not secure the account');
  return { refusals, warnings, facts, acknowledged };
}

export interface Assessment { refusals: Refusal[]; warnings: string[]; plannedReplacement?: PlannedAuthority; additions: PlannedAuthority[]; retirements: Address[]; authenticator?: Address; lockout?: ReturnType<typeof evaluateLockout>; facts: AuthorityFact[]; discovery: DiscoveryFacts; overrides: RecordedOverride[]; acknowledgements: Acknowledgement[] }
/**
 * Every rule that needs no operation: context gating, choice validation, session rules (reservations, exposure, uncertain outcomes), lock-out. `states` = keys() at the pinned block for every involved address
 * and every other enumerated authority (the builder reads them; tests may supply them). Reports ALL refusals.
 */
export function assessPlan(i: PlannerInput, states: ReadonlyMap<string, KeyState | null>): Assessment {
  const ctx = contextRefusals(i); const p = parseInput(i);
  const refusals: Refusal[] = [...ctx.refusals, ...p.refusals]; const warnings = [...ctx.warnings]; const overrides: RecordedOverride[] = [];
  const A = p.authenticator, R = p.replacement;
  const involvedOverrides = new Set<string>();
  for (const [role, pa] of [['replacement', R] as const, ...p.additions.map((x) => ['addition', x] as const)]) {
    if (!pa) continue;
    const s = checkAgainstSession(role, pa.address, i.session, p.overrides); refusals.push(...s.refusals); if (s.overridden) { overrides.push(s.overridden); involvedOverrides.add(lc(pa.address)); }
  }
  for (const o of p.overrides) { if (typeof o?.address !== 'string' || !(R && sameAddress(o.address, R.address)) && !p.additions.some((a) => sameAddress(a.address, o.address))) refusals.push({ code: 'override-invalid', role: 'plan', detail: 'an exposure override must name the replacement or an addition' }); }
  let authAck: Acknowledgement | undefined;
  if (A) { const ao = checkAuthenticatorOutcome(i.session, A, p.acks); refusals.push(...ao.refusals); warnings.push(...ao.warnings); authAck = ao.acknowledged; }
  const acknowledgements = [...ctx.acknowledged, ...(authAck ? [authAck] : [])];
  // exposure of ANY involved address (global by signing address); overridden ones do not count against lock-out usability
  const exposed = new Set<string>();
  for (const a of [A, R?.address, ...p.additions.map((x) => x.address), ...i.context.discovery.authorities.map((x) => x.address), ...p.controls.keys()].filter((x): x is Address => !!x)) {
    const r = exposureReport(i.session, a as Address); if (r.level !== null && !involvedOverrides.has(lc(a))) exposed.add(lc(a));
  }
  const controls = new Map(p.controls);
  if (R) controls.set(lc(R.address), { kind: R.control.kind, ...(R.control.detail ? { detail: R.control.detail } : {}) });
  for (const a of p.additions) controls.set(lc(a.address), { kind: a.control.kind });
  // the authenticator retires in the same operation: its control evidence never counts as "remaining"
  if (A) controls.delete(lc(A));
  const statesNorm = new Map<string, KeyState | null>([...states].map(([k, v]) => [lc(k), v]));
  let lock: ReturnType<typeof evaluateLockout> | undefined;
  if (A && R) {
    lock = evaluateLockout({ authenticator: A, replacement: R.address, additions: p.additions.map((x) => x.address), retirements: p.retirements, states: statesNorm, controls, exposed, ...(i.requireFallback ? { requireFallback: true } : {}) });
    for (const r of lock.refusals) if (!refusals.some((x) => x.code === r.code && x.role === r.role && lc(x.address ?? '') === lc(r.address ?? ''))) refusals.push(r);
    warnings.push(...lock.warnings);
  }
  // facts for the review
  const enumerated = new Set(i.context.discovery.authorities.map((x) => lc(x.address)));
  const facts: AuthorityFact[] = []; const seen = new Set<string>();
  const addFact = (address: Address, role: AuthorityFact['role'], control?: AuthorityFact['control']) => {
    if (seen.has(lc(address))) return; seen.add(lc(address));
    const r = exposureReport(i.session, address);
    facts.push({ address, role, state: statesNorm.get(lc(address)) ?? null, ...(control ? { control } : {}), exposure: { level: r.level, elsewhere: r.hasExposureElsewhere, statement: r.statement }, enumerated: enumerated.has(lc(address)) });
  };
  if (A) addFact(A, 'authenticator'); if (R) addFact(R.address, 'replacement', R.control);
  for (const a of p.additions) addFact(a.address, 'addition', a.control);
  for (const r of p.retirements) addFact(r, 'retirement');
  for (const a of i.context.discovery.authorities) { const c = controls.get(lc(a.address)); addFact(a.address, 'remaining', c ? { ...c, strength: CONTROL_STRENGTH[c.kind] } : undefined); }
  return { refusals, warnings, ...(R ? { plannedReplacement: R } : {}), additions: p.additions, retirements: p.retirements, ...(A ? { authenticator: A } : {}), ...(lock ? { lockout: lock } : {}), facts, discovery: ctx.facts, overrides, acknowledgements };
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v); }
  return o;
}

/** Builds the plan or reports every refusal. Reads (all through the reader): keys() at the pinned block, chain id, EntryPoint nonce, fees, funding, gas simulations. Submits and signs nothing. */
export async function buildPlan(i: PlannerInput): Promise<PlanResult> {
  const { reader, context } = i; const d = context.discovery;
  let block = d.pinnedBlock.number; let blockHash = d.pinnedBlock.hash;   // R4b: replaced by a FRESH snapshot below: the discovery's block may be far behind (a user-interaction stage lies between)
  // fresh identity of the reader: it must be the chain of the binding
  const early: Refusal[] = [];
  try { if ((await reader.chainId()) !== BigInt(context.binding.chainId)) early.push({ code: 'context-identity-failed', role: 'context', detail: 'the reader is connected to a different chain than the binding' }); }
  catch (e) { early.push({ code: 'operation-read-failed', role: 'context', detail: `eth_chainId failed: ${e instanceof Error ? e.message.slice(0, 120) : 'error'}` }); }
  // states: the enumerated authorities of the discovery plus every involved address, ALL read now at the pinned block
  const pre = parseInput(i);
  const involved: Address[] = [...(pre.authenticator ? [pre.authenticator] : []), ...(pre.replacement ? [pre.replacement.address] : []), ...pre.additions.map((a) => a.address), ...pre.retirements, ...pre.controls.keys() as Iterable<Address>];
  const states = new Map<string, KeyState | null>(d.authorities.map((a) => [lc(a.address), a.state]));
  try { const f = await readKeyStatesFresh(reader, context.binding.account, [...involved, ...d.authorities.map((a) => a.address)]); for (const [k, v] of f.states) states.set(k, v); block = f.snapshot.number; blockHash = f.snapshot.hash; }
  catch (e) { early.push({ code: 'operation-read-failed', role: 'context', detail: `keys() could not be read at a fresh block: ${e instanceof Error ? e.message.slice(0, 400) : 'error'}` }); }
  const a = assessPlan(i, states);
  const refusals = [...early, ...a.refusals];
  if (refusals.length > 0 || !a.authenticator || !a.plannedReplacement || !a.lockout) return { ok: false, refusals };

  // ---- the operation ---------------------------------------------------------------------------------------------------------------
  const b = context.binding; const account = b.account; const warnings = [...a.warnings];
  const additions = [...a.additions].sort((x, y) => (lc(x.address) < lc(y.address) ? -1 : 1)); const additionAddrs = sortedAddresses(additions.map((x) => x.address)); const retirements = sortedAddresses(a.retirements);
  const opRefusals: Refusal[] = [];
  let nonce = 0n, baseFee = 0n, tip: bigint | undefined, funding: { deposit: bigint; balance: bigint } = { deposit: 0n, balance: 0n };
  try {
    nonce = await readNonce(reader, b.entryPoint, account, 'latest');
    baseFee = (await reader.getBlock('latest')).baseFeePerGas ?? 0n;
    try { tip = await reader.maxPriorityFeePerGas(); } catch { tip = undefined; }
    funding = await readFunding(reader, b.entryPoint, account, 'latest');
  } catch (e) { return { ok: false, refusals: [{ code: 'operation-read-failed', role: 'operation', detail: `reading the nonce, fees or funding failed: ${e instanceof Error ? e.message.slice(0, 160) : 'error'}` }] }; }
  let fees: ReturnType<typeof computeFees>;
  try { fees = computeFees(baseFee, tip, i.fees); } catch (e) { return { ok: false, refusals: [{ code: 'fee-cap-too-low', role: 'operation', detail: (e as Error).message }] }; }
  const callData = buildCallData(account, a.plannedReplacement.address, additionAddrs, retirements);
  let verification: VerificationGas;
  try { verification = verificationGasLimit({ ...(i.gas?.schedule !== undefined ? { schedule: i.gas.schedule } : {}), ...(i.gas?.verificationGasLimit !== undefined ? { explicit: i.gas.verificationGasLimit } : {}) }); }
  catch (e) { if (e instanceof GasPolicyError) return { ok: false, refusals: [{ code: 'gas-schedule-unsupported', role: 'operation', detail: e.message }] }; throw e; }
  let cg;
  try { cg = await estimateCallGas(reader, { entryPoint: b.entryPoint, account, callData, authenticator: a.authenticator, replacement: a.plannedReplacement.address, ...(i.gas?.callGasLimit !== undefined ? { explicit: i.gas.callGasLimit } : {}) }); }
  catch (e) { if (e instanceof GasEstimateError) return { ok: false, refusals: [{ code: e.code, role: 'operation', detail: e.message }] }; throw e; }
  if (cg.execution.status === 'reverts') return { ok: false, refusals: [{ code: 'execution-reverts-in-simulation', role: 'operation', detail: `the execution reverts in simulation (${cg.execution.reason ?? 'revert'}) at the explicit gas limit` }] };
  if (cg.execution.status === 'unknown') warnings.push(`the execution could not be simulated (${cg.execution.reason ?? 'unavailable'}); the explicit callGasLimit is used as given`);
  let op: UnsignedOperation = { sender: account, nonce, callData, callGasLimit: cg.callGasLimit, verificationGasLimit: verification.limit, preVerificationGas: 0n, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
  let pvgBasis = 'bound from the handleOps calldata (21 000 + calldata gas with a worst-case signature + 30 000 overhead)';
  op = { ...op, preVerificationGas: i.gas?.preVerificationGas !== undefined && i.gas.preVerificationGas > preVerificationGasBound(op) ? i.gas.preVerificationGas : preVerificationGasBound(op) };
  if (i.gas?.preVerificationGas !== undefined && i.gas.preVerificationGas > preVerificationGasBound({ ...op, preVerificationGas: 0n })) pvgBasis = 'explicit user value (at least the calldata bound)';
  if (i.gas?.bundler) {
    try {
      const e = await bundlerEstimate(i.gas.bundler, op, b);   // dummy signature from an ephemeral key only; raise-only
      op = { ...op, callGasLimit: e.callGasLimit !== undefined && e.callGasLimit > op.callGasLimit ? e.callGasLimit : op.callGasLimit,
        verificationGasLimit: e.verificationGasLimit !== undefined && e.verificationGasLimit > op.verificationGasLimit ? e.verificationGasLimit : op.verificationGasLimit,
        preVerificationGas: e.preVerificationGas !== undefined && e.preVerificationGas > op.preVerificationGas ? e.preVerificationGas : op.preVerificationGas };
      if (e.verificationGasLimit !== undefined && e.verificationGasLimit > verification.limit) verification = { ...verification, limit: op.verificationGasLimit, basis: 'schedule-bound-raised-by-estimate' };
      if (e.preVerificationGas !== undefined && e.preVerificationGas > preVerificationGasBound(op)) pvgBasis = 'raised by the bundler estimate (dummy signature)';
    } catch (e) { warnings.push(`the bundler estimate is unavailable (${e instanceof Error ? e.message.split('\n')[0]!.slice(0, 120) : 'error'}); the local conservative values are used`); }
  }
  const maxFee = maxAuthorizedFee(op); const fundingR = fundingReport(funding.deposit, funding.balance, maxFee);
  if (!fundingR.sufficient) opRefusals.push({ code: 'funding-insufficient', role: 'operation', detail: `the account has ${funding.deposit} wei deposited in the EntryPoint and ${funding.balance} wei native balance, but this operation can cost up to ${maxFee} wei: short by ${fundingR.shortfall} wei` });
  if (opRefusals.length) return { ok: false, refusals: opRefusals };
  if (fundingR.deposit < maxFee) warnings.push(`the EntryPoint deposit (${fundingR.deposit} wei) is below the maximum fee: ${fundingR.fromAccountBalance} wei of the prefund will be taken from the account's NATIVE BALANCE`);

  const userOpHash = operationUserOpHash(op, b);
  const replacements = [a.plannedReplacement, ...additions].map((x) => ({ address: x.address, method: x.method, ...(x.path !== undefined ? { path: x.path } : {}) }));
  const body: PlanBody = { binding: b, operation: op, userOpHash, replacements, authenticator: a.authenticator, additions: additionAddrs, retirements, pinnedBlock: block, pinnedBlockHash: blockHash };
  const planHash = computePlanHash(body);
  const authReport = exposureReport(i.session, a.authenticator);
  const plan: Plan = deepFreeze({
    format: 'bunker-recovery-plan/1', planHash, binding: { ...b }, pinnedBlock: { number: block, hash: blockHash },
    authenticator: { address: a.authenticator, exposure: { level: authReport.level, elsewhere: authReport.hasExposureElsewhere, statement: authReport.statement }, ...(i.authenticator.control ? { control: { ...i.authenticator.control, strength: CONTROL_STRENGTH[i.authenticator.control.kind] } } : {}) },
    replacement: a.plannedReplacement, additions: additions, retirements, operation: op, userOpHash,
    gas: { verification, callGas: { basis: cg.basis, raw: cg.raw, note: cg.note }, preVerificationGasBasis: pvgBasis },
    fees: { baseFee: fees.baseFee, maxFeePerGas: op.maxFeePerGas, maxPriorityFeePerGas: op.maxPriorityFeePerGas, maxAuthorizedFee: maxFee, capped: fees.capped },
    funding: fundingR, execution: { status: cg.execution.status, basis: cg.execution.basis, ...(cg.execution.reason ? { reason: cg.execution.reason } : {}) },
    lockout: a.lockout.summary, facts: a.facts, discovery: a.discovery, overrides: { exposure: a.overrides }, acknowledgements: a.acknowledgements, warnings,
  } satisfies Plan);
  return { ok: true, plan, warnings };
}
