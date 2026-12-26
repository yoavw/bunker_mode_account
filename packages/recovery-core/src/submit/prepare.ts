// R3 submission, step 1: turning a SIGNED operation (a fresh `signPlan` result or a downloaded `bunker-recovery-operation/1`) into a `ReadyOperation`: the ONLY thing the submission functions accept.
// This module signs nothing and sends nothing. It re-establishes, from the bytes alone and the CURRENT chain, everything that must hold before a real signature may leave the application:
//   offline   parse (strict), recomputed userOpHash and planHash, call shape (R2_SPEC section 1), signature valid for the stated authenticator over the RECOMPUTED hash (account format, low s), binding equal to the verified context;
//   on chain  chain id, genesis, canonical EntryPoint runtime, authenticator STILL active, nonce unchanged, implementation trusted, replacement/additions still unused, funding, fresh block still canonical;
//   session   replacement/addition authorities against the CURRENT exposure evidence and reservations (the operation's own reservation accounted for); an artifact's own claim of a previous override is NOT trusted,
//             a deliberately authorized operation needs a FRESH confirmation of the specific risk (`riskStatement`), then it follows the same path as any other.
// Result states distinguish `ready`, `needs-confirmation`, `stale-but-valid` (a genuine signature whose operation can no longer be submitted: nothing is lost, the signature stays recorded as exposure) and `invalid`.
import type { Address, Hex } from 'viem';
import type { ChainBinding } from '../session.ts';
import { risksOf } from '../plan/risk.ts';
import type { RiskConfirmation, Risk } from '../plan/risk.ts';
import { importOperationArtifact, inspectOperationArtifact, parseOperationArtifact } from '../artifact/operation.ts';
import type { OperationArtifact } from '../artifact/operation.ts';
import { sameAddress } from '../hex.ts';
import { freshChainChecks } from '../plan/verify.ts';
import type { VerifyFailure, VerifyOutcome } from '../plan/verify.ts';
import { revalidateAuthorities } from '../plan/eligibility.ts';
import type { SessionRef } from '../plan/reserve.ts';
import type { ChainReader } from '../rpc.ts';
import type { UnsignedOperation } from '../plan/canonical.ts';

/** a signed operation whose static verification passed; opaque to callers (frozen, registered in a module-private set) */
export interface SignedOperation {
  readonly binding: ChainBinding; readonly operation: Readonly<UnsignedOperation>; readonly signature: Hex; readonly userOpHash: Hex; readonly planHash: Hex;
  readonly authenticator: Address; readonly replacement: Address; readonly additions: readonly Address[]; readonly retirements: readonly Address[];
  readonly pinnedBlock: bigint; readonly pinnedBlockHash: Hex;
  /** [replacement, ...additions] with the methods the plan recorded (for a continuation) */ readonly replacementRecords: readonly { address: Address; method: 'pasted' | 'generated' | 'hardware'; path?: string }[];
}
/** a signed operation that ALSO passed the fresh chain and session checks (`prepareSubmission`): the only argument of the submission functions */
export interface ReadyOperation extends SignedOperation { readonly readyAt: { readonly block: bigint; readonly blockHash: Hex };
  /** the exact risk statements the user confirmed (lower-case address -> statement); a later change of the evidence makes the statement stale */ readonly confirmed: Readonly<Record<string, string>> }
const SIGNED = new WeakSet<object>(); const READY = new WeakSet<object>();
export const isSignedOperation = (x: unknown): x is SignedOperation => typeof x === 'object' && x !== null && SIGNED.has(x);
export const isReadyOperation = (x: unknown): x is ReadyOperation => typeof x === 'object' && x !== null && READY.has(x);

