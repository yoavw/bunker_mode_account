// Helpers of the R3b browser suite: real Chromium (headless, docker) + own geth with the REAL EntryPoint v0.9 + own REAL Rundler. The HARNESS may sign, fund and interfere (it plays "another party"); the app only
// does what its UI does. Every service the page talks to sits behind a recording proxy (a spy) so that the AUDIT can prove where real signatures went.
import { execFileSync, spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import * as L from './lib.mjs';
import * as R from './r2lib.mjs';

export { L, R };
const env = (n, d) => process.env[`BUNKER_TEST_${n}`] ?? d;
export const RUNDLER = `http://127.0.0.1:${env('RUNDLER_PORT', '3046')}`;
export const RUNDLER_NAME = env('RUNDLER_NAME', 'bunker-rundler-r1c');
export const SPY_RPC_PORT = Number(env('SPY_RPC_PORT', '9460')), SPY_BUNDLER_PORT = Number(env('SPY_BUNDLER_PORT', '9461'));
export const SERVE_PY_PORT = Number(env('SERVE_PY_PORT', '9458'));
export const E = R.E;
export const sleep = L.sleep;
export const docker = (...a) => execFileSync('docker', a, { stdio: 'ignore' });

/** every storage API throws and is recorded: a page that touches one fails its test (the init script runs before any page script) */
export const NO_STORAGE = () => {
  window.__storage = [];
  for (const n of ['indexedDB', 'localStorage', 'sessionStorage', 'caches']) { try { Object.defineProperty(window, n, { configurable: true, get() { window.__storage.push(n); throw new Error(`storage API ${n} touched`); } }); } catch { /* already locked */ } }
  try { Object.defineProperty(document, 'cookie', { configurable: true, get() { window.__storage.push('cookie'); throw new Error('cookie read'); }, set() { window.__storage.push('cookie'); throw new Error('cookie write'); } }); } catch { /* ignore */ }
  try { Object.defineProperty(navigator, 'storage', { configurable: true, get() { window.__storage.push('navigator.storage'); throw new Error('navigator.storage touched'); } }); } catch { /* ignore */ }
};
/** a page with the storage trap and a record of every POST body the PAGE sent (url + text), so that the audit can say to which destination a real signature went */
export async function newPage(B, extra = []) {
  const p = await B.page(null, undefined, [L.INIT_BLOBS, NO_STORAGE, ...extra]); p.rec.posts = [];
  p.on('request', (r) => { if (r.method() === 'POST') p.rec.posts.push({ url: r.url(), body: r.postData() ?? '' }); });
  return p;
}
/** the destinations (URLs of the page's own requests) whose body contains the real signature `sigHex` */
export const sigDestinations = (p, sigHex) => [...new Set(p.rec.posts.filter((x) => x.body.toLowerCase().includes(sigHex.slice(2).toLowerCase())).map((x) => x.url))];
export const storageTouches = (p) => p.evaluate(() => window.__storage ?? ['(init script missing)']);

// ---- recording proxy with fault injection --------------------------------------------------------------------------------------------------------
/** a JSON-RPC forwarder that records every request body. `hook(json, text)` may return { respond: object } (answer without forwarding), { drop: true } (kill the socket without forwarding),
 *  { forwardThenDrop: true } (forward, then kill the socket instead of answering) or { rewrite: (respText) => text } (alter the upstream answer). */
export function startProxy(port, upstream) {
  const bodies = []; const o = { hook: null };
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS', connection: 'close' };   // no keep-alive: a dropped socket must surface as a transport failure (Chromium silently retries on a reused connection)
  const forward = (text) => new Promise((resolve, reject) => { const up = httpRequest(upstream, { method: 'POST', headers: { 'content-type': 'application/json' } }, (ur) => { const out = []; ur.on('data', (c) => out.push(c)); ur.on('end', () => resolve({ status: ur.statusCode, text: Buffer.concat(out).toString('utf8') })); }); up.on('error', reject); up.end(text); });
  const s = createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
      const text = Buffer.concat(chunks).toString('utf8'); bodies.push(text);
      let json; try { json = JSON.parse(text); } catch { json = null; }
      const send = (code, body) => { res.writeHead(code, { ...cors, 'content-type': 'application/json' }); res.end(body); };
      try {
        const items = Array.isArray(json) ? json : [json]; const acts = items.map((it) => (o.hook && it && typeof it === 'object' ? o.hook(it, text) : undefined));
        if (acts.some((a) => a?.drop)) { req.socket.destroy(); return; }
        const pass = items.map((it, i) => ({ it, i })).filter(({ i }) => !acts[i]?.respond);
        let upstreamRes = []; let status = 200;
        if (pass.length) { const body = Array.isArray(json) ? JSON.stringify(pass.map(({ it }) => it)) : text; const r = await forward(body); status = r.status; if (acts.some((a) => a?.forwardThenDrop)) { req.socket.destroy(); return; } let parsed; try { parsed = JSON.parse(r.text); } catch { send(status, r.text); return; } upstreamRes = Array.isArray(parsed) ? parsed : [parsed]; }
        const out = items.map((it, i) => { const a = acts[i]; if (a?.respond) return a.respond; const r = upstreamRes.shift(); return a?.rewrite ? JSON.parse(a.rewrite(JSON.stringify(r))) : r; });
        send(status, JSON.stringify(Array.isArray(json) ? out : out[0]));
      } catch { try { req.socket.destroy(); } catch { /* ignore */ } }
    });
  }).listen(port, '127.0.0.1');
  const items = () => bodies.flatMap((b) => { try { const j = JSON.parse(b); return Array.isArray(j) ? j : [j]; } catch { return []; } });
  return { url: `http://127.0.0.1:${port}`, bodies, items, methods: () => items().map((x) => x.method), set hook(f) { o.hook = f; }, clear: () => { bodies.length = 0; }, close: () => s.close() };
}
export function startServePy(extra, port = SERVE_PY_PORT) {
  const p = spawn('python3', ['-I', join(L.PKG, 'tools', 'serve.py'), '--port', String(port), '--file', join(L.PKG, 'dist', 'recovery.html'), ...extra], { stdio: 'ignore' });
  return { close: () => p.kill() };
}

