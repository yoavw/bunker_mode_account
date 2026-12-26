// signPrepared(): the only place that asks a Signer for a signature and the only constructor of a SignedUserOp.
// Persistence order (docs/OFFCHAIN_ARCHITECTURE.md §3): (1) preflight chain re-check; (2) `sign.intent` durable BEFORE the device is asked (the key
// is "possibly exposed" from here on); (3) the device returns, the signature is verified locally; (4) `op.signed` durable BEFORE any network I/O.
import type { Address, Hex } from 'viem';
import type { LockPort } from './locks.ts';
import { readKeyState, readNonce, type Client } from './chain.ts';
import { readImplementation } from './implementation.ts';
import { isPrepared, type PreparedOperation } from './prepare.ts';
import { JournalNotDurable, reservationReleasable, signedSet, type ExposureJournal } from './exposure.ts';
import { SignatureMismatch, SignerCancelled, toAccountSignature, type Signer } from './signer.ts';
import { asSigned, fieldsOf, type OpFields, type SignedUserOp } from './types.ts';
import { JournalConflict, JournalWriteError } from './journal.ts';
import { canonical } from './journal.ts';

export class PreflightError extends Error {
  constructor(readonly reasons: string[]) { super(`not signing: ${reasons.join('; ')}`); this.name = 'PreflightError'; }
}
/**
 * The device returned a signature but it could NOT be committed to the journal (storage error, quota, aborted transaction). Nothing was disclosed to any network and the device
 * is NOT asked again. The signing intent was committed earlier, so the key stays recorded as possibly exposed. The signature is carried here ONLY so that an interactive shell
 * can offer the user an emergency copy; it must never be sent anywhere automatically.
 */
export class SignaturePersistError extends Error {
  constructor(readonly userOpHash: Hex, readonly signature: Hex, readonly cause: unknown) {
    super(`the device returned a signature for ${userOpHash} but ${(cause as { kind?: string }).kind === 'committed_unverified' ? 'it is UNCERTAIN whether it was saved to the journal (the write committed but could not be verified)' : (cause as Error).name === 'JournalNotDurable' ? 'it was written to the journal WITHOUT the required durability (the signature is not released)' : 'it could not be saved to the journal'} (${(cause as Error).message}). It was NOT submitted anywhere and the device was NOT asked again. The key is recorded as possibly exposed.`);
    this.name = 'SignaturePersistError';
  }
}
const sameFields = (a: OpFields | undefined, b: OpFields): boolean => !!a && canonical(a) === canonical(b);
export const signingLockName = (chainId: number, account: Address): string => `bunker:sign:${chainId}:${account.toLowerCase()}`;

/** Re-check chain and journal state immediately before asking for a signature. Reduces, and cannot eliminate, races with other installations. The journal view must be fresh (see signPrepared). */
export async function preflight(client: Client, journal: ExposureJournal, p: PreparedOperation, opts: { /** the EXTERNAL-signing flow: the signing authority has no derivation path and no Signer is involved */ external?: boolean } = {}): Promise<void> {
  const reasons: string[] = [];
  if (!p.signer.id && !opts.external) throw new PreflightError([`the signing authority ${p.signer.address} has no derivation path: a Signer cannot sign for it. Use the external-signing flow (export the unsigned operation, sign elsewhere, import the signature)`]);
  const impl = await readImplementation(client, p.account, p.implementations);
  if (!impl.recognized) throw new PreflightError([impl.reason ?? 'the account implementation is not recognized']);
  const s = await readKeyState(client, p.account, p.signer.address);
  if (s !== 1) reasons.push(`signer ${p.signer.address} is no longer active (state ${s})`);
  const n = await readNonce(client, p.account, p.unsigned.nonce >> 64n, p.entryPoint);
  if (n !== p.unsigned.nonce) reasons.push(`nonce is ${n}, the operation was prepared for ${p.unsigned.nonce}`);
  const ns = await readKeyState(client, p.account, p.next.address);
  if (ns !== 0) reasons.push(`replacement ${p.next.address} is no longer in state 0 (state ${ns})`);
  const led = journal.ledger();
  if (signedSet(led).some((a) => a.toLowerCase() === p.next.address.toLowerCase())) reasons.push(`replacement ${p.next.address} has already signed something (exposed)`);
  // the reservation protocol, re-checked against the FRESH journal: another context may have prepared an operation that names the same replacement since this one was prepared
  const rec = led.ops.get(p.userOpHash);
  const resv = led.reservations.get(p.next.address.toLowerCase());
  if (!rec) reasons.push('this operation is not in the journal (prepare it first)');
  else if (rec.signature) reasons.push(`operation ${p.userOpHash} already has a signature in the journal: resubmit it instead of signing again`);
  if (!resv) reasons.push(`replacement ${p.next.address} is not reserved in the journal`);
  else if (resv.forOp && resv.forOp !== p.userOpHash && rec?.variantOf !== resv.forOp) {
    const other = led.ops.get(resv.forOp);
    if (other && ['prepared', 'signing', 'signing_unresolved', 'signed', 'submitted', 'reorged', 'bundle_reverted'].includes(other.status)) reasons.push(`replacement ${p.next.address} is reserved for another unresolved operation ${resv.forOp}`);
  }
  if (reasons.length) throw new PreflightError(reasons);
}

