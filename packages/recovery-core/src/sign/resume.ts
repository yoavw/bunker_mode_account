// R4a: RESUMING an UNSIGNED operation artifact (`bunker-recovery-operation/1` without a signature) in a FRESH session, after the application was closed and reopened: no original browser session, checkpoint or
// storage is needed. This module signs nothing itself (it contains no signing primitive); it
//   1. parses the artifact strictly and imports it into the session CONSERVATIVELY (the package was exported, so a signature may exist elsewhere: the authenticator is recorded as possibly exposed);
//   2. verifies independently: the binding against the verified context, the recomputed userOpHash and plan hash, the call shape and the plan block, and - against the CURRENT chain - chain id, genesis, EntryPoint
//      runtime, authenticator state, replacement/addition freshness, nonce, implementation and funding (plan/verify.ts, the same code the planner and the submission use), replacement eligibility against the
//      session (reservations, exposure evidence) and the exposure evidence of the authenticator;
//   3. rebuilds a `Plan` (honestly: facts the artifact does not carry are marked unknown/claimed) so that the ONE signing path `signPlan` and all its gates apply unchanged;
//   4. requires EXPLICIT authorization before any signer is invoked: the exact `authorizationStatement` of the reviewed operation (a stale or generic text is refused) AND, for a replacement/addition with recorded
//      exposure, the exact risk binding of the CURRENT evidence. A refusal here never reaches a signer (no preflight, no request).
// The signed result is then submitted through the ordinary path (`prepareSubmission`), possibly in yet another session.
import type { Address, Hex } from 'viem';
import { inspectOperationArtifact, importOperationArtifact, parseOperationArtifact } from '../artifact/operation.ts';
import type { OperationArtifact } from '../artifact/operation.ts';
import { sameAddress } from '../hex.ts';
import { maxAuthorizedFee } from '../plan/gas.ts';
import type { Plan, PlannedAuthority, ControlEvidence } from '../plan/types.ts';
import { CONTROL_STRENGTH } from '../plan/types.ts';
import { revalidateAuthorities } from '../plan/eligibility.ts';
import type { ControlKind } from '../plan/types.ts';
import { evaluateLockout } from '../plan/lockout.ts';
import { readKeyStatesFresh } from '../plan/eligibility.ts';
import { discoveryFacts } from '../plan/planner.ts';
import type { VerifiedContext } from '../plan/planner.ts';
import type { AuthorityFact, DiscoveryFacts, KeyState, LockoutSummary } from '../plan/types.ts';
import { retryIdentical } from '../plan/reserve.ts';
import type { SessionRef } from '../plan/reserve.ts';
import { risksOf, riskStatement } from '../plan/risk.ts';
import type { Risk, RiskConfirmation } from '../plan/risk.ts';
import { verifyPlan } from '../plan/verify.ts';
import type { VerifyFailure, VerifyOutcome } from '../plan/verify.ts';
import { exposureByAddress, exposureReport } from '../session.ts';
import type { ChainBinding, ExposureEvidence } from '../session.ts';
import type { ChainReader } from '../rpc.ts';
import { signPlan } from './flow.ts';
import type { SelectedAuthority, SignPlanOptions, SignPlanResult, SignerPort } from './flow.ts';

