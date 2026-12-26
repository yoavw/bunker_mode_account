// The planning state of the RUNNING page (R2b, stateless): ONE in-memory session object (recovery-core `SessionRef`) for the verified account, the user's draft (authenticator,
// replacements, retirements, scenario answers), the plans built so far, the backup ledger of generated replacement keys and the results of artifact imports. NOTHING here is
// persisted: closing or reloading the page forgets it, and the UI says so. Only PUBLIC data is kept, except the transient `GeneratedReplacement` objects (a freshly generated key
// until its saved backup is verified, then released) and nothing else secret.
import { exposureReport, importSession, newSession, observeFromDiscovery, parseSession, recordObservedRetired } from '@bunker/recovery-core';
import type { AccessKind, ChainBinding, ExposureReport, SessionState } from '@bunker/recovery-core';
import { abandon, buildPlan, createSessionRef, discardUnfinished, planIdOf, recordOf, reservePlan, review, unfinishedPlans, verifyPlan } from '@bunker/recovery-core/plan';
import type { Acknowledgement, ControlKind, Plan, PlanResult, PlannerInput, ReplacementChoice, ReviewModel, SessionRef, UnfinishedPlan, VerifyOutcome } from '@bunker/recovery-core/plan';
import { checkerFromReader, importOperationArtifact } from '@bunker/recovery-core/artifact';
import type { ImportResult, OperationArtifact } from '@bunker/recovery-core/artifact';
import { BackupLedger } from '@bunker/recovery-core/replacement';
import type { GeneratedReplacement } from '@bunker/recovery-core/replacement';
import type { Address } from 'viem';
import { workingSession } from './evidence.ts';
import type { WorkingSession } from './evidence.ts';
import { notify, state } from './state.ts';
import { runDiscovery } from './discover.ts';

export type Mode = 'secure' | 'advanced' | null;
export type AuthKind = AccessKind | 'offline';
export interface AuthChoice { address: Address; kind: AuthKind; accessId?: string; path?: string; label: string }
export interface Scenario { priorExposure: string; keyCompromise: string; seedCompromise: string; presentControl: string; independentAccess: string }
export const EMPTY_SCENARIO: Scenario = { priorExposure: '', keyCompromise: '', seedCompromise: '', presentControl: '', independentAccess: '' };
/** one replacement or addition slot: what the user picked, never a secret (a generated key lives only in `generated` until its backup is verified) */
export interface Slot {
  id: string; method: 'pasted' | 'generated' | 'hardware';
  choice: ReplacementChoice | null;
  /** the generated key object, only until `verifyBackup` released it */
  generated: GeneratedReplacement | null;
  backupSaved: boolean; derivationInfo: string[];
}
export interface Draft {
  mode: Mode; authenticator: AuthChoice | null; scenario: Scenario;
  replacement: Slot; additions: Slot[]; retirements: Set<string>; requireFallback: boolean;
  overrides: { address: string; reason: string }[]; acks: Acknowledgement[];
  gas: { schedule: string; verificationGasLimit: string }; bundler: string;
  /** set by the continuation helper: the changes that did not happen, to be asked again */
  continuationOf: string | null;
}
export interface Held { plan: Plan; verification: VerifyOutcome | null; model: ReviewModel | null; reserved: boolean }
export interface ImportView { source: string; result: ImportResult }

let seq = 1;
export const newSlot = (): Slot => ({ id: `slot-${seq++}`, method: 'pasted', choice: null, generated: null, backupSaved: false, derivationInfo: [] });
const freshDraft = (): Draft => ({ mode: null, authenticator: null, scenario: { ...EMPTY_SCENARIO }, replacement: newSlot(), additions: [], retirements: new Set(), requireFallback: false, overrides: [], acks: [], gas: { schedule: 'prague', verificationGasLimit: '' }, bundler: '', continuationOf: null });