// ---- page drivers for steps 10-13 -----------------------------------------------------------------------------------------------------------------
export const waitSel = (p, sel, timeout = 90000) => p.waitForSelector(sel, { timeout });
export const waitReadiness = (p, state, timeout = 90000) => p.waitForFunction((st) => document.querySelector('#readiness-box .readiness')?.dataset.state === st, { timeout, polling: 250 }, state);
export const readinessState = (p) => p.evaluate(() => document.querySelector('#readiness-box .readiness')?.dataset.state ?? null);
/** goes to the Submit step and waits until the operation was checked (state `ready` by default) */
export async function toSubmit(p, expect = 'ready') { await L.goto(p, 11); await waitReadiness(p, expect); }
export const events = (p) => p.$$eval('#submit-result .submit-event', (els) => els.map((e) => ({ kind: e.dataset.kind, state: e.dataset.state, text: e.innerText })));
export async function waitEvents(p, n, timeout = 90000) { await p.waitForFunction((k) => document.querySelectorAll('#submit-result .submit-event').length >= k, { timeout, polling: 250 }, n); return events(p); }
export async function setBundler(p, url) { await L.setValue(p, '#bundler-url', url); }
/** clicks "Check the status" until the page shows the operation as included (or fails after `tries`) */
export async function waitIncluded(p, tries = 40) {
  for (let i = 0; i < tries; i++) {
    await L.click(p, '#check-status'); await sleep(1500);
    const inc = await p.$eval('#status-box .status', (e) => e.dataset.included).catch(() => null);
    if (inc === 'true') return L.text(p, '#status-box');
  }
  throw new Error(`not included in time: ${await L.text(p, '#status-box')}`);
}
export async function verify(p, confirmations = 1, expect = /./) {
  await L.goto(p, 12); await L.setValue(p, '#required-conf', String(confirmations));
  for (let i = 0; i < 40; i++) {
    await L.click(p, '#verify-now'); await p.waitForFunction(() => document.querySelector('#completion-box .completion')?.dataset.status !== undefined, { timeout: 60000, polling: 250 });
    const st = await p.$eval('#completion-box .completion', (e) => e.dataset.status);
    if (expect.test(st)) return { status: st, text: await L.text(p, '#completion-box') };
    await sleep(1500);
  }
  throw new Error(`completion never matched ${expect}: ${await L.text(p, '#completion-box')}`);
}
export const fact = (p, id) => p.$eval(`#completion-box [data-fact="${id}"]`, (e) => e.innerText);
export async function planAndSign(p, fx, genesis, o) {
  const s8 = await R.walkToPlan(p, fx, genesis, o); assert.match(s8, /The plan passed the planner/, s8);
  await R.toReview(p); await R.toSign(p);
  if (o.beforeSign) await o.beforeSign(p);
  return R.signLocally(p, o.pk);
}
/** the signed operation (JSON text) the page offers from its save panel */
export async function signedText(p) { await L.goto(p, 11); await p.evaluate(() => { const b = [...document.querySelectorAll('#submit-top .save-signed, .save-signed-operation')]; b[b.length - 1].click(); }); const t = R.opBlob(await L.blobs(p), true); assert.ok(t, 'signed operation offered'); return t; }
/** audit: every recorded request body of a proxy that contains the real signature of `sigHex` (lower-case, without 0x), with its method */
export function sigSightings(proxy, sigHex) { const s = sigHex.slice(2).toLowerCase(); return proxy.items().filter((x) => JSON.stringify(x).toLowerCase().includes(s)).map((x) => x.method); }
export const sigOf = (signedJson) => JSON.parse(signedJson).operation.signature;
export const hexOf = (x) => x.toLowerCase();
export const keystoreBlob = async (p) => (await L.blobs(p)).find((b) => b.text.includes('"crypto"'))?.text;
