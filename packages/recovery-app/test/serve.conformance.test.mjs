// Conformance suite: the SAME cases run against tools/serve.mjs (node) and tools/serve.py (python3, stdlib only). Real processes, real loopback sockets, mock upstreams
// (no chain). Both implementations must give identical statuses and JSON-RPC errors for every case.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { READ_METHODS, BUNDLER_METHODS, SUBMIT_RPC_METHODS } from '../tools/serve.mjs';

const TOOLS = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools');
const IMPLS = [{ name: 'node', cmd: 'node', args: [join(TOOLS, 'serve.mjs')] }, { name: 'python', cmd: 'python3', args: ['-I', join(TOOLS, 'serve.py')] }];
const PAGE = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body>page é</body></html>';
const dir = mkdtempSync(join(tmpdir(), 'serve-conf-'));
const file = join(dir, 'recovery.html'); writeFileSync(file, PAGE);
const SHA = createHash('sha256').update(PAGE).digest('hex');
const SECRET = 'secret-path-7f3a?key=abc123';
const call = (method, id = 1, params = []) => ({ jsonrpc: '2.0', id, method, params });
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// three mock upstreams, one per path, recording what reaches them
const ups = {};
async function mkUpstream(name) {
  const u = { name, received: [], mode: 'normal' };
  u.server = createServer((req, res) => {
    const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => {
      const body = Buffer.concat(c); u.received.push({ body, headers: req.headers, url: req.url, method: req.method });
      if (u.mode === 'hang') return;
      if (u.mode === 'redirect') { res.writeHead(302, { location: 'http://127.0.0.1:1/' }); return res.end(); }
      if (u.mode === 'huge') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(Buffer.alloc(2 * 1024 * 1024, 0x20)); }
      if (u.mode === 'err500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"boom"}}'); }
      const j = JSON.parse(body.toString()); const one = (r) => ({ jsonrpc: '2.0', id: r.id, result: `${name}:${r.method}` });
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'a=b', server: 'UpstreamSecretServer/1', 'access-control-allow-origin': '*', 'x-upstream-secret': 'leak', 'x-powered-by': 'up', location: '/x' });
      res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
  });
  u.port = await listen(u.server); u.url = `http://127.0.0.1:${u.port}/${SECRET}`; ups[name] = u; return u;
}
const resetUps = () => { for (const u of Object.values(ups)) { u.received.length = 0; u.mode = 'normal'; } };
const nReceived = () => Object.values(ups).reduce((n, u) => n + u.received.length, 0);

