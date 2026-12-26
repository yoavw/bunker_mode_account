// BEST-EFFORT cross-tab coordination with Web Locks (R0 section 9): used only when `navigator.locks` exists, NEVER required. It can only detect another page of this tool that is
// signing for the same account on the same browser profile; it cannot see other browsers, computers or copies of the file.
export type LockState = 'held' | 'unavailable' | 'contended' | 'error';
export interface LockRun<T> { lock: LockState; ran: boolean; value?: T }
type Locks = { request(name: string, opts: { ifAvailable: boolean }, cb: (l: unknown) => Promise<unknown>): Promise<unknown> };


/** the lock manager if the browser has one; ANY failure of the API (even a throwing getter) means "none": Web Locks are never required */
function getLocks(): Locks | undefined { try { return typeof navigator === 'undefined' ? undefined : (navigator as unknown as { locks?: Locks }).locks; } catch { return undefined; } }
export function lockSupport(): boolean { try { return typeof getLocks()?.request === 'function'; } catch { return false; } }
/** runs `fn` while holding an exclusive lock for the account when possible. `contended`: another page holds it (fn did NOT run unless `ignoreContention`). Any failure of the API itself never blocks. */
export async function withAccountLock<R>(key: string, fn: () => Promise<R>, ignoreContention = false): Promise<LockRun<R>> {
  const locks = getLocks();
  if (!locks || typeof locks.request !== 'function') return { lock: 'unavailable', ran: true, value: await fn() };
  let ran = false; let value: R | undefined;
  try {
    const got = await locks.request(`bunker-recovery-signing:${key.toLowerCase()}`, { ifAvailable: true }, async (l) => {
      if (l === null) { if (!ignoreContention) return 'contended'; ran = true; value = await fn(); return 'contended'; }
      ran = true; value = await fn(); return 'held';
    });
    return { lock: got as LockState, ran, ...(ran ? { value: value as R } : {}) };
  } catch (e) {
    if (ran) throw e;                                      // fn itself failed: report it as usual
    return { lock: 'error', ran: true, value: await fn() };  // the lock API failed before fn ran (not required): go on without it
  }
}
