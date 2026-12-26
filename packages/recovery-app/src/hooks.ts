// Production: there is NO test hook. The test build (scripts/build.mjs --test) replaces this module with test-hook/hooks.ts, which injects fake devices.
// A build gate fails if the production bundle contains the hook marker.
import type { LedgerEthApp } from '@bunker/recovery-core';

export interface HidLike { requestDevice(o: { filters: { vendorId: number }[] }): Promise<unknown[]>; getDevices(): Promise<{ vendorId: number; productName?: string }[]> }
export interface UsbLike { requestDevice(o: { filters: { vendorId: number; productId: number }[] }): Promise<unknown>; getDevices(): Promise<{ vendorId: number; productId: number; productName?: string | null }[]> }
export interface DeviceHook {
  hid?: HidLike; usb?: UsbLike;
  /** replaces opening the real Ledger transport */
  openLedger?: () => Promise<{ app: LedgerEthApp; close(): Promise<void> }>;
}
export const deviceHook = (): DeviceHook | undefined => undefined;
