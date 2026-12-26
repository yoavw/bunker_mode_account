// R3b: the ONLY application module that reaches the submission subpath of recovery-core (`@bunker/recovery-core/submit`; the build gate enforces it). It never builds an operation, never names a
// submission method and never talks to the network itself: it wires the reviewed R3a library (prepare, bundler, direct, completion) to the in-memory state of the running page. A REAL signature leaves
// this page only through two library calls: the bundler send (to the bundler endpoint the user typed) and the raw broadcast of the outer transaction (to the submission RPC the user typed).
// Nothing here is persisted: the submission key (direct mode) lives in memory only, the ledger holds the exact outer bytes in memory and offers them as a download.
import { RecoveryError, exposureByAddress, importKeystore } from '@bunker/recovery-core';
import type { Eip1193Provider } from '@bunker/recovery-core';
import type { Address, Hex } from 'viem';
import type { OperationArtifact } from '@bunker/recovery-core/artifact';
import { parseOperationArtifact, serializeOperationArtifact } from '@bunker/recovery-core/artifact';
import {
  EXTERNAL_WALLET_DISCLOSURE_TEXT, EXTERNAL_WALLET_LIMITS_TEXT, LocalOuterSigner, SubmissionLedger, bundlerStatus, checkDirectFeasibility, checkExternalSubmitter, findInclusion, importSubmission, outerStatus, prepareExternalSubmission, prepareSubmission, reconcileExternalSubmission, replaceOuterFees, retransmitDirect, submitDirect, submitToBundler, submitViaExternalWallet, verifyCompletion, verifySignedOperation,
} from '@bunker/recovery-core/submit';
import type { ExternalPrepared, ExternalPrepareResult, ExternalReconciliation, ExternalSendResult, ExternalSubmitterReport } from '@bunker/recovery-core/submit';
import type { BundlerSendResult, BundlerStatus, CompletionResult, DirectFeasibility, DirectResult, ReadyOperation, Readiness, RiskConfirmation, SignedOperation } from '@bunker/recovery-core/submit';
import { primaryEndpointText, submissionClient } from './chain.ts';
import { bindingOf, P, sessionRef } from './plan-state.ts';
import { notify, state } from './state.ts';
import { workerFactory, workerSupported } from './worker.ts';

export type Method = 'bundler' | 'direct' | 'wallet';
/** one signed operation this page can submit and verify: from this page's signing, or resumed from a downloaded file */
export interface Subject {
  userOpHash: Hex; planHash: Hex; artifact: OperationArtifact; source: string;
  readiness: Readiness | null; ready: ReadyOperation | null; ledger: SubmissionLedger;
  confirmations: RiskConfirmation[];
  /** what happened, newest last (informational; the ledger is the record of disclosures) */
  bundlerLog: { at: string; destination: string; result: BundlerSendResult }[];
  directLog: { at: string; action: string; destination: string; result: DirectResult }[];
  /** R5b: requests handed to the user's own wallet (external-wallet submission) and the last reconciliation against the chain */
  extLog: { at: string; result: ExternalSendResult }[]; extRecon: ExternalReconciliation | null;
  /** the last status the bundler / chain reported */
  status: { at: string; bundler: BundlerStatus | null; inclusion: { found: boolean; transactionHash?: Hex; blockNumber?: bigint; note?: string }; outer?: { state: string; detail: string; txHash?: Hex } } | null;
  completion: CompletionResult | null;
}
export interface SubmitState {
  method: Method; bundlerUrl: string; submitUrl: string; outerGas: string;
  /** optional outer-transaction fee choices (wei): the tip of the FIRST broadcast, and explicit fees of a replacement (empty: automatic / the minimum bump) */ outerTip: string; replaceMaxFee: string; replaceTip: string;
  signer: LocalOuterSigner | null; signerOrigin: 'generated' | 'imported' | null; backupVerified: boolean; backupSkipped: boolean;
  feasibility: { for: string; at: string; result: DirectFeasibility } | null;
  subjects: Map<string, Subject>; selected: string | null;
  /** R5b: the external-wallet submission mode (in memory only) */
  ext: ExtWalletState;
}
export interface ExtWalletState {
  provider: Eip1193Provider | null; label: string;
  /** a note for the user when the wallet changed its account, disconnected or the report became stale */ note: string | null;
  report: { for: string; at: string; result: ExternalSubmitterReport } | null;
  prepared: { for: string; at: string; prepared: ExternalPrepared } | null;
  /** R6b: bumped by every (re)connection, disconnection, invalidation and every preflight START: the result of a preflight is applied only if no newer one started and the wallet/account/network did not change meanwhile (a late answer is dropped) */
  epoch: number;
  /** R6b: a wallet send request is pending in the wallet. Nothing of the connection layer (events, timeouts, re-connection) may cancel, replace or imply anything about it. */
  sendPending: boolean;
}
const loopback = (): boolean => typeof location !== 'undefined' && /^https?:$/.test(location.protocol);
export const S: SubmitState = { method: 'bundler', bundlerUrl: '', submitUrl: '', outerGas: '', outerTip: '', replaceMaxFee: '', replaceTip: '', signer: null, signerOrigin: null, backupVerified: false, backupSkipped: false, feasibility: null, subjects: new Map(), selected: null, ext: { provider: null, label: '', note: null, report: null, prepared: null, epoch: 0, sendPending: false } };
/** the suggested paths when the page is served by the loopback server (`/bundler`, `/rpc-submit`); in direct-file mode the user types a URL */
export const suggestedBundler = (): string => (loopback() ? '/bundler' : '');
export const suggestedSubmit = (): string => (loopback() && primaryEndpointText() === '/rpc' ? '/rpc-submit' : '');
const now = (): string => new Date().toISOString();
const need = <T>(v: T | null | undefined, what: string): T => { if (v === null || v === undefined) throw new RecoveryError('not-available', what); return v; };

