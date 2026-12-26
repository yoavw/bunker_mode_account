// The ONLY application module that reaches the designated signing modules of recovery-core (`@bunker/recovery-core/sign`; the build gate enforces it). It never builds an operation,
// never names a signing method and never talks to the network: it builds the SIGNER for the authority the USER chose and calls `signPlan` (which verifies the plan again with a fresh
// chain read, records the intent BEFORE the signer is invoked, and verifies the returned signature independently). It SUBMITS NOTHING: submission lives in src/submission.ts.
import { MnemonicAccess, fromKeystore, fromPrivateKeyText, KeystoreError } from '@bunker/recovery-core';
import type { SingleKeyAccess } from '@bunker/recovery-core';
import type { Plan, RiskConfirmation, SessionRef } from '@bunker/recovery-core/plan';
import { retryIdentical } from '@bunker/recovery-core/plan';
import { Eip1193Signer, LedgerSigner, LocalSigner, TrezorSigner, attachSignature, exportForExternalSigning, importSignedOperation, resumeUnsignedOperation, signPlan, signResumedOperation, userSelected } from '@bunker/recovery-core/sign';
import type { LedgerSignApp, ResumeReview, ResumeSignResult, ResumedOperation, SignPlanResult, SignerPort } from '@bunker/recovery-core/sign';
import { parseOperationArtifact } from '@bunker/recovery-core/artifact';
import type { SubmissionChecker } from '@bunker/recovery-core/artifact';
import type { Eip1193Provider } from '@bunker/recovery-core';
import type { Address, Hex } from 'viem';
import { openLedgerApp, openTrezorAccess, trezorSafetyUi } from './dev-hardware.ts';
import type { TrezorUiHooks } from './dev-hardware.ts';
import { P, bindingOf, controlsForOthers, sessionRef } from './plan-state.ts';
import type { AuthChoice } from './plan-state.ts';
import { state } from './state.ts';
import { workerFactory, workerSupported } from './worker.ts';

export type { SignPlanResult, ResumeReview, ResumedOperation };
export interface Secrets { privateKey?: string; keystoreText?: string; password?: string; phrase?: string; passphrase?: string }
export interface SignContext { plan: Plan; ref: SessionRef; /** set only for an operation resumed from an UNSIGNED artifact: the exact authorization the user gave */ resume?: ResumeAuthorizationGiven; choice: AuthChoice; secrets: Secrets; provider?: Eip1193Provider; ui: TrezorUiHooks; timeoutMs?: number;
  /** a NEW explicit informed override given now for a replacement/addition whose exposure evidence appeared after the plan was prepared */ exposureOverrides?: { address: string; reason: string }[] }
export interface SignReport { result: SignPlanResult | ResumeSignResult; device?: string; safety?: string }

/** an app-level block after a Trezor could not be confirmed back in Strict mode: the library blocks per session object, which this module cannot reach, so it blocks here */
let trezorBlocked: string | null = null;
export const trezorBlock = (): string | null => trezorBlocked;
export function acknowledgeTrezorBlock(): void { trezorBlocked = null; }

async function keystoreAccess(text: string, pw: string): Promise<SingleKeyAccess> {
  if (workerSupported()) {
    try { return await fromKeystore(text, pw, { workerFactory }); }
    catch (e) { if (!(e instanceof KeystoreError && e.code === 'kdf-failed')) throw e; }
  }
  return fromKeystore(text, pw);
}

/** signs the CURRENT plan with the authority the user chose. Secrets are used and dropped here (the caller clears its fields before calling). */
export async function signCurrent(c: SignContext): Promise<SignReport> {
  const o = { reader: state.verified!.reader, backups: P.backups, ...(c.exposureOverrides?.length ? { exposureOverrides: c.exposureOverrides } : {}) };
  const authority = userSelected(c.choice.address);
  const run = (signer: SignerPort): Promise<SignPlanResult | ResumeSignResult> => (c.resume
    ? signResumedOperation(c.resume.resumed, { authority, statement: c.resume.statement, riskConfirmations: c.resume.riskConfirmations }, signer, c.ref, o)
    : signPlan(c.plan, authority, signer, c.ref, o));
  switch (c.choice.kind) {
    case 'private-key': case 'keystore': {
      const acc = c.secrets.keystoreText !== undefined ? await keystoreAccess(c.secrets.keystoreText, c.secrets.password ?? '') : fromPrivateKeyText(c.secrets.privateKey ?? '');
      try { return { result: await run(new LocalSigner({ access: acc })) }; } finally { acc.dispose(); }
    }
    case 'mnemonic': {
      const m = new MnemonicAccess(c.secrets.phrase ?? '', c.secrets.passphrase ? { passphrase: c.secrets.passphrase } : {});
      try { return { result: await run(new LocalSigner({ mnemonic: m, path: c.choice.path ?? '' })) }; } finally { m.dispose(); }
    }
    case 'eip1193': {
      if (!c.provider) return { result: { status: 'refused', stage: 'preflight', code: 'provider-missing', detail: 'the wallet is not connected: connect it first' } };
      return { result: await run(new Eip1193Signer(c.provider, { label: c.choice.label, ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}) })) };
    }
    case 'ledger': {
      const opened = await openLedgerApp();
      try { return { result: await run(new LedgerSigner(opened.app as unknown as LedgerSignApp, c.choice.path ?? '')), device: 'Ledger' }; } finally { await opened.close().catch(() => undefined); }
    }
    case 'trezor': {
      if (trezorBlocked) return { result: { status: 'refused', stage: 'preflight', code: 'device-blocked-interrupted-safety', detail: trezorBlocked } };
      const access = await openTrezorAccess(c.ui, false);
      const signer = new TrezorSigner(access, c.choice.path ?? '', { safetyUi: trezorSafetyUi(c.ui) });
      try {
        const result = await run(signer); const s = signer.lastSafety;
        const safety = !s ? 'No safety setting was changed.' : !s.changed ? `The device safety level was ${s.initialLevel ?? 'unknown'} and was not changed.` : s.restored ? `Temporary Prompt mode was used only for this signature. Strict was restored and read back from the device: ${s.finalLevel ?? 'unknown'}.` : `WARNING: the device could not be confirmed back in Strict mode (${s.restoreError ?? 'unknown reason'}).`;
        if (s && s.changed && s.restored !== true) trezorBlocked = `The Trezor could not be confirmed back in Strict mode (${s.restoreError ?? 'unknown'}). Unplug and replug it and check its safety setting, then acknowledge it before using it again in this page.`;
        return { result, device: 'Trezor', safety };
      } finally { await access.close().catch(() => undefined); }
    }
    default: return { result: { status: 'refused', stage: 'authority', code: 'offline-not-signed-here', detail: 'an offline signer signs outside this page: export the unsigned package instead' } };
  }
}