export type ResumeVerdict = 'reviewable' | 'needs-risk-confirmation' | 'stale' | 'invalid' | 'already-signed';
const STALE_CODES = new Set(['stale-nonce', 'authenticator-not-active', 'implementation-untrusted', 'replacement-no-longer-fresh', 'funding-insufficient', 'address-reserved']);
export interface ResumeReview {
  verdict: ResumeVerdict;
  binding: { matches: boolean; mismatches: string[] };
  /** the artifact's own consistency (offline) */
  contents: { shapeOk: boolean; hashMatches: boolean; planHashMatches: boolean; reasons: { code: string; detail: string }[]; userOpHash: Hex | null; planHash: Hex | null };
  /** the fresh chain checks (chain id, genesis, EntryPoint runtime, authenticator, nonce, implementation, funding, replacement freshness) */
  chain?: VerifyOutcome;
  /** what the operation does, as DECODED from its calldata (never from the artifact's own plan block alone) */
  operation?: { authenticator: Address; replacement: Address; additions: Address[]; retirements: Address[]; nonce: bigint; maxFee: bigint };
  authenticatorExposure: ExposureEvidence[];
  /** replacement/addition authorities with recorded exposure evidence: each needs a fresh confirmation of its exact binding before signing */
  risks: Risk[];
  failures: { code: string; detail: string }[];
  /** the exact text to pass back as authorization (only when the verdict is reviewable / needs-risk-confirmation) */
  authorizationStatement?: string;
  /** true: an earlier operation artifact in this session already carries a valid signature for this plan (nothing to sign) */
  note: string;
}
export interface ResumedOperation { readonly plan: Plan; readonly artifact: OperationArtifact; readonly review: ResumeReview }
const RESUMED = new WeakSet<object>();
export const isResumedOperation = (x: unknown): x is ResumedOperation => typeof x === 'object' && x !== null && RESUMED.has(x);
export type ResumeResult = { state: 'resumed'; resumed: ResumedOperation; review: ResumeReview } | { state: 'refused'; review: ResumeReview };

/** the exact statement the user must give back to authorize ONE signing action for this reviewed operation */
export function authorizationStatement(p: Pick<Plan, 'userOpHash' | 'planHash' | 'authenticator' | 'replacement' | 'additions' | 'retirements' | 'binding'>): string {
  const l = (xs: readonly { address: Address }[] | readonly Address[]): string => (xs as readonly (Address | { address: Address })[]).map((x) => (typeof x === 'string' ? x : x.address).toLowerCase()).join(',') || 'none';
  return `I reviewed operation ${p.userOpHash.toLowerCase()} (plan ${p.planHash.toLowerCase()}) for account ${p.binding.account.toLowerCase()} on chain ${p.binding.chainId} and authorize ONE signature by ${p.authenticator.address.toLowerCase()} that retires it, activates ${p.replacement.address.toLowerCase()}, adds ${l(p.additions)} and retires ${l(p.retirements)}`;
}

