// HARDWARE signers (R0 section 6A): Ledger (`signPersonalMessage` of an injected hw-app-eth object) and Trezor (`ethereumSignMessage` of the reviewed TrezorSession). Both sign the 32 raw
// bytes of the userOpHash as an EIP-191 message at the authenticator's derivation path. Rules:
//   * the address is DERIVED FIRST (no signature requested) and must EQUAL the authenticator, else the flow refuses before any intent is recorded,
//   * a definite decline exists ONLY for the device's explicit cancel code (Ledger status 0x6985; Trezor Failure_ActionCancelled/PinCancelled = TrezorError kind `user_cancelled`);
//     a disconnect, timeout, any other error, or an address/signature that does not verify is UNCERTAIN (a signature may exist),
//   * Trezor: the temporary Prompt relaxation (fully hardened Bunker paths are refused by Strict) is used only with an explicit consent callback, restored to Strict and READ BACK after
//     the flow (`release`), and reported in `lastSafety`. If Strict could not be restored (or the device vanished while relaxed) the device is BLOCKED for further signing use in this
//     application until the user acknowledges the interrupted safety state (`acknowledgeInterruptedSafety`),
//   * on-demand authorization (WebHID/WebUSB permission) is the caller's contextual button click before this module is used; nothing here requests a device.
import { concat, hexToBytes, numberToHex, pad, getAddress } from 'viem';
import { RelaxedSession, TrezorError } from '@bunker/signer-trezor';
import type { ConsentInfo, SafetyOutcome, SafetyUi, TrezorSession } from '@bunker/signer-trezor';
import { formatPath, parsePathString } from '../authority.ts';
import type { TrezorAccess } from '../hardware.ts';
import { sameAddress } from '../hex.ts';
import type { Hex } from 'viem';
import type { PreflightResult, SignerPort, SignOutcome, SignRequest } from './flow.ts';

const pathComponents = (p: string | readonly number[]): number[] => (typeof p === 'string' ? parsePathString(p) : [...p]);
/** explicit device cancel codes only (as the wallet classifies them; re-stated independently) */
export function isDefiniteCancel(e: unknown): boolean {
  const x = e as { statusCode?: unknown; kind?: unknown; name?: unknown } | null;
  return x?.statusCode === 0x6985 || (x?.name === 'TrezorError' && x.kind === 'user_cancelled');
}
const rs = (v: unknown): Hex | null => { const h = String(v).replace(/^0x/, ''); return /^[0-9a-fA-F]{1,64}$/.test(h) ? (`0x${h.padStart(64, '0')}` as Hex) : null; };
function assemble(r: unknown, s: unknown, v: unknown): Hex | null {
  const R = rs(r), S = rs(s); const V = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : typeof v === 'string' && /^(0x)?[0-9a-fA-F]{1,2}$/.test(v) ? parseInt(v.replace(/^0x/, ''), 16) : NaN;
  if (!R || !S || !Number.isInteger(V) || V < 0 || V > 255) return null;
  return concat([pad(R, { size: 32 }), pad(S, { size: 32 }), numberToHex(V, { size: 1 })]);
}