export type StaticFailure = { code: string; detail: string };
/** offline verification of a signed artifact against the verified context; never throws */
export async function verifySignedOperation(input: string | Uint8Array | OperationArtifact, context: ChainBinding): Promise<{ ok: true; op: SignedOperation; artifact: OperationArtifact } | { ok: false; failures: StaticFailure[]; artifact?: OperationArtifact }> {
  let a: OperationArtifact;
  try { a = typeof input === 'object' && !(input instanceof Uint8Array) ? input : parseOperationArtifact(input); }
  catch (e) { return { ok: false, failures: [{ code: 'unparseable', detail: `the operation artifact could not be parsed (${e instanceof Error ? e.message.slice(0, 160) : 'error'})` }] }; }
  const failures: StaticFailure[] = [];
  const b = a.binding;
  if (b.chainId !== context.chainId || b.genesisHash.toLowerCase() !== context.genesisHash.toLowerCase() || !sameAddress(b.entryPoint, context.entryPoint) || !sameAddress(b.account, context.account)) failures.push({ code: 'binding-mismatch', detail: 'the artifact is bound to another chain identity, EntryPoint or account than the verified context: it is foreign evidence and is never submitted here' });
  const ins = await inspectOperationArtifact(a);
  for (const r of ins.shape.reasons) failures.push(r);
  if (!ins.signature.present) failures.push({ code: 'unsigned', detail: 'the artifact carries no signature' });
  else if (!ins.signature.valid || !ins.signature.normalized) failures.push({ code: 'signature-invalid', detail: `the signature is not valid for the stated authenticator over the recomputed userOpHash (${ins.signature.problem ?? 'invalid'})` });
  if (failures.length || !ins.decoded || !ins.recomputedUserOpHash || !ins.recomputedPlanHash) return { ok: false, failures, artifact: a };
  const { signature: _s, ...unsigned } = a.operation; void _s;
  const op: SignedOperation = Object.freeze({ binding: Object.freeze({ ...b }), operation: Object.freeze({ ...unsigned }), signature: ins.signature.normalized!, userOpHash: ins.recomputedUserOpHash, planHash: ins.recomputedPlanHash, authenticator: a.plan.authenticator,
    replacement: ins.decoded.replacement, additions: Object.freeze([...ins.decoded.additions]), retirements: Object.freeze([...ins.decoded.retirements]), pinnedBlock: a.plan.pinnedBlock, pinnedBlockHash: a.plan.pinnedBlockHash, replacementRecords: Object.freeze(a.plan.replacements.map((r) => Object.freeze({ ...r }))) });
  SIGNED.add(op);
  return { ok: true, op, artifact: a };
}

// the risk statement and its presentation live in plan/risk.ts (shared with the signing-side resume module; submission code cannot import src/sign)
export { riskStatement, structuredRisk, risksOf } from '../plan/risk.ts';
export type { RiskConfirmation, Risk, RiskEvidenceItem, StructuredRisk } from '../plan/risk.ts';