/**
 * The only place that asks a Signer for a signature. Order, with the failure of each step:
 *  0. `journal.assertDurable()`: a backend that cannot promise durability never gets a device request.
 *  1. (under the signing lock, if given) `journal.sync()`: the decision is made on a FRESH view, never on a stale mirror.
 *  2. preflight against that view and the chain.
 *  3. `sign.intent` is appended with `expectedLength` (compare-and-append) and must be COMMITTED before the device is asked; if anything was appended in between, or the
 *     write fails, nothing is asked of the device.
 *  4. the device answers; the signature is verified against the exact digest and the selected signer.
 *  5. `op.signed` is committed BEFORE any network I/O. If it cannot be committed: retry the SAME append (never the device), then SignaturePersistError: nothing is disclosed,
 *     the device is not asked again, the key stays possibly exposed.
 */
/** The points of the lifecycle at which a shell may observe (and, in TEST builds only, interrupt) the session. Production shells pass no `onStep`. */
export type SigningStep = 'intent-committed' | 'device-returned' | 'signed-committed';
export async function signPrepared(client: Client, journal: ExposureJournal, signer: Signer, p: PreparedOperation, ctx: { locks?: LockPort; onStep?: (step: SigningStep) => Promise<void>;
  /**
   * How many times to start over after a JournalConflict (default 0). A conflict is raised only by the compare-and-append of the signing intent, BEFORE the device was asked and with nothing
   * written, so starting over is safe: each round re-reads the journal and repeats the whole preflight, so a conflicting write that changes the DECISION (a competing reservation, a signature
   * made elsewhere) is refused by the preflight, while an unrelated write (another context's chain observation) no longer fails the user's signing. Never retried after the device was asked.
   */
  conflictRetries?: number } = {}): Promise<SignedUserOp> {
  if (!isPrepared(p)) throw new TypeError('signPrepared accepts only an operation produced by prepare()');
  const run = async () => { for (let round = 0; ; round++) { try { return await signLocked(client, journal, signer, p, ctx.onStep); } catch (e) { if (e instanceof JournalConflict && round < (ctx.conflictRetries ?? 0)) continue; throw e; } } };
  return ctx.locks ? ctx.locks.runExclusive(signingLockName(p.chainId, p.account), run) : run();
}

