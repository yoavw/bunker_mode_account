// The common signing flow (R2_SPEC sections 6, 8, 10; R0 sections 6 and 9). `signPlan` is the ONLY path from a reviewed plan to a signer:
//   (0) the authority is the user's EXPLICIT choice and must be the plan's authenticator (never selected here, never a fallback);
//   (1) gates: generated replacements need their saved backup verified (BackupLedger); an earlier attempt needs an explicit `retryIdentical`; a DIFFERENT plan with an authority
//       that has an uncertain outcome needs the recorded acknowledgement;
//   (2) independent verification (plan/verify.ts) with a FRESH chain read; the digest handed to the signer is the userOpHash RECOMPUTED from the operation, not planner state;
//   (3) the signer's preflight (control of the address; NO signature is requested yet);
//   (4) the INTENT is recorded in the in-memory session BEFORE the signer is invoked (the application cannot know whether a signature will exist);
//   (5) the signer is invoked; (6) a returned signature is verified INDEPENDENTLY (65 bytes, v conversion, high-s, recovers to the authenticator, over the recomputed hash) and only then recorded as `signed`;
//   (7) outcomes: `declined` ONLY for an explicit device cancel code (definite) or the provider's 4001 (provider-reported, NOT proof that no signature exists); everything else is `uncertain`.
// A declined (provider-reported) or uncertain outcome keeps the authenticator possibly exposed and the replacement reservations in force (the session never lowers either).
import type { Address, Hex } from 'viem';
import { buildOperationArtifact } from '../artifact/operation.ts';
import type { OperationArtifact } from '../artifact/operation.ts';
import { sameAddress } from '../hex.ts';
import { checkAuthenticatorOutcome, revalidateAuthorities } from '../plan/eligibility.ts';
import { hasEarlierAttempt, recordIntent, recordOf, recordOutcome } from '../plan/reserve.ts';
import type { SessionRef } from '../plan/reserve.ts';
import type { ExposureOverride, Plan } from '../plan/types.ts';
import { verifyPlan } from '../plan/verify.ts';
import type { VerifyFailure } from '../plan/verify.ts';
import type { ChainReader } from '../rpc.ts';
import { fromPersonalSign, parseSignature, recoverSigner } from '../signature.ts';
import type { BackupLedger } from '../replacement/ledger.ts';

export interface SignRequest { /** the userOpHash RECOMPUTED from the operation by verify.ts: the 32 raw bytes the signer signs as an EIP-191 message */ userOpHash: Hex; address: Address; planHash: Hex }
/** `signed.signature` is what the signer/device produced (65 bytes; v 0/1/27/28 or already 31/32; any s): the CALLER verifies and converts it, a signer is never trusted */
export type SignOutcome =
  | { kind: 'signed'; signature: Hex }
  | { kind: 'declined'; basis: 'device-cancel' | 'provider-reported' }
  | { kind: 'uncertain'; reason: string };
export type PreflightResult = { ok: true } | { ok: false; code: string; detail: string };
export interface SignerPort {
  readonly kind: 'local' | 'eip1193' | 'ledger' | 'trezor';
  describe(): string;
  /** checks that need no signature (the signer controls the address, the device derives it, the provider lists it). Runs BEFORE the intent is recorded. */
  preflight?(req: SignRequest): Promise<PreflightResult>;
  sign(req: SignRequest): Promise<SignOutcome>;
  /** always called when the flow ends (also after a refusal): restores a temporarily relaxed device, detaches listeners */
  release?(): Promise<void> | void;
}
/** the authenticating authority as the USER chose it: this type exists so that no code path can pass an automatically selected authority by accident */
export interface SelectedAuthority { readonly address: Address; readonly selectedBy: 'user' }
export const userSelected = (address: Address): SelectedAuthority => ({ address, selectedBy: 'user' });

export type RefusalStage = 'authority' | 'exposure' | 'backup' | 'retry' | 'uncertain-authenticator' | 'verify' | 'preflight' | 'conflict' | 'busy';
export type SignPlanResult =
  | { status: 'signed'; signature: Hex; signedOperation: OperationArtifact; signer: Address; userOpHash: Hex; normalizedHighS: boolean }
  | { status: 'declined'; basis: 'device-cancel' | 'provider-reported'; /** true only for an explicit device cancel */ definite: boolean; note: string }
  | { status: 'uncertain'; reason: string; note: string }
  | { status: 'refused'; stage: RefusalStage; code: string; detail: string; failures?: VerifyFailure[] };

