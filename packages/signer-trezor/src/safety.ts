// Temporary relaxation of Trezor "safety checks" so fully hardened bunker paths are accepted.
//
// Facts from firmware source (trezor-firmware main: core/src/apps/common/safety_checks.py and
// management/apply_settings.py; NOT yet device-verified by us):
//  * Strict (default): paths outside the allowed Ethereum schemas fail with "Forbidden key path".
//  * ApplySettings{safety_checks=PromptTemporarily}: persistent level is (re)written as STRICT and a
//    RAM cache entry is set, so a reboot returns to Strict. The device demands a HOLD-to-confirm.
//  * !! If the persistent level was PromptAlways, PromptTemporarily OVERWRITES it with Strict. So this
//    code NEVER requests PromptTemporarily unless the effective level is Strict.
//  * ApplySettings{Strict} needs a (non-hold) confirmation and clears the cache entry.
// We never request PromptAlways, never change anything without consent, never touch other settings.
import { TrezorError } from './errors.ts';
import type { SafetyLevel, TrezorSession } from './session.ts';

export interface SafetyUi {
  /** Must explain the why and the side effects; return true only on explicit user consent. */
  requestConsent(info: ConsentInfo): Promise<boolean>;
  notify?(event: SafetyEvent): void;
}
export interface ConsentInfo {
  title: string;
  reasons: string[];
  sideEffects: string[];
  restorePlan: string;
}
export type SafetyEvent =
  | { kind: 'already_relaxed'; level: SafetyLevel }
  | { kind: 'requesting_temporary_prompt' }
  | { kind: 'temporary_prompt_active' }
  | { kind: 'restoring_strict' }
  | { kind: 'restored' }
  | { kind: 'restore_failed'; error: string; advice: string };

export interface SafetyOutcome {
  initialLevel: SafetyLevel | undefined;
  /** true if this call changed the device setting */
  changed: boolean;
  /** only meaningful if changed */
  restored: boolean | null;
  restoreError?: string;
  finalLevel?: SafetyLevel | undefined;
}

export const DEFAULT_CONSENT: ConsentInfo = {
  title: 'Allow the Trezor to accept the Bunker Mode key path?',
  reasons: [
    "Bunker Mode keys use a fully hardened, non-standard derivation path (m/44'/60'/family'/9999'/chain'/index'/role'/key') so that retired keys reveal nothing about your other keys.",
    'Trezor Strict safety checks reject every path outside its small list of standard Ethereum paths, so the device will refuse these keys unless the checks are relaxed.',
  ],
  sideEffects: [
    'While relaxed ("Prompt" mode) your Trezor will ALSO stop blocking other unusual actions; it will instead ask you for confirmation. Read every screen while this is active.',
    'You will have to confirm the change on the device itself (a hold-to-confirm screen).',
  ],
  restorePlan: 'When this signing session ends we will ask the device to go back to Strict (you confirm that on the device too). If that cannot be done, unplugging/restarting the Trezor restores Strict.',
};

/**
 * A relaxed section that can span MANY operations (one hold-to-confirm to enable and one confirmation to restore for a
 * whole signing session, instead of per signature). Same rules as `withRelaxedPathChecks`:
 *  - Strict + consent: PromptTemporarily, read back, ... caller MUST call `end()` (in a `finally`); `end()` is idempotent
 *    and always tries to restore Strict, reads the level back, and reports restore failure (with the restart advice).
 *  - already PromptTemporarily/PromptAlways: nothing is changed and nothing is restored.
 * Never PromptAlways; never PromptTemporarily unless the effective level is Strict (a persisted PromptAlways would be
 * overwritten by the firmware).
 */
export class RelaxedSession {
  private ended = false;
  private constructor(private readonly session: TrezorSession, private readonly ui: SafetyUi, readonly outcome: SafetyOutcome) {}