// ---- subjects ---------------------------------------------------------------------------------------------------------------------------
export function subjectFor(artifact: OperationArtifact, source: string): Subject {
  const have = S.subjects.get(artifact.userOpHash.toLowerCase()); if (have) { if (artifact.operation.signature) have.artifact = artifact; return have; }
  const b = need(bindingOf(), 'check the account first');
  const s: Subject = { userOpHash: artifact.userOpHash, planHash: artifact.plan.planHash, artifact, source, readiness: null, ready: null, ledger: new SubmissionLedger(b, artifact.userOpHash), confirmations: [], bundlerLog: [], directLog: [], extLog: [], extRecon: null, status: null, completion: null };
  S.subjects.set(artifact.userOpHash.toLowerCase(), s); S.selected = artifact.userOpHash.toLowerCase();   // the newest signed (or resumed) operation is the one the next steps work on
  return s;
}
/** signed operations of this page become subjects (idempotent) */
export function syncSubjects(): Subject[] {
  if (bindingOf()) for (const [, v] of P.signed) subjectFor(v.artifact, v.source);
  return [...S.subjects.values()];
}
export const selectedSubject = (): Subject | null => { syncSubjects(); return (S.selected ? S.subjects.get(S.selected) : undefined) ?? [...S.subjects.values()][0] ?? null; };
export const serializeSigned = (s: Subject): string => serializeOperationArtifact(s.artifact);
/** a signed operation of the library form (works without the chain being fresh: used for completion and for stale operations) */
export async function signedOf(s: Subject): Promise<SignedOperation> {
  const r = await verifySignedOperation(s.artifact, need(bindingOf(), 'no checked account'));
  if (!r.ok) throw new RecoveryError('operation-invalid', r.failures.map((f) => f.detail).join('; '));
  return r.op;
}