const unknownControl = (method: PlannedAuthority['method'], detail: string): PlannedAuthority['control'] => {
  const kind: ControlEvidence['kind'] = method === 'generated' ? 'generated-pending-backup' : 'user-statement';
  return { kind, detail, strength: CONTROL_STRENGTH[kind] };
};
/** a Plan rebuilt from a verified artifact: what the artifact does not carry (gas basis, discovery, lock-out analysis, controls) is marked unknown or claimed, never invented */
function planFromArtifact(a: OperationArtifact, dec: { replacement: Address; additions: Address[]; retirements: Address[] }, hashes: { userOpHash: Hex; planHash: Hex }, reportOf: (x: Address) => { level: 'possibly-exposed' | 'exposed' | null; elsewhere: boolean; statement: string }, analysed?: ResumeAnalysisResult): Plan {
  const { signature: _s, ...unsigned } = a.operation; void _s;
  const rec = (address: Address) => a.plan.replacements.find((r) => sameAddress(r.address, address));
  const planned = (address: Address): PlannedAuthority => { const r = rec(address); const m = r?.method ?? 'pasted'; return { address, method: m, ...(r?.path !== undefined ? { path: r.path } : {}), control: unknownControl(m, 'resumed from an artifact: control of this authority was not re-established in this session') }; };
  const mf = maxAuthorizedFee(unsigned);
  const note = 'resumed from an unsigned operation artifact: this information was not part of the artifact';
  return Object.freeze({
    format: 'bunker-recovery-plan/1' as const, planHash: hashes.planHash, binding: Object.freeze({ ...a.binding }), pinnedBlock: Object.freeze({ number: a.plan.pinnedBlock, hash: a.plan.pinnedBlockHash }),
    authenticator: Object.freeze({ address: a.plan.authenticator, exposure: reportOf(a.plan.authenticator) }),
    replacement: planned(dec.replacement), additions: Object.freeze(dec.additions.map(planned)), retirements: Object.freeze([...dec.retirements]), operation: Object.freeze({ ...unsigned }), userOpHash: hashes.userOpHash,
    gas: Object.freeze({ verification: { limit: unsigned.verificationGasLimit, basis: 'explicit-user-value' as const }, callGas: { basis: 'artifact', raw: null, note }, preVerificationGasBasis: 'artifact' }),
    fees: Object.freeze({ baseFee: 0n, maxFeePerGas: unsigned.maxFeePerGas, maxPriorityFeePerGas: unsigned.maxPriorityFeePerGas, maxAuthorizedFee: mf, capped: false }),
    funding: Object.freeze({ deposit: 0n, accountBalance: 0n, maxFee: mf, fromDeposit: 0n, fromAccountBalance: mf, sufficient: false, shortfall: mf }),
    execution: Object.freeze({ status: 'unknown' as const, basis: 'none' as const, reason: 'resumed from an artifact: the execution was not re-simulated here' }),
    lockout: analysed ? Object.freeze(analysed.lockout) : Object.freeze({ activeAfter: [], controllableAfter: [], assurance: 'claimed' as const, finalStates: [], securedClaim: false as const, note: 'resumed from an artifact: the lock-out analysis was NOT repeated; review the authorities that remain active before signing' }),
    facts: Object.freeze(analysed ? analysed.facts : []),
    discovery: analysed ? Object.freeze(analysed.discovery) : Object.freeze({ canonicality: 'unresolved' as const, usableForDecisions: false, completeness: 'incomplete' as const, unknownAuthoritiesPossible: true as const, conditions: [note], incompleteReasons: ['discovery was not re-run for a resumed artifact'], upgradeEvidence: false, failedRanges: 0, uncoveredRanges: 0, rpcDisagreements: 0, crossCheck: 'not-configured' as const, statement: 'Discovery was not re-run: authorities that remain active, and their controllability, are not established by this resume.' }),
    overrides: Object.freeze({ exposure: [] }), acknowledgements: Object.freeze([]), warnings: Object.freeze(analysed ? ['resumed from an unsigned artifact: the lock-out analysis below was computed NOW from the discovery of this session (the artifact does not carry one); the control of the replacement is the user\'s earlier statement, not re-established', ...analysed.warnings] : ['resumed from an unsigned artifact: the lock-out analysis and discovery of the original session are not part of the artifact']),
  }) as Plan;
}

