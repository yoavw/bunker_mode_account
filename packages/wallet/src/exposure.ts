// Operation records and the key-exposure ledger, DERIVED from the journal (the journal is the only state; there is no second copy to disagree).
//
// Two views, because the security objective is about keys, not operations:
//   * OperationRecord per userOpHash: prepared → signing → signed → submitted → included → finalized (with unresolved sub-states).
//   * KeyExposure per signing address: possibly_exposed (a signing intent exists) → exposed_pending (a signature exists, disclosed or assumed
//     disclosed) → retired_observed (state 2 seen) → retired_final (state 2 read at a finalized block).
// A key that has ever had a signing intent is in the SIGNED SET and is never authorised again, whatever its on-chain state says.
// Every signed variant of an operation is retained until the signer is retired with the required finality (a bundler accepting a
// replacement does not make the superseded operation un-includable).
import type { Address, Hex } from 'viem';
import type { AppendOptions, Durability, JournalEntry, Store } from './journal.ts';

export type OpStatus =
  | 'void_signer_retired' | 'signing_rejected' | 'prepared' | 'signing' | 'signing_unresolved' | 'signed' | 'submitted' | 'included' | 'included_reverted_execution' | 'bundle_reverted' | 'reorged' | 'rotation_observed' | 'finalized' | 'abandoned_unsigned';
export type ExposureStatus = 'possibly_exposed' | 'exposed_pending' | 'retired_observed' | 'retired_final';

/** `kind` of a failed attempt: 'rejected' = the bundler answered with an explicit error (it received the signature and refused it); 'transport' = no answer (the request may or may not have arrived: the signature may have been disclosed) */
export interface OuterTx {
  txHash: Hex; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint;
  /** the EXACT serialized signed outer transaction, persisted BEFORE it was sent (absent in journals written before this was recorded: such a transaction cannot be retransmitted, only reconciled or replaced). Security-sensitive: it carries the operation's signature. */
  raw?: Hex; from?: Address; to?: Address; chainId?: number; gas?: bigint;
  /** origin of the RPC the attempt went to (no path, no key): attempts to different endpoints are separate attempts and none of them resolves another */
  endpoint?: string;
}
/** `kind` 'unknown' (direct channel): the outcome of the RPC call is not known (transport error, timeout, unclassified error): the transaction may be in the network. 'rejected': the RPC explicitly refused it. */
export interface SubmissionAttempt { channel: string; at: number; ok?: boolean; kind?: 'rejected' | 'transport' | 'mismatch' | 'unknown'; detail?: string; /** direct attempts: the outer transaction (nonce and fees), needed to replace it */ outer?: OuterTx; /** an identical-bytes resend of an earlier outer transaction (no new transaction was created) */ retransmit?: boolean }
/** A transaction of the submission EOA that is NOT a handleOps for an operation (deployment, EntryPoint deposit, sweep): recorded so that its nonce is never forgotten. */
export interface EoaTxOutcome { ok: boolean; kind?: 'rejected' | 'unknown'; detail?: string; endpoint?: string; resend?: boolean }
/**
 * `outcomes` keeps EVERY recorded result in order (an original send and any retransmission, to this or another RPC). `ok`/`kind` are derived MONOTONICALLY: ok = any attempt was accepted; kind = 'unknown'
 * as soon as any attempt had an unknown outcome. A later refusal never resolves an earlier possible disclosure. `sent` counts attempts (the first is the original send; resends add to it).
 */
