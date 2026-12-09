// Exclusive ownership of the HARDWARE SESSION and the persistent marker of temporary safety-setting ownership.
//
// The hardware session lock (`bunker:hw`, one per extension: devices are not identified before they are opened) is taken BEFORE the device is touched and held until the device is released
// (connection, safety-setting inspection and any consented relaxation, passphrase, address derivation, review, signing, persistence, safety restoration, release). The per-account signing
// lock (inside signPrepared) is taken later and released earlier; the submission lock never nests inside either (see the ordering note in @bunker/wallet locks.ts). The browser releases every
// Web Lock when its holder's context ends, so a closed or crashed window never leaves the hardware "locked".
//
// What the browser CANNOT do for a dead context is restore a Trezor's Strict safety checks: the page that relaxed them is gone. So, before a relaxation is applied, a non-secret MARKER is
// persisted ("this extension may have relaxed the device's safety checks and has not confirmed their restoration"); it is cleared only after the restoration is read back from the device. A
// marker found when the next hardware session is requested (the previous owner is gone: we hold the lock) blocks the session until the user has been told what to check and acknowledged it.
// An externally configured Prompt setting is never touched by this extension (the shared RelaxedSession only changes what it was allowed to change, and only with consent).
import { W } from './ctx.ts';
import { kvDelete, kvGet, kvPut } from './db.ts';

const MARKER = 'hwmarker';
export interface HwMarker { startedAt: number; device: string; phase: 'relaxation-requested' | 'restore-unconfirmed'; note: string }
export const INTERRUPTED_GUIDANCE = 'A previous hardware session of this extension ended WITHOUT confirming that the Trezor\'s safety checks were restored (the window was closed or crashed, the device was unplugged, or the restoration failed). The device may still be in the temporary "Prompt" mode. Check it now: connect it to the Trezor Suite or run `trezorctl get-features`/`trezorctl set safety-checks strict`, or on the device open Settings → Safety checks, and set it back to Strict (unless YOU had deliberately set Prompt before this extension touched it). Power-cycling a Trezor also restores a temporary setting. Then acknowledge here.';
export class InterruptedSession extends Error { constructor(readonly marker: HwMarker) { super(`an earlier hardware session did not confirm restoration of the device's safety checks (started ${new Date(marker.startedAt).toISOString()}, ${marker.device}, ${marker.phase})`); this.name = 'InterruptedSession'; } }

export const readMarker = (): Promise<HwMarker | undefined> => kvGet<HwMarker>(MARKER);
export const acknowledgeMarker = (): Promise<void> => kvDelete(MARKER);
export const markRelaxationRequested = (device: string): Promise<void> => kvPut(MARKER, { startedAt: Date.now(), device, phase: 'relaxation-requested', note: 'safety-check relaxation consented; restoration not yet confirmed' } satisfies HwMarker);
export const markRestoreUnconfirmed = async (device: string, note: string): Promise<void> => kvPut(MARKER, { startedAt: (await readMarker())?.startedAt ?? Date.now(), device, phase: 'restore-unconfirmed', note } satisfies HwMarker);
export const clearMarker = (): Promise<void> => kvDelete(MARKER);

/** Take the exclusive hardware session. LockBusy: another window owns the hardware. InterruptedSession: the previous owner died mid-relaxation; acknowledge first. */
export async function claimHardware(): Promise<W.HeldLock> {
  const lock = await W.webLocks().acquire(W.HW_LOCK);
  try { const m = await readMarker(); if (m) throw new InterruptedSession(m); } catch (e) { lock.release(); throw e; }
  return lock;
}
