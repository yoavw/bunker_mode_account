// Ledger adapter. Transport is injected so the same code serves Node (HID) and
// the browser (WebHID / WebUSB). Public keys returned alongside addresses are
// dropped immediately (spec 4.1) and never stored or reported.
import { pathString } from '../paths.mjs';
import { bytesToHex } from 'viem';

// calServiceURL=null etc: keep @ledgerhq/hw-app-eth from contacting Ledger's
// crypto-assets service while signing EIP-712 (it otherwise sends chainId +
// verifyingContract). With no filters the app falls back to its unfiltered path.
export const NO_NETWORK_LOAD_CONFIG = { calServiceURL: null, nftExplorerBaseURL: null, pluginBaseURL: null, cryptoassetsBaseURL: null };

function parseAppAndVersion(buf) {
  // APDU B0 01 00 00 -> [format=1][nameLen][name][verLen][ver][flagsLen][flags] SW(2)
  if (buf[0] !== 1) return {};
  const nl = buf[1]; const name = buf.subarray(2, 2 + nl).toString('ascii');
  const vl = buf[2 + nl]; const version = buf.subarray(3 + nl, 3 + nl + vl).toString('ascii');
  return { appName: name, appVersion: version };
}

// `Eth` (the hw-app-eth class) is injected: its ESM build does not load under
// Node ESM, so Node passes the CJS build and the browser bundle passes the ESM one.
export function makeLedgerAdapter({ Eth, openTransport, transportName, environment }) {
  let transport; let eth; let lastInfo = {};
  return {
    isMock: false, family: 'ledger', transportName, environment, promptSource: 'not_exposed',
    conditions: () => ({ blindSigning: lastInfo.blindSigningEnabled === undefined ? 'unknown' : lastInfo.blindSigningEnabled ? 'on' : 'off' }),
    async open() {
      transport = await openTransport();
      eth = new Eth(transport, 'w0w', NO_NETWORK_LOAD_CONFIG);
    },
    async info() {
      const out = { model: transport.deviceModel?.id ?? 'unknown', productName: transport.deviceModel?.productName };
      try { Object.assign(out, parseAppAndVersion(await transport.send(0xb0, 0x01, 0x00, 0x00))); } catch (e) { out.appInfoError = e.statusCode ? '0x' + e.statusCode.toString(16) : String(e.message).slice(0, 80); }
      try {
        const cfg = await eth.getAppConfiguration();
        Object.assign(out, { blindSigningEnabled: cfg.arbitraryDataEnabled === 1 || cfg.arbitraryDataEnabled === true, ethAppConfigVersion: cfg.version });
      } catch (e) { out.appConfigError = e.statusCode ? '0x' + e.statusCode.toString(16) : String(e.message).slice(0, 80); }
      out.firmware = 'not exposed while an app is open; supply --firmware from Ledger Live > My Ledger';
      lastInfo = out;
      return out;
    },
    // Liveness probe used by the runner after an ambiguous error. B0 01 is answered by
    // the dashboard and by every app, so it distinguishes "Ethereum app closed / device
    // locked / unplugged" from "the open app does not implement this instruction".
    async probe() {
      const info = parseAppAndVersion(await transport.send(0xb0, 0x01, 0x00, 0x00));
      if (!/^Ethereum/.test(info.appName ?? '')) {
        throw Object.assign(new Error(`running app is "${info.appName ?? 'unknown'}", not Ethereum`), { statusCode: 0x6e01 });
      }
    },
    async getAddress(path) {
      const r = await eth.getAddress(pathString(path), false, false);
      return { address: r.address, prompts: [] }; // r.publicKey deliberately discarded
    },
    async signPersonal(path, bytes) {
      const s = await eth.signPersonalMessage(pathString(path), bytesToHex(bytes).slice(2));
      return { r: s.r, s: s.s, v: s.v };
    },
    async signTyped(path, data) {
      const s = await eth.signEIP712Message(pathString(path), data);
      return { r: s.r, s: s.s, v: s.v };
    },
    async signTypedHashed(path, _data, domainSeparator, messageHash) {
      const s = await eth.signEIP712HashedMessage(pathString(path), domainSeparator.slice(2), messageHash.slice(2));
      return { r: s.r, s: s.s, v: s.v };
    },
    async close() { await transport?.close?.(); },
  };
}