export interface EoaTx { txHash: Hex; from: Address; nonce: number; chainId: number; purpose: string; to: Address; raw?: Hex; value?: bigint; dataHash?: Hex; at: number; ok?: boolean; kind?: 'rejected' | 'unknown'; detail?: string; outcomes: EoaTxOutcome[]; attempts: number }
export interface OperationRecord {
  userOpHash: Hex;
  status: OpStatus;
  signer: Address;
  next: Address;
  /** same nonce + same signer: all variants compete for one nonce, so at most one can be included */
  sender: Address;
  nonce: bigint;
  chainId: number;
  variantOf?: Hex;
  signature?: Hex;
  prepared: Record<string, unknown>;
  attempts: SubmissionAttempt[];
  inclusion?: { block: bigint; success: boolean; txHash?: Hex; actualGasCost?: bigint; actualGasUsed?: bigint };
  /** application execution outcome, kept separately from inclusion and from the signing key's retirement (the rotation happens in validation even when execution reverts) */
  execution?: 'succeeded' | 'reverted';
  /** how the signing attempt ended: 'pending' (intent recorded, no result), 'rejected' (definitive refusal: no signature exists), 'error' (unknown outcome), 'signed' */
  signing?: { intentAt: number; outcome: 'pending' | 'rejected' | 'error' | 'signed'; detail?: string };
  /** EVERY signing attempt for this operation, in order (the journal is append-only, so a later attempt never overwrites an earlier one). `signing` above is only the latest. */
  signingAttempts: SigningAttempt[];
  unresolvedReason?: string;
}
/** outcome: 'pending' = intent recorded, no result (outcome unknown); 'rejected' = definitive refusal on the device (no signature exists); 'error' = unknown outcome (transport/device failure); 'unusable' = the device answered but the signature does not recover to the requested key; 'signed' = a verified signature was stored */
export interface SigningAttempt { n: number; intentAt: number; endedAt?: number; signer: Address; signerId?: unknown; device?: string; outcome: 'pending' | 'rejected' | 'error' | 'unusable' | 'signed'; detail?: string; recovered?: Address }
export const signingAttemptText = (a: SigningAttempt): string => ({
  pending: 'no result recorded: OUTCOME UNKNOWN (a signature may exist outside this wallet)',
  rejected: 'REJECTED on the device: this attempt produced no signature',
  error: 'FAILED with an unknown outcome: a signature may exist outside this wallet',
  unusable: 'the device ANSWERED, but the signature did not recover to the requested key: unusable (a signing DID take place)',
  signed: 'signed: a verified signature was stored',
}[a.outcome]) + (a.recovered ? ` (recovered ${a.recovered})` : '') + (a.detail && a.outcome !== 'signed' ? ` [${a.detail.slice(0, 160)}]` : '');
export interface KeyExposure { address: Address; account?: Address; status: ExposureStatus; operations: Hex[]; since: number; retiredBlock?: bigint; /** how retired_final was established: 'tag' = protocol finality as reported by the RPC; 'depth' = a confirmation-depth heuristic */ finalBasis?: 'tag' | 'depth'; /** the account's implementation was not a known bunker implementation when last checked: no conclusion about this key's state */ implementationUnrecognized?: string;
  /** 'recovered_from_unusable_signature': this address is NOT the key that was asked to sign. It was recovered from a signature a device returned for the requested key (wrong seed/passphrase/device or a wrong address record), so it DID sign the digest locally. The signature was discarded and never submitted. Nothing says it belongs to this wallet. */
  source?: 'recovered_from_unusable_signature' }
/** `external` (journal format 2): a reservation of an address with NO derivation metadata (an externally supplied authority); the derivation fields are then absent. */
export interface Reservation { address: Address; role?: number; family?: number; index?: number; key?: number; chainId?: number; forOp?: Hex; at: number; external?: boolean }

/**
 * THE JOURNAL FORMAT (decision D10). Format 1 = every entry type that existed before the recovery-preparation work. Format 2 adds ONLY these additive record types:
 * `journal.format` (the marker), `authority.registered`, `export.recorded`, and id-less `key.reserved` (`external: true`). A writer appends `journal.format` {v: 2} immediately BEFORE the first
 * format-2 record (`appendV2`), so a journal that never used a new feature stays byte-for-byte a format-1 journal. Readers: this version refuses (JournalUnsupportedFormat) a journal whose marker
 * is newer than it understands, and `validateJournalContent` refuses unknown record types, so an IMPORT into an older implementation is refused rather than silently dropping records.
 * (A pre-format-2 CLI that merely OPENS a journal file does not validate content: it ignores the new records. None of them changes an exposure or reservation decision it makes: the
 * signing-safety records stay the original types, `sign.intent`/`op.signed`, see docs/recovery/R1B_STATUS.md.)
 */
export const JOURNAL_FORMAT = 2;
export class JournalUnsupportedFormat extends Error { constructor(readonly found: number) { super(`this journal is format ${found}, newer than this software understands (format ${JOURNAL_FORMAT}): refusing to interpret it. Use a newer version of the wallet`); this.name = 'JournalUnsupportedFormat'; } }
/** a known authority address that is NOT derived by this wallet, or a generated recovery key: public, non-secret metadata only */
export interface AuthorityRecord { address: Address; origin: 'external' | 'recovery-key' | 'discovered'; label?: string; at: number; account?: Address; forOp?: Hex; backupVerified?: boolean; note?: string }
/** the fact that a key was exported (never the key): no exposure flag, no claim about the confidentiality of the copy */
export interface ExportRecord { at: number; kind: 'keystore' | 'raw'; source: 'software-derived' | 'recovery-key'; address: Address; account?: Address; role?: string; path?: string; verified: boolean }

