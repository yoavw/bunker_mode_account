// In-memory recovery SESSION model (R0 section 9): account-wide aggregation of exposure evidence and replacement reservations across ALL plans, and a
// CONSERVATIVE merge of imported session artifacts. Pure functions over plain data: no storage, no locks required, no signing. Nothing here enables signing.
//   * a plan that reached the signing-intent stage makes its authenticating authority "possibly exposed"; a signature (or any release) makes it "exposed";
//     an abandoned plan, a declined/uncertain outcome or a reload does NOT lower either (uncertainty is exposure),
//   * a replacement or additional authority reserved by one plan cannot be reused by another,
//   * merging two sessions takes the union of plans and the maximum of every monotone field; divergent histories of the same plan id are kept side by side,
//   * an IMPORTED artifact never establishes anything authoritative: its retirement statements are CLAIMS (`claimedRetired`), promoted to `observedRetired` only by
//     this session's own pinned-block read (`revalidateClaims`, `recordObservedRetired`); no security decision may rely on a claim,
//   * artifacts are bound to chain identity (chainId, genesis hash, EntryPoint, account, factory); a mismatching artifact is kept as FOREIGN evidence and is never
//     applied to account-specific state,
//   * an ECDSA key's exposure is GLOBAL: `exposureByAddress` aggregates evidence by signing address across all accounts and chains seen in the running application
//     and in imported artifacts. Imported evidence only ever ADDS. It never claims knowledge of every historical use of a key.
import { keccak256, stringToHex } from 'viem';
import type { Address, Hex } from 'viem';
import { ParseError, RecoveryError } from './errors.ts';
import { checkNodes, decodeInput, prescan } from './jsonlimits.ts';
import type { JsonLimits } from './jsonlimits.ts';
import { hexBytes, strictAddress, sameAddress } from './hex.ts';
import { encodeKeys, decodeKeyState } from './abi.ts';
import type { ChainReader } from './rpc.ts';

export const SESSION_FORMAT = 'bunker-recovery-session/1';
export const SESSION_LIMITS = { maxBytes: 256 * 1024, maxDepth: 5, maxString: 1024, maxPlans: 256, maxAddresses: 32, maxNodes: 20_000, maxClaims: 256, maxExposure: 1024, maxForeign: 256 } as const;
const JSON_LIMITS: JsonLimits = { maxBytes: SESSION_LIMITS.maxBytes, maxDepth: SESSION_LIMITS.maxDepth, maxString: SESSION_LIMITS.maxString, maxNodes: SESSION_LIMITS.maxNodes };