export type ReadinessState = 'ready' | 'needs-confirmation' | 'stale-but-valid' | 'invalid';
export interface Readiness {
  state: ReadinessState; signatureValid: boolean;
  op?: SignedOperation; ready?: ReadyOperation;
  /** `invalid`: offline failures; `stale-but-valid` / `needs-confirmation`: the chain/session reasons */
  failures: StaticFailure[]; chain?: VerifyOutcome; risks: Risk[];
  /** the signature is recorded as exposure evidence of its signer whatever happens here */
  exposureRecorded: boolean; note: string;
}
const STALE_CODES = new Set(['stale-nonce', 'authenticator-not-active', 'implementation-untrusted', 'replacement-no-longer-fresh', 'funding-insufficient', 'address-reserved']);
export interface PrepareOptions { reader: ChainReader; context: ChainBinding; session: SessionRef; source?: string; confirmations?: readonly RiskConfirmation[] }
const NOTE = 'A stale or refused operation is NOT evidence that the signature does not exist: it stays recorded as exposure evidence of its signer.';
/** `ready` only when everything above holds NOW. Records the imported operation (and its exposure evidence) in the session first, whatever the outcome. */
export async function prepareSubmission(input: string | Uint8Array | OperationArtifact, o: PrepareOptions): Promise<Readiness> {
  const st = await verifySignedOperation(input, o.context);
  // import into the session FIRST: exposure evidence (classified) and the plan record are kept whatever the verdict
  const imp = await importOperationArtifact(st.ok ? st.artifact : (typeof input === 'object' && !(input instanceof Uint8Array) ? input : (st.artifact ?? input)), { session: o.session.state, context: o.context, source: o.source ?? 'prepareSubmission' });
  o.session.state = imp.session;
  if (!st.ok) return { state: 'invalid', signatureValid: imp.signatureValid, failures: st.failures, risks: [], exposureRecorded: imp.exposureRecorded, note: NOTE };
  const op = st.op; const failures: StaticFailure[] = [];
  const chain: VerifyOutcome = { ok: true, failures: [], checks: [], userOpHash: op.userOpHash, freshBlock: null };
  await freshChainChecks(o.reader, { binding: op.binding, authenticator: op.authenticator, fresh: [op.replacement, ...op.additions], operation: op.operation }, chain);
  chain.ok = chain.failures.length === 0;
  const stale = chain.failures.filter((f: VerifyFailure) => STALE_CODES.has(f.code)); const hard = chain.failures.filter((f) => !STALE_CODES.has(f.code));
  const risks = risksOf(op, o.session);
  // reservations of OTHER plans and exposure evidence now, against fresh confirmations of the SPECIFIC risk (never the artifact's own claim)
  const given = (o.confirmations ?? []).filter((c) => risks.some((r) => sameAddress(r.address, c.address) && c.statement === r.statement));
  const rec = revalidateAuthorities({ planHash: op.planHash, replacement: { address: op.replacement }, additions: op.additions.map((address) => ({ address })), overrides: { exposure: [] } }, o.session.state, given.map((c) => ({ address: c.address, reason: `fresh confirmation: ${c.statement.slice(0, 200)}` })));
  const unconfirmed = rec.filter((r) => r.code === 'address-exposed'); const reserved = rec.filter((r) => r.code !== 'address-exposed');
  for (const f of hard) failures.push({ code: f.code, detail: f.detail });
  for (const f of stale) failures.push({ code: f.code, detail: f.detail });
  for (const r of reserved) failures.push({ code: r.code, detail: r.detail });
  if (hard.length) return { state: 'invalid', signatureValid: true, op, chain, failures, risks, exposureRecorded: imp.exposureRecorded, note: `${NOTE} (the chain identity, the EntryPoint or the implementation could not be established: nothing is submitted)` };
  if (stale.length || reserved.length) return { state: 'stale-but-valid', signatureValid: true, op, chain, failures, risks, exposureRecorded: imp.exposureRecorded, note: NOTE };
  if (unconfirmed.length) { for (const r of unconfirmed) failures.push({ code: r.code, detail: r.detail }); return { state: 'needs-confirmation', signatureValid: true, op, chain, failures, risks, exposureRecorded: imp.exposureRecorded, note: 'a replacement/addition has recorded exposure evidence: submitting needs a FRESH confirmation of that specific risk (RiskConfirmation with the exact statement); an assertion inside an imported artifact is never trusted' }; }
  const head = chain.freshBlock!;
  const ready: ReadyOperation = Object.freeze({ ...op, readyAt: Object.freeze({ block: head.number, blockHash: head.hash }), confirmed: Object.freeze(Object.fromEntries(given.map((c) => [c.address.toLowerCase(), c.statement]))) });
  SIGNED.add(ready); READY.add(ready);
  return { state: 'ready', signatureValid: true, op, ready, chain, failures: [], risks, exposureRecorded: imp.exposureRecorded, note: 'ready for submission; acceptance by a bundler is not execution' };
}

export interface SendGuard { reader: ChainReader; session: SessionRef }
/**
 * The relevant checks AGAIN immediately before anything is sent (R3 review sections 2 and 3): fresh chain identity / EntryPoint runtime / authenticator / nonce / implementation / funding / canonical fresh block, and
 * the replacement/addition authorities against the CURRENT session exposure and reservations (a confirmation counts only while the evidence it confirmed is unchanged).
 */
export async function guardBeforeSend(op: ReadyOperation, g: SendGuard): Promise<{ ok: true } | { ok: false; failures: StaticFailure[] }> {
  const chain: VerifyOutcome = { ok: true, failures: [], checks: [], userOpHash: op.userOpHash, freshBlock: null };
  await freshChainChecks(g.reader, { binding: op.binding, authenticator: op.authenticator, fresh: [op.replacement, ...op.additions], operation: op.operation }, chain);
  const failures: StaticFailure[] = chain.failures.map((f) => ({ code: f.code, detail: f.detail }));
  const risks = risksOf(op, g.session);
  const given = risks.filter((r) => op.confirmed[r.address.toLowerCase()] === r.statement).map((r) => ({ address: r.address, reason: `fresh confirmation: ${r.statement.slice(0, 200)}` }));
  for (const r of revalidateAuthorities({ planHash: op.planHash, replacement: { address: op.replacement }, additions: op.additions.map((address) => ({ address })), overrides: { exposure: [] } }, g.session.state, given)) failures.push({ code: r.code, detail: r.detail });
  return failures.length ? { ok: false, failures } : { ok: true };
}