export interface Ledger {
  ops: Map<Hex, OperationRecord>;
  keys: Map<string, KeyExposure>;
  reservations: Map<string, Reservation>;
  /** transactions of the submission EOA other than a handleOps for an operation, by hash */
  eoaTxs: Map<Hex, EoaTx>;
  /** operations whose outcome is not known to be final: need attention at startup */
  unresolved: OperationRecord[];
  /** journal format 2: authorities without derivation metadata (external, recovery keys, discovered), by lower-case address */
  authorities: Map<string, AuthorityRecord>;
  /** journal format 2: non-secret key-export records */
  exports: ExportRecord[];
  /** the highest `journal.format` marker seen (1 when there is none) */
  format: number;
}
const lc = (s: string) => s.toLowerCase();

interface D { [k: string]: any }

export function deriveLedger(entries: readonly JournalEntry[]): Ledger {
  const ops = new Map<Hex, OperationRecord>();
  const keys = new Map<string, KeyExposure>();
  const reservations = new Map<string, Reservation>();
  const eoaTxs = new Map<Hex, EoaTx>();
  const authorities = new Map<string, AuthorityRecord>(); const exportsList: ExportRecord[] = []; let format = 1;
  // OBSERVATIONS (facts read from the chain at a block) from different contexts can be appended out of order: an older reading appended after a newer one must not undo it.
  // An observation carrying a block older than the newest one already applied to the same subject is ignored. (Entries without a block, from older journals, always apply.)
  const keyObs = new Map<string, bigint>(); const opObs = new Map<Hex, bigint>();
  const stale = (m: Map<any, bigint>, k: any, b: unknown): boolean => {
    if (b === undefined || b === null) return false;
    const n = BigInt(b as bigint); const cur = m.get(k);
    if (cur !== undefined && n < cur) return true;
    m.set(k, n); return false;
  };
  const touch = (addr: Address, status: ExposureStatus, op: Hex | undefined, at: number) => {
    const k = lc(addr);
    const cur = keys.get(k);
    const rank = { possibly_exposed: 0, exposed_pending: 1, retired_observed: 2, retired_final: 3 } as const;
    if (!cur) { keys.set(k, { address: addr, status, operations: op ? [op] : [], since: at }); return; }
    if (op && !cur.operations.includes(op)) cur.operations.push(op);
    if (rank[status] > rank[cur.status]) cur.status = status;
  };
  const endAttempt = (o: OperationRecord, at: number, outcome: SigningAttempt['outcome'], detail?: string, recovered?: Address) => {
    const a = [...o.signingAttempts].reverse().find((x) => x.outcome === 'pending'); if (!a) return;
    a.outcome = outcome; a.endedAt = at; if (detail) a.detail = detail; if (recovered) a.recovered = recovered;
  };
  for (const e of entries) {
    const d = e.data as D;
    switch (e.type) {
      case 'journal.format': { const v = Number(d.v); if (v > JOURNAL_FORMAT) throw new JournalUnsupportedFormat(v); if (v > format) format = v; break; }
      case 'authority.registered': { const k = lc(d.address); const prev = authorities.get(k); authorities.set(k, { ...(prev ?? {}), ...(d as AuthorityRecord), at: prev?.at ?? e.ts }); break; }
      case 'export.recorded': exportsList.push({ ...(d as ExportRecord), at: e.ts }); break;
      case 'key.reserved': reservations.set(lc(d.address), { ...(d as Reservation), at: e.ts }); break;
      case 'key.released': reservations.delete(lc(d.address)); break;
      case 'op.prepared': {
        // the SAME userOpHash prepared again (a retry after a rejection or a failure produces an identical operation when nothing it depends on changed): it is the same
        // operation, so nothing already recorded for it (signing attempts, signature, submissions, inclusion) may be reset
        const prev = ops.get(d.userOpHash);
        if (prev) { prev.prepared = d; if (prev.status === 'signing_rejected' || prev.status === 'abandoned_unsigned') prev.status = 'prepared'; break; }
        ops.set(d.userOpHash, { userOpHash: d.userOpHash, status: 'prepared', signer: d.signer, next: d.next, sender: d.sender, nonce: d.nonce, chainId: d.chainId, variantOf: d.variantOf, prepared: d, attempts: [], signingAttempts: [] });
        break;
      }
      case 'sign.intent': { const o = ops.get(d.userOpHash); if (o) { o.status = 'signing'; o.signing = { intentAt: e.ts, outcome: 'pending' }; o.signingAttempts.push({ n: o.signingAttempts.length + 1, intentAt: e.ts, signer: d.signer, signerId: d.signerId, device: d.device, outcome: 'pending' }); } touch(d.signer, 'possibly_exposed', d.userOpHash, e.ts); const k = keys.get(lc(d.signer)); if (k && o) k.account = o.sender; break; }
      case 'sign.cancelled': {
        // the device DEFINITIVELY refused THIS attempt (no signature was produced by it). That says nothing about an EARLIER attempt whose outcome is unknown
        // (disconnection, timeout, unusable answer): if one exists the operation and the key stay unresolved/possibly exposed, and nothing is released.
        const o = ops.get(d.userOpHash);
        const cur = o ? [...o.signingAttempts].reverse().find((x) => x.outcome === 'pending') : undefined;
        const earlierUncertain = !!o && o.signingAttempts.some((x) => x !== cur && ['pending', 'error', 'unusable'].includes(x.outcome));
        if (o) endAttempt(o, e.ts, 'rejected', d.reason);
        if (o && o.status === 'signing') {
          if (earlierUncertain) { o.status = 'signing_unresolved'; if (o.signing) { o.signing.outcome = 'error'; o.signing.detail = `the latest attempt was refused on the device, but an earlier attempt's outcome is unknown: ${o.signing.detail ?? ''}`.trim(); } }
          else if (o.signature) { o.status = o.attempts.length ? 'submitted' : 'signed'; if (o.signing) o.signing.outcome = 'signed'; } // an earlier verified signature still exists: a refused re-sign changes nothing about it
          else { o.status = 'signing_rejected'; if (o.signing) { o.signing.outcome = 'rejected'; o.signing.detail = d.reason; } }
        }
        const k = keys.get(lc(d.signer));
        if (k && k.status === 'possibly_exposed' && !earlierUncertain && !o?.signature) { k.operations = k.operations.filter((h) => h !== d.userOpHash); if (k.operations.length === 0) keys.delete(lc(d.signer)); }
        break;
      }
      case 'sign.error': { const o = ops.get(d.userOpHash); if (o?.signing) { o.signing.outcome = 'error'; o.signing.detail = d.error; } if (o) endAttempt(o, e.ts, 'error', d.error); break; }
      case 'sign.unusable': { const o = ops.get(d.userOpHash); if (o?.signing) { o.signing.outcome = 'error'; o.signing.detail = `unusable signature: ${d.reason}${d.recovered ? ` (recovers to ${d.recovered})` : ''}`; } if (o) endAttempt(o, e.ts, 'unusable', d.reason, d.recovered);
        // the address that ACTUALLY signed is a different fact from the key that was asked to: it has produced a signature over this digest (kept local, discarded), so it
        // joins the signed set. Whatever happens to the requested key (retirement included) says nothing about it.
        if (d.recovered && lc(d.recovered) !== lc(d.signer)) { touch(d.recovered, 'exposed_pending', d.userOpHash, e.ts); const k = keys.get(lc(d.recovered)); if (k) { k.source ??= 'recovered_from_unusable_signature'; if (o) k.account = o.sender; } }
        break; }
      case 'op.signed': { const o = ops.get(d.userOpHash); if (o) { o.status = 'signed'; o.signature = d.signature; if (o.signing) o.signing.outcome = 'signed'; endAttempt(o, e.ts, 'signed'); } touch(d.signer, 'exposed_pending', d.userOpHash, e.ts); break; }
      case 'submit.attempt': { const o = ops.get(d.userOpHash); if (o) { o.attempts.push({ channel: d.channel, at: e.ts, ...(d.retransmit ? { retransmit: true } : {}), ...(d.txHash ? { outer: { txHash: d.txHash, nonce: d.outerNonce, maxFeePerGas: d.maxFeePerGas, maxPriorityFeePerGas: d.maxPriorityFeePerGas, ...(d.raw ? { raw: d.raw } : {}), ...(d.from ? { from: d.from } : {}), ...(d.to ? { to: d.to } : {}), ...(d.chainId !== undefined ? { chainId: d.chainId } : {}), ...(d.gas !== undefined ? { gas: d.gas } : {}), ...(d.endpoint ? { endpoint: d.endpoint } : {}) } } : {}) }); if (o.status === 'signed') o.status = 'submitted'; } break; }
      case 'submit.result': { const o = ops.get(d.userOpHash); const a = o ? [...o.attempts].reverse().find((x: SubmissionAttempt) => x.channel === d.channel && x.ok === undefined) : undefined; if (a) { a.ok = d.ok; a.detail = d.detail; if (d.kind) a.kind = d.kind; } if (o && !d.ok) o.unresolvedReason = `${d.channel}: ${d.detail}`; break; }
      case 'eoa.tx.attempt': eoaTxs.set(d.txHash, { txHash: d.txHash, from: d.from, nonce: d.nonce, chainId: d.chainId, purpose: d.purpose, to: d.to, ...(d.raw ? { raw: d.raw } : {}), ...(d.value !== undefined ? { value: d.value } : {}), ...(d.dataHash ? { dataHash: d.dataHash } : {}), at: e.ts, outcomes: [], attempts: 1 }); break;
      case 'eoa.tx.resend': { const t = eoaTxs.get(d.txHash); if (t) t.attempts++; break; }
      case 'eoa.tx.result': {
        const t = eoaTxs.get(d.txHash); if (!t) break;
        t.outcomes.push({ ok: !!d.ok, ...(d.kind ? { kind: d.kind } : {}), ...(d.detail ? { detail: d.detail } : {}), ...(d.endpoint ? { endpoint: d.endpoint } : {}), ...(d.resend ? { resend: true } : {}) });
        t.ok = t.outcomes.some((o) => o.ok) ? true : false; t.kind = t.outcomes.some((o) => !o.ok && o.kind === 'unknown') ? 'unknown' : t.outcomes.at(-1)?.kind; t.detail = d.detail; break; }
      case 'chain.included': {
        const o = ops.get(d.userOpHash); if (!o) break;
        if (stale(opObs, d.userOpHash, d.observedAt)) break;
        o.inclusion = { block: d.block, success: d.success, txHash: d.txHash, actualGasCost: d.actualGasCost, actualGasUsed: d.actualGasUsed };
        o.execution = d.success ? 'succeeded' : 'reverted';
        o.status = d.success ? 'included' : 'included_reverted_execution';
        break;
      }
      case 'chain.bundle_reverted': { const o = ops.get(d.userOpHash); if (o && !o.inclusion) o.status = 'bundle_reverted'; break; }
      case 'chain.reorged': {
        const o = ops.get(d.userOpHash); if (o && stale(opObs, d.userOpHash, d.observedAt)) break;
        if (o) { o.status = 'reorged'; o.inclusion = undefined; o.execution = undefined; }
        // an observed (not finalized) retirement that vanished: the key is exposed and active again until observed anew
        const k = o ? keys.get(lc(o.signer)) : undefined;
        if (k && k.status === 'retired_observed') { k.status = 'exposed_pending'; k.retiredBlock = undefined; }
        break;
      }
      case 'key.retired_observed': { if (stale(keyObs, lc(d.address), d.block)) break; touch(d.address, 'retired_observed', undefined, e.ts); const k = keys.get(lc(d.address)); if (k) k.retiredBlock = d.block; const o = d.userOpHash ? ops.get(d.userOpHash) : undefined; if (o && o.status !== 'finalized') o.status = 'rotation_observed'; break; }
      case 'key.retirement_reverted': {
        // the retirement that was observed (or "final" only by a depth heuristic) is no longer in the current state: the key is exposed and active again,
        // whatever operation retired it (this operation, an emergency recovery, anything) and whether or not an inclusion event ever existed
        if (stale(keyObs, lc(d.address), d.block)) break;
        const k = keys.get(lc(d.address)); if (k) { k.status = 'exposed_pending'; k.retiredBlock = undefined; k.finalBasis = undefined; }
        break;
      }
      case 'account.implementation': { const k = d.address ? keys.get(lc(d.address)) : undefined; if (k) k.implementationUnrecognized = d.recognized ? undefined : String(d.reason ?? d.implementation); break; }
      case 'key.retired_final': { if (stale(keyObs, lc(d.address), d.observedAt)) break; touch(d.address, 'retired_final', undefined, e.ts); { const k = keys.get(lc(d.address)); if (k) k.finalBasis = d.basisKind ?? (/depth/.test(String(d.basis)) ? 'depth' : 'tag'); } if (d.userOpHash) { const o = ops.get(d.userOpHash); if (o) o.status = 'finalized'; } break; }
      case 'op.abandoned': { const o = ops.get(d.userOpHash); if (o && (o.status === 'prepared')) o.status = 'abandoned_unsigned'; break; }
      default: break; // unknown entry types are kept in the journal and ignored by this version
    }
  }
  // a signing intent without a result in a journal that has been (re)opened means the process died or the device result was lost:
  // the key is treated as exposed and the operation as signed-but-unknown (never as "nothing happened")
  const unresolved: OperationRecord[] = [];
  for (const o of ops.values()) {
    // an operation that was never included can no longer take effect once its signer's retirement is CONFIRMED (validation would refuse the key):
    // it stops being an unresolved operation. An observed (reversible) retirement does not do this.
    if (keys.get(lc(o.signer))?.status === 'retired_final' && !['included', 'included_reverted_execution', 'rotation_observed', 'finalized', 'abandoned_unsigned', 'prepared', 'signing_rejected'].includes(o.status)) o.status = 'void_signer_retired';
    if (o.status === 'signing') o.status = 'signing_unresolved';
    if (['signing_unresolved', 'signed', 'submitted', 'reorged', 'bundle_reverted', 'included', 'included_reverted_execution', 'rotation_observed'].includes(o.status)) unresolved.push(o);
  }
  return { ops, keys, reservations, eoaTxs, unresolved, authorities, exports: exportsList, format };
}

