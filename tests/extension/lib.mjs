// Harness: Chromium in docker (Debian chromium, --headless=new, extension loaded from dist-test) controlled over the DevTools protocol with puppeteer-core.
// The profile directory is a host directory, so "restart the browser" really restarts the browser with the same IndexedDB.
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = dirname(fileURLToPath(import.meta.url));
export const EXT_DIR = join(here, '..', '..', 'packages', 'extension');
export const PORT = Number(process.env.BUNKER_TEST_CHROME_PORT ?? 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { sleep };

/** rAF-based polling never fires in a page that is not in front: poll on a timer instead */
export const patchPage = (p) => { if (p._patched) return p; p._patched = true; const orig = p.waitForFunction.bind(p); p.waitForFunction = (fn, opts = {}, ...args) => orig(fn, { polling: 250, ...opts }, ...args); return p; };
export class Chromium {
  constructor(extDir) { this.extDir = extDir; this.profile = mkdtempSync(join(tmpdir(), 'bunker-ext-profile-')); chmodSync(this.profile, 0o777); this.name = `bunker-ext-chromium-${process.pid}`; this.browser = null; this.extId = null; }
  async start() {
    execFileSync('docker', ['rm', '-f', this.name], { stdio: 'ignore' });
    const uid = `${process.getuid()}:${process.getgid()}`;
    spawnSync('docker', ['run', '-d', '--rm', '--name', this.name, '--network', 'host', '--shm-size=1g', '--user', uid, '-e', 'HOME=/tmp',
      '-v', `${this.extDir}:/ext:ro`, '-v', `${this.profile}:/profile`, 'bunker-chromium',
      '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*',
      '--user-data-dir=/profile', '--disable-extensions-except=/ext', '--load-extension=/ext', 'about:blank'], { encoding: 'utf8' });
    for (let i = 0; i < 60; i++) { try { this.browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null, protocolTimeout: 180000 }); break; } catch { await sleep(500); } }
    if (!this.browser) throw new Error('could not connect to Chromium');
    const sw = await this.browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 30000 });
    this.extId = new URL(sw.url()).host;
    return this;
  }
  url(page, q = '') { return `chrome-extension://${this.extId}/${page}${q ? `?${q}` : ''}`; }
  async open(page, q = '') { const p = patchPage(await this.browser.newPage()); p.on('pageerror', (e) => (p._errors ??= []).push(String(e))); p.on('console', (m) => { if (m.type() === 'error') (p._console ??= []).push(m.text()); }); await p.goto(this.url(page, q)); return p; }
  /** the NEXT signing window opened by the wallet page (chrome.windows.create): never one that was returned before */
  async nextSignWindow(timeout = 20000) { this.seen ??= new Set(); const t = await this.browser.waitForTarget((x) => x.url().includes('/sign.html') && !this.seen.has(x._targetId), { timeout }); this.seen.add(t._targetId); const p = patchPage(await t.page()); p.on('console', (m) => { if (m.type() === 'error') (p._console ??= []).push(m.text()); }); await p.waitForFunction(() => document.body?.dataset.state && document.body.dataset.state !== 'loading', { timeout: 20000 }); return p; }
  // closing the target without running any page code is how a closed/crashed context looks to the rest of the extension (Page.crash would take the shared extension renderer down)
  async kill(page) { await page.close({ runBeforeUnload: false }).catch(() => undefined); }
  async stop() { try { await this.browser?.disconnect(); } catch { /* gone */ } execFileSync('docker', ['stop', '-t', '2', this.name], { stdio: 'ignore' }); await sleep(500); }
  async restart() { await this.stop(); await this.start(); }
  async dispose() { await this.stop().catch(() => undefined); rmSync(this.profile, { recursive: true, force: true }); }
}
const why = async (page, e, want) => { const st = await page.evaluate(() => `${document.body.dataset.state}\n${document.getElementById('status')?.textContent ?? document.getElementById('log')?.textContent ?? ''}`).catch(() => '(page gone)'); const err = new Error(`${e.message}; waiting for ${JSON.stringify(want)}; page says:\n${st}\n${(page._console ?? []).slice(-5).join('\n')}`); err.stack = ''; throw err; };
export const waitState = (page, state, timeout = 60000) => page.waitForFunction((s) => document.body.dataset.state === s, { timeout }, state).catch((e) => why(page, e, state));
export const waitAnyState = (page, states, timeout = 60000) => page.waitForFunction((ss) => ss.includes(document.body.dataset.state), { timeout }, states).then(() => page.evaluate(() => document.body.dataset.state)).catch((e) => why(page, e, states));
export const type = async (page, sel, text) => { await page.bringToFront(); await page.$eval(sel, (e) => { e.value = ''; }); if (text) await page.type(sel, text); };
/** click through the DOM (no input events): works for a page that is not in front */
export const jsClick = (page, sel) => page.evaluate((s) => document.querySelector(s).click(), sel);
export const text = (page, sel) => page.$eval(sel, (e) => e.textContent);
/** raw journal entries as stored (read from any extension page, same origin) */
export const journalEntries = (page) => page.evaluate(() => new Promise((res, rej) => {
  const r = indexedDB.open('bunker-journal'); r.onerror = () => rej(r.error);
  r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains('entries')) { res([]); return; } const q = db.transaction('entries').objectStore('entries').getAll(); q.onsuccess = () => { db.close(); res(q.result.map((x) => JSON.parse(x.json))); }; q.onerror = () => rej(q.error); };
}));
export const kvGetRaw = (page, key) => page.evaluate((k) => new Promise((res, rej) => { const r = indexedDB.open('bunker-ext'); r.onerror = () => rej(r.error); r.onsuccess = () => { const q = r.result.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => { r.result.close(); res(q.result); }; q.onerror = () => rej(q.error); }; }), key);
