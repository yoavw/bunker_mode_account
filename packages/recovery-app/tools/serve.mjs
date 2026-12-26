#!/usr/bin/env node
// Local loopback server for the recovery page (an explicitly SUPPORTED deployment mode, not a dev workaround): a file:// page cannot reach a local node
// because of CORS; http://127.0.0.1:PORT is a secure context with its own origin and a same-origin proxy needs no CORS. It is NOT part of the page and NOT
// trusted by it. The page served is the unchanged recovery.html (bytes as built). A standard-library Python equivalent (tools/serve.py) behaves the same;
// test/serve.conformance.test.mjs runs one case list against both.
//   * binds 127.0.0.1 ONLY (--bind accepts 127.0.0.1/localhost, anything else is refused at start);
//   * Host must be 127.0.0.1:PORT or localhost:PORT with the port this server listens on (against DNS rebinding); a request that carries an Origin is
//     refused unless it is exactly http://<Host>; a proxy POST REQUIRES that exact Origin (browsers send it on every same-origin fetch POST);
//   * serves exactly one file at / and /recovery.html (GET/HEAD only), with the page's CSP also as a header; nothing else; no CORS headers, OPTIONS refused;
//   * three same-origin proxy paths, each with its OWN upstream (fixed at start, never taken from a request) and its OWN method allowlist:
//       /rpc         --rpc URL (alias --proxy)   read-only blockchain methods (READ_METHODS). Always read-only.
//       /bundler     --bundler URL               ERC-4337 bundler (BUNDLER_METHODS). Needs --allow-submit.
//       /rpc-submit  --submit-rpc URL            direct submission of the OUTER transaction (SUBMIT_RPC_METHODS). Needs --allow-submit; defaults to --rpc's upstream.
//     Submission paths do not exist (404) unless --allow-submit is given; --bundler/--submit-rpc without it are a start-up error.
//     Common limits: POST only; Content-Type exactly application/json; Content-Length required (chunked refused) <= 256 KiB; JSON-RPC batch <= 20;
//     upstream answer <= 8 MiB; upstream timeout 30 s; redirects NOT followed; bodies never logged. Only content-type/accept/content-length/accept-encoding are
//     sent upstream and only status + body come back (no upstream header is forwarded; the upstream URL/path/key is never logged or shown).
//   * A request or batch containing a method outside the path's allowlist is refused whole (JSON-RPC error, nothing forwarded). See docs/recovery/R3S_STATUS.md
//     for why estimation methods are absent from /bundler and /rpc-submit (they would carry a real signature to a speculative simulation).
//   * TRUST: a proxy can see, delay, alter or fabricate traffic; nothing relies on it for correctness (docs/recovery/DEPENDENCIES.md).
// --sha256 HEX or --sums FILE (SHA256SUMS: "<hex>  recovery.html") verifies the page bytes before serving; mismatch = refuse to start. The hash is always printed.
// Usage: node tools/serve.mjs [--port 8787] [--file recovery.html] [--rpc URL] [--bundler URL --allow-submit] [--submit-rpc URL --allow-submit]
//        [--sha256 HEX | --sums SHA256SUMS] [--bind 127.0.0.1] [--timeout-ms N] [--max-response N]
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const READ_METHODS = Object.freeze(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getCode', 'eth_getStorageAt', 'eth_getBalance', 'eth_getTransactionCount', 'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'net_version', 'web3_clientVersion']);
export const BUNDLER_METHODS = Object.freeze(['eth_sendUserOperation', 'eth_getUserOperationByHash', 'eth_getUserOperationReceipt', 'eth_supportedEntryPoints', 'eth_chainId']);
export const SUBMIT_RPC_METHODS = Object.freeze(['eth_sendRawTransaction', 'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_getBalance', 'eth_chainId']);
export const DEFAULT_LIMITS = Object.freeze({ maxBody: 256 * 1024, maxResponse: 8 * 1024 * 1024, maxBatch: 20, timeoutMs: 30_000 });
const HOST_RE = /^(127\.0\.0\.1|localhost):(\d{1,5})$/;
const safe = (s) => String(s).replace(/[^A-Za-z0-9_.]/g, '?').slice(0, 48);
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
const parseUpstream = (u, flag) => { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) throw new Error(); return x; } catch { throw new Error(`${flag} must be an http(s) URL`); } };