/**
 * What a DEFINITIVE rejection of the latest signing attempt of `userOpHash` actually settled, read from the journal after it was recorded:
 *  'safe'              nothing else is outstanding for this operation: no signature exists and the key is not exposed by it (the reservation may have been released)
 *  'earlier_uncertain' an EARLIER attempt of the same operation has an unknown outcome (or an unusable answer): this rejection does NOT resolve it; exposure and reservation remain
 *  'earlier_signature' a verified signature from an earlier attempt exists: it stays usable by anyone who has it; this rejection does not revoke it
 */
export function rejectionOutcome(l: Ledger, userOpHash: Hex): { kind: 'safe' | 'earlier_uncertain' | 'earlier_signature'; keyExposed: boolean; reservationHeld: boolean } {
  const o = l.ops.get(userOpHash);
  const k = o ? l.keys.get(lc(o.signer)) : undefined;
  const reservationHeld = !!o && l.reservations.has(lc(o.next));
  const keyExposed = !!k && k.status !== 'retired_final';
  if (!o) return { kind: 'safe', keyExposed, reservationHeld };
  if (o.signature) return { kind: 'earlier_signature', keyExposed, reservationHeld };
  if (o.signingAttempts.some((a) => a.outcome === 'pending' || a.outcome === 'error' || a.outcome === 'unusable')) return { kind: 'earlier_uncertain', keyExposed, reservationHeld };
  return { kind: 'safe', keyExposed, reservationHeld };
}

