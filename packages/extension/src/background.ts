// Service worker: observation only. It can be terminated at any time and holds no state, no device, no lock and no secret; everything it does is a function of the journal
// and the chain, so a restart loses nothing. The signing lifecycle is NOT here (it needs a visible window for device permission and must not be cut short by worker termination).
import { reconcileTick } from './common/tick.ts';

const ALARM = 'bunker-reconcile';
async function tick(): Promise<void> {
  try {
    const r = await reconcileTick();
    const bad = r.state === 'recovery-required' || r.state === 'wrong-chain';
    await chrome.action.setBadgeText({ text: bad ? '!' : r.unresolved > 0 ? String(r.unresolved) : '' });
    await chrome.action.setBadgeBackgroundColor({ color: bad || r.exposed > 0 ? '#b00020' : '#555' });
    await chrome.storage.local.set({ lastTick: { at: Date.now(), unresolved: r.unresolved, exposed: r.exposed, state: r.state } }); // counters and a state word only: no secret, no address
  } catch { /* the next tick retries */ }
}
chrome.runtime.onInstalled.addListener(() => { void chrome.alarms.create(ALARM, { periodInMinutes: 1 }); });
chrome.runtime.onStartup.addListener(() => { void chrome.alarms.create(ALARM, { periodInMinutes: 1 }); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) void tick(); });
// pages may ask for an immediate tick; only observation is possible through this channel (no signing request exists)
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (m?.type === 'reconcile-now') { void tick().then(() => reply({ ok: true })); return true; }
  return false;
});
