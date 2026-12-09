// Node entry. Needs the `usb` package (libusb prebuilt binary) and udev rules on Linux.
import { UsbTransport } from './transport.ts';
import type { UsbInterfaceApi } from './transport.ts';

export async function createNodeUsbTransport(): Promise<UsbTransport> {
  const { WebUSB } = await import('usb');
  return new UsbTransport({ usbInterface: new WebUSB({ allowAllDevices: true }) as unknown as UsbInterfaceApi, kind: 'node' });
}

/** Host prerequisite check (no device contact): the native `usb` module must load. Throws a descriptive error otherwise. */
export async function checkNodeUsbAvailable(): Promise<void> {
  try { await import('usb'); }
  catch (e) { throw new Error(`Cannot find or load the native "usb" module (${e instanceof Error ? e.message.split('\n')[0] : String(e)}). Run \`npm ci --include=dev\` at the repository root; on Linux you may need libusb-1.0-0-dev and libudev-dev.`); }
}
