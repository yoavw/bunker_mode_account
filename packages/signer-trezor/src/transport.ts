// Shared transport: @trezor/transport-common's AbstractApiTransport + UsbApi over ANY object
// implementing the WebUSB device API: `navigator.usb` in browsers / extensions, the `usb`
// package's WebUSB in Node. No Trezor Bridge, Suite or hosted service is involved.
import { AbstractApiTransport, UsbApi, TREZOR_USB_DESCRIPTORS } from '@trezor/transport-common';
import type { UsbInterfaceApi } from '@trezor/transport-common';

export type { UsbInterfaceApi };
export const TREZOR_USB_FILTERS = TREZOR_USB_DESCRIPTORS.map((d) => ({ vendorId: d.vendorId, productId: d.productId }));

export class UsbTransport extends AbstractApiTransport {
  readonly name: 'WebUsbTransport' | 'NodeUsbTransport';
  constructor(params: { usbInterface: UsbInterfaceApi; kind: 'web' | 'node'; id?: string }) {
    super({ api: new UsbApi({ usbInterface: params.usbInterface }), id: params.id ?? 'bunker-trezor' });
    this.name = params.kind === 'web' ? 'WebUsbTransport' : 'NodeUsbTransport';
  }
}
