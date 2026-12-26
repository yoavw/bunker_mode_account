// R6a drivers for the COMPLETE guided-mode browser tests. The point of this file is the STRICT USER: it only touches what a person could touch. `user(p).click/type/tick/upload/pick` refuse (throw) when the
// target is not in the page, not visible (hidden panel, collapsed <details>, display:none, hidden ancestor) or disabled, and every call counts as ONE user action. Nothing reaches into the page's functions.
import assert from 'node:assert/strict';
import { createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as T from './r3lib.mjs';
const { L, R, E } = T;
export { T, L, R, E };

/** the in-page test function that selects a visible, enabled element (runs in the page); returns the element or throws a precise message */
const PICK = (sel, text) => {
  const vis = (e) => e.checkVisibility({ checkVisibilityCSS: true, checkOpacity: false }) && e.getClientRects().length > 0 && !e.closest('[hidden]');
  const all = [...document.querySelectorAll(sel)].filter((e) => text === undefined || e.textContent.includes(text));
  if (all.length === 0) throw new Error(`user: nothing matches ${sel}${text ? ` / "${text}"` : ''} in the page`);
  const shown = all.filter(vis);
  if (shown.length === 0) throw new Error(`user: ${sel}${text ? ` / "${text}"` : ''} exists but is NOT VISIBLE (hidden panel, collapsed section or hidden control)`);
  const ok = shown.find((e) => !e.disabled);
  if (!ok) throw new Error(`user: ${sel}${text ? ` / "${text}"` : ''} is visible but DISABLED`);
  return ok;
};
export function user(p) {
  const u = { actions: 0, log: [] };
  const h = async (sel, text) => (await p.evaluateHandle(PICK, sel, text)).asElement();
  const note = (what) => { u.actions++; u.log.push(what); };
  /** a real mouse click on the picked element; when the page re-rendered between picking and clicking (the element is gone) a person would simply click again: pick again (at most 4 times, each retry is recorded) */
  const clickOnce = async (sel, text) => { for (let i = 0; ; i++) { const e = await h(sel, text); try { await e.click(); return; } catch (err) { if (i >= 4 || !/not clickable|not an Element/.test(String(err))) throw err; u.log.push(`(re-render: clicking ${sel} again)`); u.retries = (u.retries ?? 0) + 1; await new Promise((r) => setTimeout(r, 400)); } } };
  u.click = async (sel, text) => { await clickOnce(sel, text); note(`click ${sel}${text ? ` "${text}"` : ''}`); };
  /** a button by its label (visible and enabled) */
  u.press = (text) => u.click('button', text);
  u.type = async (sel, value) => { const e = await h(sel); await e.evaluate((x, v) => { x.focus(); x.value = v; x.dispatchEvent(new Event('input', { bubbles: true })); x.dispatchEvent(new Event('change', { bubbles: true })); }, value); note(`type ${sel}`); };
  u.tick = async (sel) => { const e = await h(sel); const on = await e.evaluate((x) => x.checked); if (!on) await clickOnce(sel); note(`tick ${sel}`); };
  u.upload = async (sel, path) => { const e = await h(sel); await e.uploadFile(path); note(`upload ${sel}`); };
  u.pick = async (sel, value) => { await h(sel); await p.select(sel, value); note(`select ${sel}`); };
  /** assertions that do NOT count as actions */
  u.sees = (sel, text) => p.evaluate(PICK, sel, text).then(() => true, () => false);
  return u;
}
export const waitFor = (p, fn, arg, timeout = 90000) => p.waitForFunction(fn, { timeout, polling: 250 }, arg);
export const text = (p, sel) => p.$eval(sel, (e) => e.innerText);
export const waitText = (p, sel, re, timeout = 90000) => p.waitForFunction((s, r) => new RegExp(r).test(document.querySelector(s)?.innerText ?? ''), { timeout, polling: 250 }, sel, re.source);
export const waitVisible = (p, sel, timeout = 90000) => p.waitForFunction((s) => { const e = document.querySelector(s); return !!e && e.checkVisibility() && e.getClientRects().length > 0; }, { timeout, polling: 250 }, sel);

/** all the text the GUIDED view offers right now: every visible stage (collapsed sections included, everything marked Advanced-only excluded) */
export const guidedText = (p) => p.evaluate(() => {
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 3) { out.push(n.textContent); return; }
    if (n.nodeType !== 1) return;
    const e = n; if (e.classList.contains('adv-only') || e.hasAttribute('hidden') || ['SCRIPT', 'STYLE'].includes(e.tagName)) return;
    for (const c of e.childNodes) walk(c);
    out.push(' ');
  };
  const root = document.querySelector('#guided-view'); if (root) walk(root); return out.join('');
});
/** user-visible mentions of numbered steps of the engineering view ("step 8", "steps 1 and 2") */
export const STEP_REF = /\bsteps? \d+\b/i;

