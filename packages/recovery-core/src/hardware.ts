// HARDWARE access, address derivation ONLY: Ledger (hw-app-eth getAddress(path, false, false) over an injected app object) and Trezor (@bunker/signer-trezor
// TrezorSession over an injected WebUSB-shaped interface, ethereumGetAddress with show_display=false). No seed, key, xpub or chain code is ever requested and no
// message or transaction is sent for signing. The Trezor "Prompt" relaxation (needed for the fully hardened Bunker path) is used ONLY around address
// derivation, with an explicit consent callback, restoration to Strict and a read-back report (reusing @bunker/signer-trezor RelaxedSession as is).
import { getAddress } from 'viem';
import type { Address } from 'viem';
import { RelaxedSession, TrezorSession, UsbTransport, TREZOR_USB_FILTERS } from '@bunker/signer-trezor';
import type { CloseReport, SafetyEvent, SafetyOutcome, SafetyUi, ConsentInfo, TrezorUi } from '@bunker/signer-trezor';
import { RecoveryError } from './errors.ts';
import { bunkerPath, bunkerPathString, enumerateRange, formatPath, parsePathString } from './authority.ts';
import type { AccessMethod, BunkerKeyId, DerivationRange, DerivedAddress } from './authority.ts';

/** the narrow WebUSB filter list (supported Trezor vendor/product ids only) for the device chooser, and the Ledger vendor id for WebHID (the filter @ledgerhq/hw-transport-webhid itself uses) */
export { TREZOR_USB_FILTERS };
export const LEDGER_VENDOR_ID = 0x2c97;
export type { SafetyUi, ConsentInfo, SafetyOutcome, SafetyEvent, TrezorUi, CloseReport };

/** the part of @ledgerhq/hw-app-eth that is used (injected: this package depends on no Ledger library) */
export interface LedgerEthApp { getAddress(path: string, display?: boolean, chainCode?: boolean): Promise<{ address: string }> }

export class LedgerAccess implements AccessMethod {
  readonly kind = 'ledger' as const;
  readonly #seen = new Set<string>();
  constructor(private readonly eth: LedgerEthApp) {}
  describe(): string { return 'Ledger (Ethereum app, addresses only)'; }
  /** `path` as `m/44'/60'/...` or with components; hw-app-eth wants it without the leading "m/" */
  async addressAtPath(path: readonly number[] | string): Promise<Address> {
    const comps = typeof path === 'string' ? parsePathString(path) : [...path];
    const r = await this.eth.getAddress(formatPath(comps).slice(2), false, false);   // display=false, chainCode=false: no xpub material is requested
    const a = getAddress(r.address); this.#seen.add(a.toLowerCase()); return a;
  }
  addressAt(id: BunkerKeyId): Promise<Address> { return this.addressAtPath(bunkerPath(id)); }
  async *listAddresses(range: DerivationRange, opts: { signal?: AbortSignal; max?: number } = {}): AsyncGenerator<DerivedAddress> {
    for (const id of enumerateRange(range, opts.max)) { if (opts.signal?.aborted) return; yield { id, path: bunkerPathString(id), address: await this.addressAt(id) }; }
  }
  async holds(address: Address): Promise<boolean> { return this.#seen.has(address.toLowerCase()); }
}

/** WebUSB-shaped device interface (`navigator.usb` in a browser, a fake in tests); the shape is checked by the transport library */
export type UsbInterfaceApi = ConstructorParameters<typeof UsbTransport>[0]['usbInterface'];
export interface TrezorAccessOptions {
  ui?: TrezorUi;
  /** Called to ask for the temporary Prompt relaxation (Strict refuses the Bunker path). If omitted, a Strict device simply refuses Bunker paths. */
  safetyUi?: SafetyUi;
  consent?: ConsentInfo;
  devicePath?: string;
}
export class TrezorAccess implements AccessMethod {
  readonly kind = 'trezor' as const;
  readonly #seen = new Set<string>();
  /** the report of the last relaxation: whether it changed the device, whether Strict was restored and read back */
  lastSafety: SafetyOutcome | null = null;
  private constructor(readonly session: TrezorSession, private readonly o: TrezorAccessOptions) {}
  /** opens the device over an injected WebUSB-shaped interface (`navigator.usb` in a browser): the caller has already obtained the user's permission */
  static async open(usbInterface: UsbInterfaceApi, o: TrezorAccessOptions = {}): Promise<TrezorAccess> {
    const transport = new UsbTransport({ usbInterface, kind: 'web' });
    const session = await TrezorSession.open(transport, { ...(o.ui ? { ui: o.ui } : {}), ...(o.devicePath ? { devicePath: o.devicePath } : {}) });
    return new TrezorAccess(session, o);
  }
  static fromSession(session: TrezorSession, o: TrezorAccessOptions = {}): TrezorAccess { return new TrezorAccess(session, o); }
  describe(): string { return `Trezor ${String(this.session.features.internal_model ?? this.session.features.model ?? '')} (addresses only)`.trim(); }
  /** one derivation WITHOUT any relaxation (a Strict device refuses non-standard paths with forbidden_key_path) */
  async addressAtPath(path: readonly number[] | string): Promise<Address> {
    const comps = typeof path === 'string' ? parsePathString(path) : [...path];
    const a = getAddress(await this.session.ethereumGetAddress(comps)); this.#seen.add(a.toLowerCase()); return a;
  }
  addressAt(id: BunkerKeyId): Promise<Address> { return this.addressAtPath(bunkerPath(id)); }
  /**
   * Derives a bounded range. If `safetyUi` was given the device is put in the temporary Prompt mode after explicit consent, ONCE for the whole range, and always
   * restored to Strict and read back in `finally` (also when the consumer stops early); the report is in `lastSafety`.
   */
  async *listAddresses(range: DerivationRange, opts: { signal?: AbortSignal; max?: number } = {}): AsyncGenerator<DerivedAddress> {
    const ids = [...enumerateRange(range, opts.max)];
    const relaxed = this.o.safetyUi ? await RelaxedSession.begin(this.session, this.o.safetyUi, this.o.consent) : null;
    try {
      for (const id of ids) { if (opts.signal?.aborted) return; yield { id, path: bunkerPathString(id), address: await this.addressAt(id) }; }
    } finally { if (relaxed) this.lastSafety = await relaxed.end(); }
  }
  async holds(address: Address): Promise<boolean> { return this.#seen.has(address.toLowerCase()); }
  close(): Promise<CloseReport> { return this.session.close(); }
}