export const P: {
  ref: SessionRef | null; refKey: string; archive: SessionState[];
  backups: BackupLedger; draft: Draft; plans: Held[]; current: Held | null;
  imports: ImportView[]; pendingOps: { source: string; text: string }[]; lastBuildFailure: string[] | null;
  /** signed operations of this page (by plan hash), ready to be saved */
  signed: Map<string, { artifact: OperationArtifact; signer: Address; source: string }>;
} = { ref: null, refKey: '', archive: [], backups: new BackupLedger(), draft: freshDraft(), plans: [], current: null, imports: [], pendingOps: [], lastBuildFailure: null, signed: new Map() };

export const lc = (a: string): string => a.toLowerCase();

// ---- R5b: hardware-derivation evidence kept for pasted addresses ------------------------------------------------------------------------------
/** addresses derived ON a hardware device in the replacement chooser of THIS page (in memory only). Together with the addresses read in the access stage they let a pasted address that EXACTLY equals one of them keep
 *  the verified derivation evidence (device and path). UI-side lookup: the core-side evidence record is merged separately (R5a); ownership of any other address is never inferred. */
export const HW_DERIVED = new Map<string, { device: 'ledger' | 'trezor'; path: string }>();
export function hardwareEvidence(address: string): { device: 'ledger' | 'trezor'; path: string } | null {
  const k = lc(address.trim()); if (!/^0x[0-9a-f]{40}$/.test(k)) return null;
  const own = HW_DERIVED.get(k); if (own) return own;
  for (const r of state.access) if (r.kind === 'ledger' || r.kind === 'trezor') for (const e of r.entries) if (lc(e.address) === k && e.path) return { device: r.kind, path: e.path };
  return null;
}
export function bindingOf(): ChainBinding | null {
  const v = state.verified; if (!v?.observedGenesis || v.chainId > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { chainId: Number(v.chainId), genesisHash: v.observedGenesis, entryPoint: v.entryPoint, account: v.account, ...(v.factory ? { factory: v.factory } : {}) };
}
const keyOf = (b: ChainBinding): string => [b.chainId, b.genesisHash, b.entryPoint, b.account, b.factory ?? ''].map((x) => String(x).toLowerCase()).join('|');

/** the session of the verified account. A different account/chain starts a new session that still CARRIES the old one as foreign evidence (exposure is global and never lowered). */
export function sessionRef(): SessionRef | null {
  const b = bindingOf(); if (!b) return null;
  const k = keyOf(b);
  if (P.ref && P.refKey === k) return P.ref;
  let s = workingSession()?.evidence ?? newSession(b.account, b.chainId, { genesisHash: b.genesisHash, entryPoint: b.entryPoint, ...(b.factory ? { factory: b.factory } : {}) });
  const switching = !!P.ref;
  if (P.ref) P.archive.push(P.ref.state);
  for (const old of P.archive) { const { session: merged } = importSession(s, old, { source: 'earlier in this page' }); s = merged; }
  P.ref = createSessionRef(s); P.refKey = k;
  // drafts and plans of another account are not carried over (their EXPOSURE is, through the session)
  if (switching) { P.draft = freshDraft(); P.plans = []; P.current = null; P.signed = new Map(); }
  return P.ref;
}
/** exposure evidence of any address across everything this page knows */
export const exposureOf = (a: string): ExposureReport | null => { const r = sessionRef(); return r ? exposureReport(r.state, a as Address) : null; };

// ---- control evidence ----------------------------------------------------------------------------------------------------------------
export const controlKindOf = (k: AuthKind): ControlKind => k === 'ledger' || k === 'trezor' ? 'hardware-derived' : k === 'eip1193' ? 'provider-listed' : k === 'offline' ? 'user-statement' : 'imported-key';
/** control paths the user's access methods give for OTHER active authorities (they stay active and count for the lock-out rule) */
export function controlsForOthers(except: string): { address: string; kind: ControlKind; detail: string }[] {
  const d = state.discovery; if (!d) return [];
  const active = new Set(d.authorities.filter((a) => a.state === 1).map((a) => lc(a.address))); const out = new Map<string, { address: string; kind: ControlKind; detail: string }>();
  for (const r of state.access) for (const e of r.entries) if (active.has(lc(e.address)) && lc(e.address) !== lc(except) && !out.has(lc(e.address))) out.set(lc(e.address), { address: e.address, kind: controlKindOf(r.kind), detail: r.label });
  return [...out.values()];
}

// ---- building a plan -----------------------------------------------------------------------------------------------------------------
export type DraftProblem = { problem: string };
export function plannerInput(): PlannerInput | DraftProblem {
  const v = state.verified, d = state.discovery, b = bindingOf(), ref = sessionRef(), dr = P.draft;
  if (!v || !d || !b || !ref) return { problem: 'Find the account and its keys first; a plan is built only from a checked account.' };
  if (v.chainIdSource === 'endpoint') return { problem: 'You did not state which chain you expect: the tool will not plan against a chain identity it only read from the node. Enter the chain id of the account and check again.' };
  if (!dr.authenticator) return { problem: 'Choose the key that will sign first.' };
  if (!dr.replacement.choice) return { problem: 'Enter the replacement address first.' };
  const slotChoice = (s: Slot): ReplacementChoice | null => (s.choice ? { ...s.choice, ...(s.choice.method === 'generated' ? { backupVerified: P.backups.isVerified(s.choice.address) } : {}) } : null);
  const rep = slotChoice(dr.replacement)!; const adds: ReplacementChoice[] = [];
  for (const s of dr.additions) { const c = slotChoice(s); if (!c) return { problem: 'An additional authority is not finished: complete it or remove it.' }; adds.push(c); }
  const verificationGasLimit = dr.gas.verificationGasLimit.trim();
  const schedule = dr.gas.schedule === 'eip8037' ? 'amsterdam-eip8037-state-gas' : dr.gas.schedule === 'prague' ? 'ethereum-prague-eip2929-eip2200-eip3529' : 'other';
  return {
    reader: v.reader, context: { binding: b, identity: v.identity, discovery: d }, session: ref.state,
    authenticator: { address: dr.authenticator.address, control: { kind: controlKindOf(dr.authenticator.kind), detail: dr.authenticator.label } },
    replacement: rep, additions: adds, retirements: [...dr.retirements], controls: controlsForOthers(dr.authenticator.address),
    ...(dr.requireFallback ? { requireFallback: true } : {}), ...(dr.overrides.length ? { overrideExposure: dr.overrides } : {}), ...(dr.acks.length ? { acknowledgements: dr.acks } : {}),
    gas: { schedule, ...(verificationGasLimit !== '' && /^\d{1,12}$/.test(verificationGasLimit) ? { verificationGasLimit: BigInt(verificationGasLimit) } : {}) },
  };
}
/** building a new plan replaces earlier plans that were reserved but never put in front of a signer: their reservations are released (attempted plans keep theirs) */
function releaseUnattempted(): void {
  const ref = sessionRef(); if (!ref) return;
  for (const h of P.plans) { if (!h.reserved) continue; const rec = recordOf(ref.state, h.plan); if (rec && rec.status === 'reserved') { abandon(ref, h.plan); h.reserved = false; } }
}
/** R4b: a discovery older than `maxAge` blocks (the user was slow) is brought up to date INCREMENTALLY (only the new blocks are scanned, the states are read at a fresh block); a missing discovery (access records changed) is run again. Nothing the user entered is touched. Read-only; failures leave the old discovery (the planner reads its own fresh states). */
export async function refreshDiscoveryIfStale(maxAge = 20n): Promise<'fresh' | 'refreshed' | 'rediscovered' | 'failed'> {
  const v = state.verified; if (!v) return 'failed';
  try {
    const d = state.discovery;
    if (!d) { state.discovery = await runDiscovery(v, state, {}); notify(); return 'rediscovered'; }
    const head = await v.reader.getBlock('latest'); if (head.number - d.pinnedBlock.number < maxAge) return 'fresh';
    state.discovery = await runDiscovery(v, state, {}, d); notify(); return 'refreshed';
  } catch { return 'failed'; }
}
export async function buildFromDraft(bundlerFactory?: (u: string) => unknown): Promise<PlanResult | DraftProblem> {
  await refreshDiscoveryIfStale();
  const i = plannerInput(); if ('problem' in i) return i;
  releaseUnattempted(); const fresh: PlannerInput = { ...i, session: sessionRef()!.state };
  if (P.draft.bundler.trim() !== '' && bundlerFactory) (fresh as { gas: { bundler?: unknown } }).gas.bundler = bundlerFactory(P.draft.bundler);
  const r = await buildPlan(fresh);
  if (r.ok) { P.lastBuildFailure = null; return r; }
  P.lastBuildFailure = r.refusals.map((x) => x.code); return r;
}
/** a built plan becomes the current one; it is verified (static + fresh chain read) and its review model built */
export async function adoptPlan(plan: Plan): Promise<Held> {
  const v = state.verified; const verification = v ? await verifyPlan(plan, v.reader, { requireFresh: true }) : null;
  const model = review(plan, verification ?? undefined);
  const prior = P.plans.find((h) => h.plan.planHash === plan.planHash);
  const held: Held = prior ?? { plan, verification, model, reserved: false };
  held.verification = verification; held.model = model;
  if (!prior) P.plans.push(held);
  P.current = held; notify(); return held;
}
/** reserves the replacement and additions across plans (a second plan cannot reuse them) */
export function reserveCurrent(): { ok: true } | { ok: false; detail: string } {
  const ref = sessionRef(), h = P.current; if (!ref || !h) return { ok: false, detail: 'there is no plan' };
  const r = reservePlan(ref, h.plan); if (!r.ok) return { ok: false, detail: r.conflicts.map((c) => c.detail).join('; ') };
  h.reserved = true; notify(); return { ok: true };
}
/** discards the current plan: a never-attempted plan releases its reservations; an attempted one changes nothing about exposure or reservations (the session decides) */
export function discardCurrent(): 'released' | 'kept-after-attempt' | 'none' {
  const ref = sessionRef(), h = P.current; if (!ref || !h) return 'none';
  const rec = recordOf(ref.state, h.plan); const attempted = !!rec && rec.status !== 'reserved';
  abandon(ref, h.plan); h.reserved = false; P.current = null; notify();
  return attempted ? 'kept-after-attempt' : 'released';
}

// ---- R6b: unfinished plans (reservations restored from a session file have NO plan object in the page; they are shown from the session records) --------------------------------------------------
/** every plan of this account that still holds its reservations and is not finished, derived from the session records (so also those restored from an imported session file) */
export function unfinished(): UnfinishedPlan[] { const r = sessionRef(); return r ? unfinishedPlans(r.state) : []; }
/** the in-page plan object of a session record, if this page built (or resumed) it */
export const heldOf = (planId: string): Held | undefined => P.plans.find((h) => planIdOf(h.plan) === planId);
/** discards an unfinished plan: never attempted -> its reservations are released; a plan with a signing attempt or a signature keeps reservation AND exposure (by design) */
export function discardUnfinishedPlan(planId: string): 'released' | 'kept-after-attempt' | 'unknown' {
  const ref = sessionRef(); if (!ref) return 'unknown';
  const r = discardUnfinished(ref, planId);
  if (r === 'released') { const h = heldOf(planId); if (h) { h.reserved = false; if (P.current === h) P.current = null; } }
  notify(); return r;
}
/** "continue" with a PREPARED plan that has no plan object in this page (restored from a session file): its inputs (new key, additional keys, retirements, signing key when its access is present) are put back into the
 *  draft and its reservation is released, because rebuilding the plan reserves the same addresses again (the planner re-checks everything against the chain). A plan object of this page is simply made current again. */
export function continueUnfinished(planId: string): { kind: 'plan' | 'draft' | 'refused'; filled: string[]; missing: string[] } {
  const ref = sessionRef(); const u = unfinished().find((x) => x.planId === planId);
  if (!ref || !u || u.state !== 'prepared') return { kind: 'refused', filled: [], missing: [] };
  const held = heldOf(planId); if (held) { P.current = held; notify(); return { kind: 'plan', filled: ['the plan'], missing: [] }; }
  const slot = (address: string) => { const sl = newSlot(); sl.method = 'pasted'; sl.choice = { address, method: 'pasted', statedIndependentAccess: false }; return sl; };
  const filled: string[] = [], missing: string[] = [];
  P.draft.replacement.generated?.release(); P.draft.replacement = slot(u.replacement); filled.push('the new key');
  P.draft.additions = u.additions.map(slot); if (u.additions.length) filled.push('the additional keys');
  P.draft.retirements = new Set(u.retirements.map(lc)); if (u.retirements.length) filled.push('the keys to retire');
  const a = authChoiceFor(u.authenticator);
  if (a) { P.draft.authenticator = a; filled.push('the signing key'); } else missing.push('the signing key (connect it again in the access stage)');
  missing.push('your statement that you hold independent access to the new key');
  const r = discardUnfinished(ref, planId); void r;   // released: the rebuilt plan reserves the same addresses again
  notify(); return { kind: 'draft', filled, missing };
}
function authChoiceFor(address: string): AuthChoice | null {
  for (const r of state.access) for (const e of r.entries) if (lc(e.address) === lc(address)) return { address: e.address, kind: r.kind, accessId: r.id, ...(e.path ? { path: e.path } : {}), label: r.label };
  return null;
}
export const recordFor = (p: Plan) => { const r = sessionRef(); return r ? recordOf(r.state, p) : undefined; };
export { planIdOf };

// ---- artifact handling (operation artifacts and session files) -----------------------------------------------------------------------------
/** an operation artifact: with a verified context the FULL importer runs (binding, eligibility from the chain); without one only the offline checks are possible and the text is HELD
 * in memory and applied as soon as an account was checked (a valid signature records exposure either way) */
export async function importOperationText(text: string, source: string): Promise<ImportView | null> {
  const b = bindingOf(), ref = sessionRef();
  if (!b || !ref) { P.pendingOps = [...P.pendingOps.filter((x) => x.source !== source), { source, text }]; notify(); return null; }
  const v = state.verified!;
  const result = await importOperationArtifact(text, { session: ref.state, context: b, source, checker: checkerFromReader(v.reader, b) });
  const { session: next } = result; ref.state = next;
  const view = { source, result }; P.imports = [...P.imports.filter((x) => x.source !== source), view]; notify(); return view;
}
export async function applyPendingOps(): Promise<void> {
  const held = P.pendingOps; P.pendingOps = [];
  for (const p of held) await importOperationText(p.text, p.source);
}
/** a session file (`bunker-recovery-session/1`): strictly parsed, merged conservatively (only ever adds exposure); claims stay claims */
export function importSessionText(text: string, source: string): { applied: boolean; mismatches: string[] } {
  const artifact = parseSession(text);
  const ref = sessionRef();
  state.imported = [...state.imported.filter((x) => x.source !== source), { source: source.slice(0, 80), time: new Date().toISOString(), artifact }];
  if (!ref) { notify(); return { applied: false, mismatches: ['no account has been checked yet: the file is kept in memory and merged when one is'] }; }
  const r = importSession(ref.state, artifact, { source: source.slice(0, 80) });
  const { session: merged } = r; ref.state = merged; notify(); return { applied: r.applied, mismatches: r.mismatches };
}

/** the evidence of the running page: the session object plus this page's own observations (pinned reads). Falls back to the read-only working session before a plan session exists. */
export function evidenceNow(): WorkingSession | null {
  const ref = sessionRef(), base = workingSession(); if (!ref || !base) return base;
  let s = ref.state;
  for (const o of state.observed) s = recordObservedRetired(s, o.address, { block: o.block, blockHash: o.blockHash });
  const d = state.discovery; if (d && d.usableForDecisions && d.account.toLowerCase() === s.account.toLowerCase()) s = observeFromDiscovery(s, d);
  return { evidence: s, outcomes: base.outcomes };
}

/** R4b: a plan rebuilt from a resumed UNSIGNED artifact becomes the current plan (verification = the fresh checks of the resume review). No reservation is made here: the import already recorded the plan in the session. */
export function adoptResumedPlan(plan: Plan, verification: VerifyOutcome | null): Held {
  const model = review(plan, verification ?? undefined);
  const prior = P.plans.find((h) => h.plan.planHash === plan.planHash);
  const held: Held = prior ?? { plan, verification, model, reserved: false };
  held.plan = plan; held.verification = verification; held.model = model;
  if (!prior) P.plans.push(held);
  P.current = held; notify(); return held;
}