/** The user-visible words for a definitive refusal, from what the journal says AFTER it was recorded (a refusal of the latest attempt says nothing about an earlier one). */
export function rejectionText(l: Ledger, hash: Hex, who: string, key: Address): string {
  const r = rejectionOutcome(l, hash);
  if (r.kind === 'earlier_uncertain') return `signing was refused by ${who} for THIS attempt: no signature came from it. That does NOT resolve an EARLIER attempt of the same operation whose outcome is unknown (disconnection, unusable answer): key ${key} stays recorded as POSSIBLY EXPOSED, the operation stays signing_unresolved${r.reservationHeld ? ' and its replacement-key reservation is kept' : ''}. Resolve the exposure by rotating that key (see \`bunker ops --verbose\` for each attempt).`;
  if (r.kind === 'earlier_signature') return `signing was refused by ${who} for THIS attempt, but a verified signature from an EARLIER attempt of this operation is in the journal and stays usable by anyone who has it: this refusal does not revoke it. Key ${key} stays recorded as EXPOSED and the operation as signed (\`bunker submit ${hash}\` resends it without a new signature).`;
  return `signing was refused by ${who}: no signature was produced. The operation is recorded as signing_rejected; the replacement-key reservation was released unless another operation still names it. Key ${key} is NOT recorded as exposed by this operation.`;
}