/** the in-page wallet: EIP-6963 announcement; accounts, network and the fate of eth_sendTransaction are controlled by the harness (window.__w) */
export const WALLET = (cfg) => {
  const calls = []; window.__calls = calls; const listeners = {}; window.__w = { accounts: cfg.accounts, chain: cfg.chain ?? '0x539', mode: 'ok' };
  const provider = {
    async request({ method, params }) {
      calls.push({ method, params });
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return window.__w.accounts;
      if (method === 'eth_chainId') return window.__w.chain;
      if (method === 'eth_sendTransaction') { try { return await window.__walletSend(params[0], window.__w.mode); } catch (e) { const m = /CODE:(-?\d+)/.exec(String(e.message)); throw Object.assign(new Error(String(e.message)), m ? { code: Number(m[1]) } : {}); } }
      throw new Error(`mock wallet: unsupported ${method}`);
    },
    on(ev, f) { (listeners[ev] ??= []).push(f); }, removeListener(ev, f) { listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== f); },
  };
  window.__emit = (ev, v) => (listeners[ev] ?? []).forEach((f) => f(v));
  const info = { uuid: 'mock-ext', name: cfg.name ?? 'Mock Wallet', icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=', rdns: 'test.mock' };
  window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) })));
};
/** a page with the mock wallet and (optionally) the hardware doubles; the harness side REALLY sends what the wallet is asked to send. `cfg`: { accounts, name, hw } */
export async function walletPage(B, W, cfg = {}, url = L.TEST_FILE_URL) {
  const p = await B.page(WALLET, { accounts: [W.address], name: cfg.name }, [L.INIT_BLOBS, T.NO_STORAGE]);
  if (cfg.hw) await p.evaluateOnNewDocument((c) => { window.__bunkerTestConfig = c; }, cfg.hw);
  p.rec.posts = [];
  const wc = createWalletClient({ account: privateKeyToAccount(W.pk), chain: E.chain, transport: http(L.GETH) });
  p.sent = [];
  await p.exposeFunction('__walletSend', async (tx, mode) => {
    p.sent.push({ tx, mode });
    if (mode === 'reject') throw new Error('CODE:4001 User rejected the request');
    if (mode === 'error-no-send') throw new Error('CODE:-32603 Internal JSON-RPC error');
    const hash = await wc.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value ?? '0x0'), gas: tx.gas ? BigInt(tx.gas) : undefined, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    if (mode === 'send-then-error') throw new Error('CODE:-32603 Internal JSON-RPC error');
    return hash;
  });
  await p.gotoGuided(url); return p;
}
export const wset = (p, patch) => p.evaluate((x) => Object.assign(window.__w, x), patch);
export const walletCalls = (p) => p.evaluate(() => window.__calls.map((c) => c.method));

/** how many controls a person sees right now in the guided view (visible buttons except the stage navigation, visible fields, and how many of the buttons are the filled "primary" kind) */
export const visibleControls = (p) => p.evaluate(() => {
  const vis = (e) => e.checkVisibility() && e.getClientRects().length > 0; const root = document.querySelector('#guided-view');
  const btns = [...root.querySelectorAll('button')].filter((b) => vis(b) && !b.closest('#g-nav')); const inputs = [...root.querySelectorAll('input:not([type=hidden]), select, textarea')].filter(vis);
  return { buttons: btns.length, inputs: inputs.length, primary: btns.filter((b) => b.classList.contains('primary')).length };
});
/** the success outcome and the counts of the confirmation screen, read as the user sees them */
export async function outcomeCounts(p) {
  const t = await text(p, '#keys-now'); const m = /(\d+) active keys?, (\d+) retired/.exec(t); assert.ok(m, `keys-now text: ${t}`);
  return { active: Number(m[1]), retired: Number(m[2]), current: await p.$eval('#keys-now', (e) => e.dataset.current), text: t };
}

/** waits (up to `timeout`) for a STATE, not a moment: `fn` runs in the page and must return a truthy value; on timeout the failure carries a dump of the submit screen */
export async function eventually(p, fn, what, timeout = 45000) {
  const end = Date.now() + timeout; let last;
  for (;;) { last = await p.evaluate(fn); if (last) return last; if (Date.now() > end) break; await new Promise((r) => setTimeout(r, 250)); }
  const dump = await p.evaluate(() => { const e = document.querySelector('#gs-submit'); return { submitHidden: e ? !e.checkVisibility() : 'absent', stageHidden: document.querySelector('[data-stage="4"]')?.hidden, buttons: e ? [...e.querySelectorAll('button')].map((b) => `${b.className}|${b.disabled}|${b.checkVisibility()}|${b.textContent.slice(0, 40)}`) : [] }; });
  throw new Error(`state not reached: ${what}; last=${JSON.stringify(last)}; ${JSON.stringify(dump)}`);
}
export const onePrimary = (p, scope) => eventually(p, (sc) => [...document.querySelectorAll(`${sc} button.primary`)].filter((b) => b.checkVisibility()).length === 1, `exactly one visible primary action in ${scope}`, 45000).catch((e) => { throw e; });
