import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join, dirname } from 'node:path'; import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http'; import puppeteer from 'puppeteer-core';
const here = dirname(fileURLToPath(import.meta.url)); const PORT = 9334; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = createServer(async (q, s) => { s.setHeader('access-control-allow-origin', '*'); s.setHeader('access-control-allow-headers', 'content-type'); if (q.method === 'OPTIONS') { s.end(); return; }
  let b = ''; for await (const c of q) b += c; const r = await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: b }); s.setHeader('content-type', 'application/json'); s.end(await r.text()); }).listen(8100, '127.0.0.1');
const profile = mkdtempSync(join(tmpdir(), 'rec-cors-')); chmodSync(profile, 0o777); const name = `rec-cors-${process.pid}`;
spawnSync('docker', ['run', '-d', '--rm', '--name', name, '--network', 'host', '--shm-size=1g', '--user', `${process.getuid()}:${process.getgid()}`, '-e', 'HOME=/tmp', '-v', `${here}/pages:/pages:ro`, '-v', `${profile}:/profile`, 'bunker-chromium', '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*', '--user-data-dir=/profile', 'about:blank']);
let b; for (let i = 0; i < 60 && !b; i++) { try { b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null }); } catch { await sleep(500); } }
const p = await b.newPage(); await p.goto('file:///pages/a/cors.html'); console.log(JSON.stringify(await p.evaluate(() => window.__cors), null, 1));
await b.disconnect(); execFileSync('docker', ['stop', '-t', '2', name], { stdio: 'ignore' }); rmSync(profile, { recursive: true, force: true }); srv.close();