/** Addresses that must never be authorised again: any key that ever had a signing intent or signature. */
export function signedSet(l: Ledger): Address[] { return [...l.keys.values()].map((k) => k.address); }
/** Keys whose exposure is NOT fully resolved: possibly exposed, exposed, or retirement observed but still reversible. Only retired_final (with the finality basis shown) resolves an exposure. */
export function pendingExposure(l: Ledger): KeyExposure[] { return [...l.keys.values()].filter((k) => k.status !== 'retired_final'); }
export interface ExposureReport { possiblyExposed: KeyExposure[]; exposedActive: KeyExposure[]; retirementObserved: KeyExposure[]; retirementFinal: KeyExposure[] }
/** The four categories a status display must keep apart (never one reassuring bucket). */
export function exposureReport(l: Ledger): ExposureReport {
  const all = [...l.keys.values()];
  return {
    possiblyExposed: all.filter((k) => k.status === 'possibly_exposed'),
    exposedActive: all.filter((k) => k.status === 'exposed_pending'),
    retirementObserved: all.filter((k) => k.status === 'retired_observed'),
    retirementFinal: all.filter((k) => k.status === 'retired_final'),
  };
}

/** What is known about the disclosure of a signature (never "safe": a local signature still restricts signing exactly like a disclosed one). */
export type Disclosure = 'no_signature' | 'local_only' | 'submission_attempted_failed' | 'submission_attempted' | 'accepted_by_bundler' | 'sent_directly';
export function disclosureOf(o: OperationRecord): Disclosure {
  if (!o.signature) return 'no_signature';
  if (o.attempts.length === 0) return 'local_only';
  if (o.attempts.some((a) => a.ok && a.channel === 'direct')) return 'sent_directly';
  if (o.attempts.some((a) => a.ok)) return 'accepted_by_bundler';
  if (o.attempts.some((a) => a.ok === false)) return 'submission_attempted_failed';
  return 'submission_attempted';
}
export const disclosureText = (d: Disclosure): string => ({
  no_signature: 'no signature exists',
  local_only: 'signature stored locally; this wallet has no record of submitting it (an export or copy may have disclosed it elsewhere, so it is still treated as exposed for signing purposes)',
  submission_attempted_failed: 'a submission was attempted and failed: the signature MAY have been disclosed',
  submission_attempted: 'a submission was attempted, result unknown: the signature may have been disclosed',
  accepted_by_bundler: 'accepted by a bundler: the signature has been disclosed',
  sent_directly: 'sent on-chain by the submission EOA: the signature is public',
}[d]);
/** Whether `bunker submit` can do anything: only an operation with a signature in the journal can be retransmitted. */
export const isRetransmittable = (o: OperationRecord): boolean => !!o.signature && !o.inclusion;
/** The confirmation level of a key's retirement, in words that never promote a depth heuristic to protocol finality. */
export function confirmationLabel(k: KeyExposure): string {
  if (k.status === 'retired_final') return k.finalBasis === 'tag' ? 'finalized (RPC-reported finalized block)' : 'depth heuristic (NOT protocol finality)';
  if (k.status === 'retired_observed') return 'observed at the chain tip only (may be reorganized)';
  return 'not retired';
}
/** Operation status for display: execution outcome and retirement confirmation shown separately, never a bare "finalized". */
export function displayStatus(o: OperationRecord, keys: ReadonlyMap<string, KeyExposure>): string {
  const k = keys.get(o.signer.toLowerCase());
  if (!o.inclusion) return o.status;
  const exec = o.execution === 'reverted' ? 'execution REVERTED' : 'execution ok';
  const ret = k ? (k.status === 'retired_final' ? `signer retired, confirmed by ${k.finalBasis === 'tag' ? 'finalized tag' : 'depth heuristic'}` : k.status === 'retired_observed' ? 'signer retired (observed, not confirmed)' : 'signer NOT retired') : 'signer unknown';
  return `included; ${exec}; ${ret}`;
}
/** Decodes a nonce into its lane (key, upper 192 bits) and sequence (lower 64 bits). */
export const decodeNonce = (n: bigint): { lane: bigint; seq: bigint } => ({ lane: n >> 64n, seq: n & ((1n << 64n) - 1n) });
/** Reservations with the operations that reference them. */
export function reservationReport(l: Ledger): Array<{ address: Address; forOp?: Hex; referencedBy: Hex[]; role?: number; family?: number; chainId?: number; index?: number; key?: number; external?: boolean }> {
  return [...l.reservations.values()].map((r) => ({ address: r.address, forOp: r.forOp, role: r.role, family: r.family, chainId: r.chainId, index: r.index, key: r.key, external: r.external, referencedBy: [...l.ops.values()].filter((o) => o.next.toLowerCase() === r.address.toLowerCase()).map((o) => o.userOpHash) }));
}
/** Releasable only if nothing could ever have been signed for the operation (definitive rejection) and no other operation still names this key as its replacement. */
export function reservationReleasable(l: Ledger, address: Address, exceptOp: Hex): boolean {
  const dead = new Set(['signing_rejected', 'abandoned_unsigned', 'void_signer_retired']);
  const self = l.ops.get(exceptOp);
  if (!self || self.signature || self.signing?.outcome !== 'rejected') return false;
  return ![...l.ops.values()].some((o) => o.userOpHash !== exceptOp && o.next.toLowerCase() === address.toLowerCase() && !dead.has(o.status));
}

