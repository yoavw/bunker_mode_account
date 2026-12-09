// Minimal Trezor wire-protocol v1 session: exactly the messages Bunker Mode needs.
// (Model One / T / Safe 3 / Safe 5. Safe 7 uses the THP protocol: NOT supported here.)
import { loadTrezorProtobuf } from './protobuf.ts';
import { TrezorError, failureToError } from './errors.ts';
import type { UsbTransport } from './transport.ts';

export type SafetyLevel = 'Strict' | 'PromptAlways' | 'PromptTemporarily';
export type PathArray = readonly number[];

export interface TrezorUi {
  /** Informational: the device asked for a physical confirmation (code e.g. 'UnknownDerivationPath'). */
  onButtonRequest?(code: string): void;
  /** Passphrase: default is entry on the device itself. Host entry must be opted into by the app. */
  passphrase?(): Promise<{ onDevice: true } | { passphrase: string }>;
  /** Model One PIN matrix (host-side positions). If absent the request is cancelled. */
  pinMatrix?(): Promise<string>;
}

export interface Features {
  vendor?: string; model?: string; internal_model?: string;
  major_version: number; minor_version: number; patch_version: number;
  initialized?: boolean; unlocked?: boolean | null; bootloader_mode?: boolean | null;
  passphrase_protection?: boolean; pin_protection?: boolean; safety_checks?: SafetyLevel | number | null;
  [k: string]: unknown;
}

const LEVEL_BY_NUMBER: SafetyLevel[] = ['Strict', 'PromptAlways', 'PromptTemporarily'];
export function normalizeSafetyLevel(v: Features['safety_checks']): SafetyLevel | undefined {
  if (typeof v === 'number') return LEVEL_BY_NUMBER[v];
  return v ?? undefined;
}

/** Transport failures that mean the device is no longer there (USB unplugged, reset, power loss), as opposed to a refusal or a protocol error. */
export const deviceGone = (text: string): boolean => /NO_DEVICE|NO_SUCH_DEVICE|disconnect/i.test(text);

interface Msg { type: string; message: Record<string, any> }
const hex = (b: Uint8Array | readonly number[]): string => Array.from(b as ArrayLike<number>, (x) => x.toString(16).padStart(2, '0')).join('');

const DEVICE_GONE_CODES = /device not found|device disconnected|DEVICE_NOT_FOUND|DEVICE_DISCONNECTED|NO_DEVICE/i;
/** What `close()` could not do while the device was (or may still have been) connected. Empty `issues` = clean. */
export interface CloseReport { deviceLost: boolean; issues: string[] }

export class TrezorSession {
  readonly transport: UsbTransport;
  private session: any;
  private path: any;
  private ui: TrezorUi;
  features!: Features;
  /** true once a transport failure showed that the device is gone (unplugged mid-operation): nothing further is sent to it and its session is not released */
  lost = false;
  private constructor(transport: UsbTransport, ui: TrezorUi) { this.transport = transport; this.ui = ui; }