/** the user explicitly asks to retry the IDENTICAL plan (never automatic) */
export function authorizeRetry(ref: SessionRef, plan: Plan): { ok: true } | { ok: false; reason: string } {
  const r = retryIdentical(ref, plan.planHash);
  return r.ok ? { ok: true } : { ok: false, reason: r.reason };
}
export async function exportUnsigned(plan: Plan, address: Address, ref: SessionRef) {
  return exportForExternalSigning(plan, userSelected(address), ref, { reader: state.verified!.reader, backups: P.backups, createdAt: new Date().toISOString() });
}
export async function attachExternalSignature(plan: Plan, signature: string, ref: SessionRef, source: string) { return attachSignature(plan, signature, ref, source); }
export async function importSignedText(ref: SessionRef, text: string, context: Parameters<typeof importSignedOperation>[2]['context'], source: string, checker?: SubmissionChecker) {
  return importSignedOperation(ref, text, { context, source, ...(checker ? { checker } : {}) });
}
export type { Hex };

// ---- R4b: resuming an UNSIGNED operation artifact in a new page (no original session, no storage) -----------------------------------------------------------------
/** what the user explicitly gave to authorize ONE signing action of a resumed operation: the exact statement of the reviewed operation and the exact current risk bindings */
export interface ResumeAuthorizationGiven { resumed: ResumedOperation; statement: string; riskConfirmations: RiskConfirmation[] }
export interface ResumeView { source: string; review: ResumeReview; resumed: ResumedOperation | null; at: string; discoveryBlock: bigint | null }
/** the resumed operation the page currently holds, with the authorization the user has given so far (nothing is authorized until the user ticks the confirmations) */
export const RESUME: { view: ResumeView | null; authorization: ResumeAuthorizationGiven | null } = { view: null, authorization: null };
/** the authorization for `plan`, only when it is the plan of the resumed operation AND the user authorized it */
export const resumeAuthorizationFor = (plan: Plan): ResumeAuthorizationGiven | null => (RESUME.authorization && RESUME.authorization.resumed.plan === plan ? RESUME.authorization : null);
export const isResumedPlan = (plan: Plan): boolean => RESUME.view?.resumed?.plan === plan;
/** the account the artifact is bound to and its authenticator, read offline (to tell the user what to enter in step 1 and to pick the right control evidence); never trusted */
export function peekArtifact(text: string): { account: Address; chainId: number; authenticator: Address } | null {
  try { const a = parseOperationArtifact(text); return { account: a.binding.account, chainId: a.binding.chainId, authenticator: a.plan.authenticator }; } catch { return null; }
}
/**
 * Verifies an unsigned operation artifact against the CURRENT chain and the discovery of THIS session (core `resumeUnsignedOperation` with a real lock-out analysis). Signs nothing and asks no signer.
 * The discovery (step 4 or the resume panel) must have run: without it the core marks the lock-out analysis unknown.
 */
export async function resumeUnsigned(text: string, source: string): Promise<ResumeView> {
  const v = state.verified, b = bindingOf(), ref = sessionRef(), d = state.discovery;
  if (!v || !b || !ref) throw new Error('check the account first');
  const peek = peekArtifact(text);
  const analysis = d && d.account.toLowerCase() === b.account.toLowerCase() ? { context: { binding: b, identity: v.identity, discovery: d }, controls: peek ? controlsForOthers(peek.authenticator) : [] } : undefined;
  RESUME.authorization = null;
  const r = await resumeUnsignedOperation(text, { reader: v.reader, context: b, session: ref, source, ...(analysis ? { analysis } : {}) });
  const view: ResumeView = { source, review: r.review, resumed: r.state === 'resumed' ? r.resumed : null, at: new Date().toISOString(), discoveryBlock: analysis ? d!.pinnedBlock.number : null };
  RESUME.view = view; return view;
}
/** the user ticked the review: record the authorization (the statement of THIS reviewed operation and the exact binding of each current risk). Nothing is signed. */
export function authorizeResumed(view: ResumeView, riskConfirmations: RiskConfirmation[]): ResumeAuthorizationGiven {
  if (!view.resumed || !view.review.authorizationStatement) throw new Error('this operation cannot be authorized: it did not pass the review');
  const a = { resumed: view.resumed, statement: view.review.authorizationStatement, riskConfirmations }; RESUME.authorization = a; return a;
}
export const revokeResumeAuthorization = (): void => { RESUME.authorization = null; };