/**
 * Core-level signing COORDINATION (R3 review section 2), independent of any UI, Web Locks or storage: while one signing action is in flight, NO other signing action may start for the same plan, for the same
 * ACCOUNT (on its chain: two different plans of one account must not be in the signing/exposure window at once) or with the same AUTHENTICATING ADDRESS (the same key on any account/chain). Claimed
 * synchronously (before the first await) and released in `finally`. Hardware devices keep their own separate coordination (hardware.ts).
 */
const inFlight = new Set<string>();
const coordKeys = (plan: Plan): string[] => [`plan:${plan.planHash.toLowerCase()}`, `account:${plan.binding.chainId}:${plan.binding.account.toLowerCase()}`, `authenticator:${plan.authenticator.address.toLowerCase()}`];
export const signingInFlight = (): readonly string[] => [...inFlight];
export interface SignPlanOptions {
  reader: ChainReader; /** required when the plan has a generated replacement or addition */ backups?: BackupLedger;
  /** NEW explicit informed overrides given NOW for replacement/addition authorities whose exposure evidence appeared (or is not covered by the plan's recorded override) since preparation */
  exposureOverrides?: readonly ExposureOverride[];
}
export type GateResult = { ok: true; userOpHash: Hex } | Extract<SignPlanResult, { status: 'refused' }>;
const refused = (stage: RefusalStage, code: string, detail: string, failures?: VerifyFailure[]): Extract<SignPlanResult, { status: 'refused' }> => ({ status: 'refused', stage, code, detail, ...(failures ? { failures } : {}) });

/** gates (0)-(2): shared by signPlan and the offline export. Records nothing. */
export async function gatePlan(plan: Plan, authority: SelectedAuthority, session: SessionRef, o: SignPlanOptions, opts: { allowEarlierAttempt?: boolean } = {}): Promise<GateResult> {
  if (authority.selectedBy !== 'user') return refused('authority', 'authority-not-user-selected', 'the authenticating authority must be the user\'s explicit choice');
  if (!sameAddress(authority.address, plan.authenticator.address)) return refused('authority', 'authority-not-plan-authenticator', `the plan is authenticated by ${plan.authenticator.address}, not by ${authority.address}`);
  for (const r of [plan.replacement, ...plan.additions]) if (r.method === 'generated' && !o.backups?.isVerified(r.address)) return refused('backup', 'backup-unverified', `the saved backup of the generated authority ${r.address} has not been verified: select the saved file back and decrypt it to the same address first`);
  // the plan's replacement and addition authorities against the CURRENT session (exposure imported after preparation, reservations of other plans; the plan's own reservation is accounted for)
  const ex = revalidateAuthorities(plan, session.state, o.exposureOverrides ?? []);
  if (ex.length) return refused('exposure', ex[0]!.code, ex.map((x) => x.detail).join('; ').slice(0, 600));
  const rec = recordOf(session.state, plan);
  if (rec && (rec.status === 'signed' || rec.outcome === 'signed') && !opts.allowEarlierAttempt) return refused('retry', 'already-signed', 'this plan was already signed: reuse the signed operation instead of asking for another signature');
  if (hasEarlierAttempt(session, plan) && !opts.allowEarlierAttempt && !session.retryAuthorized.has(plan.planHash.toLowerCase())) return refused('retry', 'retry-not-authorized', 'an earlier signing attempt of this plan has an uncertain or provider-reported outcome: retrying the IDENTICAL plan needs an explicit retryIdentical(planHash); nothing is retried automatically');
  const ao = checkAuthenticatorOutcome(session.state, plan.authenticator.address, plan.acknowledgements, plan.userOpHash);
  if (ao.refusals.length) return refused('uncertain-authenticator', 'authenticator-uncertain-outcome', ao.refusals[0]!.detail);
  const v = await verifyPlan(plan, o.reader, { requireFresh: true });
  if (!v.ok || !v.userOpHash) return refused('verify', v.failures[0]?.code ?? 'verify-failed', v.failures.map((f) => f.detail).join('; ').slice(0, 400), v.failures);
  return { ok: true, userOpHash: v.userOpHash };
}

