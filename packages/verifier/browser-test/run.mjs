#!/usr/bin/env node
// Real-browser test of the standalone dist/verifier.html: headless Chrome (docker image chromedp/headless-shell) driven over the DevTools protocol.
// Usage: node browser-test/run.mjs <op.json> [<op2.json> ...] --chain-id N --expect-hash 0x.. [--expect-hash ...] [--expect-text "regex" ...]
// Checks: the page loads from file:// with NO network request at all, a fetch to any host is refused by the CSP, the report shows the four hash/signature
// values and the security-sensitive fields, and its userOpHash equals the one the wallet reported.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const argv = process.argv.slice(2);
const files = []; const hashes = []; const texts = []; let chainId = '1337';
for (let i = 0; i < argv.length; i++) { if (argv[i] === '--chain-id') chainId = argv[++i]; else if (argv[i] === '--expect-hash') hashes.push(argv[++i]); else if (argv[i] === '--expect-text') texts.push(argv[++i]); else files.push(argv[i]); }
const NAME = 'bunker-verifier-chrome'; const PORT = 9333;
try { execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' }); } catch { /* none */ }
execFileSync('docker', ['run', '-d', '--name', NAME, '--network', 'host', '-v', `${join(root, 'dist')}:/pages:ro`, 'chromedp/headless-shell:latest', `--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1', '--no-sandbox'], { stdio: 'ignore' });
const results = []; const check = (id, ok, extra = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${ok ? '' : ' ' + extra}`); };
let ws; const pending = new Map(); let nextId = 1; const events = [];
const send = (method, params = {}) => new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
try {
  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }); wsUrl = (await r.json()).webSocketDebuggerUrl; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  if (!wsUrl) throw new Error('could not reach headless Chrome');
  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); } else events.push(d); };
  await send('Network.enable'); await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Page.navigate', { url: 'file:///pages/verifier.html' });
  await new Promise((r) => setTimeout(r, 1500));
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception?.description ?? '')); return r.result.value; };
  check('page loaded', (await ev('document.title')) === 'Bunker Mode operation verifier (offline)');
  // CSP: any attempt to reach the network from the page is refused
  const probe = await ev(`fetch('http://127.0.0.1:8545', {method:'POST', body:'{}'}).then(()=> 'REACHED', (e)=> 'blocked: ' + e.message)`);
  check('CSP blocks a fetch to the local node (page cannot call out)', /^blocked/.test(probe), probe);
  const probe2 = await ev(`new Promise((res) => { const i = new Image(); i.onload = () => res('LOADED'); i.onerror = () => res('blocked'); i.src = 'http://127.0.0.1:8545/x.png'; })`);
  check('CSP blocks image loads from the network', probe2 === 'blocked', probe2);
  let k = 0;
  for (const f of files) {
    const op = readFileSync(f, 'utf8');
    await ev(`(() => { const set = (id, v) => { document.getElementById(id).value = v; }; set('op', ${JSON.stringify(op)}); set('chain', ${JSON.stringify(chainId)}); set('next', ''); set('signer', ''); document.getElementById('run').click(); })()`);
    await new Promise((r) => setTimeout(r, 800));
    const out = await ev(`document.getElementById('out').textContent`);
    writeFileSync(join(root, 'browser-test', `last-output-${k}.txt`), out);
    check(`report ${k} (${f.split('/').pop()}) shows the four distinct values`, ['canonical userOpHash', 'message handed to personal_sign', 'EIP-191 digest', 'recovered signer'].every((s) => out.includes(s)) || (out.includes('canonical userOpHash') && out.includes('personal_sign') && out.includes('EIP-191') && /recovered signer/.test(out)), out.slice(0, 600));
    check(`report ${k} two independent hash computations AGREE`, /AGREE/.test(out) && !/DISAGREE/.test(out));
    check(`report ${k} shows the replacement signing key`, /REPLACEMENT SIGNING KEY\s+0x[0-9a-fA-F]{40}/.test(out) && /CRITICAL\s+REPLACEMENT SIGNING KEY/.test(out));
    check(`report ${k} shows gas and fees`, /maxFeePerGas .* gwei/.test(out) && /verification \d+, call \d+, preVerification \d+/.test(out));
    if (hashes[k]) check(`report ${k} userOpHash equals the wallet's (${hashes[k].slice(0, 12)}…)`, out.toLowerCase().includes(hashes[k].toLowerCase()), out.slice(0, 400));
    if (texts[k]) check(`report ${k} shows /${texts[k]}/`, new RegExp(texts[k]).test(out), out.slice(0, 900));
    k++;
  }
  const requests = events.filter((e) => e.method === 'Network.requestWillBeSent').map((e) => e.params.request.url).filter((u) => !u.startsWith('file:///pages/') && !u.startsWith('about:') && !u.startsWith('data:'));
  check('no network request was issued by the page (other than the two deliberate CSP probes)', requests.every((u) => /127\.0\.0\.1:8545/.test(u)) , requests.join(', '));
  const csp = events.filter((e) => e.method === 'Log.entryAdded' && /Content Security Policy|Refused to/i.test(e.params.entry.text)).length;
  check('the browser logged the CSP refusals of the probes', csp >= 1, String(csp));
} catch (e) { check('browser test ran', false, e.stack); }
finally { try { ws?.close(); } catch {} try { execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' }); } catch {} }
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
