// Browser / extension entry. Must be called from a user gesture (WebUSB requirement).
import { UsbTransport, TREZOR_USB_FILTERS } from './transport.ts';
import type { UsbInterfaceApi } from './transport.ts';

export async function createWebUsbTransport(usb: USB = (globalThis as { navigator?: { usb?: USB } }).navigator?.usb as USB): Promise<UsbTransport> {
  if (!usb) throw new Error('WebUSB is not available (needs a secure context and a Chromium-based browser)');
  // Ask the user to pick a Trezor; getDevices() only ever returns devices already granted.
  const granted = await usb.getDevices();
  const known = granted.some((d) => TREZOR_USB_FILTERS.some((f) => f.vendorId === d.vendorId && f.productId === d.productId));
  if (!known) await usb.requestDevice({ filters: TREZOR_USB_FILTERS });
  return new UsbTransport({ usbInterface: usb as unknown as UsbInterfaceApi, kind: 'web' });
}

/** No device has been authorized for this origin: use the explicit authorization action on a normal tab. Nothing was opened. */
export class DeviceNotAuthorized extends Error { constructor(m = 'no Trezor has been authorized for this extension (or it is not connected): authorize it from the wallet page, then connect again') { super(m); this.name = 'DeviceNotAuthorized'; } }

const isTrezor = (d: { vendorId: number; productId: number }) => TREZOR_USB_FILTERS.some((f) => f.vendorId === d.vendorId && f.productId === d.productId);
const defaultUsb = (): USB => (globalThis as { navigator?: { usb?: USB } }).navigator?.usb as USB;

/**
 * Show the browser's device chooser for Trezor devices ONLY (the supported vendor/product ids; no broad USB request). It must be the FIRST asynchronous operation of a
 * click handler on a normal browser tab (WebUSB needs transient user activation, and the chooser is not reliably shown from a popup-type window). It only records the
 * permission: it does not open, claim or talk to the device. Returns the authorized, currently connected Trezors. A dismissed chooser is `{ cancelled: true }`, not an error.
 */
export async function authorizeTrezorUsb(usb: USB = defaultUsb()): Promise<{ cancelled: boolean; devices: Array<{ productName?: string }> }> {
  if (!usb) throw new Error('WebUSB is not available (needs a secure context and a Chromium-based browser)');
  let cancelled = false;
  try { await usb.requestDevice({ filters: TREZOR_USB_FILTERS }); }
  catch (e) { if ((e as { name?: string }).name === 'NotFoundError') cancelled = true; else throw e; }
  return { cancelled, devices: await grantedTrezors(usb) };
}
/** Authorized and currently connected Trezors (never prompts). */
export async function grantedTrezors(usb: USB = defaultUsb()): Promise<Array<{ productName?: string }>> {
  if (!usb) return [];
  return (await usb.getDevices()).filter(isTrezor).map((d) => ({ productName: d.productName ?? undefined }));
}
/** Revoke every Trezor permission this origin holds (USBDevice.forget). Returns how many were revoked. */
export async function forgetTrezors(usb: USB = defaultUsb()): Promise<number> {
  let n = 0; for (const d of (await usb.getDevices()).filter(isTrezor)) { const f = (d as unknown as { forget?: () => Promise<void> }).forget; if (f) { await f.call(d); n++; } } return n;
}
/** Open the transport over an ALREADY authorized device. Never shows a chooser: with none authorized it throws DeviceNotAuthorized. */
export async function openAuthorizedWebUsbTransport(usb: USB = defaultUsb()): Promise<UsbTransport> {
  if (!usb) throw new Error('WebUSB is not available (needs a secure context and a Chromium-based browser)');
  if (!(await grantedTrezors(usb)).length) throw new DeviceNotAuthorized();
  return new UsbTransport({ usbInterface: usb as unknown as UsbInterfaceApi, kind: 'web' });
}