/** Creates (does not start) the server. Files and upstreams are read at creation; nothing in a request can change them. */
export function createRecoveryServer({ file, rpc, proxy, bundler, submitRpc, allowSubmit = false, sha256, limits = {}, log = (m) => console.error(m) }) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  rpc = rpc ?? proxy;
  const up = { rpc: rpc && parseUpstream(rpc, '--rpc'), bundler: bundler && parseUpstream(bundler, '--bundler'), submit: submitRpc && parseUpstream(submitRpc, '--submit-rpc') };
  if (!allowSubmit && (up.bundler || up.submit)) throw new Error('--bundler and --submit-rpc need --allow-submit (submission paths are off unless explicitly enabled)');
  if (allowSubmit && !up.bundler && !up.submit && !up.rpc) throw new Error('--allow-submit needs --bundler, --submit-rpc or --rpc');
  if (allowSubmit) up.submit = up.submit ?? up.rpc;
  const routes = new Map();
  if (up.rpc) routes.set('/rpc', { upstream: up.rpc, allowed: new Set(READ_METHODS), hint: '' });
  if (allowSubmit && up.bundler) routes.set('/bundler', { upstream: up.bundler, allowed: new Set(BUNDLER_METHODS), hint: '' });
  if (allowSubmit && up.submit) routes.set('/rpc-submit', { upstream: up.submit, allowed: new Set(SUBMIT_RPC_METHODS), hint: '' });
  const html = readFileSync(file);
  const digest = sha256hex(html);
  if (sha256 && sha256.toLowerCase() !== digest) throw new Error(`sha256 mismatch: the page file is ${digest}, expected ${sha256.toLowerCase()}`);
  const cspMeta = html.toString('utf8').match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/);
  if (!cspMeta) throw new Error('the page has no Content-Security-Policy meta tag: refusing to serve it');
  const CSP = `${cspMeta[1]}; frame-ancestors 'none'`;
  const SECURITY = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin' };

  const server = createServer((req, res) => {
    let done = false;
    const send = (code, body, type = 'text/plain; charset=utf-8', extra = {}) => { if (done || res.headersSent) return; done = true; res.writeHead(code, { ...SECURITY, 'content-type': type, ...extra }); res.end(body); };
    const refuse = (code, why, body = why, extra = {}) => { log(`refused: ${why}`); return send(code, body, 'text/plain; charset=utf-8', extra); };
    const host = req.headers.host;
    const hm = typeof host === 'string' ? HOST_RE.exec(host) : null;
    const port = server.address()?.port;
    if (!hm || Number(hm[2]) !== port) return refuse(421, 'unexpected Host header', 'unexpected Host header');
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`) return refuse(403, 'foreign or malformed Origin', 'foreign Origin');
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/' || path === '/recovery.html') {
      if (req.method === 'GET' || req.method === 'HEAD') return send(200, req.method === 'HEAD' ? '' : html, 'text/html; charset=utf-8', { 'content-length': html.length });
      return send(405, 'GET only', 'text/plain', { allow: 'GET, HEAD' });
    }
    const route = routes.get(path);
    if (!route) return send(404, 'not found');
    if (req.method !== 'POST') return send(405, 'POST only', 'text/plain', { allow: 'POST' });
    if (origin === undefined) return refuse(403, 'proxy POST without Origin', 'Origin required');
    if (req.headers['content-type'] !== 'application/json') return refuse(415, 'Content-Type is not exactly application/json', 'Content-Type must be application/json');
    if (req.headers['transfer-encoding'] !== undefined || !/^\d{1,10}$/.test(req.headers['content-length'] ?? '')) return refuse(411, 'Content-Length required (chunked bodies are not accepted)', 'Content-Length required', { connection: 'close' });
    const declared = Number(req.headers['content-length']);
    if (declared > L.maxBody) return refuse(413, 'request body too large', 'request too large', { connection: 'close' });
    const chunks = []; let size = 0, aborted = false;
    req.on('data', (c) => { if (aborted) return; size += c.length; if (size > L.maxBody) { aborted = true; refuse(413, 'request body too large', 'request too large', { connection: 'close' }); } else chunks.push(c); });
    req.on('error', () => { aborted = true; });
    req.on('end', () => {
      if (aborted) return;
      const body = Buffer.concat(chunks);
      const rpcError = (httpCode, id, code, message) => send(httpCode, JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }), 'application/json');
      let parsed; try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)); } catch { log('refused: body is not JSON'); return rpcError(400, null, -32700, 'parse error'); }
      const batch = Array.isArray(parsed); const items = batch ? parsed : [parsed];
      if (batch && (items.length < 1 || items.length > L.maxBatch)) { log(`refused: batch of ${items.length} (limit ${L.maxBatch})`); return rpcError(413, null, -32600, `batch must have 1 to ${L.maxBatch} requests`); }
      const bad = items.map((it) => (typeof it !== 'object' || it === null || Array.isArray(it) || typeof it.method !== 'string' ? 'invalid' : route.allowed.has(it.method) ? null : it.method));
      if (bad.some((b) => b !== null)) {
        const names = [...new Set(bad.filter((b) => b !== null && b !== 'invalid').map(safe))];
        log(`refused on ${path}: ${names.length ? `method(s) ${names.join(', ')} not in this path's allowlist` : 'malformed JSON-RPC request'}`);
        const err = (it, b) => ({ jsonrpc: '2.0', id: it && typeof it === 'object' && !Array.isArray(it) && (typeof it.id === 'number' || typeof it.id === 'string') ? it.id : null, error: b === null ? { code: -32600, message: 'batch refused: it contains a request the local proxy does not forward' } : { code: -32601, message: b === 'invalid' ? 'invalid request' : 'method not allowed by the local proxy' } });
        return send(200, JSON.stringify(batch ? items.map((it, i) => err(it, bad[i])) : err(items[0], bad[0])), 'application/json');
      }
      let n = 0, finished = false;
      const fail = (msg) => { if (finished) return; finished = true; log(`upstream (${path}): ${msg}`); send(502, msg); };
      const u = route.upstream;
      const out = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length, accept: 'application/json', 'accept-encoding': 'identity' } }, (ur) => {
        const status = ur.statusCode ?? 502;
        if (status >= 300 && status < 400) { ur.resume(); return fail('upstream redirect refused'); }
        const parts = [];
        ur.on('data', (c) => { n += c.length; if (n > L.maxResponse) { out.destroy(); ur.destroy(); fail('upstream answer too large'); } else parts.push(c); });
        ur.on('end', () => { if (finished) return; finished = true; clearTimeout(timer); send(status, Buffer.concat(parts), 'application/json'); });
        ur.on('error', () => fail('upstream unreachable'));
      });
      const timer = setTimeout(() => { out.destroy(); fail('upstream timeout'); }, L.timeoutMs);
      out.on('error', () => { clearTimeout(timer); fail('upstream unreachable'); });
      out.on('close', () => clearTimeout(timer));
      out.end(body);
    });
    return undefined;
  });
  server.requestTimeout = 30_000; server.headersTimeout = 20_000;
  return { server, routes: Object.fromEntries([...routes].map(([k, v]) => [k, { upstream: v.upstream, allowed: [...v.allowed] }])), limits: L, file, csp: CSP, sha256: digest };
}

/** Reads the expected hash for `file` from a SHA256SUMS text ("<hex>  name" or "<hex> *name"); throws if absent. */
export function sumsLookup(sumsText, file) {
  const name = basename(file);
  for (const line of sumsText.split('\n')) { const m = /^([0-9a-fA-F]{64}) [ *](.+?)\s*$/.exec(line); if (m && basename(m[2].replace(/^\*/, '')) === name) return m[1].toLowerCase(); }
  throw new Error(`no entry for ${name} in the SHA256SUMS file`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const die = (m) => { console.error(m); process.exit(2); };
  const here = dirname(fileURLToPath(import.meta.url));
  const PORT = Number(opt('--port', '8787'));
  const FILE = resolve(opt('--file', [join(here, 'recovery.html'), join(here, '..', 'dist', 'recovery.html')].find(existsSync) ?? join(here, 'recovery.html')));
  const BIND = opt('--bind', '127.0.0.1');
  if (!['127.0.0.1', 'localhost'].includes(BIND)) die(`refusing to bind ${BIND}: this server listens on loopback (127.0.0.1) only`);
  if (!/^\d{1,5}$/.test(String(opt('--port', '8787'))) || PORT > 65535) die('bad --port');
  const limits = {}; for (const [flag, key, max] of [['--timeout-ms', 'timeoutMs', 120000], ['--max-response', 'maxResponse', 64 * 1024 * 1024]]) { const v = opt(flag); if (v !== undefined) { if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > max) die(`bad ${flag}`); limits[key] = Number(v); } }
  let app;
  try {
    let sha = opt('--sha256'); const sums = opt('--sums');
    if (sha && sums) die('give --sha256 or --sums, not both');
    if (sha && !/^[0-9a-fA-F]{64}$/.test(sha)) die('--sha256 must be 64 hex digits');
    if (sums) sha = sumsLookup(readFileSync(sums, 'utf8'), FILE);
    app = createRecoveryServer({ file: FILE, rpc: opt('--rpc', opt('--proxy')), bundler: opt('--bundler'), submitRpc: opt('--submit-rpc'), allowSubmit: args.includes('--allow-submit'), sha256: sha, limits });
  } catch (e) { die(e.message); }
  app.server.listen(PORT, '127.0.0.1', () => {
    const a = app.server.address();
    console.log(`Serving ${FILE} at http://127.0.0.1:${a.port}/ (loopback only)`);
    console.log(`sha256 of the page: ${app.sha256}${opt('--sha256') || opt('--sums') ? ' (verified)' : ' (not verified: give --sha256 or --sums)'}`);
    for (const [p, r] of Object.entries(app.routes)) console.log(`${p} -> ${r.upstream.origin} (path and key not shown): ${r.allowed.join(', ')}`);
    if (!Object.keys(app.routes).length) console.log('No proxy paths: the page talks directly to the node you type in (the node must allow CORS).');
  });
}