/** start an implementation; resolves with helpers once it prints the Serving line, or {exit} if it exits first */
/** every server process ever spawned by this file: killed in the global `after`, so that an assertion that fails before a test's own `stop()` cannot leave an orphan that keeps the test runner (and the whole `test:self`) alive forever */
const spawned = new Set();
function start(impl, flags, { wait = true } = {}) {
  const p = spawn(impl.cmd, [...impl.args, '--file', file, ...(flags.includes('--port') ? [] : ['--port', '0']), ...flags], { stdio: ['ignore', 'pipe', 'pipe'] }); spawned.add(p); p.on('exit', () => spawned.delete(p));
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => p.on('exit', (code) => r(code)));
  const s = { p, exited, output: () => out, stop: () => { p.kill(); return exited; } };
  if (!wait) return s;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no start: ${out}`)), 10000);
    const iv = setInterval(() => { const m = /at http:\/\/127\.0\.0\.1:(\d+)\//.exec(out); /* the banner is several writes: wait for the sha256 line too (under load it can arrive in a later chunk; a test that reads it right away would race) */ if (m && /sha256 of the page: [0-9a-f]{64} \(/.test(out)) { clearInterval(iv); clearTimeout(t); s.port = Number(m[1]); resolve(s); } }, 20);
    exited.then((code) => { clearInterval(iv); clearTimeout(t); reject(new Error(`exited ${code}: ${out}`)); });
  });
}
const raw = (port, method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const h = { host: `127.0.0.1:${port}`, ...headers }; for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
  if (body !== undefined && h['content-length'] === undefined && !h['transfer-encoding']) h['content-length'] = Buffer.byteLength(body);
  const r = request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(c).toString('utf8') })); });
  r.on('error', reject); if (body !== undefined) r.write(body); r.end();
});
/** sends only a header block (with a declared body that is never sent) and returns the status line the server answers with */
const headerOnly = (port, lines) => new Promise((resolve) => {
  const s = connect(port, '127.0.0.1'); let buf = ''; const t = setTimeout(() => { s.destroy(); resolve('timeout'); }, 3000);
  s.on('data', (d) => { buf += d; if (buf.includes('\r\n')) { clearTimeout(t); s.destroy(); resolve(buf.split('\r\n')[0]); } }); s.on('error', () => { clearTimeout(t); resolve('closed'); });
  s.write(`${lines.join('\r\n')}\r\n\r\n`);
});

before(async () => { for (const n of ['rpc', 'bundler', 'submit']) await mkUpstream(n); });
after(() => { for (const p of spawned) p.kill(); for (const u of Object.values(ups)) { u.server.closeAllConnections?.(); u.server.close(); } });

for (const impl of IMPLS) describe(`conformance: ${impl.name}`, { concurrency: false }, () => {
  let S, P, O;
  const rpc = (path, payload, headers = {}) => raw(P, 'POST', path, { headers: { origin: O, 'content-type': 'application/json', ...headers }, body: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  const full = () => ['--rpc', ups.rpc.url, '--bundler', ups.bundler.url, '--submit-rpc', ups.submit.url, '--allow-submit', '--timeout-ms', '400', '--max-response', String(1024 * 1024)];
  before(async () => { S = await start(impl, full()); P = S.port; O = `http://127.0.0.1:${P}`; });
  after(async () => { await S.stop(); });

  test('page: unchanged bytes, CSP header, hardening headers, no CORS, no server banner; other paths and methods', async () => {
    resetUps();
    const r = await raw(P, 'GET', '/'); assert.equal(r.status, 200); assert.equal(r.text, PAGE); assert.match(r.headers['content-type'], /^text\/html/);
    assert.equal(r.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'"); assert.equal(r.headers['x-content-type-options'], 'nosniff'); assert.equal(r.headers['cache-control'], 'no-store');
    for (const k of Object.keys(r.headers)) assert.ok(!k.startsWith('access-control-') && k !== 'server' && k !== 'x-powered-by', k);
    assert.equal((await raw(P, 'GET', '/recovery.html')).text, PAGE); assert.equal((await raw(P, 'GET', '/?x=1')).status, 200);
    const h = await raw(P, 'HEAD', '/'); assert.equal(h.status, 200); assert.equal(h.text, '');
    for (const p of ['/other', '/dist/recovery.html', '/../package.json', '/rpc/', '/RPC', '/rpc/http://evil.example', '/%72pc', '/rpc-submit/x', '/bundler/']) assert.equal((await raw(P, 'GET', p)).status, 404, p);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) assert.equal((await raw(P, m, '/', { headers: { origin: O }, body: m === 'POST' || m === 'PUT' ? '{}' : undefined })).status, 405, m);
    assert.equal(nReceived(), 0);
  });
  test('every proxy path accepts POST only (405 + Allow), incl. OPTIONS; no CORS headers ever', async () => {
    resetUps();
    for (const path of ['/rpc', '/bundler', '/rpc-submit']) for (const m of ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const r = await raw(P, m, path, { headers: { origin: O, 'access-control-request-method': 'POST' }, body: m === 'PUT' ? '{}' : undefined });
      assert.equal(r.status, 405, `${m} ${path}`); assert.equal(r.headers.allow, 'POST'); assert.ok(!Object.keys(r.headers).some((k) => k.startsWith('access-control-')));
    }
    assert.equal(nReceived(), 0);
  });
  test('Origin: exact serving origin (with port) required for POST; foreign/null/other-port/scheme/trailing-slash refused everywhere; localhost pair is fine', async () => {
    resetUps();
    for (const origin of ['http://evil.example', 'null', 'http://127.0.0.1:1', `https://127.0.0.1:${P}`, `http://127.0.0.1:${P}/`, `http://localhost:${P}`, 'http://127.0.0.1', '']) {
      for (const path of ['/rpc', '/bundler', '/rpc-submit']) assert.equal((await rpc(path, call('eth_chainId'), { origin })).status, 403, `${path} ${origin}`);
      assert.equal((await raw(P, 'GET', '/', { headers: { origin } })).status, 403, `GET ${origin}`);
    }
    assert.equal(nReceived(), 0);
    assert.equal((await raw(P, 'GET', '/')).status, 200);
    for (const path of ['/rpc', '/bundler', '/rpc-submit']) { const r = await raw(P, 'POST', path, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) }); assert.equal(r.status, 403, path); }
    assert.equal(nReceived(), 0);
    const l = await raw(P, 'POST', '/rpc', { headers: { host: `localhost:${P}`, origin: `http://localhost:${P}`, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) }); assert.equal(l.status, 200);
  });
  test('Host: DNS-rebinding style, wrong port, missing port, IPv6 and IP-literal tricks are refused with 421 on page and proxies', async () => {
    resetUps();
    for (const host of ['evil.example', 'evil.example:80', `evil.example:${P}`, `127.0.0.1.evil.example:${P}`, `localhost.evil.example:${P}`, `127.0.0.1:${P}.evil.example`, '[::1]:80', `[::1]:${P}`, `10.0.0.1:${P}`, '127.0.0.1', 'localhost', `127.0.0.1:${P + 1}`, `LOCALHOST:${P}`, `0.0.0.0:${P}`, `127.0.0.2:${P}`]) {
      assert.equal((await raw(P, 'GET', '/', { headers: { host } })).status, 421, `GET [${host}]`);
      for (const path of ['/rpc', '/bundler', '/rpc-submit']) assert.equal((await raw(P, 'POST', path, { headers: { host, origin: `http://${host}`, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) })).status, 421, `${path} [${host}]`);
    }
    assert.equal(nReceived(), 0);
  });
  test('Content-Type must be exactly application/json', async () => {
    resetUps();
    for (const ct of [undefined, 'text/plain', 'application/json; charset=utf-8', 'application/jsonx', 'application/x-www-form-urlencoded', 'multipart/form-data', 'APPLICATION/JSON ', 'application/json,text/plain']) for (const path of ['/rpc', '/bundler', '/rpc-submit']) {
      const r = await raw(P, 'POST', path, { headers: { origin: O, 'content-type': ct }, body: JSON.stringify(call('eth_chainId')) }); assert.equal(r.status, 415, `${path} ${ct}`);
    }
    assert.equal(nReceived(), 0); assert.equal((await rpc('/rpc', call('eth_chainId'))).status, 200);
  });
  test('request size: >256 KiB refused from the declared length alone (413); exactly 256 KiB accepted; chunked and missing length refused (411)', async () => {
    resetUps();
    const base = (path, extra) => [`POST ${path} HTTP/1.1`, `Host: 127.0.0.1:${P}`, `Origin: ${O}`, 'Content-Type: application/json', ...extra];
    for (const path of ['/rpc', '/bundler', '/rpc-submit']) {
      assert.match(await headerOnly(P, base(path, [`Content-Length: ${256 * 1024 + 1}`])), / 413 /, path);
      assert.match(await headerOnly(P, base(path, ['Content-Length: 99999999999'])), / (413|411|400) /, path);
      assert.match(await headerOnly(P, base(path, ['Transfer-Encoding: chunked'])), / 411 /, path);
      assert.match(await headerOnly(P, base(path, [])), / 411 /, path);
      assert.match(await headerOnly(P, base(path, ['Content-Length: -5'])), / (411|400) /, path);
    }
    assert.equal(nReceived(), 0);
    const pad = 256 * 1024 - JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [''] }).length;
    const exact = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: ['z'.repeat(pad)] }); assert.equal(exact.length, 256 * 1024);
    assert.equal((await rpc('/rpc', exact)).status, 200); assert.equal(ups.rpc.received.at(-1).body.length, 256 * 1024);
    const over = exact.replace('"z', '"zz'); assert.equal(over.length, 256 * 1024 + 1); const ov = await rpc('/rpc', over).catch(() => ({ status: 'reset' })); assert.ok(ov.status === 413 || ov.status === 'reset', String(ov.status)); assert.equal(ups.rpc.received.length, 1);
  });
  test('each path forwards exactly its own allowlist, VERBATIM, to its OWN upstream only; every other method is refused with -32601 and nothing is forwarded', async () => {
    const table = { '/rpc': ['rpc', READ_METHODS], '/bundler': ['bundler', BUNDLER_METHODS], '/rpc-submit': ['submit', SUBMIT_RPC_METHODS] };
    const all = new Set([...READ_METHODS, ...BUNDLER_METHODS, ...SUBMIT_RPC_METHODS, 'eth_sendRawTransaction', 'eth_estimateUserOperationGas', 'eth_sendUserOperation']);
    const always = ['eth_sign', 'personal_sign', 'personal_unlockAccount', 'eth_accounts', 'eth_sendTransaction', 'eth_signTransaction', 'eth_signTypedData_v4', 'debug_traceCall', 'admin_addPeer', 'miner_start', 'txpool_content', 'engine_newPayloadV3', 'eth_subscribe', 'eth_newFilter', 'ETH_CHAINID', 'eth_chainId ', 'rpc_modules', 'eth_getUserOperationReceipt\n'];
    for (const [path, [up, allowed]] of Object.entries(table)) {
      for (const m of allowed) {
        resetUps(); const body = ` {"jsonrpc": "2.0",\n "id":"x-${m}", "method":"${m}", "params":[ "0xAbC", {"a":1} ], "extra": "kept é"} `;
        const r = await rpc(path, body); assert.equal(r.status, 200, `${path} ${m}`); assert.equal(JSON.parse(r.text).result, `${up}:${m}`);
        assert.equal(nReceived(), 1); assert.equal(ups[up].received.length, 1, `${m} reached ${up}`); assert.equal(ups[up].received[0].body.toString(), body); assert.equal(ups[up].received[0].url, `/${SECRET}`);
      }
      for (const m of [...all, ...always].filter((x) => !allowed.includes(x))) {
        resetUps(); const r = await rpc(path, call(m, 7)); const j = JSON.parse(r.text); assert.equal(r.status, 200, `${path} ${m}`); assert.equal(j.id, 7); assert.equal(j.error.code, -32601, `${path} ${m}`); assert.ok(!('result' in j)); assert.equal(nReceived(), 0, `${path} ${m}`);
      }
    }
    // the justified exclusions, explicitly
    for (const m of ['eth_estimateUserOperationGas', 'eth_sendRawTransaction', 'eth_call', 'eth_estimateGas', 'eth_getLogs']) assert.ok(!BUNDLER_METHODS.includes(m), m);
    for (const m of ['eth_estimateGas', 'eth_call', 'eth_sendUserOperation', 'eth_getLogs', 'eth_estimateUserOperationGas']) assert.ok(!SUBMIT_RPC_METHODS.includes(m), m);
    for (const m of ['eth_sendRawTransaction', 'eth_sendUserOperation', 'eth_estimateUserOperationGas']) assert.ok(!READ_METHODS.includes(m), m);
  });
  test('batches: <=20 forwarded whole; 21 or [] refused (413); any refused member refuses the whole batch with per-item errors; malformed members', async () => {
    resetUps();
    const mk = (n) => Array.from({ length: n }, (_, i) => call('eth_chainId', i + 1));
    for (const path of ['/rpc', '/bundler', '/rpc-submit']) {
      const r = await rpc(path, mk(21)); assert.equal(r.status, 413); assert.equal(JSON.parse(r.text).error.code, -32600);
      assert.equal((await rpc(path, '[]')).status, 413);
      const ok = await rpc(path, mk(20)); assert.equal(ok.status, 200); assert.equal(JSON.parse(ok.text).length, 20);
    }
    assert.equal(nReceived(), 3);
    resetUps();
    const b = JSON.parse((await rpc('/bundler', [call('eth_chainId', 1), call('eth_sendRawTransaction', 2), call('eth_supportedEntryPoints', 3)])).text);
    assert.deepEqual(b.map((x) => x.id), [1, 2, 3]); assert.deepEqual(b.map((x) => x.error.code), [-32600, -32601, -32600]);
    const mixed = JSON.parse((await rpc('/rpc', [call('eth_chainId', 'a'), { id: 5 }, 7, null, [], { method: 5 }])).text); assert.deepEqual(mixed.map((x) => x.error.code), [-32600, -32601, -32601, -32601, -32601, -32601]); assert.deepEqual(mixed.map((x) => x.id), ['a', 5, null, null, null, null]);
    assert.equal(nReceived(), 0);
  });
  test('malformed JSON and invalid requests are refused without forwarding (400 parse error / 200 invalid request)', async () => {
    resetUps();
    for (const bad of ['not json', '', '{', '{"method":"eth_chainId"', '﻿{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}', '{"jsonrpc":"2.0","id":NaN,"method":"eth_chainId"}', '{"id":Infinity,"method":"eth_chainId"}']) {
      const r = await rpc('/rpc', bad); assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(JSON.parse(r.text).error.code, -32700);
    }
    const r = await raw(P, 'POST', '/rpc', { headers: { origin: O, 'content-type': 'application/json' }, body: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]) }); assert.equal(r.status, 400);
    for (const odd of ['"eth_chainId"', '7', 'null', 'true', '{"jsonrpc":"2.0","id":1}', '{"method":5}', '{"method":null}', '{"method":["eth_chainId"]}']) { const x = await rpc('/rpc', odd); assert.equal(x.status, 200, odd); assert.equal(JSON.parse(x.text).error.code, -32601, odd); }
    assert.equal(nReceived(), 0);
  });
  test('upstream timeout, redirect, oversize answer, unreachable: 502 and the server keeps working; an upstream 500 is passed through; no upstream header or URL leaks', async () => {
    for (const path of ['/rpc', '/bundler', '/rpc-submit']) {
      const u = ups[{ '/rpc': 'rpc', '/bundler': 'bundler', '/rpc-submit': 'submit' }[path]]; resetUps();
      u.mode = 'hang'; const t0 = Date.now(); const t = await rpc(path, call('eth_chainId')); assert.equal(t.status, 502); assert.match(t.text, /timeout/); assert.ok(Date.now() - t0 < 4000);
      u.mode = 'redirect'; const rd = await rpc(path, call('eth_chainId')); assert.equal(rd.status, 502); assert.match(rd.text, /redirect refused/); assert.ok(!('location' in rd.headers));
      u.mode = 'huge'; const h = await rpc(path, call('eth_chainId')); assert.equal(h.status, 502); assert.match(h.text, /too large/);
      u.mode = 'err500'; const e = await rpc(path, call('eth_chainId')); assert.equal(e.status, 500); assert.equal(JSON.parse(e.text).error.message, 'boom');
      u.mode = 'normal'; assert.equal((await rpc(path, call('eth_chainId'))).status, 200);
      for (const r of [t, rd, h, e]) assert.ok(!r.text.includes('secret-path') && !r.text.includes('abc123') && !JSON.stringify(r.headers).includes('secret-path'));
    }
    const dead = await start(impl, ['--rpc', 'http://127.0.0.1:9/dead-secret', '--timeout-ms', '400']);
    const r = await raw(dead.port, 'POST', '/rpc', { headers: { origin: `http://127.0.0.1:${dead.port}`, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_chainId')) }); assert.equal(r.status, 502); assert.match(r.text, /unreachable/);
    assert.equal((await raw(dead.port, 'GET', '/')).status, 200); await dead.stop(); assert.ok(!dead.output().includes('dead-secret'));
  });
  test('no header leakage: client headers are not forwarded upstream; upstream headers are not forwarded back; the upstream URL never appears in output', async () => {
    resetUps();
    const r = await rpc('/rpc', call('eth_chainId'), { cookie: 'sid=1', authorization: 'Bearer x', referer: 'http://evil/', 'x-forwarded-for': '1.2.3.4', 'user-agent': 'client-agent', 'x-custom': 'c' });
    assert.equal(r.status, 200);
    const h = ups.rpc.received[0].headers;
    for (const k of ['origin', 'cookie', 'authorization', 'referer', 'x-forwarded-for', 'x-custom']) assert.equal(h[k], undefined, k);
    assert.notEqual(h['user-agent'], 'client-agent'); assert.equal(h['content-type'], 'application/json');
    for (const k of ['set-cookie', 'server', 'access-control-allow-origin', 'x-upstream-secret', 'x-powered-by', 'location']) assert.equal(r.headers[k], undefined, k);
    assert.equal(r.headers['content-type'], 'application/json');
    assert.ok(!S.output().includes('secret-path') && !S.output().includes('abc123'), 'upstream URL not in output');
    assert.ok(!S.output().includes('0xAbC'), 'no request body logged');
  });
});

describe('conformance: configuration, start-up refusals, loopback binding, integrity (both implementations)', () => {
  for (const impl of IMPLS) {
    test(`${impl.name}: submission paths are 404 unless --allow-submit; /rpc-submit defaults to the --rpc upstream; /bundler only exists with its own flag`, async () => {
      resetUps();
      const ro = await start(impl, ['--rpc', ups.rpc.url]); const O1 = `http://127.0.0.1:${ro.port}`;
      for (const path of ['/bundler', '/rpc-submit']) assert.equal((await raw(ro.port, 'POST', path, { headers: { origin: O1, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_sendRawTransaction')) })).status, 404, path);
      assert.equal(ups.rpc.received.length, 0); await ro.stop();
      const sub = await start(impl, ['--rpc', ups.rpc.url, '--allow-submit']); const O2 = `http://127.0.0.1:${sub.port}`;
      const r = await raw(sub.port, 'POST', '/rpc-submit', { headers: { origin: O2, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_sendRawTransaction')) }); assert.equal(JSON.parse(r.text).result, 'rpc:eth_sendRawTransaction');
      assert.equal((await raw(sub.port, 'POST', '/bundler', { headers: { origin: O2, 'content-type': 'application/json' }, body: '{}' })).status, 404);
      const rd = await raw(sub.port, 'POST', '/rpc', { headers: { origin: O2, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_sendRawTransaction')) }); assert.equal(JSON.parse(rd.text).error.code, -32601);   // /rpc stays read-only
      await sub.stop();
      const bo = await start(impl, ['--bundler', ups.bundler.url, '--allow-submit']); const O3 = `http://127.0.0.1:${bo.port}`;
      for (const path of ['/rpc', '/rpc-submit']) assert.equal((await raw(bo.port, 'POST', path, { headers: { origin: O3, 'content-type': 'application/json' }, body: '{}' })).status, 404, path);
      assert.equal(JSON.parse((await raw(bo.port, 'POST', '/bundler', { headers: { origin: O3, 'content-type': 'application/json' }, body: JSON.stringify(call('eth_sendUserOperation')) })).text).result, 'bundler:eth_sendUserOperation'); await bo.stop();
      const none = await start(impl, []); assert.equal((await raw(none.port, 'POST', '/rpc', { headers: { origin: `http://127.0.0.1:${none.port}`, 'content-type': 'application/json' }, body: '{}' })).status, 404); assert.equal((await raw(none.port, 'GET', '/')).status, 200); await none.stop();
    });
    test(`${impl.name}: start-up refusals (exit 2, nothing listens)`, async () => {
      for (const flags of [['--bundler', ups.bundler.url], ['--submit-rpc', ups.submit.url], ['--rpc', ups.rpc.url, '--bundler', ups.bundler.url], ['--allow-submit'], ['--rpc', 'ftp://x'], ['--rpc', 'not a url'], ['--bundler', 'file:///etc/passwd', '--allow-submit'],
        ['--port', '70000'], ['--port', 'abc'], ['--sha256', 'zz'], ['--sha256', SHA, '--sums', join(dir, 'x')], ['--timeout-ms', '0']]) {
        const s = await start(impl, flags, { wait: false }); assert.equal(await s.exited, 2, flags.join(' ')); assert.ok(!/Serving/.test(s.output()), flags.join(' '));
      }
      const noCsp = join(dir, 'nocsp.html'); writeFileSync(noCsp, '<html></html>');
      const s = spawn(impl.cmd, [...impl.args, '--file', noCsp, '--port', '0'], { stdio: 'ignore' }); assert.equal(await new Promise((r) => s.on('exit', r)), 2);
      const m = spawn(impl.cmd, [...impl.args, '--file', join(dir, 'missing.html'), '--port', '0'], { stdio: 'ignore' }); assert.notEqual(await new Promise((r) => m.on('exit', r)), 0);
    });
    test(`${impl.name}: non-loopback bind is refused; the listening socket is loopback 127.0.0.1 only`, async () => {
      for (const bind of ['0.0.0.0', '::', '::1', '192.168.1.10', '10.0.0.1', '', 'example.com', '127.0.0.2', '*']) {
        const s = await start(impl, ['--bind', bind], { wait: false }); assert.equal(await s.exited, 2, `bind [${bind}]`); assert.match(s.output(), /loopback/, bind);
      }
      const ok = await start(impl, ['--bind', 'localhost']); assert.match(ok.output(), /127\.0\.0\.1/);
      // 127.0.0.2 is also loopback but a wildcard bind would answer there: this server must not
      const other = await new Promise((resolve) => { const c = connect(ok.port, '127.0.0.2'); c.on('connect', () => { c.destroy(); resolve('connected'); }); c.on('error', () => resolve('refused')); });
      assert.equal(other, 'refused'); await ok.stop();
    });
    test(`${impl.name}: page integrity: --sha256 / --sums verify the bytes before serving (mismatch = no start); the hash is always printed`, async () => {
      const plain = await start(impl, []); assert.ok(plain.output().includes(SHA)); assert.match(plain.output(), /not verified/); await plain.stop();
      const good = await start(impl, ['--sha256', SHA.toUpperCase()]); assert.match(good.output(), /\(verified\)/); assert.equal((await raw(good.port, 'GET', '/')).text, PAGE); await good.stop();
      const bad = await start(impl, ['--sha256', '0'.repeat(64)], { wait: false }); assert.equal(await bad.exited, 2); assert.match(bad.output(), /mismatch/); assert.ok(!/Serving/.test(bad.output()));
      const sums = join(dir, 'SHA256SUMS'); writeFileSync(sums, `${'1'.repeat(64)}  other.html\n${SHA}  recovery.html\n`);
      const gs = await start(impl, ['--sums', sums]); assert.match(gs.output(), /\(verified\)/); await gs.stop();
      writeFileSync(sums, `${SHA}  *recovery.html\n`); await (await start(impl, ['--sums', sums])).stop();
      writeFileSync(sums, `${'2'.repeat(64)}  recovery.html\n`); const bs = await start(impl, ['--sums', sums], { wait: false }); assert.equal(await bs.exited, 2);
      writeFileSync(sums, `${SHA}  other.html\n`); const ns = await start(impl, ['--sums', sums], { wait: false }); assert.equal(await ns.exited, 2); assert.match(ns.output(), /no entry/);
      const ms = await start(impl, ['--sums', join(dir, 'nonexistent')], { wait: false }); assert.equal(await ms.exited, 2);
    });
  }
});