// ---- preparation / resume ----------------------------------------------------------------------------------------------------------------
/** verifies a signed operation (a fresh signing result or a downloaded file) against the chain and the session NOW. Needs no signer and no original authority. */
export async function prepare(s: Subject, confirmations: readonly RiskConfirmation[] = s.confirmations): Promise<Readiness> {
  const v = need(state.verified, 'check the account first'); const b = need(bindingOf(), 'no checked account'); const ref = need(sessionRef(), 'no session');
  const r = await prepareSubmission(s.artifact, { reader: v.reader, context: b, session: ref, source: s.source, confirmations });
  s.readiness = r; s.ready = r.ready ?? null; s.confirmations = [...confirmations]; return r;
}
/** a downloaded file (text) becomes a subject and is prepared: valid / stale-but-valid / invalid / needs-confirmation */
export async function resumeFromText(text: string, source: string): Promise<{ subject: Subject | null; readiness: Readiness }> {
  const v = need(state.verified, 'check the account first'); const b = need(bindingOf(), 'no checked account'); const ref = need(sessionRef(), 'no session');
  const r = await prepareSubmission(text, { reader: v.reader, context: b, session: ref, source });
  if (r.state === 'invalid' && !r.op) return { subject: null, readiness: r };      // not even parseable for this account: nothing to keep (its exposure was recorded)
  let artifact: OperationArtifact; try { artifact = parseOperationArtifact(text); } catch { return { subject: null, readiness: r }; }
  const s = subjectFor(artifact, source); s.readiness = r; s.ready = r.ready ?? null; S.selected = s.userOpHash.toLowerCase(); return { subject: s, readiness: r };
}

// ---- bundler -----------------------------------------------------------------------------------------------------------------------------
export async function sendBundler(s: Subject, url: string): Promise<BundlerSendResult> {
  const ready = need(s.ready, 'the operation is not ready: check it first'); const v = need(state.verified, 'no checked account'); const ref = need(sessionRef(), 'no session');
  const client = submissionClient(url);
  const r = await submitToBundler(ready, client, s.ledger, { reader: v.reader, session: ref });
  s.bundlerLog.push({ at: now(), destination: client.label, result: r }); return r;
}
export async function checkStatus(s: Subject, bundlerUrl: string | null): Promise<NonNullable<Subject['status']>> {
  const v = need(state.verified, 'no checked account'); const op = await signedOf(s);
  let bundler: BundlerStatus | null = null; if (bundlerUrl) bundler = await bundlerStatus(s.userOpHash, submissionClient(bundlerUrl));
  const head = await v.reader.getBlock('latest'); const newest = s.ledger.newestOuter();
  const hint = bundler?.state === 'included-reported' ? bundler.transactionHash : undefined;
  const inc = await findInclusion(v.reader, op, head.number, { hints: { ...(hint ? { txHash: hint } : newest ? { txHash: newest.txHash } : {}) } });
  const out = newest ? await outerStatus(v.reader, s.ledger, newest) : undefined;
  const st = { at: now(), bundler, inclusion: inc.log ? { found: true, transactionHash: inc.log.transactionHash, blockNumber: inc.log.blockNumber, ...(inc.note ? { note: inc.note } : {}) } : { found: false, ...(inc.note ? { note: inc.note } : {}) }, ...(out ? { outer: out } : {}) };
  s.status = st; return st;
}

