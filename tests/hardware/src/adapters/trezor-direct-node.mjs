import { createNodeUsbTransport, checkNodeUsbAvailable } from '@bunker/signer-trezor/node';
import { makeTrezorDirectAdapter } from './trezor-direct.mjs';

export function trezorDirectNode(opts = {}) {
  return makeTrezorDirectAdapter({
    createTransport: createNodeUsbTransport,
    hostCheck: checkNodeUsbAvailable,
    transportName: '@bunker/signer-trezor (transport-common + protobuf) over node-usb',
    environment: `node ${process.version} ${process.platform}`,
    ...opts,
  });
}