/** R4b: with a verified discovery of THIS session the resume computes a real lock-out analysis (the same rules as the planner) instead of marking it unknown */
export interface ResumeAnalysisInput { context: VerifiedContext; /** control evidence for OTHER active authorities that remain active (the lock-out rule counts them) */ controls?: readonly { address: string; kind: ControlKind; detail?: string }[]; requireFallback?: boolean }
interface ResumeAnalysisResult { lockout: LockoutSummary; facts: AuthorityFact[]; discovery: DiscoveryFacts; warnings: string[]; refusals: { code: string; detail: string }[] }
export interface ResumeOptions { reader: ChainReader; context: ChainBinding; session: SessionRef; source?: string; analysis?: ResumeAnalysisInput }
const lcs = (x: string): string => x.toLowerCase();
/** the codes the chain verification (verifyPlan) or the risk confirmation already report: not repeated as lock-out failures */
const COVERED_ELSEWHERE = new Set(['authenticator-not-active', 'address-not-fresh', 'address-exposed']);
async function analyseResume(plan: Plan, o: ResumeOptions, a: ResumeAnalysisInput): Promise<ResumeAnalysisResult> {
  const d = a.context.discovery; const ep = plan.binding;
  const involved = [plan.authenticator.address, plan.replacement.address, ...plan.additions.map((x) => x.address), ...plan.retirements, ...(a.controls ?? []).map((c) => c.address as Address)];
  const states = new Map<string, KeyState | null>(d.authorities.map((x) => [lcs(x.address), x.state as KeyState | null]));
  try { for (const [k, v] of (await readKeyStatesFresh(o.reader, ep.account, [...involved, ...d.authorities.map((x) => x.address)])).states) states.set(k, v); } catch { /* unreadable states stay as the discovery had them; a missing one is reported by the rule (never read as 0) */ }
  const controls = new Map<string, ControlEvidence>();
  for (const c of a.controls ?? []) controls.set(lcs(c.address), { kind: c.kind, ...(c.detail ? { detail: c.detail } : {}) });
  controls.set(lcs(plan.replacement.address), { kind: plan.replacement.control.kind, ...(plan.replacement.control.detail ? { detail: plan.replacement.control.detail } : {}) });
  for (const x of plan.additions) controls.set(lcs(x.address), { kind: x.control.kind });
  controls.delete(lcs(plan.authenticator.address));
  // a replacement/addition with recorded exposure is handled by its explicit risk confirmation (as an override in the planner): it does not count as exposed here
  const confirmed = new Set([plan.replacement.address, ...plan.additions.map((x) => x.address)].map(lcs)); const exposed = new Set<string>();
  for (const x of [...involved, ...d.authorities.map((y) => y.address)]) { if (confirmed.has(lcs(x))) continue; if (exposureReport(o.session.state, x as Address).level !== null) exposed.add(lcs(x)); }
  const lock = evaluateLockout({ authenticator: plan.authenticator.address, replacement: plan.replacement.address, additions: plan.additions.map((x) => x.address), retirements: [...plan.retirements], states, controls, exposed, ...(a.requireFallback ? { requireFallback: true } : {}) });
  const enumerated = new Set(d.authorities.map((x) => lcs(x.address))); const facts: AuthorityFact[] = []; const seen = new Set<string>();
  const addFact = (address: Address, role: AuthorityFact['role'], control?: AuthorityFact['control']) => {
    if (seen.has(lcs(address))) return; seen.add(lcs(address)); const r = exposureReport(o.session.state, address);
    facts.push({ address, role, state: states.get(lcs(address)) ?? null, ...(control ? { control } : {}), exposure: { level: r.level, elsewhere: r.hasExposureElsewhere, statement: r.statement }, enumerated: enumerated.has(lcs(address)) });
  };
  addFact(plan.authenticator.address, 'authenticator'); addFact(plan.replacement.address, 'replacement', plan.replacement.control); for (const x of plan.additions) addFact(x.address, 'addition', x.control); for (const r of plan.retirements) addFact(r, 'retirement');
  for (const x of d.authorities) { const c = controls.get(lcs(x.address)); addFact(x.address, 'remaining', c ? { ...c, strength: CONTROL_STRENGTH[c.kind] } : undefined); }
  const warnings = [...lock.warnings]; if (d.completeness === 'incomplete') warnings.push('discovery is INCOMPLETE: undiscovered authorities cannot be excluded; retiring known authorities does not secure the account');
  return { lockout: lock.summary, facts, discovery: discoveryFacts(d), warnings, refusals: lock.refusals.filter((r) => !COVERED_ELSEWHERE.has(r.code)).map((r) => ({ code: r.code, detail: r.detail })) };
}
/**
 * Imports an UNSIGNED operation artifact into a (possibly fresh) session and verifies it as described in the header. Never signs, never requests a signature, never throws on hostile input. A
 * signed artifact is not resumed here (`already-signed`: use `prepareSubmission`).
 */
