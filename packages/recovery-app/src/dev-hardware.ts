// Hardware wallets, ADDRESS DERIVATION ONLY. Two separate user actions:
//   1. "Authorize": the browser's device chooser. `requestDevice` is the FIRST await of the click handler (transient user activation, normal tab), with narrow
//      vendor/product filters. A dismissed chooser is "nothing changed", not an error. Nothing is opened or queried.
//   2. "Read addresses": opens the already authorized device and derives addresses. No signing function of any library is called.
import { LEDGER_VENDOR_ID, LedgerAccess, RecoveryError, TREZOR_USB_FILTERS, TrezorAccess, bunkerPath, bunkerPathString, enumerateRange, formatPath, parsePathString, rangeSize } from '@bunker/recovery-core';
import type { BunkerKeyId, ConsentInfo, DerivationRange, LedgerEthApp, SafetyEvent, SafetyUi, UsbInterfaceApi } from '@bunker/recovery-core';
import type { Address } from 'viem';
import Eth from '@ledgerhq/hw-app-eth';
import TransportWebHID from '@ledgerhq/hw-transport-webhid';
import { deviceHook } from './hooks.ts';
import type { HidLike, UsbLike } from './hooks.ts';
import type { DerivedEntry } from './state.ts';

export interface AuthResult { cancelled: boolean; devices: string[] }
const isNotFound = (e: unknown): boolean => (e as { name?: string } | null)?.name === 'NotFoundError';
const hidApi = (): HidLike | undefined => deviceHook()?.hid ?? (navigator as unknown as { hid?: HidLike }).hid;
const usbApi = (): UsbLike | undefined => deviceHook()?.usb ?? (navigator as unknown as { usb?: UsbLike }).usb;

/** Ledger (WebHID). CALL THIS AS THE FIRST STATEMENT OF A CLICK HANDLER: requestDevice is its first await. */
export async function authorizeLedger(): Promise<AuthResult> {
  const hid = hidApi();
  if (!hid) throw new RecoveryError('no-webhid', 'This browser or page cannot use WebHID (a Chromium-based browser and a secure page, https:// or http://127.0.0.1, are needed).');
  let cancelled = false;
  try { const got = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] }); if (got.length === 0) cancelled = true; } // FIRST-AWAIT
  catch (e) { if (isNotFound(e)) cancelled = true; else throw e; }
  const granted = (await hid.getDevices()).filter((d) => d.vendorId === LEDGER_VENDOR_ID);
  return { cancelled, devices: granted.map((d) => d.productName || 'Ledger') };
}
/** Trezor (WebUSB). CALL THIS AS THE FIRST STATEMENT OF A CLICK HANDLER. */
export async function authorizeTrezor(): Promise<AuthResult> {
  const usb = usbApi();
  if (!usb) throw new RecoveryError('no-webusb', 'This browser or page cannot use WebUSB (a Chromium-based browser and a secure page, https:// or http://127.0.0.1, are needed).');
  let cancelled = false;
  try { await usb.requestDevice({ filters: TREZOR_USB_FILTERS }); } // FIRST-AWAIT
  catch (e) { if (isNotFound(e)) cancelled = true; else throw e; }
  const granted = (await usb.getDevices()).filter((d) => TREZOR_USB_FILTERS.some((f) => f.vendorId === d.vendorId && f.productId === d.productId));
  return { cancelled, devices: granted.map((d) => d.productName ?? 'Trezor') };
}

/** R6a: is a device of this kind already authorized for this page (read-only: nothing is opened or queried; the guided signing step then skips the second "authorize" click) */
export async function deviceAuthorized(kind: 'ledger' | 'trezor'): Promise<boolean> {
  try {
    if (kind === 'ledger') { const hid = hidApi(); return !!hid && (await hid.getDevices()).some((d) => d.vendorId === LEDGER_VENDOR_ID); }
    const usb = usbApi(); return !!usb && (await usb.getDevices()).some((d) => TREZOR_USB_FILTERS.some((f) => f.vendorId === d.vendorId && f.productId === d.productId));
  } catch { return false; }
}

