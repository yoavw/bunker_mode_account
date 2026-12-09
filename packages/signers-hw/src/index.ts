// Hardware adapters to the wallet's Signer interface. They take an ALREADY OPEN device object (the CLI opens Node HID/USB, the extension opens WebHID/WebUSB), so this
// package is platform-free and the same code runs in both shells. A device is asked for exactly two things: the address at a bunker path (no key, no xpub) and a personal_sign
// of the 32 raw bytes of the userOpHash. Only an explicit refusal on the device is a definitive "no signature" (SignerCancelled); every other failure is an UNKNOWN outcome.
import { getAddress, hexToBytes, type Address, type Hex } from 'viem';
import { bunkerPath, formatPath, bunkerPathString, type BunkerKeyId } from '@bunker/core';
import { SignerCancelled, classifyDeviceError, type RawSignature, type Signer } from '@bunker/wallet';

/** What the device layer tells the person at the device. The CLI prints it; the extension shows it in the signing window. */
export interface DeviceUi { notice(text: string): void; beforeSignature?(info: { path: string }): void }
const strip = (h: string): string => (h.startsWith('0x') ? h.slice(2) : h);
const hex = (h: string): Hex => (`0x${strip(h)}`) as Hex;

/** The part of @ledgerhq/hw-app-eth that is used. */
export interface LedgerEth {
  getAddress(path: string, display?: boolean, chainCode?: boolean): Promise<{ address: string }>;
  signPersonalMessage(path: string, messageHex: string): Promise<{ r: string; s: string; v: number | string }>;
}
export function createLedgerSigner(eth: LedgerEth, ui: DeviceUi): Signer {
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) { if (classifyDeviceError(e) === 'definitely_rejected') throw new SignerCancelled('rejected on the Ledger'); throw e; }
  };
  const p = (id: BunkerKeyId) => formatPath(bunkerPath(id)).replace(/^m\//, '');
  return {
    kind: 'ledger',
    getAddress: (id) => wrap(async () => getAddress((await eth.getAddress(p(id), false, false)).address)),
    personalSignDigest: (id, h) => wrap(async (): Promise<RawSignature> => {
      ui.notice('LEDGER: the device shows the 32-byte hash as a message; it does NOT show the operation (blind signing may stay OFF).');
      ui.notice('        How the message is rendered depends on the device model and its Ethereum app version. Current apps show a 0x… hexadecimal string;');
      ui.notice('        some older apps showed a mix of ASCII characters and escapes such as \\xf7, which cannot be compared reliably. Compare with the userOpHash printed above');
      ui.notice('        only if it is readable as hex; otherwise REJECT on the device and update the Ethereum app first. Approve only after the comparison matches.');
      ui.beforeSignature?.({ path: bunkerPathString(id) });
      const s = await eth.signPersonalMessage(p(id), strip(h));
      return { r: hex(String(s.r)), s: hex(String(s.s)), v: Number(s.v) };
    }),
  };
}

/** The part of the Trezor session (packages/signer-trezor) that is used. */
export interface TrezorLike {
  ethereumGetAddress(path: readonly number[]): Promise<string>;
  ethereumSignMessage(path: readonly number[], message: Uint8Array): Promise<{ r: string; s: string; v: number }>;
}
export function createTrezorSigner(session: TrezorLike, ui: DeviceUi): Signer {
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) { if (classifyDeviceError(e) === 'definitely_rejected') throw new SignerCancelled('rejected on the Trezor'); throw e; }
  };
  return {
    kind: 'trezor',
    getAddress: (id): Promise<Address> => wrap(async () => getAddress(await session.ethereumGetAddress(bunkerPath(id)))),
    personalSignDigest: (id, h) => wrap(async (): Promise<RawSignature> => {
      ui.notice('TREZOR: the device shows the 32-byte hash as a message; it does NOT show the operation. Compare with the userOpHash above, then confirm.');
      ui.notice('        (An "unknown derivation path" warning appears again for the signature itself; that is expected for this path scheme.)');
      ui.beforeSignature?.({ path: bunkerPathString(id) });
      const s = await session.ethereumSignMessage(bunkerPath(id), hexToBytes(h));
      return { r: hex(s.r), s: hex(s.s), v: s.v };
    }),
  };
}
