// Hardware AUTHORIZATION (browser permission only), separate from hardware USE. The chooser must be shown from a user gesture on a normal tab, so it lives on the main wallet page;
// the signing window only ever opens devices that are already authorized (it never prompts). Nothing here opens, claims, queries or configures a device: no signing session, no key
// derivation, no Trezor safety-setting change, and no hardware-session lock is needed (there is no device session to protect).
import { authorizeTrezorUsb, grantedTrezors, forgetTrezors } from '@bunker/signer-trezor/browser'; // STATIC import: no module loading may happen between the click and the chooser
/** the parts of WebHID used here (the DOM lib of this build does not ship the WebHID types) */
interface HID { requestDevice(o: { filters: Array<{ vendorId: number }> }): Promise<unknown[]>; getDevices(): Promise<Array<{ vendorId: number; productName?: string }>> }
export const LEDGER_VENDOR_ID = 0x2c97; // the Ledger vendor id: the same narrow filter @ledgerhq/hw-transport-webhid itself uses

export interface Authorized { kind: 'trezor' | 'ledger'; name: string }
export interface AuthResult { cancelled: boolean; authorized: Authorized[] }

/** Call as the FIRST await of a click handler. Trezor: WebUSB with the supported Trezor ids only. */
export async function authorizeTrezor(usb?: unknown): Promise<AuthResult> {
  const r = await authorizeTrezorUsb(usb as never);
  return { cancelled: r.cancelled, authorized: await listAuthorized(usb) };
}
/** Ledger: WebHID, vendor filter only. */
export async function authorizeLedger(hid?: HID): Promise<AuthResult> {
  const h = hid ?? (navigator as { hid?: HID }).hid; if (!h) throw new Error('WebHID is not available (needs a secure context and a Chromium-based browser)');
  let cancelled = false;
  try { const got = await h.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] }); if (!got.length) cancelled = true; }
  catch (e) { if ((e as { name?: string }).name === 'NotFoundError') cancelled = true; else throw e; }
  return { cancelled, authorized: await listAuthorized() };
}
/** Authorized and currently connected devices (never prompts). */
export async function listAuthorized(usb?: unknown): Promise<Authorized[]> {
  const out: Authorized[] = [];
  try { for (const d of await grantedTrezors(usb as never)) out.push({ kind: 'trezor', name: d.productName ?? 'Trezor' }); } catch { /* WebUSB unavailable */ }
  try { const h = (navigator as { hid?: HID }).hid; if (h) for (const d of await h.getDevices()) if (d.vendorId === LEDGER_VENDOR_ID) out.push({ kind: 'ledger', name: d.productName || 'Ledger' }); } catch { /* WebHID unavailable */ }
  return out;
}
/** Revoke this extension's permission for the given kind (the browser forgets the device; the next use needs a new authorization). */
export async function revoke(kind: 'trezor' | 'ledger'): Promise<number> {
  let n = 0;
  if (kind === 'trezor') n = await forgetTrezors();
  else { const h = (navigator as { hid?: HID }).hid; if (h) for (const d of await h.getDevices()) if (d.vendorId === LEDGER_VENDOR_ID) { const f = (d as unknown as { forget?: () => Promise<void> }).forget; if (f) { await f.call(d); n++; } } }
  return n;
}