export const PLAN_STATUSES = ['reserved', 'intent-recorded', 'signed', 'submitted', 'included'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
export const SIGNING_OUTCOMES = ['none', 'declined-reported', 'uncertain', 'signed'] as const;
export type SigningOutcome = (typeof SIGNING_OUTCOMES)[number];
export type ExposureLevel = 'possibly-exposed' | 'exposed';

export interface PlanRecord {
  planId: string;
  authenticator: Address; replacement: Address; additions: Address[]; retirements: Address[];
  userOpHash?: Hex;
  status: PlanStatus; outcome: SigningOutcome; abandoned: boolean;
  note?: string;
}
/** the chain identity an artifact is bound to; `factory` participates when present (equality: both absent or both equal) */
export interface ChainBinding { chainId: number; genesisHash: Hex; entryPoint: Address; account: Address; factory?: Address }
export type PartialBinding = { chainId: number; account: Address; genesisHash?: Hex; entryPoint?: Address; factory?: Address };
/** a retirement STATEMENT from an imported artifact (or an exported claim): NOT evidence, never used for a decision */
export interface RetirementClaim { address: Address; source: string; time?: string }
/** a retirement this session read ITSELF (keys(address) == 2 at a pinned block, through recovery-core) */
export interface ObservedRetirement { address: Address; block: number; blockHash: Hex }
/** `signed`: a VERIFIED authentication signature (matches the reviewed operation and its authority). `recoverable-unknown-provenance`: a public key recoverable from imported signature material over the operation
 *  hash, with no proof that its holder signed (ECDSA recovery yields a key from any structurally valid values). `alternative-digest`: recovery under another digest interpretation (the artifact's claimed hash, typed
 *  data form). All are kept CONSERVATIVELY as exposure of the recovered address; only `signed` is level `exposed`. R3a additive extension of the session format (FORMATS.md section 5). */
export const EXPOSURE_KINDS = ['signed', 'uncertain', 'declined-by-provider', 'exported-for-external-signing', 'recoverable-unknown-provenance', 'alternative-digest'] as const;
export type ExposureKind = (typeof EXPOSURE_KINDS)[number];
/** one piece of exposure evidence about a SIGNING ADDRESS, on some account/chain; `planHash` is the user operation hash of the plan when known, else a hash of the plan content */
export interface ExposureEvidence { address: Address; account: Address; chainId: number; planHash: Hex; kind: ExposureKind; source: string }
/** a plan or claim of an artifact whose binding did not match the context it was imported into: kept visibly, never applied, never lowers anything */
export type ForeignPlan = PlanRecord & { source: string; binding: PartialBinding };
export type ForeignClaim = RetirementClaim & { binding: PartialBinding };
export interface SessionState {
  format: typeof SESSION_FORMAT; account: Address; chainId: number;
  /** the rest of the chain binding; a session without genesisHash/entryPoint is UNBOUND and is applied nowhere (it is kept as foreign evidence) */
  genesisHash?: Hex; entryPoint?: Address; factory?: Address;
  plans: PlanRecord[];
  /** retirement statements from imported artifacts: claims only (see `revalidateClaims`) */
  claimedRetired: RetirementClaim[];
  /** retirements this session observed itself at a pinned block (their exposure stays recorded). Never imported: an artifact carrying them is demoted to claims. */
  observedRetired: ObservedRetirement[];
  /** explicit exposure records (exports for external signing, imported evidence); evidence derived from plans is computed, not stored */
  exposure: ExposureEvidence[];
  foreign: ForeignPlan[]; foreignClaims: ForeignClaim[];
  /** human-readable notes about merges that kept divergent histories */
  divergences: string[];
}
export class SessionConflictError extends RecoveryError {
  constructor(readonly conflicts: Conflict[]) { super('session-conflict', `plan conflicts: ${conflicts.map((c) => c.detail).join('; ')}`); }
}
export type Conflict = { kind: 'reserved-by-other-plan' | 'exposed-authority' | 'self-conflict' | 'duplicate-plan'; address?: Address; otherPlanId?: string; detail: string };

const lc = (a: string): string => a.toLowerCase();
const statusRank = (s: PlanStatus) => PLAN_STATUSES.indexOf(s);
const outcomeRank = (o: SigningOutcome) => SIGNING_OUTCOMES.indexOf(o);
const maxBy = <T>(a: T, b: T, rank: (x: T) => number): T => (rank(a) >= rank(b) ? a : b);

export const newSession = (account: Address, chainId: number, bind: { genesisHash?: Hex; entryPoint?: Address; factory?: Address } = {}): SessionState =>
  ({ format: SESSION_FORMAT, account, chainId, ...(bind.genesisHash ? { genesisHash: bind.genesisHash } : {}), ...(bind.entryPoint ? { entryPoint: bind.entryPoint } : {}), ...(bind.factory ? { factory: bind.factory } : {}),
    plans: [], claimedRetired: [], observedRetired: [], exposure: [], foreign: [], foreignClaims: [], divergences: [] });

// ---- chain binding -------------------------------------------------------------------------------------------------------------------
const eqOpt = (a: string | undefined, b: string | undefined): boolean => (a === undefined || b === undefined ? a === b : lc(a) === lc(b));
/** the fields in which `artifact` differs from `context`; an unbound artifact (no genesis hash / EntryPoint) differs in those. Empty list = bound to the same chain identity. */
export function bindingMismatches(artifact: PartialBinding, context: ChainBinding): string[] {
  const out: string[] = [];
  if (artifact.chainId !== context.chainId) out.push('chainId');
  if (!artifact.genesisHash) out.push('genesisHash (artifact is unbound)'); else if (lc(artifact.genesisHash) !== lc(context.genesisHash)) out.push('genesisHash');
  if (!artifact.entryPoint) out.push('entryPoint (artifact is unbound)'); else if (!sameAddress(artifact.entryPoint, context.entryPoint)) out.push('entryPoint');
  if (!sameAddress(artifact.account, context.account)) out.push('account');
  if (!eqOpt(artifact.factory, context.factory)) out.push('factory');
  return out;
}
export const bindingOf = (s: SessionState): ChainBinding | null => (s.genesisHash && s.entryPoint ? { chainId: s.chainId, genesisHash: s.genesisHash, entryPoint: s.entryPoint, account: s.account, ...(s.factory ? { factory: s.factory } : {}) } : null);
const partialOf = (s: SessionState): PartialBinding => ({ chainId: s.chainId, account: s.account, ...(s.genesisHash ? { genesisHash: s.genesisHash } : {}), ...(s.entryPoint ? { entryPoint: s.entryPoint } : {}), ...(s.factory ? { factory: s.factory } : {}) });
const sameBinding = (a: SessionState, b: SessionState): boolean => a.chainId === b.chainId && sameAddress(a.account, b.account) && eqOpt(a.genesisHash, b.genesisHash) && eqOpt(a.entryPoint, b.entryPoint) && eqOpt(a.factory, b.factory);

// ---- aggregation ---------------------------------------------------------------------------------------------------------------------
const planHashOf = (p: PlanRecord): Hex => p.userOpHash ?? identity(p);
function planKind(p: PlanRecord): ExposureKind | null {
  if (p.status === 'signed' || p.status === 'submitted' || p.status === 'included' || p.outcome === 'signed') return 'signed';
  if (p.status === 'intent-recorded' || p.outcome === 'uncertain') return 'uncertain';
  if (p.outcome === 'declined-reported') return 'declined-by-provider';
  return null;
}
const kindLevel = (k: ExposureKind): ExposureLevel => (k === 'signed' ? 'exposed' : 'possibly-exposed');
const evKey = (e: ExposureEvidence): string => [lc(e.address), lc(e.account), e.chainId, lc(e.planHash), e.kind, e.source].join('|');
const sortEv = (l: ExposureEvidence[]): ExposureEvidence[] => [...l].sort((x, y) => (evKey(x) < evKey(y) ? -1 : evKey(x) > evKey(y) ? 1 : 0));
const dedupEv = (l: ExposureEvidence[]): ExposureEvidence[] => { const m = new Map<string, ExposureEvidence>(); for (const e of l) m.set(evKey(e), e); return sortEv([...m.values()]); };
/** every piece of exposure evidence the session holds, by SIGNING ADDRESS, across all accounts and chains seen in this running application and in imported artifacts
 *  (plans of this account, explicit records, plans of foreign artifacts). It only ever grows and is NOT a claim of knowing every historical use of a key. */
export function allExposureEvidence(s: SessionState): ExposureEvidence[] {
  const out: ExposureEvidence[] = [...s.exposure];
  for (const p of s.plans) { const k = planKind(p); if (k) out.push({ address: p.authenticator, account: s.account, chainId: s.chainId, planHash: planHashOf(p), kind: k, source: `plan:${p.planId}` }); }
  for (const p of s.foreign) { const k = planKind(p); if (k) out.push({ address: p.authenticator, account: p.binding.account, chainId: p.binding.chainId, planHash: planHashOf(p), kind: k, source: `foreign:${p.source}` }); }
  return dedupEv(out);
}
export function exposureByAddress(s: SessionState): Map<string, ExposureEvidence[]> {
  const out = new Map<string, ExposureEvidence[]>();
  for (const e of allExposureEvidence(s)) { const k = lc(e.address); const l = out.get(k); if (l) l.push(e); else out.set(k, [e]); }
  return out;
}
export const isThisAccount = (s: SessionState, e: ExposureEvidence): boolean => e.chainId === s.chainId && sameAddress(e.account, s.account);
export interface ExposureEntry {
  address: Address; level: ExposureLevel;
  /** plans of THIS account that account for the exposure */
  planIds: string[];
  /** every piece of evidence about this address on THIS account (plans and explicit records) and on OTHER accounts/chains */
  onThisAccount: ExposureEvidence[]; elsewhere: ExposureEvidence[];
  /** observed by this session itself (pinned read): the only retirement fact decisions may use */
  retiredObserved: boolean;
  /** only claimed by an imported artifact: display only */
  retiredClaimed: boolean;
}
/** exposure of every address with evidence, GLOBAL across accounts: the level is the maximum over all evidence; the exposure of a retired key stays recorded */
export function aggregateExposure(s: SessionState): Map<string, ExposureEntry> {
  const out = new Map<string, ExposureEntry>(); const observed = new Set(s.observedRetired.map((o) => lc(o.address))); const claimed = new Set(s.claimedRetired.map((c) => lc(c.address)));
  for (const [k, evs] of exposureByAddress(s)) {
    const here = evs.filter((e) => isThisAccount(s, e)), elsewhere = evs.filter((e) => !isThisAccount(s, e));
    const level: ExposureLevel = evs.some((e) => kindLevel(e.kind) === 'exposed') ? 'exposed' : 'possibly-exposed';
    const planIds = s.plans.filter((p) => planKind(p) && lc(p.authenticator) === k).map((p) => p.planId);
    out.set(k, { address: evs[0]!.address, level, planIds, onThisAccount: here, elsewhere, retiredObserved: observed.has(k), retiredClaimed: claimed.has(k) && !observed.has(k) });
  }
  return out;
}
export interface ExposureReport { address: Address; level: ExposureLevel | null; onThisAccount: ExposureEvidence[]; elsewhere: ExposureEvidence[]; hasExposureElsewhere: boolean; statement: string }
/** review/summary helper: what THIS running session (and the artifacts imported into it) knows about one address. "No evidence" is never "not exposed". */
export function exposureReport(s: SessionState, address: Address): ExposureReport {
  const e = aggregateExposure(s).get(lc(address));
  const base = 'Known only from this session and the artifacts imported into it; it is not a claim about every historical use of this key.';
  if (!e) return { address, level: null, onThisAccount: [], elsewhere: [], hasExposureElsewhere: false, statement: `No exposure evidence is recorded for this address. ${base} This does NOT mean the key was never exposed.` };
  const where = e.elsewhere.length ? ` It also has recorded exposure on ${new Set(e.elsewhere.map((x) => `${x.account}@${x.chainId}`)).size} other account/chain pair(s): an ECDSA key's exposure is global.` : '';
  return { address: e.address, level: e.level, onThisAccount: e.onThisAccount, elsewhere: e.elsewhere, hasExposureElsewhere: e.elsewhere.length > 0, statement: `Recorded exposure: ${e.level}.${where} ${base}` };
}
/** records an explicit exposure event (e.g. a plan exported for signing outside this application); adds only */
export function recordExposure(s: SessionState, e: ExposureEvidence): SessionState { return { ...s, exposure: dedupEv([...s.exposure, e]) }; }
export interface Reservation { address: Address; planId: string; kind: 'replacement' | 'addition' }
/** a reservation is held by every plan except one that was abandoned before any signing intent (nothing was exposed, nothing was released) */
export function reservations(s: SessionState): Map<string, Reservation> {
  const out = new Map<string, Reservation>();
  for (const p of s.plans) {
    if (p.abandoned && p.status === 'reserved' && p.outcome === 'none') continue;
    for (const [a, kind] of [[p.replacement, 'replacement'], ...p.additions.map((x) => [x, 'addition'] as const)] as const) if (!out.has(lc(a))) out.set(lc(a), { address: a, planId: p.planId, kind });
  }
  return out;
}
export type PlanDraft = Pick<PlanRecord, 'planId' | 'authenticator' | 'replacement' | 'additions' | 'retirements'> & { userOpHash?: Hex; note?: string };
/** conflicts of a candidate plan with the session: the same replacement chosen twice, reuse of an exposed authority as replacement, internal contradictions */
export function detectConflicts(s: SessionState, c: PlanDraft, opts: { allowExposed?: readonly string[] } = {}): Conflict[] {
  const allow = new Set((opts.allowExposed ?? []).map(lc));
  const out: Conflict[] = [];
  if (s.plans.some((p) => p.planId === c.planId)) out.push({ kind: 'duplicate-plan', detail: `plan id ${c.planId} already exists` });
  const held = reservations(s); const exposed = aggregateExposure(s);
  const mine: [Address, string][] = [[c.replacement, 'replacement'], ...c.additions.map((a) => [a, 'addition'] as [Address, string])];
  const seen = new Set<string>();
  for (const [a, what] of mine) {
    if (seen.has(lc(a))) out.push({ kind: 'self-conflict', address: a, detail: `${a} appears twice in the plan` }); seen.add(lc(a));
    const r = held.get(lc(a)); if (r) out.push({ kind: 'reserved-by-other-plan', address: a, otherPlanId: r.planId, detail: `${what} ${a} is already reserved by plan ${r.planId}` });
    const e = exposed.get(lc(a)); if (e && !allow.has(lc(a))) out.push({ kind: 'exposed-authority', address: a, ...(e.planIds[0] ? { otherPlanId: e.planIds[0] } : {}), detail: `${what} ${a} is an authority with recorded exposure (${e.level}${e.elsewhere.length ? '; also on other accounts/chains' : ''})` });
    if (sameAddress(a, c.authenticator)) out.push({ kind: 'self-conflict', address: a, detail: `${what} ${a} equals the authenticating authority` });
    if (c.retirements.some((x) => sameAddress(x, a))) out.push({ kind: 'self-conflict', address: a, detail: `${what} ${a} is also being retired by the same plan` });
  }
  return out;
}
/** records a new plan (status "reserved") or throws SessionConflictError; returns a new state. `allowExposed`: addresses whose recorded exposure the USER explicitly overrode (R2 planner): only the exposed-authority conflict is waived for them */
export function addPlan(s: SessionState, c: PlanDraft, opts: { allowExposed?: readonly string[] } = {}): SessionState {
  const conflicts = detectConflicts(s, c, opts); if (conflicts.length) throw new SessionConflictError(conflicts);
  const plan: PlanRecord = { ...c, additions: [...c.additions], retirements: [...c.retirements], status: 'reserved', outcome: 'none', abandoned: false };
  return { ...s, plans: [...s.plans, plan] };
}
/** monotone update: status and outcome never move backwards; `abandoned` can be set but never cleared; a userOpHash, once set, cannot change */
export function updatePlan(s: SessionState, planId: string, patch: { status?: PlanStatus; outcome?: SigningOutcome; abandoned?: true; userOpHash?: Hex }): SessionState {
  const i = s.plans.findIndex((p) => p.planId === planId); if (i < 0) throw new RecoveryError('no-plan', `no plan ${planId}`);
  const p = s.plans[i]!;
  if (patch.userOpHash && p.userOpHash && lc(p.userOpHash) !== lc(patch.userOpHash)) throw new RecoveryError('plan-immutable', 'the operation hash of a plan cannot change: create a new plan');
  const next: PlanRecord = { ...p, status: patch.status ? maxBy(p.status, patch.status, statusRank) : p.status, outcome: patch.outcome ? maxBy(p.outcome, patch.outcome, outcomeRank) : p.outcome, abandoned: p.abandoned || patch.abandoned === true, ...(patch.userOpHash ?? p.userOpHash ? { userOpHash: (p.userOpHash ?? patch.userOpHash)! } : {}) };
  return { ...s, plans: s.plans.map((x, k) => (k === i ? next : x)) };
}
export const abandonPlan = (s: SessionState, planId: string): SessionState => updatePlan(s, planId, { abandoned: true });
/** records a retirement this session read itself. The caller guarantees that `block`/`blockHash` identify the pinned block of that read (see `revalidateClaims`, `observeFromDiscovery`). */
export function recordObservedRetired(s: SessionState, a: Address, at: { block: number; blockHash: Hex }): SessionState {
  return s.observedRetired.some((x) => sameAddress(x.address, a)) ? s : { ...s, observedRetired: [...s.observedRetired, { address: a, ...at }] };
}
/** records the retirements (keys()==2) of a discovery of this account: these ARE this session's own pinned reads. Refused for a reorged or foreign discovery. */
export function observeFromDiscovery(s: SessionState, d: { account: Address; pinnedBlock: { number: bigint; hash: Hex }; canonicality?: string; authorities: readonly { address: Address; state: 0 | 1 | 2 | null }[] }): SessionState {
  if (!sameAddress(d.account, s.account)) throw new RecoveryError('session-mismatch', 'the discovery belongs to another account');
  if (d.canonicality === 'reorged') throw new RecoveryError('reorged', 'the discovery was made at a block that was replaced: its reads are not recorded');
  let out = s; for (const a of d.authorities) if (a.state === 2) out = recordObservedRetired(out, a.address, { block: Number(d.pinnedBlock.number), blockHash: d.pinnedBlock.hash });
  return out;
}
export type ClaimOutcome = { address: Address; source: string } & ({ status: 'promoted' | 'contradicted'; state: KeyStateNum } | { status: 'unreadable'; error: string });
type KeyStateNum = 0 | 1 | 2;
export interface RevalidationReport { block: bigint; blockHash: Hex; promoted: ClaimOutcome[]; contradicted: ClaimOutcome[]; unreadable: ClaimOutcome[] }
/**
 * Re-reads keys() of every claimed retirement at ONE pinned block through the reader and promotes a claim to `observedRetired` only if the chain says "retired"
 * (state 2). A claim the chain contradicts (state 0 or 1) or that cannot be read is REPORTED, never dropped: it stays in `claimedRetired` and is never used.
 * The reader must be on the session's chain (eth_chainId is compared).
 */
export async function revalidateClaims(reader: ChainReader, s: SessionState, block: bigint): Promise<{ session: SessionState; report: RevalidationReport }> {
  if ((await reader.chainId()) !== BigInt(s.chainId)) throw new RecoveryError('chain-mismatch', 'the node is on another chain than the session');
  const blk = await reader.getBlock(block); if (blk.number !== block) throw new RecoveryError('bad-block', 'the node answered for another block');
  const report: RevalidationReport = { block, blockHash: blk.hash, promoted: [], contradicted: [], unreadable: [] };
  const claims = [...new Map(s.claimedRetired.map((c) => [lc(c.address), c])).values()];
  const res = await reader.callMany(claims.map((c) => ({ to: s.account, data: encodeKeys(c.address) })), block);
  let out = s;
  claims.forEach((c, i) => {
    const r = res[i]!; const base = { address: c.address, source: c.source };
    if (!r.ok) { report.unreadable.push({ ...base, status: 'unreadable', error: r.error.message.slice(0, 160) }); return; }
    const st = decodeKeyState(r.value);
    if (st === null) { report.unreadable.push({ ...base, status: 'unreadable', error: 'keys() returned an unexpected value' }); return; }
    if (st === 2) { report.promoted.push({ ...base, status: 'promoted', state: st }); out = recordObservedRetired(out, c.address, { block: Number(block), blockHash: blk.hash }); }
    else report.contradicted.push({ ...base, status: 'contradicted', state: st });
  });
  return { session: out, report };
}

// ---- conservative merge ----------------------------------------------------------------------------------------------------------------
const identity = (p: PlanRecord): Hex => keccak256(stringToHex(JSON.stringify([lc(p.authenticator), lc(p.replacement), p.additions.map(lc).sort(), p.retirements.map(lc).sort(), p.userOpHash ? lc(p.userOpHash) : null])));
function mergePlan(a: PlanRecord, b: PlanRecord): PlanRecord {
  return { ...a, status: maxBy(a.status, b.status, statusRank), outcome: maxBy(a.outcome, b.outcome, outcomeRank), abandoned: a.abandoned || b.abandoned };
}
const bkey = (b: PartialBinding): string => [b.chainId, lc(b.account), b.genesisHash ? lc(b.genesisHash) : '-', b.entryPoint ? lc(b.entryPoint) : '-', b.factory ? lc(b.factory) : '-'].join('/');
const minStr = (a: string, b: string): string => (a <= b ? a : b);
function mergeForeign(a: ForeignPlan[], b: ForeignPlan[]): ForeignPlan[] {
  const m = new Map<string, ForeignPlan>();
  for (const f of [...a, ...b]) { const k = `${bkey(f.binding)}|${f.planId}|${identity(f)}`; const prev = m.get(k); m.set(k, prev ? { ...mergePlan(prev, f), source: minStr(prev.source, f.source), binding: prev.binding, planId: prev.planId } as ForeignPlan : f); }
  return [...m.values()].sort((x, y) => { const kx = `${bkey(x.binding)}|${x.planId}|${identity(x)}`, ky = `${bkey(y.binding)}|${y.planId}|${identity(y)}`; return kx < ky ? -1 : kx > ky ? 1 : 0; });
}
const claimKey = (c: RetirementClaim, b?: PartialBinding): string => `${b ? bkey(b) : ''}|${lc(c.address)}|${c.source}|${c.time ?? ''}`;
function mergeClaims<T extends RetirementClaim>(l: T[], bind?: (c: T) => PartialBinding): T[] {
  const m = new Map<string, T>(); for (const c of l) m.set(claimKey(c, bind?.(c)), c);
  return [...m.values()].sort((x, y) => { const a = claimKey(x, bind?.(x)), b = claimKey(y, bind?.(y)); return a < b ? -1 : a > b ? 1 : 0; });
}
const mergeObserved = (l: ObservedRetirement[]): ObservedRetirement[] => { const m = new Map<string, ObservedRetirement>(); for (const o of l) { const k = lc(o.address); const p = m.get(k); if (!p || o.block > p.block || (o.block === p.block && o.blockHash < p.blockHash)) m.set(k, o); } return [...m.values()].sort((x, y) => (lc(x.address) < lc(y.address) ? -1 : 1)); };
/**
 * Union of two sessions of the SAME chain binding (chainId, genesis hash, EntryPoint, account, factory); anything else throws. For sessions produced by THIS
 * application: `observedRetired` of both inputs is kept. Imported artifacts must go through `importSession`, which never carries observed retirements.
 * Plans with the same id and the same identity merge monotonically (maximum status and outcome, abandoned if either says so); plans with the same id but different
 * content are kept SIDE BY SIDE (renamed with a content hash) and noted in `divergences`. The exposure and reservation sets of the result contain those of both
 * inputs: a merge can only raise exposure, never lower it. The operation is commutative and idempotent.
 */
export function mergeSessions(a: SessionState, b: SessionState): SessionState {
  if (!sameBinding(a, b)) throw new RecoveryError('session-mismatch', 'the sessions belong to different accounts, chains or chain bindings');
  const groups = new Map<string, Map<string, PlanRecord>>();
  for (const p of [...a.plans, ...b.plans]) {
    const g = groups.get(p.planId) ?? new Map<string, PlanRecord>(); groups.set(p.planId, g);
    const id = identity(p); const prev = g.get(id); g.set(id, prev ? mergePlan(prev, p) : p);
  }
  const plans: PlanRecord[] = []; const divergences = new Set([...a.divergences, ...b.divergences]);
  for (const [planId, g] of [...groups.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) {
    if (g.size === 1) { plans.push([...g.values()][0]!); continue; }
    divergences.add(`plan ${planId} has ${g.size} divergent histories; all are kept and the more pessimistic view applies`);
    for (const [id, p] of [...g.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) plans.push({ ...p, planId: `${planId}~${id.slice(2, 10)}` });
  }
  return { ...a, plans, claimedRetired: mergeClaims([...a.claimedRetired, ...b.claimedRetired]), observedRetired: mergeObserved([...a.observedRetired, ...b.observedRetired]),
    exposure: dedupEv([...a.exposure, ...b.exposure]), foreign: mergeForeign(a.foreign, b.foreign), foreignClaims: mergeClaims([...a.foreignClaims, ...b.foreignClaims], (c) => c.binding), divergences: [...divergences].sort() };
}

export interface ImportResult { session: SessionState; /** true when the artifact matched the chain binding and was applied to this account's state */ applied: boolean; mismatches: string[] }
/**
 * Imports a session artifact (already strictly parsed) into the live session. NOTHING in an artifact is authoritative:
 *   - matching chain binding: plans merge conservatively; its retirement statements (claims, and anything it carried as observed) become CLAIMS with `source`/`time`;
 *     its explicit exposure records are added;
 *   - mismatching or missing binding: nothing is applied to account-specific state. Its plans and claims are kept as FOREIGN evidence (visible, never discarded);
 *     the exposure evidence of its plans and records still ADDS to `exposureByAddress` (an ECDSA key's exposure is global) and can never lower anything.
 * The live session must carry a complete binding; otherwise every artifact is foreign.
 */
export function importSession(live: SessionState, artifact: SessionState, opts: { source: string; time?: string }): ImportResult {
  const source = opts.source.slice(0, 120);
  const ctx = bindingOf(live);
  const mismatches = ctx ? bindingMismatches(partialOf(artifact), ctx) : ['live session has no chain binding'];
  const demoted: RetirementClaim[] = [...artifact.claimedRetired.map((c) => ({ ...c, source: `${source} (${c.source})`.slice(0, 200) })), ...artifact.observedRetired.map((o) => ({ address: o.address, source: `${source} (observed by the exporter at block ${o.block}; not re-observed here)`, ...(opts.time ? { time: opts.time } : {}) }))]
    .map((c) => ({ ...c, ...(c.time === undefined && opts.time ? { time: opts.time } : {}) }));
  const inheritedForeign = { foreign: artifact.foreign, foreignClaims: artifact.foreignClaims, exposure: artifact.exposure };
  if (mismatches.length === 0) {
    const merged = mergeSessions(live, { ...artifact, claimedRetired: [], observedRetired: [], exposure: [], foreign: [], foreignClaims: [], divergences: artifact.divergences });
    return { applied: true, mismatches, session: { ...merged, claimedRetired: mergeClaims([...live.claimedRetired, ...demoted]), exposure: dedupEv([...live.exposure, ...inheritedForeign.exposure]),
      foreign: mergeForeign(live.foreign, inheritedForeign.foreign), foreignClaims: mergeClaims([...live.foreignClaims, ...inheritedForeign.foreignClaims], (c) => c.binding) } };
  }
  const bind = partialOf(artifact);
  const fplans: ForeignPlan[] = artifact.plans.map((p) => ({ ...p, source, binding: bind }));
  const fclaims: ForeignClaim[] = demoted.map((c) => ({ ...c, binding: bind }));
  return { applied: false, mismatches, session: { ...live, exposure: dedupEv([...live.exposure, ...inheritedForeign.exposure]),
    foreign: mergeForeign(live.foreign, [...fplans, ...inheritedForeign.foreign]), foreignClaims: mergeClaims([...live.foreignClaims, ...fclaims, ...inheritedForeign.foreignClaims], (c) => c.binding),
    divergences: [...new Set([...live.divergences, `artifact "${source}" is bound to a different chain identity (${mismatches.join(', ')}) and was kept as foreign evidence only`])].sort() } };
}

// ---- JSON ------------------------------------------------------------------------------------------------------------------------------
/** Exported claims: the session's claims plus its OWN observations written as claims (an importer must re-observe them). `observedRetired` is never written. */
export function serializeSession(s: SessionState): string {
  const claims = mergeClaims([...s.claimedRetired, ...s.observedRetired.map((o): RetirementClaim => ({ address: o.address, source: `observed-by-exporter at block ${o.block}` }))]);
  const out = { format: s.format, account: s.account, chainId: s.chainId, ...(s.genesisHash ? { genesisHash: s.genesisHash } : {}), ...(s.entryPoint ? { entryPoint: s.entryPoint } : {}), ...(s.factory ? { factory: s.factory } : {}),
    plans: s.plans, claimedRetired: claims, exposure: s.exposure, foreign: s.foreign, foreignClaims: s.foreignClaims, divergences: s.divergences };
  const text = JSON.stringify(out);
  if (text.length > SESSION_LIMITS.maxBytes / 2) { if (new TextEncoder().encode(text).length > SESSION_LIMITS.maxBytes) throw new RecoveryError('session-too-large', 'the session exceeds the artifact size limit and could not be re-imported'); }
  return text;
}
const obj = (v: unknown, w: string): Record<string, unknown> => { if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ParseError('bad-shape', `${w} must be an object`); return v as Record<string, unknown>; };
const only = (o: Record<string, unknown>, ok: readonly string[], w: string) => { for (const k of Object.keys(o)) if (!ok.includes(k)) throw new ParseError('unknown-field', `${w}: unknown field "${k.slice(0, 40)}"`); };
const addrList = (v: unknown, w: string): Address[] => { if (!Array.isArray(v) || v.length > SESSION_LIMITS.maxAddresses) throw new ParseError('bad-list', `${w} must be an array of at most ${SESSION_LIMITS.maxAddresses}`); return v.map((x, i) => strictAddress(x, `${w}[${i}]`)); };
const list = (v: unknown, max: number, w: string): unknown[] => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > max) throw new ParseError('bad-list', `${w} must be an array of at most ${max}`); return v; };
const str = (v: unknown, max: number, w: string): string => { if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new ParseError('bad-string', `${w} must be a string of 1 to ${max} characters`); return v; };
const chainIdOf = (v: unknown, w: string): number => { if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new ParseError('bad-number', `${w} must be a positive integer`); return v; };
function parseBinding(o: Record<string, unknown>, w: string): PartialBinding {
  return { chainId: chainIdOf(o.chainId, `${w}.chainId`), account: strictAddress(o.account, `${w}.account`), ...(o.genesisHash !== undefined ? { genesisHash: hexBytes(o.genesisHash, `${w}.genesisHash`, 32, 32) } : {}),
    ...(o.entryPoint !== undefined ? { entryPoint: strictAddress(o.entryPoint, `${w}.entryPoint`) } : {}), ...(o.factory !== undefined ? { factory: strictAddress(o.factory, `${w}.factory`) } : {}) };
}
const BINDING_KEYS = ['chainId', 'account', 'genesisHash', 'entryPoint', 'factory'] as const;
const PLAN_KEYS = ['planId', 'authenticator', 'replacement', 'additions', 'retirements', 'userOpHash', 'status', 'outcome', 'abandoned', 'note'] as const;
function parsePlan(x: unknown, w: string): PlanRecord {
  const p = obj(x, w); only(p, PLAN_KEYS, w);
  if (typeof p.planId !== 'string' || !/^[A-Za-z0-9_~.-]{1,80}$/.test(p.planId)) throw new ParseError('bad-plan-id', `${w}.planId is malformed`);
  if (!PLAN_STATUSES.includes(p.status as PlanStatus)) throw new ParseError('bad-status', `${w}.status is not valid`);
  if (!SIGNING_OUTCOMES.includes(p.outcome as SigningOutcome)) throw new ParseError('bad-outcome', `${w}.outcome is not valid`);
  if (typeof p.abandoned !== 'boolean') throw new ParseError('bad-bool', `${w}.abandoned must be a boolean`);
  if (p.note !== undefined && (typeof p.note !== 'string' || p.note.length > 256)) throw new ParseError('bad-note', `${w}.note is malformed`);
  return { planId: p.planId, authenticator: strictAddress(p.authenticator, `${w}.authenticator`), replacement: strictAddress(p.replacement, `${w}.replacement`), additions: addrList(p.additions, `${w}.additions`), retirements: addrList(p.retirements, `${w}.retirements`),
    ...(p.userOpHash !== undefined ? { userOpHash: hexBytes(p.userOpHash, `${w}.userOpHash`, 32, 32) } : {}), status: p.status as PlanStatus, outcome: p.outcome as SigningOutcome, abandoned: p.abandoned, ...(p.note !== undefined ? { note: p.note as string } : {}) };
}
function parseClaim(x: unknown, w: string, extra: readonly string[] = []): RetirementClaim {
  const c = obj(x, w); only(c, ['address', 'source', 'time', ...extra], w);
  return { address: strictAddress(c.address, `${w}.address`), source: str(c.source, 200, `${w}.source`), ...(c.time !== undefined ? { time: str(c.time, 40, `${w}.time`) } : {}) };
}
/**
 * Strict parse of an imported session artifact (never trusted as complete history, never authoritative; apply it with `importSession`).
 * Additive fields of `bunker-recovery-session/1`: genesisHash, entryPoint, factory (the chain binding), claimedRetired, exposure, foreign, foreignClaims. The legacy
 * field `confirmedRetired` is still accepted and becomes CLAIMS. `observedRetired` does not exist in the format.
 */
export function parseSession(input: string | Uint8Array): SessionState {
  const text = decodeInput(input, SESSION_LIMITS.maxBytes); prescan(text, JSON_LIMITS);
  let raw: unknown; try { raw = JSON.parse(text); } catch { throw new ParseError('bad-json', 'the session is not valid JSON'); }
  checkNodes(raw, JSON_LIMITS);
  const o = obj(raw, 'session'); only(o, ['format', 'account', 'chainId', 'genesisHash', 'entryPoint', 'factory', 'plans', 'claimedRetired', 'confirmedRetired', 'exposure', 'foreign', 'foreignClaims', 'divergences'], 'session');
  if (o.format !== SESSION_FORMAT) throw new ParseError('bad-format', `format must be "${SESSION_FORMAT}"`);
  const bind = parseBinding(o, 'session');
  if (!Array.isArray(o.plans) || o.plans.length > SESSION_LIMITS.maxPlans) throw new ParseError('bad-plans', `plans must be an array of at most ${SESSION_LIMITS.maxPlans}`);
  const ids = new Set<string>();
  const plans = o.plans.map((x, n) => { const p = parsePlan(x, `plans[${n}]`); if (ids.has(p.planId)) throw new ParseError('duplicate-plan', `plans[${n}].planId repeats`); ids.add(p.planId); return p; });
  const div = o.divergences === undefined ? [] : o.divergences;
  if (!Array.isArray(div) || div.length > 64 || !div.every((d) => typeof d === 'string' && d.length <= 512)) throw new ParseError('bad-divergences', 'divergences is malformed');
  const claims = list(o.claimedRetired, SESSION_LIMITS.maxClaims, 'claimedRetired').map((c, i) => parseClaim(c, `claimedRetired[${i}]`));
  const legacy = o.confirmedRetired === undefined ? [] : addrList(o.confirmedRetired, 'confirmedRetired').map((address): RetirementClaim => ({ address, source: 'legacy confirmedRetired field of an imported session' }));
  const exposure = list(o.exposure, SESSION_LIMITS.maxExposure, 'exposure').map((x, i): ExposureEvidence => {
    const e = obj(x, `exposure[${i}]`); only(e, ['address', 'account', 'chainId', 'planHash', 'kind', 'source'], `exposure[${i}]`);
    if (!EXPOSURE_KINDS.includes(e.kind as ExposureKind)) throw new ParseError('bad-kind', `exposure[${i}].kind is not valid`);
    return { address: strictAddress(e.address, `exposure[${i}].address`), account: strictAddress(e.account, `exposure[${i}].account`), chainId: chainIdOf(e.chainId, `exposure[${i}].chainId`), planHash: hexBytes(e.planHash, `exposure[${i}].planHash`, 32, 32), kind: e.kind as ExposureKind, source: str(e.source, 200, `exposure[${i}].source`) };
  });
  const foreign = list(o.foreign, SESSION_LIMITS.maxForeign, 'foreign').map((x, i): ForeignPlan => {
    const f = obj(x, `foreign[${i}]`); only(f, [...PLAN_KEYS, 'source', 'binding'], `foreign[${i}]`);
    const b = obj(f.binding, `foreign[${i}].binding`); only(b, BINDING_KEYS, `foreign[${i}].binding`);
    const { source, binding: _b, ...rest } = f; return { ...parsePlan(rest, `foreign[${i}]`), source: str(source, 200, `foreign[${i}].source`), binding: parseBinding(b, `foreign[${i}].binding`) };
  });
  const foreignClaims = list(o.foreignClaims, SESSION_LIMITS.maxForeign, 'foreignClaims').map((x, i): ForeignClaim => {
    const f = obj(x, `foreignClaims[${i}]`); const b = obj(f.binding, `foreignClaims[${i}].binding`); only(b, BINDING_KEYS, `foreignClaims[${i}].binding`);
    const { binding: _b, ...rest } = f; return { ...parseClaim(rest, `foreignClaims[${i}]`), binding: parseBinding(b, `foreignClaims[${i}].binding`) };
  });
  return { format: SESSION_FORMAT, account: bind.account, chainId: bind.chainId, ...(bind.genesisHash ? { genesisHash: bind.genesisHash } : {}), ...(bind.entryPoint ? { entryPoint: bind.entryPoint } : {}), ...(bind.factory ? { factory: bind.factory } : {}),
    plans, claimedRetired: mergeClaims([...claims, ...legacy]), observedRetired: [], exposure: dedupEv(exposure), foreign: mergeForeign([], foreign), foreignClaims: mergeClaims(foreignClaims, (c) => c.binding), divergences: div as string[] };
}

// ---- optional in-page lock helper (never a prerequisite) ----------------------------------------------------------------------------------
const chains = new Map<string, Promise<unknown>>();
/** runs `fn` exclusively per key: with Web Locks (`navigator.locks`) when present (cross-tab), else with an in-page mutex. Never required for any step. */
export async function withLock<T>(key: string, fn: () => Promise<T>, locks: { request?: (name: string, opts: { mode: 'exclusive' }, cb: () => Promise<T>) => Promise<T> } | undefined = (globalThis as { navigator?: { locks?: never } }).navigator?.locks): Promise<T> {
  if (locks && typeof locks.request === 'function') return locks.request(`bunker-recovery:${key}`, { mode: 'exclusive' }, fn);
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  chains.set(key, run.catch(() => undefined));
  return run;
}