async function signLocked(client: Client, journal: ExposureJournal, signer: Signer, p: PreparedOperation, onStep?: (step: SigningStep) => Promise<void>): Promise<SignedUserOp> {
  await journal.assertReady(); // durability, and a healthy head witness when required (a degraded witness is repaired first)
  await journal.sync();
  const base = journal.length();
  await preflight(client, journal, p);
  // the intent must have met the durability contract ITSELF (judged by this write's own recorded outcome, not by mutable store state): otherwise no device request
  await journal.appendDurable('sign.intent', { userOpHash: p.userOpHash, signer: p.signer.address, signerId: p.signer.id, kind: 'personal', device: signer.kind }, { expectedLength: base });
  journal.assertWitness();
  await onStep?.('intent-committed');
  // best effort: a failure to record the OUTCOME of a failed attempt must not mask the failure itself (the intent stays, which is the conservative state)
  const note = (type: string, data: unknown, opts?: { expectedLength?: number }) => journal.append(type, data, opts).catch(() => undefined);
  let raw;
  try {
    raw = await signer.personalSignDigest(p.signer.id!, p.userOpHash);
  } catch (e) {
    if (e instanceof SignerCancelled) {
      await note('sign.cancelled', { userOpHash: p.userOpHash, signer: p.signer.address, reason: e.message });
      // a DEFINITIVE rejection means no signature can exist: the replacement reservation is released unless another operation still names it. An unknown outcome never releases.
      // the release is decided on the view just refreshed by the append above and written compare-and-append: if any other context wrote in between (for example re-reserved this key
      // for another operation) the release is skipped, which is the conservative outcome
      const releaseBase = journal.length();
      if (reservationReleasable(journal.ledger(), p.next.address, p.userOpHash)) await note('key.released', { address: p.next.address, reason: 'definitive signing rejection', userOpHash: p.userOpHash }, { expectedLength: releaseBase });
      throw e;
    }
    // unknown outcome: the intent stays, the key stays "possibly exposed", the operation is signing_unresolved
    await note('sign.error', { userOpHash: p.userOpHash, signer: p.signer.address, error: (e as Error).message });
    throw e;
  }
  await onStep?.('device-returned'); // (outside the try: an observer's failure must not be recorded as a device failure)
  let signature: Hex;
  try { signature = await toAccountSignature(raw, p.userOpHash, p.signer.address); } // recovered from the exact digest; must equal the selected active signer
  catch (e) {
    // a signing HAPPENED (the device answered) but the result cannot be used. Nothing is submitted, no other path or signer is tried. The intent stays, so the
    // requested key stays "possibly exposed", and the attempt is recorded as unusable (the returned bytes are not stored: they authorise nothing here).
    const m = e instanceof SignatureMismatch ? e : null;
    await note('sign.unusable', { userOpHash: p.userOpHash, signer: p.signer.address, signerId: p.signer.id, recovered: m?.recovered ?? undefined, reason: m?.reason ?? (e as Error).message });
    throw e;
  }
  const entry = { userOpHash: p.userOpHash, signer: p.signer.address, signature, fields: fieldsOf(p.unsigned) };
  // an earlier try may have COMMITTED after all (a failure to re-verify, a lost acknowledgement): it counts only if the committed entry carries exactly this signature and these fields
  const committedHere = (): boolean => { const r = journal.ledger().ops.get(p.userOpHash); return !!r?.signature && r.signature.toLowerCase() === signature.toLowerCase() && sameFields(r.prepared.fields as never, entry.fields); };
  let failure: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt > 0) { await journal.sync().catch(() => undefined); if (committedHere()) { failure = undefined; break; } }
      await journal.appendDurable('op.signed', entry); failure = undefined; break;
    } catch (e) {
      failure = e;
      // committed, but the write did not meet the durability contract: the signature may NOT be treated as safely stored, so it is not released, and a retry that finds the entry must not launder it
      if (e instanceof JournalNotDurable) break;
      // the write COMMITTED but the store could not re-verify itself: appending again could duplicate, and the store is faulted anyway: stop, report it as uncertain
      if (e instanceof JournalWriteError && e.kind === 'committed_unverified') break;
    }
  }
  if (failure) throw new SignaturePersistError(p.userOpHash, signature, failure);
  await onStep?.('signed-committed');
  return asSigned(fieldsOf(p.unsigned), signature);
}

/** Rebuild a SignedUserOp from the journal (retransmission after a restart): no device, no new signature. */
export function loadSigned(journal: ExposureJournal, userOpHash: Hex): SignedUserOp {
  const e = [...journal.store.readAll()].reverse().find((x) => x.type === 'op.signed' && (x.data as { userOpHash: Hex }).userOpHash === userOpHash);
  if (!e) throw new Error(`no signed operation ${userOpHash} in the journal`);
  const d = e.data as { signature: Hex; fields: Parameters<typeof asSigned>[0] };
  return asSigned(d.fields, d.signature);
}
export type { Address };
