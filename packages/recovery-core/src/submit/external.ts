// R5a EXTERNAL-WALLET direct submission: `EntryPoint.handleOps([op], beneficiary)` sent through the user's own wallet (an EIP-1193 provider, `eth_sendTransaction`). The wallet's selected account is an ordinary gas payer; it is
// NOT the Bunker authenticator and never needs the recovery key. This is the THIRD place where the real signature leaves the application (inside the `data` of the transaction request handed to the wallet). Rules:
//   * PREFLIGHT (`checkExternalSubmitter`) needs no recovery signature and sends none: it asks the provider only `eth_accounts` and `eth_chainId` (never `eth_requestAccounts`, never a network or account change), and reads
//     everything else through OUR reader. It judges: the selected account, the ACTUAL network (must equal the target; a mismatch is reported, never "fixed"), an ordinary non-delegated EOA (EntryPoint v0.9 reverts a
//     handleOps from a caller with code: Reentrancy(), observed on a real chain), balance against OUR ESTIMATE of the outer cost (computed with a worst-case dummy signature; a feasibility check only, the wallet chooses the actual fees), and SEPARATION from the Bunker authorities.
//     Separation is decided conservatively: the submitter must not be the account, the EntryPoint, the authenticator, the replacement, any addition/retirement, any known authority, or any address with a recorded key
//     state in the account. There is NO override: an overlap is a refusal, not a warning (decision R5a-1, see R5A_STATUS.md).
//   * `prepareExternalSubmission` (needs a ReadyOperation) builds the exact request {from,to,data,value,gas?}, verifies the calldata INDEPENDENTLY (byte-for-byte re-encoding of exactly this signed operation, alone), and
//     exposes it for review. Nothing has been sent. `submitViaExternalWallet` re-runs the final guard and the preflight immediately before `eth_sendTransaction` (an account or network change in between refuses).
//   * The real signature enters ONLY the params of that one request, to the wallet the user chose; the ledger records the disclosure BEFORE the request. The wallet may forward it to its own RPC / simulation service;
//     the application cannot control that (`EXTERNAL_WALLET_DISCLOSURE_TEXT`).
//   * No serialized signed outer transaction is available in this mode: exact-serialized retransmission is NOT offered or claimed. This module never requests another Bunker signature and imports no signing module.
//   * A wallet answer is NOT chain evidence. EIP-1193 4001 (the user rejected the request) is `rejected-by-wallet`: the wallet REPORTS the rejection of the outer request and returned no hash, but the recovery signature was already
//     handed to it (and may have been forwarded to its RPC / simulation services): the disclosure stays recorded and the authority stays potentially exposed. It never proves that nothing was broadcast. Every other error and a
//     timeout is `ambiguous`. Only observing the chain resolves either (a reconciliation that finds nothing says `no-transaction-found`: a bounded observation, not "not sent")
//     (`reconcileExternalSubmission`: by hash, then by the UserOperationEvent, then by a bounded scan of the submitter's handleOps transactions).
import { decodeEventLog, parseAbi } from 'viem';
import type { Address, Hex } from 'viem';
import { WALLET_READ_TIMEOUT_MS, currentAccounts } from '../eip1193.ts';
import type { Eip1193Provider } from '../eip1193.ts';
import { encodeHandleOps, encodeKeys, decodeKeyState } from '../abi.ts';
import { recommendFunding } from '../amount.ts';
import type { FundingRecommendation } from '../amount.ts';
import { RecoveryError } from '../errors.ts';
import { eip7702DelegateOfCode } from '../hash.ts';
import { sameAddress } from '../hex.ts';
import { computeFees, maxAuthorizedFee } from '../plan/gas.ts';
import type { FeePolicy } from '../plan/gas.ts';
import { toPacked } from '../plan/operation.ts';
import type { UnsignedOperation } from '../plan/canonical.ts';
import type { ChainReader, LogEntry } from '../rpc.ts';
import type { ChainBinding } from '../session.ts';
import { findInclusion } from './complete.ts';
import { outerGasBound } from './direct.ts';
import type { FeasibilityCheck } from './direct.ts';
import { verifyHandleOpsData } from './ledger.ts';
import type { ExternalAttempt, SubmissionLedger } from './ledger.ts';
import { guardBeforeSend, isReadyOperation } from './prepare.ts';
import type { ReadyOperation, SendGuard, SignedOperation } from './prepare.ts';

/** shown BEFORE the user chooses this mode, and recorded with the disclosure; the application cannot enforce anything inside a third-party wallet */
export const EXTERNAL_WALLET_DISCLOSURE_TEXT = 'Pay with my existing wallet: the real, signed UserOperation (the recovery signature) is placed inside the transaction request that this page hands to your wallet. Your wallet may forward that request, and therefore the signature, even if you then reject the request, to its own RPC provider or to a transaction-simulation or security service. This application cannot see or prevent that. The signature authorizes only this one reviewed operation on this one chain and account, but anyone who receives it can submit that operation. Nothing is sent to the wallet while the operation is being prepared or checked; only this final request carries the signature. Choose a bundler or a local gas key instead if you want tighter control over where the signature goes.';
/** the semantic limits of this mode, to be shown with the choice */
export const EXTERNAL_WALLET_LIMITS_TEXT = 'The wallet signs and broadcasts the outer transaction itself: this application does not receive the serialized signed transaction and cannot re-send those exact bytes. The wallet manages its own nonce and may replace, speed up or cancel the transaction. What happened is established from the chain (transaction hash, UserOperation event, receipt), not from the wallet\'s answer. The request carries a gas-limit suggestion and no fee fields: the wallet chooses the outer fees and shows them to you for approval. If the outer transaction fails, is rejected (a rejection does not undo the disclosure and is not proof that nothing was broadcast) or needs a higher fee, the recovery signature is NOT requested again: the same signed operation can be submitted through a bundler or a local gas key after the state has been reconciled.';
export const EXTERNAL_WALLET_LABEL = 'external wallet (EIP-1193 eth_sendTransaction)';

