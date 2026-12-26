// Real-Chromium feasibility probe for a saved single-file recovery page (R0). Evidence only: no recovery logic here.
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
const here = dirname(fileURLToPath(import.meta.url));
const PORT = 9334; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function withChromium(extra, fn) {
  const profile = mkdtempSync(join(tmpdir(), 'rec-feas-')); chmodSync(profile, 0o777); const name = `rec-feas-${process.pid}`;
  execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  spawnSync('docker', ['run', '-d', '--rm', '--name', name, '--network', 'host', '--shm-size=1g', '--user', `${process.getuid()}:${process.getgid()}`, '-e', 'HOME=/tmp',
    '-v', `${here}/pages:/pages:ro`, '-v', `${here}/inject-ext:/ext:ro`, '-v', `${profile}:/profile`, 'bunker-chromium', '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
    `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*', '--user-data-dir=/profile', ...extra, 'about:blank'], { encoding: 'utf8' });
  let b; for (let i = 0; i < 60 && !b; i++) { try { b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null }); } catch { await sleep(500); } }
  try { return await fn(b); } finally { try { await b.disconnect(); } catch {} execFileSync('docker', ['stop', '-t', '2', name], { stdio: 'ignore' }); await sleep(500); rmSync(profile, { recursive: true, force: true }); }
}
const probe = async (b, url) => { const p = await b.newPage(); await p.goto(url); await p.bringToFront(); await p.mouse.click(5, 5); return await p.evaluate(() => window.__probe); };
const out = {};
// 1. the page saved to disk and opened by file://
out.file = await withChromium([], async (b) => {
  const r = await probe(b, 'file:///pages/a/probe.html');
  const p2 = await b.newPage(); await p2.goto('file:///pages/b/other.html'); r.otherFileSeesLocalStorage = await p2.evaluate(() => window.__other);
  return r;
});
// 2. the same file served from http://127.0.0.1 (localhost is a secure context) and from a non-loopback http origin
const srv = createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(readFileSync(join(here, 'pages/a/probe.html'))); }).listen(8099, '0.0.0.0');
out.httpLocalhost = await withChromium([], async (b) => probe(b, 'http://127.0.0.1:8099/'));
const lan = execFileSync('hostname', ['-I'], { encoding: 'utf8' }).trim().split(' ')[0];
if (lan) out.httpLan = await withChromium([], async (b) => { const r = await probe(b, `http://${lan}:8099/`); r.host = 'non-loopback'; return r; });
srv.close();
// 3. a wallet-style extension content script: does it run on file:// without 'Allow access to file URLs'? (a MAIN-world script is how window.ethereum is injected)
out.injection = await withChromium(['--disable-extensions-except=/ext', '--load-extension=/ext'], async (b) => {
  const p = await b.newPage(); await p.goto('file:///pages/b/other.html'); await sleep(500);
  const file = await p.evaluate(() => window.__other); const q = await b.newPage(); await q.goto('http://127.0.0.1:8545/').catch(() => {}); 
  return { fileUrl: file.injected, note: 'null = content script did NOT run on file:// (extension has no file-URL access by default)' };
});
console.log(JSON.stringify(out, null, 1));