// ---- direct ------------------------------------------------------------------------------------------------------------------------------
export function knownAuthorityAddresses(): string[] {
  const out = new Set<string>(); const add = (a?: string) => { if (a) out.add(a.toLowerCase()); };
  for (const a of state.discovery?.authorities ?? []) add(a.address);
  for (const r of state.access) for (const e of r.entries) add(e.address);
  add(P.draft.authenticator?.address); add(P.draft.replacement.choice?.address); for (const x of P.draft.additions) add(x.choice?.address); for (const r of P.draft.retirements) add(r);
  for (const s of S.subjects.values()) { add(s.artifact.plan.authenticator); for (const r of s.artifact.plan.replacements) add(r.address); for (const r of s.artifact.plan.retirements) add(r); }
  const ref = sessionRef(); if (ref) for (const k of exposureByAddress(ref.state).keys()) add(k);
  return [...out];
}
const scheduleOf = (): string | undefined => (P.draft.gas.schedule === 'prague' ? 'ethereum-prague-eip2929-eip2200-eip3529' : P.draft.gas.schedule === 'eip8037' ? 'amsterdam-eip8037-state-gas' : undefined);
const wei = (t: string, what: string): bigint | undefined => { const x = t.trim(); if (x === '') return undefined; if (!/^\d{1,24}$/.test(x)) throw new RecoveryError('bad-fee', `${what}: enter a whole number of wei`); return BigInt(x); };
const explicitGas = (): bigint | undefined => { const t = S.outerGas.trim(); return /^\d{5,9}$/.test(t) ? BigInt(t) : undefined; };
/** outer-transaction feasibility for an operation (UNSIGNED or signed): needs no signature and sends nothing. Run BEFORE the recovery authority is asked to sign when direct submission is chosen. */
export async function feasibility(operation: Parameters<typeof checkDirectFeasibility>[0]['operation'], key: string, ledger?: SubmissionLedger): Promise<DirectFeasibility> {
  const v = need(state.verified, 'no checked account'); const b = need(bindingOf(), 'no checked account'); const signer = need(S.signer, 'create or import the submission key first');
  const sch = scheduleOf(), gas = explicitGas();
  const r = await checkDirectFeasibility({ reader: v.reader, binding: b, operation, eoa: signer.address, authorities: knownAuthorityAddresses(), ...(sch ? { schedule: sch } : {}), ...(gas !== undefined ? { explicitOuterGas: gas } : {}), ...(ledger ? { ledger } : {}) });
  S.feasibility = { for: key, at: now(), result: r }; return r;
}
export const submitRpcUrl = (): string => S.submitUrl.trim() || suggestedSubmit() || primaryEndpointText();
export async function broadcast(s: Subject): Promise<DirectResult> {
  const ready = need(s.ready, 'the operation is not ready: check it first'); const v = need(state.verified, 'no checked account'); const ref = need(sessionRef(), 'no session'); const signer = need(S.signer, 'the submission key is not loaded');
  const rpc = submissionClient(submitRpcUrl()); const sch = scheduleOf(), gas = explicitGas(); const tip = wei(S.outerTip, 'outer tip');
  const r = await submitDirect(ready, signer, rpc, v.reader, s.ledger, { reader: v.reader, session: ref }, { authorities: knownAuthorityAddresses(), ...(sch ? { schedule: sch } : {}), ...(gas !== undefined ? { explicitOuterGas: gas } : {}), ...(tip !== undefined ? { fees: { maxPriorityFeePerGas: tip } } : {}) });
  s.directLog.push({ at: now(), action: 'broadcast', destination: rpc.label, result: r }); return r;
}
export async function retransmit(s: Subject): Promise<DirectResult> {
  const ready = need(s.ready, 'the operation is not ready: check it first'); const v = need(state.verified, 'no checked account'); const ref = need(sessionRef(), 'no session');
  const rpc = submissionClient(submitRpcUrl());
  const r = await retransmitDirect(ready, rpc, v.reader, s.ledger, { reader: v.reader, session: ref }); s.directLog.push({ at: now(), action: 'retransmit identical bytes', destination: rpc.label, result: r }); return r;
}
export async function replaceFees(s: Subject): Promise<DirectResult> {
  const ready = need(s.ready, 'the operation is not ready: check it first'); const v = need(state.verified, 'no checked account'); const ref = need(sessionRef(), 'no session'); const signer = need(S.signer, 'the submission key is not loaded: import it again (it is only the key that paid the outer gas, never a recovery authority)');
  const rpc = submissionClient(submitRpcUrl());
  const mf = wei(S.replaceMaxFee, 'replacement max fee'), tp = wei(S.replaceTip, 'replacement tip');
  if ((mf === undefined) !== (tp === undefined)) throw new RecoveryError('bad-fee', 'give both the replacement max fee and tip, or neither (empty: the minimum 12.5% bump)');
  const r = await replaceOuterFees(ready, signer, rpc, v.reader, s.ledger, { reader: v.reader, session: ref }, mf !== undefined && tp !== undefined ? { maxFeePerGas: mf, maxPriorityFeePerGas: tp } : undefined); s.directLog.push({ at: now(), action: 'fee replacement (same nonce, same calldata)', destination: rpc.label, result: r }); return r;
}
/** the held outer transaction bytes of the ledger as a downloadable submission file (`bunker-recovery-submission/1`) */
export const exportLedger = (s: Subject): string => s.ledger.exportJson();
export async function adoptLedgerText(s: Subject, text: string): Promise<{ adopted: number; refused: { index: number; reason: string }[]; senders: Address[] }> {
  const op = await signedOf(s); const r = await importSubmission(text, op, S.signer ? { eoa: S.signer.address } : {});
  for (const t of r.ledger.outer) s.ledger.addOuter(t); return { adopted: r.adopted, refused: r.refused, senders: r.senders };
}