/** What the journal must guarantee before a device may be asked. 'strict' also accepts 'fsync'. */
export type DurabilityRequirement = 'none' | 'strict';
export class JournalNotDurable extends Error { constructor(m: string) { super(m); this.name = 'JournalNotDurable'; } }
export class WitnessDegraded extends Error { constructor(m: string) { super(m); this.name = 'WitnessDegraded'; } }
/** optional capability of a store whose rollback protection depends on a separate head witness */
export interface WitnessAware { witnessHealth(): { state: 'ok' | 'degraded' | 'none'; detail?: string }; repairWitness(): Promise<void> }
const witnessAware = (s: unknown): s is WitnessAware => typeof (s as Partial<WitnessAware>).witnessHealth === 'function';
export class ExposureJournal {
  constructor(readonly store: Store, readonly opts: { require?: DurabilityRequirement; /** refuse signing and disclosure while the head witness is degraded (see journal-idb.ts) */ requireWitness?: boolean } = {}) {}
  /** append, then require the durability contract of THAT write: used before anything may leave the wallet (an outer transaction, a signature to a bundler). A weaker write is committed but not trusted: JournalNotDurable, and the caller must not disclose. */
  async appendDurable(type: string, data: unknown, opts?: AppendOptions): Promise<JournalEntry> { const e = await this.store.append(type, data, opts); const d = this.store.durabilityOf(e); if (d === undefined) throw new JournalNotDurable('the store cannot say how this entry was written: it is not trusted'); this.assertWriteDurable(d); return e; }
  /** before a device request: attempt to repair a degraded witness, then require durability and (if configured) a healthy witness */
  async assertReady(): Promise<void> { if (witnessAware(this.store)) await this.store.repairWitness(); this.assertDurable(); this.assertWitness(); }
  assertWitness(): void { if (this.opts.requireWitness && witnessAware(this.store)) { const h = this.store.witnessHealth(); if (h.state === 'degraded') throw new WitnessDegraded(`rollback protection is degraded (${h.detail ?? 'the head witness could not be updated'}): no further signature is requested until it is repaired. Already committed entries are not affected.`); } }
  /** derived from the in-memory mirror: call `sync()` first wherever a decision matters in a multi-context store */
  ledger(): Ledger { return deriveLedger(this.store.readAll()); }
  /** the number of entries the current view is based on: pass it as `expectedLength` to make an append conditional on nothing having changed */
  length(): number { return this.store.readAll().length; }
  /** re-read what other contexts wrote (a no-op for the single-process file store) */
  sync(): Promise<void> { return this.store.refresh(); }
  /** resolves only after the entry is durable according to the backend's contract (Store.durability) */
  append(type: string, data: unknown, opts?: AppendOptions): Promise<JournalEntry> { return this.store.append(type, data, opts); }
  /** throws unless this journal's backend meets the requirement: no device may be asked to sign otherwise */
  assertDurable(): void { this.assertWriteDurable(this.store.durability); }
  /** the requirement applied to ONE write's own recorded durability (or, for `assertDurable`, to the store's latest state: only suitable before a device request, never as evidence about an earlier write) */
  assertWriteDurable(d: Durability): void {
    if (this.opts.require === 'strict' && d !== 'strict' && d !== 'fsync') throw new JournalNotDurable(`the journal's storage reports durability "${d}", which does not meet the requirement for signing (strict): the signing intent could be lost, so no device is asked`);
  }
}