export async function resumeUnsignedOperation(input: string | Uint8Array | OperationArtifact, o: ResumeOptions): Promise<ResumeResult> {
  const empty = (verdict: ResumeVerdict, failures: { code: string; detail: string }[], extra: Partial<ResumeReview> = {}): ResumeResult => ({ state: 'refused', review: { verdict, binding: { matches: false, mismatches: [] }, contents: { shapeOk: false, hashMatches: false, planHashMatches: false, reasons: failures, userOpHash: null, planHash: null }, authenticatorExposure: [], risks: [], failures, note: 'nothing was signed or requested', ...extra } });
  let a: OperationArtifact;
  try { a = typeof input === 'object' && !(input instanceof Uint8Array) ? input : parseOperationArtifact(input); }
  catch (e) { return empty('invalid', [{ code: 'unparseable', detail: `the operation artifact could not be parsed (${e instanceof Error ? e.message.slice(0, 160) : 'error'})` }]); }
  // import FIRST: exposure evidence and the plan record are kept whatever the verdict (an exported package may have been signed elsewhere)
  const imp = await importOperationArtifact(a, { session: o.session.state, context: o.context, source: o.source ?? 'resumeUnsignedOperation' });
  o.session.state = imp.session;
  const ins = imp.inspection ?? await inspectOperationArtifact(a);
  const contents = { shapeOk: ins.shape.ok, hashMatches: ins.hashMatches, planHashMatches: ins.planHashMatches, reasons: [...ins.shape.reasons], userOpHash: ins.recomputedUserOpHash, planHash: ins.recomputedPlanHash };
  const bind = { matches: imp.bindingMatches, mismatches: imp.bindingMismatches };
  const authEv = (): ExposureEvidence[] => exposureByAddress(o.session.state).get(a.plan.authenticator.toLowerCase()) ?? [];
  if (ins.signature.present) return { state: 'refused', review: { verdict: 'already-signed', binding: bind, contents, authenticatorExposure: authEv(), risks: [], failures: [{ code: 'signed', detail: 'the artifact already carries a signature: it is not an unsigned package (submit it with prepareSubmission)' }], note: 'nothing was signed or requested; the signature (if valid) is recorded as exposure evidence of its signer' } };
  if (!bind.matches) return { state: 'refused', review: { verdict: 'invalid', binding: bind, contents, authenticatorExposure: [], risks: [], failures: [{ code: 'binding-mismatch', detail: `the artifact is bound to another chain identity, EntryPoint or account than the verified context (${bind.mismatches.join(', ')}): foreign evidence, never signed here` }], note: 'nothing was signed or requested' } };
  if (!ins.shape.ok || !ins.decoded || !ins.recomputedUserOpHash || !ins.recomputedPlanHash) return { state: 'refused', review: { verdict: 'invalid', binding: bind, contents, authenticatorExposure: [], risks: [], failures: ins.shape.reasons.length ? ins.shape.reasons : [{ code: 'inconsistent', detail: 'the artifact is not internally consistent' }], note: 'nothing was signed or requested' } };
  const reportOf = (x: Address) => { const r = exposureReport(o.session.state, x); return { level: r.level, elsewhere: r.hasExposureElsewhere, statement: r.statement }; };
  const plan0 = planFromArtifact(a, ins.decoded, { userOpHash: ins.recomputedUserOpHash, planHash: ins.recomputedPlanHash }, reportOf);
  const analysed = o.analysis ? await analyseResume(plan0, o, o.analysis) : undefined;
  const plan = analysed ? planFromArtifact(a, ins.decoded, { userOpHash: ins.recomputedUserOpHash, planHash: ins.recomputedPlanHash }, reportOf, analysed) : plan0;
  // independent verification against the CURRENT chain, by the shared code (chain id, genesis, EntryPoint runtime, authenticator, freshness, nonce, implementation, funding, pinned block)
  const chain = await verifyPlan(plan, o.reader, { requireFresh: true });
  const risks = risksOf({ replacement: plan.replacement.address, additions: plan.additions.map((x) => x.address) }, o.session);
  const reserved = revalidateAuthorities({ planHash: plan.planHash, replacement: { address: plan.replacement.address }, additions: plan.additions.map((x) => ({ address: x.address })), overrides: { exposure: [] } }, o.session.state, risks.map((r) => ({ address: r.address, reason: 'review: exposure handled through the risk confirmation' }))).filter((r) => r.code !== 'address-exposed');
  const failures = [...chain.failures.map((f: VerifyFailure) => ({ code: f.code, detail: f.detail })), ...reserved.map((r) => ({ code: r.code, detail: r.detail })), ...(analysed ? analysed.refusals.filter((r) => !chain.failures.some((f: VerifyFailure) => f.code === r.code)).map((r) => ({ code: `lockout-${r.code}`, detail: r.detail })) : [])];
  const operation = { authenticator: plan.authenticator.address, replacement: plan.replacement.address, additions: [...plan.additions.map((x) => x.address)], retirements: [...plan.retirements], nonce: plan.operation.nonce, maxFee: maxAuthorizedFee(plan.operation) };
  const hard = failures.filter((f) => !STALE_CODES.has(f.code)); const stale = failures.filter((f) => STALE_CODES.has(f.code));
  const verdict: ResumeVerdict = hard.length ? 'invalid' : stale.length ? 'stale' : risks.length ? 'needs-risk-confirmation' : 'reviewable';
  const review: ResumeReview = { verdict, binding: bind, contents, chain, operation, authenticatorExposure: authEv(), risks, failures, ...(verdict === 'reviewable' || verdict === 'needs-risk-confirmation' ? { authorizationStatement: authorizationStatement(plan) } : {}),
    note: verdict === 'reviewable' || verdict === 'needs-risk-confirmation' ? 'verified; nothing was signed or requested. Review the operation, then call signResumedOperation with the exact authorizationStatement (and the risk bindings, if any)' : 'nothing was signed or requested; a stale or invalid operation is not signed. The authenticator stays recorded as possibly exposed (the package was exported)' };
  if (verdict === 'invalid' || verdict === 'stale') return { state: 'refused', review };
  const resumed: ResumedOperation = Object.freeze({ plan, artifact: a, review }); RESUMED.add(resumed);
  return { state: 'resumed', resumed, review };
}