/** independent verification of what a signer returned; the signature is converted to the account format (v 31/32, low s) */
export async function verifyReturnedSignature(sig: unknown, userOpHash: Hex, expected: Address): Promise<{ ok: true; signature: Hex; normalizedHighS: boolean } | { ok: false; reason: string }> {
  try {
    if (typeof sig === 'string' && /^0x[0-9a-fA-F]{130}$/.test(sig) && ['1f', '20'].includes(sig.slice(130).toLowerCase())) {
      const p = parseSignature(sig); if (!p.ok) return { ok: false, reason: `invalid-signature:${p.problem}` };
      const who = await recoverSigner(userOpHash, sig as Hex);
      return who && sameAddress(who, expected) ? { ok: true, signature: sig.toLowerCase() as Hex, normalizedHighS: false } : { ok: false, reason: 'invalid-signature:wrong-signer' };
    }
    const c = await fromPersonalSign(sig, userOpHash, expected);
    return { ok: true, signature: c.signature, normalizedHighS: c.normalizedHighS };
  } catch (e) { return { ok: false, reason: `invalid-signature:${(e as { code?: string }).code ?? 'error'}` }; }
}

export async function signPlan(plan: Plan, authority: SelectedAuthority, signer: SignerPort, session: SessionRef, o: SignPlanOptions): Promise<SignPlanResult> {
  const key = plan.planHash.toLowerCase(); const claimed = coordKeys(plan);
  const clash = claimed.find((k) => inFlight.has(k));
  if (clash) return refused('busy', clash.startsWith('plan:') ? 'signing-in-progress' : 'signing-coordination-conflict', clash.startsWith('plan:') ? 'a signing request for this plan is already in progress' : `another signing action is in progress for the same ${clash.startsWith('account:') ? 'account' : 'authenticating address'}: finish or abandon it first (one signing action at a time per account and per authenticating address)`);
  for (const k of claimed) inFlight.add(k);
  try {
    const g = await gatePlan(plan, authority, session, o); if ('status' in g) return g;
    const req: SignRequest = { userOpHash: g.userOpHash, address: plan.authenticator.address, planHash: plan.planHash };
    if (signer.preflight) {
      let pf: PreflightResult;
      try { pf = await signer.preflight(req); } catch (e) { pf = { ok: false, code: 'preflight-error', detail: e instanceof Error ? e.message.slice(0, 160) : 'error' }; }
      if (!pf.ok) return refused('preflight', pf.code, pf.detail);
    }
    // (4) the INTENT, before the signer is invoked
    const it = recordIntent(session, plan); if (!it.ok) return refused('conflict', 'session-conflict', it.conflicts.map((c) => c.detail).join('; ').slice(0, 400));
    session.retryAuthorized.delete(key);
    let out: SignOutcome;
    try { out = await signer.sign(req); } catch (e) { out = { kind: 'uncertain', reason: `the signer failed (${e instanceof Error ? e.message.slice(0, 120) : 'error'}); a signature may have been produced` }; }
    if (out.kind === 'declined') {
      const definite = out.basis === 'device-cancel';
      const note = definite ? 'declined on the device (explicit cancel code); recorded conservatively: the session never lowers exposure' : 'the provider reported a decline (4001): NOT proof that no signature exists; the authenticator stays possibly exposed and the reservation stays in force';
      recordOutcome(session, plan, 'declined', `${out.basis}`);
      return { status: 'declined', basis: out.basis, definite, note };
    }
    if (out.kind === 'signed') {
      const v = await verifyReturnedSignature(out.signature, g.userOpHash, plan.authenticator.address);
      if (v.ok) {
        recordOutcome(session, plan, 'signed');
        return { status: 'signed', signature: v.signature, signedOperation: buildOperationArtifact(plan, { signature: v.signature }), signer: plan.authenticator.address, userOpHash: g.userOpHash, normalizedHighS: v.normalizedHighS };
      }
      recordOutcome(session, plan, 'uncertain', v.reason);
      return { status: 'uncertain', reason: `${v.reason}: the returned value was not used, but a signature by the signer may exist`, note: 'the authenticator stays possibly exposed; the identical plan can be retried only through an explicit retryIdentical' };
    }
    recordOutcome(session, plan, 'uncertain', out.reason.slice(0, 120));
    return { status: 'uncertain', reason: out.reason, note: 'the authenticator stays possibly exposed and the reservations stay in force; the identical plan can be retried only through an explicit retryIdentical' };
  } finally {
    for (const k of claimed) inFlight.delete(k);
    try { await signer.release?.(); } catch { /* release failures are reported by the signer itself (e.g. the interrupted-safety state) */ }
  }
}