export interface DeriveRequest { range?: DerivationRange; customPath?: string; max: number }
export const MAX_PER_READ = 64;
/** how many addresses a request will derive (validated before any device is touched) */
export function requestSize(r: DeriveRequest): number {
  if (r.customPath !== undefined && r.customPath.trim() !== '') { parsePathString(r.customPath.trim()); return 1; }
  if (!r.range) throw new RecoveryError('bad-range', 'choose a range or a custom path');
  const n = rangeSize(r.range);
  if (n > r.max) throw new RecoveryError('range-too-large', `that range holds ${n} addresses; at most ${r.max} can be read at once`);
  return n;
}

/** opens the already authorized Ledger (or the test double). The caller closes it. */
export async function openLedgerApp(): Promise<{ app: LedgerEthApp; close(): Promise<void> }> {
  const hook = deviceHook();
  if (hook?.openLedger) return hook.openLedger();
  const transport = await TransportWebHID.create();
  return { app: new Eth(transport) as unknown as LedgerEthApp, close: () => transport.close() };
}
export async function readLedger(r: DeriveRequest, progress: (done: number, total: number) => void): Promise<DerivedEntry[]> {
  const total = requestSize(r);
  const hook = deviceHook();
  const opened = await openLedgerApp();
  try {
    const ledger = new LedgerAccess(opened.app);
    const out: DerivedEntry[] = [];
    if (r.customPath && r.customPath.trim() !== '') { const path = r.customPath.trim(); out.push({ address: await ledger.addressAtPath(path), path }); progress(1, 1); return out; }
    for (const id of enumerateRange(r.range!, r.max)) { out.push({ address: await ledger.addressAt(id), path: bunkerPathString(id), id }); progress(out.length, total); }
    return out;
  } finally { await opened.close().catch(() => undefined); }
}

export interface TrezorUiHooks { consent(info: ConsentInfo): Promise<boolean>; notify(m: string): void }
export interface TrezorReadResult { entries: DerivedEntry[]; safety: string }
const SAFETY_TEXT = (e: SafetyEvent): string => e.kind === 'already_relaxed' ? `The device already was in ${e.level} mode; nothing was changed.` : e.kind === 'requesting_temporary_prompt' ? 'Asking the device for temporary Prompt mode: confirm on the device (hold to confirm).'
  : e.kind === 'temporary_prompt_active' ? 'Temporary Prompt mode is active.' : e.kind === 'restoring_strict' ? 'Restoring Strict mode: confirm on the device.' : e.kind === 'restored' ? 'Strict mode restored.' : `Strict mode could NOT be restored (${e.error}). ${e.advice}`;

export async function readTrezor(r: DeriveRequest, ui: TrezorUiHooks, progress: (done: number, total: number) => void): Promise<TrezorReadResult> {
  const total = requestSize(r);
  const usb = usbApi();
  if (!usb) throw new RecoveryError('no-webusb', 'WebUSB is not available.');
  const custom = r.customPath && r.customPath.trim() !== '' ? r.customPath.trim() : null;
  const access = await TrezorAccess.open(usb as unknown as UsbInterfaceApi, {
    ui: { onButtonRequest: () => ui.notify('Look at your Trezor and confirm there if it asks.') },
    ...(custom ? {} : { safetyUi: { requestConsent: ui.consent, notify: (e: SafetyEvent) => ui.notify(SAFETY_TEXT(e)) } }),
  });
  const entries: DerivedEntry[] = [];
  try {
    if (custom) { entries.push({ address: await access.addressAtPath(custom), path: custom }); progress(1, 1); }
    else for await (const d of access.listAddresses(r.range!, { max: r.max })) { entries.push({ address: d.address, path: d.path, id: d.id }); progress(entries.length, total); }
  } finally { await access.close().catch(() => undefined); }
  const s = access.lastSafety;
  const safety = !s ? (custom ? 'No safety setting was touched.' : 'No safety setting was changed.')
    : !s.changed ? `The device safety level was ${s.initialLevel ?? 'unknown'} and was not changed.`
    : s.restored ? `Temporary Prompt mode was used only for this read. Strict was restored and read back from the device: ${s.finalLevel ?? 'unknown'}.`
    : `WARNING: the device could not be confirmed back in Strict mode (${s.restoreError ?? 'unknown reason'}). Unplug and reconnect the Trezor to return it to Strict, then check its settings.`;
  return { entries, safety };
}