// ---- the submission key (direct mode) -------------------------------------------------------------------------------------------------------
export function generateSigner(): LocalOuterSigner { forgetSigner(); const k = LocalOuterSigner.generate(); S.signer = k; S.signerOrigin = 'generated'; S.backupVerified = false; S.backupSkipped = false; S.feasibility = null; return k; }
export function importSignerFromKeyText(text: string): LocalOuterSigner { const k = LocalOuterSigner.fromRawKeyText(text); forgetSigner(); S.signer = k; S.signerOrigin = 'imported'; S.backupVerified = true; S.backupSkipped = false; S.feasibility = null; return k; }
export async function importSignerFromKeystore(text: string, password: string): Promise<LocalOuterSigner> {
  let key; try { key = await importKeystore(text, password, workerSupported() ? { workerFactory } : {}); } catch (e) { if (workerSupported()) key = await importKeystore(text, password); else throw e; }
  const k = LocalOuterSigner.fromPrivateKey(key.privateKey); forgetSigner(); S.signer = k; S.signerOrigin = 'imported'; S.backupVerified = true; S.backupSkipped = false; S.feasibility = null; return k;
}
export function forgetSigner(): void { S.signer?.dispose(); S.signer = null; S.signerOrigin = null; S.backupVerified = false; S.backupSkipped = false; S.feasibility = null; }
export function signerKeystore(password: string): { json: string; address: Address } { return need(S.signer, 'no submission key').exportKeystore(password, { note: 'Bunker recovery submission EOA (gas only: not a recovery authority)' }); }

// ---- completion --------------------------------------------------------------------------------------------------------------------------
export async function completion(s: Subject, required: number): Promise<CompletionResult> {
  const v = need(state.verified, 'no checked account'); const op = await signedOf(s); const d = state.discovery;
  const newest = s.ledger.newestOuter(); const bundlerHint = s.status?.bundler?.state === 'included-reported' ? s.status.bundler.transactionHash : undefined;
  const hint = bundlerHint ?? s.extRecon?.completionHint?.txHash ?? s.status?.inclusion.transactionHash ?? newest?.txHash;
  const r = await verifyCompletion({ reader: v.reader, op, requiredConfirmations: required, ...(hint ? { hints: { txHash: hint } } : {}),
    ...(d ? { knownAuthorities: d.authorities.map((a) => a.address), discovery: { completeness: d.completeness, canonicality: d.canonicality, conditions: d.conditions.map((c) => c.text), incompleteReasons: d.incompleteReasons } } : {}) });
  s.completion = r; return r;
}

