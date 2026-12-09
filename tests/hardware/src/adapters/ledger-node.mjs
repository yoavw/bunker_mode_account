import { createRequire } from 'node:module';
import { makeLedgerAdapter } from './ledger.mjs';

// The @ledgerhq ESM builds use extensionless imports that Node ESM rejects, so
// load their CommonJS builds.
const require = createRequire(import.meta.url);

export function ledgerNodeHid() {
  const Eth = require('@ledgerhq/hw-app-eth').default;
  const TransportNodeHid = require('@ledgerhq/hw-transport-node-hid').default;
  return makeLedgerAdapter({
    Eth,
    transportName: 'node-hid (USB HID)', environment: `node ${process.version} ${process.platform}`,
    openTransport: async () => {
      const devices = await TransportNodeHid.list();
      if (!devices.length) throw new Error('No Ledger device found over HID (check cable, unlock, udev rules)');
      return TransportNodeHid.open(devices[0]);
    },
  });
}