const lc = (x: string): string => x.toLowerCase();
const errText = (e: unknown): string => (e instanceof Error ? e.message.slice(0, 120) : String(e).slice(0, 120));
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const quantity = (n: bigint): Hex => `0x${n.toString(16)}`;
const TOPIC_UOE: Hex = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
const uoeAbi = parseAbi(['event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)']);
function withTimeout<T>(p: Promise<T>, ms: number | undefined, what: string): Promise<T> {
  if (!ms || ms <= 0) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new RecoveryError('timeout', `${what} did not answer within ${ms} ms`)), ms); });
  return Promise.race([p, t]).finally(() => { if (timer) clearTimeout(timer); });
}

// ---- preflight ----------------------------------------------------------------------------------------------------------------------------
export interface ExternalSubmitterInput {
  provider: Eip1193Provider; reader: ChainReader; binding: ChainBinding;
  /** the operation as planned: the SIGNATURE IS NOT NEEDED (the cost is computed with a worst-case dummy signature) */
  operation: UnsignedOperation;
  /** the recovery authorities the application knows of (authenticator, replacements, additions, retirements, discovered, exposed): the submitter must be none of them */
  authorities: Iterable<string>;
  /** the account the user reviewed: when set, a different selected account is a failure (`account-changed`) */
  expectedSubmitter?: Address;
  schedule?: string; explicitOuterGas?: bigint; fees?: FeePolicy;
  /** timeout of each provider query (default WALLET_READ_TIMEOUT_MS = 20 000 ms: read requests only; the send request has its own, much longer wait) */ providerTimeoutMs?: number;
}
export interface ExternalSubmitterReport {
  ready: boolean; problems: string[]; checks: FeasibilityCheck[];
  /** the selected account (first of eth_accounts), if the provider exposes one */ submitter?: Address; accounts: Address[];
  /** the network the WALLET reports (eth_chainId) and the target */ providerChainId?: bigint; targetChainId: number;
  gasLimit?: bigint; maxFeePerGas?: bigint; /** (b) OUR ESTIMATE of the outer transaction cost (gas limit x an estimated fee per gas): used only for the feasibility check, it constrains nothing */ worstCaseCost?: bigint; /** (a) the maximum UserOperation fee authorized by the recovery signature (enforced by the account / EntryPoint), exact wei */ maxUserOperationFee?: bigint; balance?: bigint; funding?: FundingRecommendation;
  /** the submitter's transactions the node holds beyond the mined ones (the wallet's own queue is not visible): informational */ pendingTransactions?: bigint;
  /** what this preflight sent to the provider: only these two read-only methods */ providerMethods: string[];
  /** always true: no signature of any kind was requested or sent */ sentNothing: true; note: string;
}
/**
 * Preflight of the external submitter, usable BEFORE any Bunker signature exists. Provider queries: `eth_accounts`, `eth_chainId` only. Everything else is read through the application's own reader.
 * A failing provider query is a failed check, never an exception.
 */