// ---- R5b: external-wallet submission ("Pay with my existing wallet") ----------------------------------------------------------------------------
// The wallet's selected account is an ordinary gas payer, never a recovery authority. Everything is done by the reviewed recovery-core module (`submit/external.ts`): the preflight BEFORE any Bunker signature
// exists (it asks the wallet only for its accounts and its network), the independently verified request, the final guard and preflight immediately before the request, honest outcomes (an error is never "nothing
// was sent"; a timeout is ambiguous) and the reconciliation against the chain. No new Bunker signature is ever requested in this mode; the same signed operation can go through a bundler or a local gas key.
export { EXTERNAL_WALLET_DISCLOSURE_TEXT, EXTERNAL_WALLET_LIMITS_TEXT };
/** how long the page waits for the wallet's answer before the outcome is shown as ambiguous (not as a failure): the user may need time to confirm */
export const EXT_WAIT_MS = 600_000;
export function extConnected(provider: Eip1193Provider, label: string): void { S.ext = { provider, label, note: null, report: null, prepared: null, epoch: S.ext.epoch + 1, sendPending: S.ext.sendPending }; S.feasibility = null; }
export function extDisconnect(note: string | null = null): void { S.ext = { provider: null, label: '', note, report: null, prepared: null, epoch: S.ext.epoch + 1, sendPending: S.ext.sendPending }; }
/** the wallet changed its account or network, or the reviewed request is otherwise stale: what was checked or prepared is dropped (nothing was sent) */
export function extInvalidate(note: string): void { S.ext.report = null; S.ext.prepared = null; S.ext.note = note; S.ext.epoch += 1; }
/** preflight on the PLANNED, unsigned operation: no signature exists, none is sent. The wallet is asked only for its accounts and its network. */
export async function extPreflight(operation: Parameters<typeof checkDirectFeasibility>[0]['operation'], key: string): Promise<ExternalSubmitterReport> {
  const provider = need(S.ext.provider, 'connect your wallet first'); const v = need(state.verified, 'no checked account'); const b = need(bindingOf(), 'no checked account');
  const sch = scheduleOf(), gas = explicitGas(); const mine = ++S.ext.epoch;
  const r = await checkExternalSubmitter({ provider, reader: v.reader, binding: b, operation, authorities: knownAuthorityAddresses(), ...(sch ? { schedule: sch } : {}), ...(gas !== undefined ? { explicitOuterGas: gas } : {}) });
  // a LATE answer (the wallet was slow; meanwhile another preflight started, the account or network changed, or another wallet was connected) is not applied: it describes a state that no longer applies
  if (S.ext.provider !== provider || S.ext.epoch !== mine) return r;
  S.ext.report = { for: key, at: now(), result: r }; return r;
}
/** builds and independently verifies the exact request for the SIGNED operation (nothing but the two preflight queries reaches the wallet) */
export async function extPrepare(s: Subject): Promise<ExternalPrepareResult> {
  const ready = need(s.ready, 'the operation is not ready: check it first'); const provider = need(S.ext.provider, 'connect your wallet first'); const v = need(state.verified, 'no checked account'); const ref = need(sessionRef(), 'no session');
  const sch = scheduleOf(), gas = explicitGas();
  const r = await prepareExternalSubmission(ready, { provider, reader: v.reader, guard: { reader: v.reader, session: ref }, authorities: knownAuthorityAddresses(), ...(sch ? { schedule: sch } : {}), ...(gas !== undefined ? { explicitOuterGas: gas } : {}) });
  S.ext.prepared = r.state === 'prepared' ? { for: s.userOpHash, at: now(), prepared: r.prepared } : null; if (r.state === 'refused') S.ext.report = null; return r;
}
/** the ONE request to the wallet. The core repeats the final guard and the preflight first (a changed account, network, funding or delegation refuses); a timeout or any error other than the user's own rejection is AMBIGUOUS */
export async function extSend(s: Subject): Promise<ExternalSendResult> {
  const prep = need(S.ext.prepared, 'prepare and review the request first'); if (prep.for !== s.userOpHash) throw new RecoveryError('not-available', 'the prepared request belongs to another operation');
  const provider = need(S.ext.provider, 'connect your wallet first'); const v = need(state.verified, 'no checked account'); const ref = need(sessionRef(), 'no session');
  const sch = scheduleOf(), gas = explicitGas();
  S.ext.sendPending = true; notify();   // the connection controls disappear while the request is pending
  let r: ExternalSendResult;
  try { r = await submitViaExternalWallet(prep.prepared, { provider, reader: v.reader, guard: { reader: v.reader, session: ref }, ledger: s.ledger, authorities: knownAuthorityAddresses(), requestTimeoutMs: EXT_WAIT_MS, ...(sch ? { schedule: sch } : {}), ...(gas !== undefined ? { explicitOuterGas: gas } : {}) }); }
  finally { S.ext.sendPending = false; notify(); }
  s.extLog.push({ at: now(), result: r }); if (r.state !== 'refused') S.ext.prepared = null; return r;
}
/** read-only: what the chain says about the request(s) the wallet received (hash, UserOperation event, bounded block scan) */
export async function extReconcile(s: Subject): Promise<ExternalReconciliation> {
  const v = need(state.verified, 'no checked account'); const op = await signedOf(s);
  const r = await reconcileExternalSubmission({ reader: v.reader, op, ledger: s.ledger }); s.extRecon = r; return r;
}