// ---- Ledger -----------------------------------------------------------------------------------------------------------------------
/** the part of @ledgerhq/hw-app-eth that is used (injected: this package depends on no Ledger library) */
export interface LedgerSignApp {
  getAddress(path: string, display?: boolean, chainCode?: boolean): Promise<{ address: string }>;
  signPersonalMessage(path: string, messageHex: string): Promise<{ r: string; s: string; v: number | string }>;
}
export class LedgerSigner implements SignerPort {
  readonly kind = 'ledger' as const;
  readonly #path: string;
  constructor(private readonly app: LedgerSignApp, path: string | readonly number[]) { this.#path = formatPath(pathComponents(path)).slice(2); }   // hw-app-eth wants no leading "m/"
  describe(): string { return `Ledger (Ethereum app) at m/${this.#path}`; }
  async preflight(req: SignRequest): Promise<PreflightResult> {
    try {
      const a = getAddress((await this.app.getAddress(this.#path, false, false)).address);
      return sameAddress(a, req.address) ? { ok: true } : { ok: false, code: 'device-address-mismatch', detail: `the Ledger derives ${a} at m/${this.#path}, not the authenticator ${req.address}` };
    } catch (e) { return { ok: false, code: 'device-error', detail: `the Ledger could not derive the address (${e instanceof Error ? e.message.slice(0, 100) : 'error'}); nothing was signed` }; }
  }
  async sign(req: SignRequest): Promise<SignOutcome> {
    try {
      const r = await this.app.signPersonalMessage(this.#path, req.userOpHash.slice(2));
      const sig = assemble(r?.r, r?.s, r?.v);
      return sig ? { kind: 'signed', signature: sig } : { kind: 'uncertain', reason: 'the Ledger returned a malformed signature' };
    } catch (e) { return isDefiniteCancel(e) ? { kind: 'declined', basis: 'device-cancel' } : { kind: 'uncertain', reason: `the Ledger request failed (${e instanceof Error ? e.message.slice(0, 100) : 'error'}); a signature may have been produced` }; }
  }
}

// ---- Trezor -----------------------------------------------------------------------------------------------------------------------
export interface InterruptedSafety { restoreError: string; advice: string; outcome: SafetyOutcome }
const BLOCKED = new WeakMap<TrezorSession, InterruptedSafety>();
/** the interrupted-safety state of a Trezor session (Strict could not be restored): further SIGNING use of this device in this application is blocked until acknowledged */
export const interruptedSafety = (s: TrezorSession): InterruptedSafety | null => BLOCKED.get(s) ?? null;
/** the user confirms that they checked the device settings (restart/replug returns the temporary Prompt mode to Strict) */
export function acknowledgeInterruptedSafety(s: TrezorSession): boolean { return BLOCKED.delete(s); }
export interface TrezorSignerOptions { /** needed for fully hardened Bunker paths on a Strict device; without it a Strict device simply refuses them */ safetyUi?: SafetyUi; consent?: ConsentInfo }
export class TrezorSigner implements SignerPort {
  readonly kind = 'trezor' as const;
  /** report of the last relaxation: whether it changed the device and whether Strict was restored and read back */
  lastSafety: SafetyOutcome | null = null;
  #relaxed: RelaxedSession | null = null;
  readonly #path: number[];
  constructor(private readonly access: TrezorAccess, path: string | readonly number[], private readonly o: TrezorSignerOptions = {}) { this.#path = pathComponents(path); }
  describe(): string { return `${this.access.describe()} at ${formatPath(this.#path)}`; }
  async preflight(req: SignRequest): Promise<PreflightResult> {
    const blocked = interruptedSafety(this.access.session);
    if (blocked) return { ok: false, code: 'device-blocked-interrupted-safety', detail: `an earlier session left the Trezor safety state unconfirmed (${blocked.restoreError}). ${blocked.advice} Acknowledge it before using this device again.` };
    try {
      if (this.o.safetyUi) this.#relaxed = await RelaxedSession.begin(this.access.session, this.o.safetyUi, this.o.consent);
      const a = await this.access.addressAtPath(this.#path);
      return sameAddress(a, req.address) ? { ok: true } : { ok: false, code: 'device-address-mismatch', detail: `the Trezor derives ${a} at ${formatPath(this.#path)}, not the authenticator ${req.address}` };
    } catch (e) {
      const kind = e instanceof TrezorError ? e.kind : 'error';
      return { ok: false, code: kind === 'safety_declined' || kind === 'safety_change_rejected' ? 'device-safety-declined' : 'device-error', detail: `the Trezor could not derive the address (${e instanceof Error ? e.message.slice(0, 100) : 'error'}); nothing was signed` };
    }
  }
  async sign(req: SignRequest): Promise<SignOutcome> {
    if (interruptedSafety(this.access.session)) return { kind: 'uncertain', reason: 'the device is blocked (interrupted safety state); no request was sent' };
    try {
      const r = await this.access.session.ethereumSignMessage(this.#path, hexToBytes(req.userOpHash));
      if (r.address && !sameAddress(getAddress(r.address), req.address)) return { kind: 'uncertain', reason: 'the Trezor reports a different signing address than the authenticator: the returned value is not used' };
      const sig = assemble(r.r, r.s, r.v);
      return sig ? { kind: 'signed', signature: sig } : { kind: 'uncertain', reason: 'the Trezor returned a malformed signature' };
    } catch (e) { return isDefiniteCancel(e) ? { kind: 'declined', basis: 'device-cancel' } : { kind: 'uncertain', reason: `the Trezor request failed (${e instanceof Error ? e.message.slice(0, 100) : 'error'}); a signature may have been produced` }; }
  }
  /** restores Strict (if this signer relaxed it) and reads it back; an unrestored device is BLOCKED until acknowledged */
  async release(): Promise<void> {
    const r = this.#relaxed; this.#relaxed = null; if (!r) return;
    const out = await r.end(); this.lastSafety = out;
    if (out.changed && out.restored !== true) BLOCKED.set(this.access.session, { restoreError: out.restoreError ?? 'Strict was not confirmed', advice: 'Restart (unplug and replug) the Trezor: the temporary Prompt mode is held in RAM and returns to Strict on restart; check the safety setting afterwards.', outcome: out });
  }
}