/** the Trezor consent/restoration texts as a SafetyUi for the library (used for derivation AND by the signer) */
export function trezorSafetyUi(ui: TrezorUiHooks): SafetyUi { return { requestConsent: ui.consent, notify: (e: SafetyEvent) => ui.notify(SAFETY_TEXT(e)) }; }
/** opens an authorized Trezor. `relax`: allow the consent-gated temporary Prompt mode for fully hardened Bunker paths while deriving. The caller closes it. */
export async function openTrezorAccess(ui: TrezorUiHooks, relax: boolean): Promise<TrezorAccess> {
  const usb = usbApi();
  if (!usb) throw new RecoveryError('no-webusb', 'WebUSB is not available.');
  return TrezorAccess.open(usb as unknown as UsbInterfaceApi, { ui: { onButtonRequest: () => ui.notify('Look at your Trezor and confirm there if it asks.') }, ...(relax ? { safetyUi: trezorSafetyUi(ui) } : {}) });
}

export interface HwDerivation { address: Address; path: string; device: 'ledger' | 'trezor'; scheme: 'bunker-v2' | 'user-path'; safety?: string }
/** derives ONE replacement address ON THE DEVICE (no key, seed, xpub or chain code is exported; no signature is requested) */
export async function deriveOnDevice(device: 'ledger' | 'trezor', where: { id?: BunkerKeyId; customPath?: string }, ui: TrezorUiHooks): Promise<HwDerivation> {
  const custom = where.customPath !== undefined && where.customPath.trim() !== '' ? where.customPath.trim() : null;
  if (!custom && !where.id) throw new RecoveryError('bad-range', 'choose a key number or a custom path');
  const comps = custom ? parsePathString(custom) : bunkerPath(where.id!);
  if (device === 'ledger') {
    const opened = await openLedgerApp();
    try { const address = await new LedgerAccess(opened.app).addressAtPath(comps); return { address, path: formatPath(comps), device, scheme: custom ? 'user-path' : 'bunker-v2' }; }
    finally { await opened.close().catch(() => undefined); }
  }
  const access = await openTrezorAccess(ui, !custom);
  try {
    if (custom) return { address: await access.addressAtPath(comps), path: formatPath(comps), device, scheme: 'user-path' };
    const id = where.id!; let address: Address | undefined;
    for await (const d of access.listAddresses({ family: { from: id.family, to: id.family }, chainId: { from: id.chainId, to: id.chainId }, index: { from: id.index, to: id.index }, role: [id.role], key: { from: id.key, to: id.key } }, { max: 1 })) address = d.address;
    if (!address) throw new RecoveryError('derive-failed', 'the Trezor returned no address');
    const s = access.lastSafety;
    const safety = !s ? 'No safety setting was changed.' : !s.changed ? `The device safety level was ${s.initialLevel ?? 'unknown'} and was not changed.` : s.restored ? `Temporary Prompt mode was used only for this derivation. Strict was restored and read back: ${s.finalLevel ?? 'unknown'}.` : `WARNING: the device could not be confirmed back in Strict mode (${s.restoreError ?? 'unknown reason'}). Unplug and reconnect it.`;
    return { address, path: formatPath(comps), device, scheme: 'bunker-v2', safety };
  } finally { await access.close().catch(() => undefined); }
}