export interface ResumeAuthorization {
  /** the authority the USER chose (must be the operation's authenticator) */
  authority: SelectedAuthority;
  /** must equal `authorizationStatement(resumed.plan)` exactly */
  statement: string;
  /** for each replacement/addition with recorded exposure: the exact binding of the CURRENT evidence (`Risk.statement`) */
  riskConfirmations?: readonly RiskConfirmation[];
}
export type ResumeSignResult = SignPlanResult | { status: 'refused'; stage: 'authorization'; code: 'resume-not-authorized' | 'resume-risk-unconfirmed' | 'not-resumed'; detail: string };
/**
 * Signing a resumed operation. FIRST the explicit authorization is checked (nothing reaches the signer otherwise); then the identical reviewed plan is retried explicitly (the earlier export is the
 * recorded "attempt") and the common flow `signPlan` runs with all its gates (fresh verification again, session exposure/reservations, backup gate, coordination, intent before the signer).
 */
export async function signResumedOperation(resumed: ResumedOperation, auth: ResumeAuthorization, signer: SignerPort, session: SessionRef, o: SignPlanOptions): Promise<ResumeSignResult> {
  const no = (code: 'resume-not-authorized' | 'resume-risk-unconfirmed' | 'not-resumed', detail: string): ResumeSignResult => ({ status: 'refused', stage: 'authorization', code, detail });
  if (!isResumedOperation(resumed)) return no('not-resumed', 'only an operation returned by resumeUnsignedOperation can be signed through this path');
  if (auth.statement !== authorizationStatement(resumed.plan)) return no('resume-not-authorized', 'the authorization does not equal the statement of the reviewed operation: nothing was signed or requested');
  const current = risksOf({ replacement: resumed.plan.replacement.address, additions: resumed.plan.additions.map((x) => x.address) }, session);
  const overrides: { address: string; reason: string }[] = [];
  for (const r of current) {
    const c = (auth.riskConfirmations ?? []).find((x) => sameAddress(x.address, r.address) && x.statement === r.statement && x.statement === riskStatement(r.address, r.evidence));
    if (!c) return no('resume-risk-unconfirmed', `${r.address} has recorded exposure evidence that is not confirmed with its exact current binding: nothing was signed or requested`);
    overrides.push({ address: r.address, reason: `explicit confirmation of the current exposure evidence: ${r.statement.slice(0, 200)}` });
  }
  const rt = retryIdentical(session, resumed.plan.planHash); if (!rt.ok && rt.reason !== 'no-earlier-attempt') return no('resume-not-authorized', `this plan cannot be signed again in this session (${rt.reason})`);
  return signPlan(resumed.plan, auth.authority, signer, session, { ...o, exposureOverrides: [...(o.exposureOverrides ?? []), ...overrides] });
}