  static async open(transport: UsbTransport, opts: { ui?: TrezorUi; devicePath?: string; onCleanupIssue?: (r: CloseReport) => void } = {}): Promise<TrezorSession> {
    loadTrezorProtobuf();
    const s = new TrezorSession(transport, opts.ui ?? {});
    // a failure anywhere below (init, enumeration, acquire, Initialize) must not leave an acquired session or a running transport behind; the ORIGINAL error is what the caller sees
    try {
      const init = await transport.init();
      if (!init.success) throw new TrezorError('transport', `transport init failed: ${init.error.code}`, init.error.code);
      const en = await transport.enumerate();
      if (!en.success) throw new TrezorError('transport', `enumerate failed: ${en.error.code}${en.error.message ? ' ' + en.error.message : ''}`, en.error.code);
      const d = opts.devicePath ? en.payload.find((x) => x.path === opts.devicePath) : en.payload[0];
      if (!d) throw new TrezorError('no_device', 'no Trezor found (is it connected, unlocked, and not held open by Trezor Suite / Bridge / another tab?)');
      if (en.payload.length > 1 && !opts.devicePath) throw new TrezorError('transport', 'more than one Trezor connected; connect exactly one or pass devicePath');
      const acq = await transport.acquire({ input: { path: d.path, previous: null } });
      if (!acq.success) throw new TrezorError('transport', `acquire failed: ${acq.error.code}${acq.error.message ? ' ' + acq.error.message : ''}${acq.error.code === 'LIBUSB_ERROR_ACCESS' ? ' (permissions: install the udev rules)' : ''}`, acq.error.code);
      s.session = acq.payload; s.path = d.path;
      await s.initialize();

    } catch (e) {
      // the ORIGINAL error is what the caller gets; what the cleanup could not do is attached to it (and passed to onCleanupIssue) instead of being discarded
      const report = await s.close();
      if (report.issues.length) { (e as { cleanup?: CloseReport }).cleanup = report; opts.onCleanupIssue?.(report); }
      throw e;
    }
    return s;
  }

  /**
   * Teardown never throws, and reports what it could not do. If the device is gone (a transport failure said so, or enumeration no longer lists it) the session is
   * NOT released and nothing about that is an issue: the library's session bookkeeping has already dropped the device, and releasing a vanished device makes it log
   * "Cannot set properties of undefined (setting 'session')" from inside the library. Anything that fails while the device IS (or may still be) connected is an
   * UNEXPECTED issue and is returned for the caller to report. Idempotent.
   */
  async close(): Promise<CloseReport> {
    const issues: string[] = [];
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!;
    if (this.session) {
      const session = this.session; this.session = undefined;
      if (!this.lost) {
        const p = await this.presence();
        if (p.state === 'absent') this.lost = true;
        else if (p.state === 'unknown') issues.push(`could not confirm whether the device is still connected (${p.error}); trying to release the session anyway`);
      }
      if (!this.lost) {
        try {
          // the transport API reports most failures as an UNSUCCESSFUL RESULT, not as an exception: check both
          const r = await this.transport.release({ path: this.path, session });
          if (!r.success) {
            const code = String((r.error as unknown as { error?: string } | string | undefined) instanceof Object ? (r.error as { error?: string }).error : r.error);
            if (DEVICE_GONE_CODES.test(code)) this.lost = true; // it vanished while we were releasing: expected, not an issue
            else issues.push(`releasing the device session was refused by the transport (${code})`);
          }
        } catch (e) { issues.push(`releasing the device session failed (${why(e)})`); }
      }
    }
    try { this.transport.stop(); } catch (e) { if (!this.lost) issues.push(`stopping the transport failed (${why(e)})`); }
    return { deviceLost: this.lost, issues };
  }
  private async presence(): Promise<{ state: 'present' | 'absent' } | { state: 'unknown'; error: string }> {
    try {
      const en = await this.transport.enumerate();
      if (!en.success) return { state: 'unknown', error: `${en.error.code}${en.error.message ? ': ' + en.error.message : ''}` };
      return { state: en.payload.some((x) => x.path === this.path) ? 'present' : 'absent' };
    } catch (e) { return { state: 'unknown', error: e instanceof Error ? e.message.split('\n')[0]! : String(e) }; }
  }