export async function checkExternalSubmitter(p: ExternalSubmitterInput): Promise<ExternalSubmitterReport> {
  const checks: FeasibilityCheck[] = []; const add = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail });
  const b = p.binding; const methods: string[] = [];
  const out: ExternalSubmitterReport = { ready: false, problems: [], checks, accounts: [], targetChainId: b.chainId, providerMethods: methods, sentNothing: true,
    note: 'Nothing was requested from the wallet except the selected account and its network; no signature exists or was sent.' };
  const ask = <T>(method: string, f: () => Promise<T>): Promise<T> => { methods.push(method); return withTimeout(f(), p.providerTimeoutMs ?? WALLET_READ_TIMEOUT_MS, `the wallet (${method})`); };
  // 1. selected account (no prompt: eth_accounts)
  let submitter: Address | undefined;
  try {
    out.accounts = await ask('eth_accounts', () => currentAccounts(p.provider));
    submitter = out.accounts[0];
    if (!submitter) add('account', false, 'the wallet exposes no account to this page: connect it first (the page must ask explicitly; this check never prompts)');
    else { out.submitter = submitter; add('account', true, `the wallet's selected account is ${submitter}`); }
  } catch (e) { add('account', false, `the wallet's accounts could not be read (${errText(e)})`); }
  if (submitter && p.expectedSubmitter && !sameAddress(submitter, p.expectedSubmitter)) add('account-changed', false, `the wallet's selected account is now ${submitter}, not the reviewed ${p.expectedSubmitter}: nothing is requested; review the new account first`);
  // 2. the ACTUAL network of the wallet: never switched, only compared
  try {
    const raw = await ask('eth_chainId', () => p.provider.request({ method: 'eth_chainId' }));
    if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{1,16}$/.test(raw)) add('network', false, 'the wallet returned an invalid chain id');
    else { out.providerChainId = BigInt(raw); add('network', out.providerChainId === BigInt(b.chainId), out.providerChainId === BigInt(b.chainId) ? `the wallet is on the target chain ${b.chainId}` : `the wallet is on chain ${out.providerChainId}, the target is chain ${b.chainId}: switch the network IN THE WALLET yourself (this page never switches it), then check again`); }
  } catch (e) { add('network', false, `the wallet's network could not be read (${errText(e)})`); }
  // 3. the chain-side facts about the selected account, from OUR reader
  if (submitter) {
    if (sameAddress(submitter, b.account) || sameAddress(submitter, b.entryPoint)) add('submitter-identity', false, 'the selected account is the Bunker account or the EntryPoint'); else add('submitter-identity', true, 'the selected account is neither the account nor the EntryPoint');
    const known = [...p.authorities].filter((a) => sameAddress(a, submitter!));
    if (known.length || sameAddress(submitter, p.operation.sender)) add('separation', false, 'the selected account is, or is listed with, a Bunker recovery authority of this account (authenticator, replacement, addition, retirement or a known authority): a gas-paying wallet must be a DIFFERENT key. Select another account in the wallet');
    else add('separation', true, 'the selected account is not a known recovery authority');
    try {
      const code = await p.reader.getCode(submitter, 'latest');
      if (code === '0x') add('eoa-code', true, 'the selected account has no code (a plain, non-delegated account)');
      else if (eip7702DelegateOfCode(code)) add('eoa-code', false, 'the selected account is EIP-7702 DELEGATED: EntryPoint v0.9 handleOps reverts for a caller that has code (observed on a real chain: Reentrancy()); select a plain account');
      else add('eoa-code', false, 'the selected account holds contract code (a smart-contract wallet): EntryPoint v0.9 refuses handleOps from it; select a plain account');
    } catch (e) { add('eoa-code', false, `its code could not be read (${errText(e)})`); }
    try {
      const st = decodeKeyState(await p.reader.call(b.account, encodeKeys(submitter), 'latest'));
      add('not-account-key', st === 0, st === 0 ? 'the selected account has never been an authority of this Bunker account' : `the selected account is (or was) an authority of this Bunker account (state ${st}): it must be a different key`);
    } catch (e) { add('not-account-key', false, `keys(selected account) could not be read (${errText(e)})`); }
  }
  out.maxUserOperationFee = maxAuthorizedFee(p.operation);
  // 4. conservative outer gas and maximum cost, WITHOUT the real signature (worst-case dummy signature inside outerGasBound)
  let gasLimit: bigint | undefined;
  try { gasLimit = outerGasBound(p.operation, { ...(p.schedule !== undefined ? { schedule: p.schedule } : {}), ...(p.explicitOuterGas !== undefined ? { explicit: p.explicitOuterGas } : {}) }).gasLimit; out.gasLimit = gasLimit; add('gas-bound', true, `conservative outer gas limit ${gasLimit}`); }
  catch (e) { add('gas-bound', false, (e as Error).message); }
  if (submitter) {
    try {
      const head = await p.reader.getBlock('latest'); let tip: bigint | undefined; try { tip = await p.reader.maxPriorityFeePerGas(); } catch { tip = undefined; }
      const f = computeFees(head.baseFeePerGas ?? 1_000_000_000n, tip, p.fees); out.maxFeePerGas = f.maxFeePerGas;
      const bal = await p.reader.getBalance(submitter, 'latest'); out.balance = bal;
      if (gasLimit !== undefined) {
        out.worstCaseCost = gasLimit * f.maxFeePerGas; const ok = bal >= out.worstCaseCost;
        if (!ok) out.funding = recommendFunding(out.worstCaseCost, bal);
        add('funding', ok, ok ? `balance ${bal} wei covers OUR ESTIMATE of the outer transaction cost ${out.worstCaseCost} wei (gas limit ${gasLimit} x maxFeePerGas ${f.maxFeePerGas}), used only for this feasibility check; it does not constrain the wallet, which chooses the actual outer fees and shows them for approval` : `the selected account holds ${bal} wei but our estimate of the outer transaction cost is ${out.worstCaseCost} wei (the wallet chooses the actual fees): send at least ${out.funding!.recommendedEth} ETH more (exactly needed: ${out.funding!.exactEth} ETH)`);
      }
    } catch (e) { add('funding', false, `fees or balance could not be established (${errText(e)})`); }
    try {
      const [latest, pending] = await Promise.all([p.reader.getTransactionCount(submitter, 'latest'), p.reader.getTransactionCount(submitter, 'pending')]);
      out.pendingTransactions = pending > latest ? pending - latest : 0n;
      add('pending', true, out.pendingTransactions > 0n ? `the node holds ${out.pendingTransactions} pending transaction(s) of this account: the wallet queues the new transaction behind them` : 'no pending transactions of this account are visible to the node');
    } catch (e) { add('pending', true, `pending transactions could not be read (${errText(e)}); informational only`); }
  }
  out.problems = checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`); out.ready = out.problems.length === 0;
  return out;
}

// ---- the exact request ----------------------------------------------------------------------------------------------------------------
export interface ExternalTxRequest { readonly from: Address; readonly to: Address; readonly data: Hex; readonly value: '0x0'; readonly gas?: Hex }
export interface ExternalRequestReview {
  /** everything the user must be able to read before the wallet is asked */
  submitter: Address; destination: Address; value: '0x0'; beneficiary: Address; userOpHash: Hex; calldataBytes: number; gasLimit: bigint | undefined; /** (b) estimate only, see the report */ worstCaseCost: bigint | undefined; /** (a) authorized by the signature, exact wei */ maxUserOperationFee: bigint; /** the request carries a `gas` suggestion (when gasLimit is defined and not omitted) and NO fee fields: (c) the actual outer fee is chosen and approved in the wallet */ requestCarriesGas: boolean; chainId: number;
  /** true: the calldata was re-encoded independently from the signed operation and equals the request's data byte for byte */ calldataVerified: true;
  /** the disclosure caveat and the semantic limits of this mode (always shown with the choice) */ disclosure: string; limits: string;
}
export interface ExternalPrepared { readonly request: ExternalTxRequest; readonly op: ReadyOperation; readonly submitter: Address; readonly beneficiary: Address; readonly report: ExternalSubmitterReport; readonly review: ExternalRequestReview; readonly wallet: string }
const PREPARED = new WeakSet<object>();
export const isExternalPrepared = (x: unknown): x is ExternalPrepared => typeof x === 'object' && x !== null && PREPARED.has(x);
export type ExternalPrepareResult = { state: 'prepared'; prepared: ExternalPrepared } | { state: 'refused'; detail: string; failures?: { code: string; detail: string }[]; report?: ExternalSubmitterReport };
export interface ExternalOptions {
  provider: Eip1193Provider; reader: ChainReader; guard: SendGuard; ledger?: SubmissionLedger;
  authorities: Iterable<string>; /** default: the submitting account */ beneficiary?: Address;
  schedule?: string; explicitOuterGas?: bigint; fees?: FeePolicy; /** omit the `gas` field and let the wallet estimate (it then estimates with the REAL signature through ITS provider) */ omitGas?: boolean;
  providerTimeoutMs?: number; wallet?: string;
}
const authoritiesOf = (op: ReadyOperation, extra: Iterable<string>): string[] => [op.authenticator, op.replacement, ...op.additions, ...op.retirements, ...extra];

/** Builds and independently verifies the exact transaction request for the reviewed, signed operation; nothing is sent to the wallet beyond the two read-only preflight queries. */
export async function prepareExternalSubmission(op: ReadyOperation, o: ExternalOptions): Promise<ExternalPrepareResult> {
  if (!isReadyOperation(op)) throw new RecoveryError('not-ready', 'only an operation that passed prepareSubmission can be submitted');
  const g = await guardBeforeSend(op, o.guard); if (!g.ok) return { state: 'refused', detail: 'the operation no longer passes the checks required before submission', failures: g.failures };
  const report = await checkExternalSubmitter({ provider: o.provider, reader: o.reader, binding: op.binding, operation: op.operation, authorities: authoritiesOf(op, o.authorities), ...(o.schedule !== undefined ? { schedule: o.schedule } : {}), ...(o.explicitOuterGas !== undefined ? { explicitOuterGas: o.explicitOuterGas } : {}), ...(o.fees ? { fees: o.fees } : {}), ...(o.providerTimeoutMs ? { providerTimeoutMs: o.providerTimeoutMs } : {}) });
  if (!report.ready || !report.submitter) return { state: 'refused', detail: `the external wallet is not ready: ${report.problems.join('; ')}`, report };
  const beneficiary = o.beneficiary ?? report.submitter;
  const data = encodeHandleOps([{ ...toPacked(op.operation, op.signature), signature: op.signature }], beneficiary);
  const v = verifyHandleOpsData(data, op);
  if (!v.ok || !sameAddress(v.beneficiary, beneficiary)) return { state: 'refused', detail: `the request calldata failed independent verification (${v.ok ? 'beneficiary differs' : v.reason}): nothing was requested` };
  const request: ExternalTxRequest = Object.freeze({ from: report.submitter, to: op.binding.entryPoint, data, value: '0x0' as const, ...(!o.omitGas && report.gasLimit !== undefined ? { gas: quantity(report.gasLimit) } : {}) });
  const review: ExternalRequestReview = Object.freeze({ submitter: report.submitter, destination: op.binding.entryPoint, value: '0x0' as const, beneficiary, userOpHash: op.userOpHash, calldataBytes: (data.length - 2) / 2, gasLimit: report.gasLimit, worstCaseCost: report.worstCaseCost, maxUserOperationFee: maxAuthorizedFee(op.operation), requestCarriesGas: 'gas' in request, chainId: op.binding.chainId, calldataVerified: true as const, disclosure: EXTERNAL_WALLET_DISCLOSURE_TEXT, limits: EXTERNAL_WALLET_LIMITS_TEXT });
  const prepared: ExternalPrepared = Object.freeze({ request, op, submitter: report.submitter, beneficiary, report, review, wallet: o.wallet ?? EXTERNAL_WALLET_LABEL });
  PREPARED.add(prepared);
  return { state: 'prepared', prepared };
}

// ---- the request ----------------------------------------------------------------------------------------------------------------------
export type ExternalSendState = 'submitted' | 'rejected-by-wallet' | 'ambiguous' | 'refused' | 'busy';
export interface ExternalSendResult {
  state: ExternalSendState; detail: string; txHash?: Hex; errorCode?: number; request?: ExternalTxRequest; attempt?: ExternalAttempt;
  failures?: { code: string; detail: string }[]; report?: ExternalSubmitterReport;
  /** always `not-available`: the serialized signed outer transaction never reaches this application; exact retransmission is neither offered nor claimed */ retransmission: 'not-available';
  /** always false: this mode never asks for another Bunker signature */ requestsBunkerSignature: false;
  /** true whenever the request reached the wallet (the disclosure is recorded before the request): a rejection or an error does not undo it */ signatureDisclosedToWallet?: true;
}
const base = { retransmission: 'not-available' as const, requestsBunkerSignature: false as const };
const busy = new Set<string>();
/** the plain-language account of an EIP-1193 4001 on the outer request (also the ledger detail) */
export const REJECTED_DETAIL = 'the wallet reports that the user rejected the transaction request (EIP-1193 4001) and returned no transaction hash. The recovery signature was nevertheless already handed to the wallet inside that request and may have been forwarded to its RPC, simulation or security services: it stays recorded as disclosed and the recovery authority must still be considered potentially exposed. A rejection is not proof that no transaction was broadcast: the chain is the evidence (check by the operation hash). The signed operation is kept and can be submitted by a bundler, a local gas-paying key or another wallet request after that check; no new recovery signature is needed';
const codeOf = (e: unknown): number | undefined => { const c = (e as { code?: unknown } | null)?.code; return typeof c === 'number' ? c : typeof c === 'string' && /^-?\d+$/.test(c) ? Number(c) : undefined; };
/**
 * Asks the wallet to send the verified request. Immediately before the request: the final guard (chain, nonce, authenticator, authorities, funding) and the preflight again; an account or network change since the
 * review refuses. The disclosure of the real signature is recorded in the ledger BEFORE the request. Outcomes: `submitted` (a hash: not an inclusion), `rejected-by-wallet` (4001 only: a report by the wallet, NOT proof that nothing was broadcast; the signature was already disclosed to it), `ambiguous` (anything else, incl. a timeout).
 */
export async function submitViaExternalWallet(prepared: ExternalPrepared, o: ExternalOptions & { ledger: SubmissionLedger; /** how long to wait for the wallet's answer (default 600 000 ms: 10 minutes; the UI should say "still waiting, you can keep waiting", a timeout stays ambiguous); a timeout is `ambiguous` */ requestTimeoutMs?: number }): Promise<ExternalSendResult> {
  if (!isExternalPrepared(prepared)) throw new RecoveryError('not-prepared', 'only a request returned by prepareExternalSubmission can be sent');
  const op = prepared.op; const key = lc(prepared.submitter);
  if (busy.has(key)) return { state: 'busy', detail: 'another external-wallet submission of this account is in progress', ...base };
  busy.add(key);
  try {
    const open = o.ledger.external.filter((a) => (a.outcome === 'submitted' || a.outcome === 'ambiguous') && !a.resolved);
    if (open.length) return { state: 'refused', detail: `an earlier external-wallet request for this operation is unresolved (${open.map((a) => a.outcome).join(', ')}): reconcile it against the chain first (reconcileExternalSubmission); a second transaction is not created over an unknown one`, ...base };
    const g = await guardBeforeSend(op, o.guard); if (!g.ok) return { state: 'refused', detail: 'the operation no longer passes the checks required before submission', failures: g.failures, ...base };
    const report = await checkExternalSubmitter({ provider: o.provider, reader: o.reader, binding: op.binding, operation: op.operation, authorities: authoritiesOf(op, o.authorities), expectedSubmitter: prepared.submitter, ...(o.schedule !== undefined ? { schedule: o.schedule } : {}), ...(o.explicitOuterGas !== undefined ? { explicitOuterGas: o.explicitOuterGas } : {}), ...(o.fees ? { fees: o.fees } : {}), ...(o.providerTimeoutMs ? { providerTimeoutMs: o.providerTimeoutMs } : {}) });
    if (!report.ready || !report.submitter || !sameAddress(report.submitter, prepared.submitter)) return { state: 'refused', detail: `the conditions changed after the review: ${report.problems.join('; ') || 'the selected account differs'}: nothing was requested`, report, ...base };
    let headAtRequest: bigint | undefined; let nonceAtRequest: bigint | undefined;
    try { headAtRequest = (await o.reader.getBlock('latest')).number; } catch { /* the search then starts at the operation's pinned block */ }
    try { nonceAtRequest = await o.reader.getTransactionCount(prepared.submitter, 'pending'); } catch { /* informational */ }
    const attempt: ExternalAttempt = { id: o.ledger.external.length + 1, submitter: prepared.submitter, wallet: prepared.wallet, request: { ...prepared.request }, outcome: 'attempting', detail: 'the request is being handed to the wallet', ...(headAtRequest !== undefined ? { headAtRequest } : {}), ...(nonceAtRequest !== undefined ? { nonceAtRequest } : {}) };
    o.ledger.external.push(attempt);
    o.ledger.disclose({ destination: prepared.wallet, method: 'external-wallet-send', userOpHash: op.userOpHash });   // recorded BEFORE the real signature leaves
    try {
      const r = await withTimeout(o.provider.request({ method: 'eth_sendTransaction', params: [{ ...prepared.request }] }), o.requestTimeoutMs ?? 600_000, 'the wallet');
      if (typeof r === 'string' && TX_HASH.test(r)) { attempt.outcome = 'submitted'; attempt.txHash = r.toLowerCase() as Hex; attempt.detail = 'the wallet returned a transaction hash (not an inclusion)'; return { state: 'submitted', detail: attempt.detail, txHash: attempt.txHash, request: prepared.request, attempt, signatureDisclosedToWallet: true, ...base }; }
      attempt.outcome = 'ambiguous'; attempt.detail = 'the wallet answered without a valid transaction hash: the transaction may or may not have been sent'; return { state: 'ambiguous', detail: attempt.detail, request: prepared.request, attempt, signatureDisclosedToWallet: true, ...base };
    } catch (e) {
      const code = codeOf(e); if (code !== undefined) attempt.errorCode = code;
      if (code === 4001) { attempt.outcome = 'rejected-by-wallet'; attempt.detail = REJECTED_DETAIL; return { state: 'rejected-by-wallet', detail: attempt.detail, errorCode: 4001, request: prepared.request, attempt, signatureDisclosedToWallet: true, ...base }; }
      attempt.outcome = 'ambiguous'; attempt.detail = `the wallet reported an error (${errText(e)}${code !== undefined ? `, code ${code}` : ''}): an error does NOT prove that nothing was sent; reconcile against the chain`;
      return { state: 'ambiguous', detail: attempt.detail, ...(code !== undefined ? { errorCode: code } : {}), request: prepared.request, attempt, signatureDisclosedToWallet: true, ...base };
    }
  } finally { busy.delete(key); }
}

// ---- reconciliation ---------------------------------------------------------------------------------------------------------------------
export type ExternalState = 'no-transaction-found' | 'ambiguous' | 'pending' | 'included' | 'reverted' | 'replaced' | 'dropped';
export interface ExternalVerification {
  txHash: Hex; /** the transaction that carried the operation: its sender, destination, value and calldata as read from the chain and checked here */
  sender: Address; destination: Address | null; value: bigint | undefined; beneficiary?: Address;
  senderIsSubmitter: boolean | undefined; destinationIsEntryPoint: boolean; valueIsZero: boolean | undefined; calldataCarriesOperation: boolean; /** the calldata names exactly this signed operation (alone in handleOps) */
  receipt?: { status: 'success' | 'reverted'; blockNumber: bigint; blockHash: Hex; blockStillCanonical: boolean };
  event?: { found: boolean; success?: boolean; actualGasCost?: bigint };
  problems: string[];
}
export interface ExternalReconciliation {
  state: ExternalState; detail: string; txHash?: Hex;
  /** the wallet returned another hash than the one that was mined (a wallet-managed replacement / speed-up) */ replacedHash?: boolean;
  verification?: ExternalVerification;
  candidates: { txHash: Hex; status: 'mined' | 'pending' | 'unknown' }[];
  scan: { fromBlock: bigint; toBlock: bigint; complete: boolean; method: string[] };
  /** may the SAME signed operation be submitted another way now? (`allowed`: yes; `allowed-with-acknowledgement`: the outer transaction may still be alive; `wait`: it is pending; `not-needed`: it was included). Never a new Bunker signature. */
  fallback: 'not-needed' | 'wait' | 'allowed' | 'allowed-with-acknowledgement'; next: string;
  /** after `included`: pass this to verifyCompletion for the key-state verification */ completionHint?: { txHash: Hex };
  exactRetransmissionClaimed: false; requestsBunkerSignature: false;
}
export interface ReconcileInput {
  reader: ChainReader; op: SignedOperation; ledger?: SubmissionLedger;
  /** a transaction hash the wallet returned (also taken from the ledger's attempts) and the submitter (default: the ledger's attempts) */ txHash?: Hex; submitter?: Address;
  /** first block of the bounded searches (default: the earliest head recorded at a request, else the operation's pinned block) */ sinceBlock?: bigint; maxEventScanBlocks?: bigint; /** blocks whose transactions are inspected (default 300) */ maxBlockScan?: number;
}
async function inspectCarrier(reader: ChainReader, op: SignedOperation, txHash: Hex, submitter: Address | undefined): Promise<{ status: 'mined' | 'pending' | 'unknown'; v?: ExternalVerification; nonce?: bigint }> {
  const [tx, rc] = await Promise.all([reader.getTransaction(txHash), reader.getTransactionReceipt(txHash)]);
  if (!tx && !rc) return { status: 'unknown' };
  const problems: string[] = [];
  const from = (tx?.from ?? rc!.from) as Address; const to = tx ? tx.to : rc!.to;
  const dest = !!to && sameAddress(to, op.binding.entryPoint); if (!dest) problems.push('the transaction is not addressed to the EntryPoint');
  const data = tx ? verifyHandleOpsData(tx.input, op) : ({ ok: false, reason: 'the transaction body could not be read' } as const);
  if (!data.ok) problems.push(`calldata: ${data.reason}`);
  const valueIsZero = tx?.value === undefined ? undefined : tx.value === 0n; if (valueIsZero === false) problems.push('the transaction carries value');
  const sIs = submitter ? sameAddress(from, submitter) : undefined; if (sIs === false) problems.push(`the sender ${from} is not the wallet account ${submitter}`);
  const v: ExternalVerification = { txHash, sender: from, destination: to, value: tx?.value, ...(data.ok ? { beneficiary: data.beneficiary } : {}), senderIsSubmitter: sIs, destinationIsEntryPoint: dest, valueIsZero, calldataCarriesOperation: data.ok, problems };
  if (rc) {
    let still = false; try { const blk = await reader.getBlock(rc.blockNumber); const again = await reader.getTransactionReceipt(txHash); still = lc(blk.hash) === lc(rc.blockHash) && !!again && lc(again.blockHash) === lc(rc.blockHash); } catch { still = false; }
    v.receipt = { status: rc.status === 1 ? 'success' : 'reverted', blockNumber: rc.blockNumber, blockHash: rc.blockHash, blockStillCanonical: still };
    if (!still) problems.push('the including block could not be confirmed as canonical on a second read');
    const l: LogEntry | undefined = rc.logs.find((x) => sameAddress(x.address, op.binding.entryPoint) && lc(x.topics[0] ?? '') === TOPIC_UOE && lc(x.topics[1] ?? '') === lc(op.userOpHash));
    if (l) { try { const e = decodeEventLog({ abi: uoeAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }).args as { success: boolean; actualGasCost: bigint; sender: Address; nonce: bigint }; v.event = { found: true, success: e.success, actualGasCost: e.actualGasCost };
        if (!sameAddress(e.sender, op.binding.account) || e.nonce !== op.operation.nonce) { problems.push('the event names another sender or nonce than the operation'); v.event.found = false; } } catch { v.event = { found: false }; problems.push('the UserOperationEvent could not be decoded'); } }
    else v.event = { found: false };
    return { status: 'mined', v, nonce: tx?.nonce };
  }
  return { status: 'pending', v, ...(tx ? { nonce: tx.nonce } : {}) };
}
const FALLBACK_NEXT = 'the same signed operation can be submitted through a bundler or a local gas key (no new Bunker signature is requested)';
/**
 * Establishes from the CHAIN what happened to an external-wallet submission. Evidence order: the hash the wallet returned; the UserOperationEvent for the operation's hash (finds the operation whatever hash the wallet's
 * final transaction has: a wallet-managed speed-up changes it); a bounded scan of the blocks since the request for a handleOps transaction of the submitter that carries exactly this operation (finds a REVERTED one).
 * Every transaction found is verified: sender, destination, value, calldata, receipt, event. An error answer from the wallet is never evidence. Never requests a signature of any kind and offers no exact retransmission.
 */
export async function reconcileExternalSubmission(i: ReconcileInput): Promise<ExternalReconciliation> {
  const { reader, op } = i; const attempts = i.ledger?.external ?? [];
  const submitter = i.submitter ?? attempts[attempts.length - 1]?.submitter;
  const hashes = [...new Set([...(i.txHash ? [lc(i.txHash)] : []), ...attempts.flatMap((a) => (a.txHash ? [lc(a.txHash)] : []))])] as Hex[];
  const head = (await reader.getBlock('latest')).number;
  const since = i.sinceBlock ?? attempts.reduce<bigint | undefined>((m, a) => (a.headAtRequest !== undefined && (m === undefined || a.headAtRequest < m) ? a.headAtRequest : m), undefined) ?? op.pinnedBlock;
  const methods: string[] = []; const candidates: ExternalReconciliation['candidates'] = [];
  let included: { v: ExternalVerification } | undefined; let reverted: { v: ExternalVerification } | undefined; let pend: { v: ExternalVerification } | undefined; const mismatched: ExternalVerification[] = [];
  let complete = true;
  const finish = (r: Omit<ExternalReconciliation, 'candidates' | 'scan' | 'exactRetransmissionClaimed' | 'requestsBunkerSignature'>): ExternalReconciliation => {
    const res: ExternalReconciliation = { ...r, candidates, scan: { fromBlock: since, toBlock: head, complete, method: methods }, exactRetransmissionClaimed: false, requestsBunkerSignature: false };
    // `dropped` stays UNRESOLVED (the wallet may still hold or re-send the transaction: another request over it is refused); `replaced` and `no-transaction-found` can still be superseded by a later inclusion
    const resolved = r.state === 'included' || r.state === 'reverted' || r.state === 'no-transaction-found' || r.state === 'replaced' ? r.state : undefined;
    if (resolved) for (const a of attempts) if (a.outcome !== 'refused-before-request' && (!a.resolved || ((a.resolved === 'replaced' || a.resolved === 'no-transaction-found') && (resolved === 'included' || resolved === 'reverted')))) a.resolved = resolved;
    return res;
  };
  const consider = (c: Awaited<ReturnType<typeof inspectCarrier>>, hash: Hex): void => {
    if (!candidates.some((x) => lc(x.txHash) === lc(hash))) candidates.push({ txHash: hash, status: c.status });
    if (c.nonce !== undefined) for (const a of attempts) if (a.txHash && lc(a.txHash) === lc(hash)) a.observedNonce = c.nonce;
    const v = c.v; if (!v) return;
    if (c.status === 'mined' && v.event?.found && v.receipt?.status === 'success') { included ??= { v }; return; }
    if (c.status === 'mined' && v.receipt?.status === 'reverted' && v.calldataCarriesOperation) { reverted ??= { v }; return; }
    if (c.status === 'pending' && v.calldataCarriesOperation) { pend ??= { v }; return; }
    mismatched.push(v);
  };
  // 1. the hashes the wallet gave us
  if (hashes.length) methods.push('transaction hash');
  for (const h of hashes) { try { consider(await inspectCarrier(reader, op, h, submitter), h); } catch { candidates.push({ txHash: h, status: 'unknown' }); complete = false; } }
  // 2. the UserOperationEvent of this operation, wherever it is (a wallet-managed replacement has another hash)
  if (!included) {
    methods.push('UserOperationEvent');
    try {
      const inc = await findInclusion(reader, op, head, { hints: { fromBlock: since }, ...(i.maxEventScanBlocks ? { maxScanBlocks: i.maxEventScanBlocks } : {}) });
      if (!inc.complete) complete = false;
      if (inc.log) consider(await inspectCarrier(reader, op, inc.log.transactionHash, submitter), inc.log.transactionHash);
    } catch { complete = false; }
  }
  // 3. a REVERTED outer transaction leaves no event: bounded scan of the submitter's handleOps transactions since the request
  if (!included && !pend && submitter) {
    methods.push('submitter handleOps scan');
    const last = since + BigInt(i.maxBlockScan ?? 300) - 1n; const to = last < head ? last : head; if (to < head) complete = false;
    try {
      for (let n = since; n <= to && !included && !reverted; n++) {
        const b = await reader.getBlockTransactions(n); if (!b) continue;
        for (const t of b.transactions) if (sameAddress(t.from, submitter) && t.to && sameAddress(t.to, op.binding.entryPoint) && verifyHandleOpsData(t.input, op).ok) { consider(await inspectCarrier(reader, op, t.hash, submitter), t.hash); break; }
      }
    } catch { complete = false; }
  }
  // 4. the verdict
  const incV = (included as { v: ExternalVerification } | undefined)?.v; const revV = (reverted as { v: ExternalVerification } | undefined)?.v; const penV = (pend as { v: ExternalVerification } | undefined)?.v;
  if (incV) {
    const replacedHash = hashes.length > 0 && !hashes.includes(lc(incV.txHash) as Hex);
    const prob = incV.problems.length ? ` Problems: ${incV.problems.join('; ')}.` : '';
    return finish({ state: 'included', detail: `the operation was included in transaction ${incV.txHash} at block ${incV.receipt!.blockNumber} (outer transaction succeeded; the operation ${incV.event?.success ? 'executed successfully' : 'did NOT execute successfully: see verifyCompletion'}).${replacedHash ? ' The wallet returned a different hash: it replaced or sped up the transaction.' : ''}${prob}`,
      txHash: incV.txHash, ...(replacedHash ? { replacedHash } : {}), verification: incV, fallback: 'not-needed', next: 'verify the key states with verifyCompletion (hints.txHash)', completionHint: { txHash: incV.txHash } });
  }
  if (penV) return finish({ state: 'pending', detail: `transaction ${penV.txHash} is known to the node, not yet mined, and carries this operation`, txHash: penV.txHash, verification: penV, fallback: 'wait', next: 'wait for the wallet\'s transaction (the wallet may speed it up or cancel it); do not send the operation another way while it is alive' });
  if (revV) return finish({ state: 'reverted', detail: `the outer transaction ${revV.txHash} was mined at block ${revV.receipt!.blockNumber} and REVERTED: the operation did not execute`, txHash: revV.txHash, verification: revV, fallback: 'allowed', next: FALLBACK_NEXT });
  if (mismatched.length) return finish({ state: 'ambiguous', detail: `a transaction found for this submission does NOT carry exactly this operation (${mismatched.map((m) => `${m.txHash}: ${m.problems.join('; ') || 'not the operation'}`).join(' | ').slice(0, 400)})`, txHash: mismatched[0]!.txHash, verification: mismatched[0]!, fallback: 'allowed-with-acknowledgement', next: `inspect that transaction; then ${FALLBACK_NEXT}` });
  const lastOutcomes = attempts.map((a) => a.outcome);
  if (lastOutcomes.every((o) => o === 'rejected-by-wallet' || o === 'refused-before-request')) return finish({ state: 'no-transaction-found', detail: attempts.length ? `the wallet reported that the user rejected the request, and no transaction for this operation was found on the chain so far (blocks ${since} to ${head}${complete ? '' : ', range incomplete'}). This is an observation, not proof: the recovery signature was already disclosed to the wallet and the authority stays potentially exposed` : 'no external-wallet request was made for this operation, and no transaction for it was found on the chain so far', fallback: 'allowed', next: FALLBACK_NEXT });
  if (hashes.length) {
    let latest: bigint | undefined; if (submitter) { try { latest = await reader.getTransactionCount(submitter, 'latest'); } catch { complete = false; } }
    const nonce = attempts.reduce<bigint | undefined>((m, a) => { const n = a.observedNonce ?? a.nonceAtRequest; return n !== undefined && (m === undefined || n > m) ? n : m; }, undefined);
    if (latest !== undefined && nonce !== undefined && latest > nonce) return finish({ state: 'replaced', detail: `the wallet's transaction(s) ${hashes.join(', ')} are unknown to the node and the account's transaction count (${latest}) is past nonce ${nonce}: another transaction used the nonce (a wallet-managed replacement or cancellation) and none of the chain evidence carries this operation`, fallback: complete ? 'allowed' : 'allowed-with-acknowledgement', next: FALLBACK_NEXT });
    return finish({ state: 'dropped', detail: `the wallet's transaction(s) ${hashes.join(', ')} are unknown to the node and the nonce is not consumed: dropped, not yet propagated to this node, or still held by the wallet`, fallback: 'allowed-with-acknowledgement', next: `the wallet may still send it: check the wallet's activity first; ${FALLBACK_NEXT}` });
  }
  return finish({ state: 'ambiguous', detail: `the wallet reported an error or did not answer, so it is NOT known whether a transaction was sent; none was found on the chain in the searched range (blocks ${since} to ${head}${complete ? '' : ', range incomplete'}). It may still be pending in the wallet or at its node`, fallback: 'allowed-with-acknowledgement', next: `check the wallet's activity list; then ${FALLBACK_NEXT}` });
}
