// serve.mjs hardening: in-process fake upstream, real loopback sockets. No chain, no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRecoveryServer, READ_METHODS, BUNDLER_METHODS, SUBMIT_RPC_METHODS } from '../tools/serve.mjs';

const PAGE = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body>page</body></html>';
const file = join(mkdtempSync(join(tmpdir(), 'serve-test-')), 'p.html'); writeFileSync(file, PAGE);
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); });

let upstream, upPort, received, upMode;
before(async () => {
  upstream = createServer((req, res) => {
    const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => {
      const body = Buffer.concat(c); received.push({ body, headers: req.headers, url: req.url });
      if (upMode === 'hang') return;                                              // never answers
      if (upMode === 'redirect') { res.writeHead(302, { location: 'http://127.0.0.1:1/' }); return res.end(); }
      if (upMode === 'huge') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(Buffer.alloc(2 * 1024 * 1024, 0x20)); }
      const j = JSON.parse(body.toString()); const one = (r) => ({ jsonrpc: '2.0', id: r.id, result: `ok:${r.method}` });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
  });
  upPort = await listen(upstream);
});
after(async () => { await close(upstream); });

/** starts a recovery server against the fake upstream; returns helpers */
async function start(opts = {}, proxy = `http://127.0.0.1:${upPort}/secret-path?key=abc`) {
  if (proxy === null) proxy = undefined;
  const logs = []; received = []; upMode = 'normal';
  const app = createRecoveryServer({ file, proxy, log: (m) => logs.push(m), limits: { maxResponse: 1024 * 1024, timeoutMs: 400, ...opts.limits }, ...(opts.allowSubmit ? { allowSubmit: true } : {}) });
  const port = await listen(app.server);
  const raw = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers }; for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    if (body !== undefined && h['content-length'] === undefined && !h['transfer-encoding']) h['content-length'] = Buffer.byteLength(body);
    const r = request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(c).toString('utf8') })); });
    r.on('error', reject); if (body !== undefined) r.write(body); r.end();
  });
  const rpc = (payload, headers = {}) => raw('POST', '/rpc', { headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', ...headers }, body: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  return { port, logs, raw, rpc, stop: () => close(app.server), app };
}
const call = (method, id = 1, params = []) => ({ jsonrpc: '2.0', id, method, params });

test('the page is served with the CSP header; no CORS headers anywhere; OPTIONS is not answered', async () => {
  const s = await start();
  const r = await s.raw('GET', '/'); assert.equal(r.status, 200); assert.equal(r.text, PAGE); assert.match(r.headers['content-security-policy'], /default-src 'none'; frame-ancestors 'none'/);
  for (const [k] of Object.entries(r.headers)) assert.ok(!k.startsWith('access-control-'), k);
  const ok = await s.rpc(call('eth_chainId')); assert.equal(ok.status, 200); assert.ok(!Object.keys(ok.headers).some((k) => k.startsWith('access-control-')));
  const o = await s.raw('OPTIONS', '/rpc', { headers: { origin: `http://127.0.0.1:${s.port}`, 'access-control-request-method': 'POST' } }); assert.equal(o.status, 405); assert.ok(!Object.keys(o.headers).some((k) => k.startsWith('access-control-')));
  assert.equal((await s.raw('GET', '/other')).status, 404); assert.equal((await s.raw('GET', '/rpc')).status, 405);
  await s.stop();
});
test('foreign Origin is refused everywhere (page and proxy); a missing Origin is allowed only for GET of the page', async () => {
  const s = await start();
  for (const origin of ['http://evil.example', 'null', 'http://127.0.0.1:1', `https://127.0.0.1:${s.port}`, `http://127.0.0.1:${s.port}/`, `http://localhost:${s.port}`]) {
    assert.equal((await s.rpc(call('eth_chainId'), { origin })).status, 403, origin);
    assert.equal((await s.raw('GET', '/', { headers: { origin } })).status, 403, `GET ${origin}`);
  }
  assert.equal(received.length, 0);                                           // nothing reached the upstream
  assert.equal((await s.raw('GET', '/')).status, 200);                        // no Origin: the page is fine
  const noOrigin = await s.raw('POST', '/rpc', { headers: { 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) }); assert.equal(noOrigin.status, 403); assert.equal(received.length, 0);
  // a localhost Host with the matching localhost Origin is the same-origin case and works
  const l = await s.raw('POST', '/rpc', { headers: { host: `localhost:${s.port}`, origin: `http://localhost:${s.port}`, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) }); assert.equal(l.status, 200);
  await s.stop();
});
test('Host mismatch (DNS rebinding) is refused', async () => {
  const s = await start();
  for (const host of ['evil.example', 'evil.example:80', `127.0.0.1.evil.example:${s.port}`, 'localhost.evil.example', '[::1]:80', '10.0.0.1']) {
    const r = await s.raw('GET', '/', { headers: { host } }); assert.equal(r.status, 421, host);
    const p = await s.raw('POST', '/rpc', { headers: { host, origin: `http://${host}`, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) }); assert.equal(p.status, 421, host);
  }
  assert.equal(received.length, 0); await s.stop();
});
test('Content-Type must be exactly application/json for the proxy POST', async () => {
  const s = await start();
  for (const ct of [undefined, 'text/plain', 'application/json; charset=utf-8', 'application/jsonx', 'application/x-www-form-urlencoded', 'multipart/form-data', 'APPLICATION/JSON ']) {
    const r = await s.rpc(call('eth_chainId'), { 'content-type': ct }); assert.equal(r.status, 415, String(ct));
  }
  assert.equal(received.length, 0); assert.equal((await s.rpc(call('eth_chainId'))).status, 200); await s.stop();
});
test('request body limit (256 KiB): by declared length and by streamed size; at the limit it is accepted', async () => {
  const s = await start();
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: ['x'.repeat(256 * 1024)] }); assert.ok(big.length > 256 * 1024);
  const r = await s.rpc(big); assert.equal(r.status, 413); assert.equal(received.length, 0);
  // chunked (no content-length): refused (411)
  const chunked = await new Promise((resolve) => { const q = request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/rpc', headers: { host: `127.0.0.1:${s.port}`, origin: `http://127.0.0.1:${s.port}`, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode); }); q.on('error', () => resolve('closed')); q.write('{"jsonrpc":"2.0","id":1,"method":"eth_call","params":["'); q.write('y'.repeat(300 * 1024)); q.end('"]}'); });
  assert.ok(chunked === 411 || chunked === 'closed', String(chunked)); assert.equal(received.length, 0);
  const pad = 256 * 1024 - JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [''] }).length;
  const exact = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: ['z'.repeat(pad)] }); assert.equal(exact.length, 256 * 1024); assert.equal((await s.rpc(exact)).status, 200);
  await s.stop();
});
test('a method outside the allowlist is refused with a JSON-RPC error and a logged reason, alone and inside a batch (nothing is forwarded)', async () => {
  const s = await start();
  const denied = ['eth_sign', 'personal_sign', 'personal_unlockAccount', 'eth_accounts', 'eth_sendTransaction', 'eth_signTransaction', 'eth_signTypedData_v4', 'debug_traceCall', 'admin_addPeer', 'miner_start', 'txpool_content', 'engine_newPayloadV3', 'eth_subscribe', 'eth_newFilter', 'ETH_CHAINID', 'eth_chainId ', 'rpc_modules'];
  for (const m of denied) {
    const r = await s.rpc(call(m, 7)); const j = JSON.parse(r.text); assert.equal(r.status, 200, m); assert.equal(j.id, 7); assert.equal(j.error.code, -32601, m); assert.ok(!('result' in j));
  }
  assert.ok(s.logs.some((l) => /eth_sign.*not in this path's allowlist/.test(l)) && s.logs.some((l) => /personal_sign/.test(l)));
  const b = await s.rpc([call('eth_chainId', 1), call('personal_sign', 2), call('eth_blockNumber', 3)]); const bj = JSON.parse(b.text);
  assert.equal(bj.length, 3); assert.equal(bj[1].error.code, -32601); assert.equal(bj[0].error.code, -32600); assert.equal(bj[2].error.code, -32600); assert.deepEqual(bj.map((x) => x.id), [1, 2, 3]);
  for (const bad of ['[]', '[1]', '[null]', '"eth_chainId"', '7', '{"jsonrpc":"2.0","id":1}', '{"method":5}']) { const r = await s.rpc(bad); assert.ok(r.status === 200 || r.status === 400 || r.status === 413, bad); assert.ok(JSON.parse(r.text)); }
  assert.equal((await s.rpc('not json')).status, 400);
  assert.equal(received.length, 0);                                          // NOTHING was forwarded
  assert.ok(!s.logs.some((l) => /abc|secret-path/.test(l)));
  await s.stop();
});
test('batch size limit (20)', async () => {
  const s = await start();
  const mk = (n) => Array.from({ length: n }, (_, i) => call('eth_chainId', i + 1));
  const r = await s.rpc(mk(21)); assert.equal(r.status, 413); assert.equal(JSON.parse(r.text).error.code, -32600); assert.equal(received.length, 0);
  const ok = await s.rpc(mk(20)); assert.equal(ok.status, 200); assert.equal(JSON.parse(ok.text).length, 20); assert.equal(received.length, 1);
  await s.stop();
});
test('allowed methods are forwarded VERBATIM (bytes), to the fixed upstream only, with the answer returned verbatim', async () => {
  const s = await start();
  for (const m of READ_METHODS) {
    received.length = 0;
    const body = ` {"jsonrpc": "2.0",\n "id":"x-${m}", "method":"${m}", "params":[ "0xAbC", {"a":1} ], "extra": "kept"} `;
    const r = await s.rpc(body); assert.equal(r.status, 200, m); assert.equal(JSON.parse(r.text).result, `ok:${m}`);
    assert.equal(received.length, 1); assert.equal(received[0].body.toString(), body, 'body forwarded byte for byte'); assert.equal(received[0].url, '/secret-path?key=abc');   // the fixed upstream URL
    assert.equal(received[0].headers['content-type'], 'application/json'); assert.ok(!received[0].headers.origin && !received[0].headers.cookie && !received[0].headers.authorization);
  }
  received.length = 0; const batch = [call('eth_getCode', 1), call('eth_getLogs', 2)]; const text = JSON.stringify(batch); const r = await s.rpc(text); assert.equal(received[0].body.toString(), text); assert.equal(JSON.parse(r.text).length, 2);
  // a request cannot choose the upstream: URL tricks on /rpc go nowhere
  assert.equal((await s.rpc(call('eth_chainId'), { 'x-upstream': 'http://evil.example', host: `127.0.0.1:${s.port}` })).status, 200); assert.equal(received.at(-1).headers['x-upstream'], undefined);
  assert.equal((await s.raw('POST', '/rpc/http://evil.example', { headers: { origin: `http://127.0.0.1:${s.port}`, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) })).status, 404);
  await s.stop();
});
test('submission paths: /rpc never carries submission methods; /bundler and /rpc-submit exist only with --allow-submit', async () => {
  const off = await start();
  for (const m of ['eth_sendRawTransaction', 'eth_sendUserOperation', 'eth_estimateUserOperationGas', 'eth_getUserOperationReceipt']) { const r = JSON.parse((await off.rpc(call(m))).text); assert.equal(r.error.code, -32601, m); }
  assert.equal(received.length, 0); await off.stop();
  const on = await start({ allowSubmit: true });                       // /rpc-submit defaults to the /rpc upstream
  for (const m of ['eth_sendRawTransaction', 'eth_sendUserOperation']) assert.equal(JSON.parse((await on.rpc(call(m))).text).error.code, -32601, `/rpc ${m}`);
  const sub = await on.raw('POST', '/rpc-submit', { headers: { origin: `http://127.0.0.1:${on.port}`, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_sendRawTransaction')) }); assert.equal(JSON.parse(sub.text).result, 'ok:eth_sendRawTransaction');
  await on.stop();
  assert.throws(() => createRecoveryServer({ file, rpc: 'http://127.0.0.1:1', bundler: 'http://127.0.0.1:2' }), /need --allow-submit/);
  assert.throws(() => createRecoveryServer({ file, allowSubmit: true }), /needs --bundler/);
  assert.ok(!BUNDLER_METHODS.some((m) => /Raw|estimate/i.test(m)) && !SUBMIT_RPC_METHODS.includes('eth_estimateGas'));
});
test('upstream timeout, redirect and oversize answers are errors (502); an unreachable upstream too; the server keeps working', async () => {
  const s = await start({ limits: { timeoutMs: 300, maxResponse: 1024 * 1024 } });
  upMode = 'hang'; const t0 = Date.now(); const t = await s.rpc(call('eth_chainId')); assert.equal(t.status, 502); assert.match(t.text, /timeout/); assert.ok(Date.now() - t0 < 3000);
  upMode = 'redirect'; const rd = await s.rpc(call('eth_chainId')); assert.equal(rd.status, 502); assert.match(rd.text, /redirect refused/); assert.ok(!('location' in rd.headers));
  upMode = 'huge'; const h = await s.rpc(call('eth_chainId')); assert.equal(h.status, 502); assert.match(h.text, /too large/);
  upMode = 'normal'; assert.equal((await s.rpc(call('eth_chainId'))).status, 200);
  await s.stop();
  const dead = await start({}, 'http://127.0.0.1:9/'); assert.equal((await dead.rpc(call('eth_chainId'))).status, 502); await dead.stop();
});
test('without --proxy there is no /rpc at all', async () => {
  const s = await start({}, null); assert.equal((await s.rpc(call('eth_chainId'))).status, 404); assert.equal((await s.raw('GET', '/')).status, 200); await s.stop();
});