  /** Sends one message and runs the interaction loop until a terminal response arrives. */
  async call(name: string, data: Record<string, unknown> = {}, opts: { signal?: AbortSignal } = {}): Promise<Msg> {
    let n = name; let d = data;
    for (let i = 0; i < 64; i++) {
      const callArgs: Parameters<UsbTransport['call']>[0] = { session: this.session, name: n, data: d };
      if (opts.signal) callArgs.signal = opts.signal;
      const r = await this.transport.call(callArgs);
      if (!r.success) {
        const text = `${r.error.code}${r.error.message ? ': ' + r.error.message : ''}`;
        if (deviceGone(text)) this.lost = true;
        throw new TrezorError('transport', text, r.error.code);
      }
      const m = r.payload as unknown as Msg;
      switch (m.type) {
        case 'ButtonRequest': this.ui.onButtonRequest?.(String(m.message.code ?? 'Other').replace(/^ButtonRequest_/, '')); n = 'ButtonAck'; d = {}; continue;
        case 'PassphraseRequest': {
          const p = this.ui.passphrase ? await this.ui.passphrase() : { onDevice: true as const };
          n = 'PassphraseAck'; d = 'onDevice' in p ? { on_device: true } : { passphrase: p.passphrase }; continue;
        }
        case 'PinMatrixRequest': {
          if (!this.ui.pinMatrix) { try { await this.transport.send({ session: this.session, name: 'Cancel', data: {} }); } catch { /* ignore */ } throw new TrezorError('pin_required', 'device wants the PIN matrix entered on the host (Model One); not supported by this tool'); }
          n = 'PinMatrixAck'; d = { pin: await this.ui.pinMatrix() }; continue;
        }
        case 'Failure': throw failureToError(m.message);
        default: return m;
      }
    }
    throw new TrezorError('unexpected_message', 'interaction loop did not terminate');
  }

  private expect(m: Msg, type: string): Record<string, any> {
    if (m.type !== type) throw new TrezorError('unexpected_message', `expected ${type}, got ${m.type}`);
    return m.message;
  }

  async initialize(): Promise<Features> {
    this.features = this.expect(await this.call('Initialize'), 'Features') as Features;
    return this.features;
  }
  async refreshFeatures(): Promise<Features> {
    this.features = this.expect(await this.call('GetFeatures'), 'Features') as Features;
    return this.features;
  }
  safetyLevel(): SafetyLevel | undefined { return normalizeSafetyLevel(this.features.safety_checks); }

  // ---- Ethereum -----------------------------------------------------------
  /** Address only, no on-screen display. Never exports public keys or xpubs. */
  async ethereumGetAddress(path: PathArray): Promise<string> {
    return String(this.expect(await this.call('EthereumGetAddress', { address_n: [...path], show_display: false }), 'EthereumAddress').address);
  }
  async ethereumSignMessage(path: PathArray, message: Uint8Array): Promise<{ r: string; s: string; v: number; address: string }> {
    const m = this.expect(await this.call('EthereumSignMessage', { address_n: [...path], message: hex(message) }), 'EthereumMessageSignature');
    return splitSignature(String(m.signature), String(m.address));
  }
  /** EIP-712 hash-only variant (domainSeparator + messageHash given as 32-byte hex). */
  async ethereumSignTypedHash(path: PathArray, domainSeparatorHash: string, messageHash: string): Promise<{ r: string; s: string; v: number; address: string }> {
    const strip = (h: string) => (h.startsWith('0x') ? h.slice(2) : h);
    const m = this.expect(await this.call('EthereumSignTypedHash', { address_n: [...path], domain_separator_hash: strip(domainSeparatorHash), message_hash: strip(messageHash) }), 'EthereumTypedDataSignature');
    return splitSignature(String(m.signature), String(m.address));
  }
  /** Raw safety-check change. Prefer withRelaxedPathChecks() (consent, verification, restore). */
  async applySafetyChecks(level: SafetyLevel): Promise<void> {
    this.expect(await this.call('ApplySettings', { safety_checks: level }), 'Success');
  }
}

export function splitSignature(sigHex: string, address: string): { r: string; s: string; v: number; address: string } {
  const h = sigHex.startsWith('0x') ? sigHex.slice(2) : sigHex;
  if (h.length !== 130) throw new TrezorError('unexpected_message', 'signature has unexpected length');
  return { r: '0x' + h.slice(0, 64), s: '0x' + h.slice(64, 128), v: parseInt(h.slice(128, 130), 16), address };
}