/** Every outer transaction of `from` on `chainId` that this journal knows (handleOps attempts and other EOA transactions). Attempts written before `from` was recorded are included for any `from` (conservative). */
export function knownOuterTxs(l: Ledger, from: Address, chainId: number): Array<{ nonce: number; txHash: Hex; source: string; ok?: boolean; hasRaw: boolean; opHash?: Hex }> {
  const out: Array<{ nonce: number; txHash: Hex; source: string; ok?: boolean; hasRaw: boolean; opHash?: Hex }> = [];
  const seen = new Set<string>();
  for (const o of l.ops.values()) for (const a of o.attempts) {
    const t = a.outer; if (!t || seen.has(t.txHash)) continue;
    if (t.from && lc(t.from) !== lc(from)) continue;
    if ((t.chainId ?? o.chainId) !== chainId) continue;
    seen.add(t.txHash); out.push({ nonce: t.nonce, txHash: t.txHash, source: `operation ${o.userOpHash}`, ok: a.ok, hasRaw: !!t.raw, opHash: o.userOpHash });
  }
  for (const t of l.eoaTxs.values()) if (lc(t.from) === lc(from) && t.chainId === chainId && !seen.has(t.txHash)) { seen.add(t.txHash); out.push({ nonce: t.nonce, txHash: t.txHash, source: t.purpose, ok: t.ok, hasRaw: !!t.raw }); }
  return out;
}
