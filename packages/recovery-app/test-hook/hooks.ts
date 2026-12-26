// TEST BUILD ONLY (scripts/build.mjs --test replaces src/hooks.ts with this module). It gives the headless browser tests fake devices:
//   * a fake Trezor (packages/signer-trezor `testing` entry) behind a WebUSB-shaped object with a requestDevice that records whether it ran synchronously inside the click,
//   * a Ledger transport mock that derives addresses from the public test mnemonic and records every getAddress call.
// The tests configure it through window.__bunkerTestConfig before the page loads. The production artifact must never contain the marker below (build gate).
import { MnemonicAccess } from '@bunker/recovery-core';
import { bytesToHex, hashMessage } from 'viem';
import { sign } from 'viem/accounts';
import { createFakeTrezor } from '@bunker/signer-trezor/testing';
import type { DeviceHook, HidLike, UsbLike } from '../src/hooks.ts';

(globalThis as unknown as Record<string, unknown>).__BUNKER_TEST_HOOK__ = 'test-build';
interface Cfg { trezor?: { initialSafety?: 'Strict' | 'PromptAlways' | 'PromptTemporarily'; cancelChooser?: boolean; rejectApplySettings?: ('PromptTemporarily' | 'Strict' | 'PromptAlways')[] }; ledger?: { cancelChooser?: boolean; status?: number; signStatus?: number; signFails?: boolean } }
interface Entry { fn: string; sync: boolean; args?: unknown }
const w = globalThis as unknown as { __bunkerTestConfig?: Cfg; __bunkerTestLog?: Entry[]; event?: Event };
const log = (fn: string, args?: unknown): void => { (w.__bunkerTestLog ??= []).push({ fn, sync: w.event?.type === 'click', ...(args !== undefined ? { args } : {}) }); };
const notFound = (): Error => Object.assign(new Error('No device selected.'), { name: 'NotFoundError' });
const MNEMONIC = 'test test test test test test test test test test test junk';

let fakeTrezor: ReturnType<typeof createFakeTrezor> | undefined; let trezorGranted = false;
let ledgerGranted = false;
const LEDGER_DEV = { vendorId: 0x2c97, productName: 'Nano S Plus (test double)' };

export const deviceHook = (): DeviceHook | undefined => {
  const cfg = w.__bunkerTestConfig; if (!cfg) return undefined;
  const hook: DeviceHook = {};
  if (cfg.trezor) {
    fakeTrezor ??= createFakeTrezor({ ...(cfg.trezor.initialSafety ? { initialSafety: cfg.trezor.initialSafety } : {}), ...(cfg.trezor.rejectApplySettings ? { rejectApplySettings: cfg.trezor.rejectApplySettings } : {}) });
    const f = fakeTrezor;
    const usb = {
      ...f.usbInterface,
      async requestDevice(o: unknown) { log('usb.requestDevice', o); if (cfg.trezor!.cancelChooser) throw notFound(); trezorGranted = true; return f.device; },
      async getDevices() { return trezorGranted ? await f.usbInterface.getDevices() : []; },
    };
    hook.usb = usb as unknown as UsbLike;
  }
  if (cfg.ledger) {
    const hid: HidLike = {
      async requestDevice(o) { log('hid.requestDevice', o); if (cfg.ledger!.cancelChooser) throw notFound(); ledgerGranted = true; return [LEDGER_DEV]; },
      async getDevices() { return ledgerGranted ? [LEDGER_DEV] : []; },
    };
    hook.hid = hid;
    hook.openLedger = async () => {
      log('ledger.open');
      if (cfg.ledger!.status) throw Object.assign(new Error('ledger status'), { statusCode: cfg.ledger!.status });
      const m = new MnemonicAccess(MNEMONIC);
      const app = { async getAddress(path: string, display?: boolean, chainCode?: boolean) { log('ledger.getAddress', { path, display, chainCode }); return { address: m.addressAtPath(`m/${path}`) }; },
        // the Ledger Ethereum app signs a personal message: the test double does the same with the public test mnemonic (v 27/28, as the device returns)
        async signPersonalMessage(path: string, messageHex: string) {
          log('ledger.signPersonalMessage', { path, messageHex });
          if (cfg.ledger!.signStatus) throw Object.assign(new Error('ledger status'), { statusCode: cfg.ledger!.signStatus });
          if (cfg.ledger!.signFails) throw new Error('device disconnected');
          const s = await m.useKeyAtPath(`m/${path}`, (k) => sign({ hash: hashMessage({ raw: `0x${messageHex}` }), privateKey: bytesToHex(k) }));
          return { r: s.r.slice(2), s: s.s.slice(2), v: 27 + (s.yParity ?? 0) };
        } };
      return { app, close: async () => { log('ledger.close'); m.dispose(); } };
    };
  }
  return hook;
};