  static async begin(session: TrezorSession, ui: SafetyUi, consent: ConsentInfo = DEFAULT_CONSENT): Promise<RelaxedSession> {
    await session.refreshFeatures();
    const initial = session.safetyLevel();
    if (initial === 'PromptAlways' || initial === 'PromptTemporarily') {
      ui.notify?.({ kind: 'already_relaxed', level: initial });
      const rs = new RelaxedSession(session, ui, { initialLevel: initial, changed: false, restored: null, finalLevel: initial });
      rs.ended = true; // nothing to restore
      return rs;
    }
    if (initial !== 'Strict') {
      // Unknown/absent value (old firmware that predates the setting, or a new enum): do not guess.
      throw new TrezorError('unsupported', `cannot determine safety-check level (got ${String(initial)}); refusing to change settings`);
    }
    if (!(await ui.requestConsent(consent))) throw new TrezorError('safety_declined', 'user declined to relax safety checks; nothing was changed');

    ui.notify?.({ kind: 'requesting_temporary_prompt' });
    try { await session.applySafetyChecks('PromptTemporarily'); }
    catch (e) {
      if (e instanceof TrezorError && e.kind === 'user_cancelled') throw new TrezorError('safety_change_rejected', 'the change was rejected on the device; nothing was changed', e.code);
      throw e;
    }
    // Do not trust the Success blindly: read the effective level back.
    await session.refreshFeatures();
    if (session.safetyLevel() !== 'PromptTemporarily') {
      throw new TrezorError('device_failure', `device reported safety level ${String(session.safetyLevel())} after the change; aborting`);
    }
    ui.notify?.({ kind: 'temporary_prompt_active' });
    return new RelaxedSession(session, ui, { initialLevel: initial, changed: true, restored: false });
  }

  /** Restore Strict if (and only if) this object relaxed it. Idempotent; never throws; result in `outcome`. */
  async end(): Promise<SafetyOutcome> {
    if (this.ended) return this.outcome;
    this.ended = true;
    const out = this.outcome;
    if (this.session.lost) {
      // the device was unplugged: nothing can be sent to it. A reconnect/restart returns it to Strict (the temporary level lives in RAM).
      out.restored = false; out.restoreError = 'the device was disconnected, so Strict could not be restored explicitly';
      this.ui.notify?.({ kind: 'restore_failed', error: out.restoreError, advice: RESTORE_ADVICE });
      return out;
    }
    this.ui.notify?.({ kind: 'restoring_strict' });
    try {
      await this.session.applySafetyChecks('Strict');
      await this.session.refreshFeatures();
      out.finalLevel = this.session.safetyLevel();
      out.restored = out.finalLevel === 'Strict';
      if (!out.restored) out.restoreError = `device reports ${String(out.finalLevel)} after restore request`;
    } catch (e) {
      out.restored = false;
      out.restoreError = e instanceof Error ? e.message : String(e);
    }
    if (out.restored) this.ui.notify?.({ kind: 'restored' });
    else this.ui.notify?.({ kind: 'restore_failed', error: out.restoreError ?? 'unknown', advice: RESTORE_ADVICE });
    return out;
  }

  /** Run one operation inside the session. */
  run<T>(fn: () => Promise<T>): Promise<T> { return fn(); }
}

export const RESTORE_ADVICE = 'Restart (unplug and replug) the Trezor: the temporary Prompt mode is held in RAM and is cleared on restart, which returns the device to Strict. Check Trezor Suite > Settings afterwards.';

/**
 * Runs `fn` with the device able to accept a nonstandard path (a single-use RelaxedSession).
 *  - Strict + user consents  : switch to PromptTemporarily, verify, run, ALWAYS try to restore Strict, verify.
 *  - already PromptTemporarily/PromptAlways : run unchanged; nothing is modified or restored (user's choice).
 *  - consent declined / change rejected on device: throw, nothing changed.
 * Prefer `RelaxedSession` directly when several signatures are needed: it needs one enable and one restore confirmation in total.
 */
export async function withRelaxedPathChecks<T>(
  session: TrezorSession, ui: SafetyUi, fn: () => Promise<T>, consent: ConsentInfo = DEFAULT_CONSENT,
): Promise<{ value: T; safety: SafetyOutcome }> {
  const rs = await RelaxedSession.begin(session, ui, consent);
  let value!: T; let failure: unknown; let ok = false;
  try { value = await fn(); ok = true; } catch (e) { failure = e; }
  const safety = await rs.end(); // restore on success, failure and cancellation alike
  if (!ok) { (failure as { safety?: SafetyOutcome }).safety = safety; throw failure; }
  return { value, safety };
}
