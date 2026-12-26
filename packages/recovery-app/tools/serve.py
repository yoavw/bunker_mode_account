#!/usr/bin/env python3
"""Standalone loopback server for the Bunker Mode recovery page. Python standard library ONLY (3.8+): no pip, Node, npm or repository needed.

Behaves like tools/serve.mjs (test/serve.conformance.test.mjs runs one case list against both):
  * binds 127.0.0.1 ONLY (--bind accepts 127.0.0.1/localhost; anything else is refused at start);
  * Host must be 127.0.0.1:PORT or localhost:PORT with this server's port (DNS rebinding); an Origin, when present, must be exactly http://<Host>;
    a proxy POST REQUIRES that exact Origin;
  * serves exactly one file (recovery.html) at / and /recovery.html, GET/HEAD only, with the page's CSP also as a header; no CORS headers; OPTIONS refused;
  * three same-origin proxy paths, each with its OWN upstream (fixed at start) and OWN method allowlist:
      /rpc         --rpc URL (alias --proxy)  read-only blockchain methods
      /bundler     --bundler URL              eth_sendUserOperation, eth_getUserOperationByHash, eth_getUserOperationReceipt, eth_supportedEntryPoints, eth_chainId
      /rpc-submit  --submit-rpc URL           eth_sendRawTransaction + nonce/receipt/fee/balance reads for the OUTER transaction (defaults to the --rpc upstream)
    The last two exist only with --allow-submit (otherwise 404; giving their URLs without it is a start-up error).
  * limits: POST only; Content-Type exactly application/json; Content-Length required and <= 256 KiB; JSON-RPC batch <= 20; upstream answer <= 8 MiB;
    upstream timeout 30 s; redirects not followed; bodies never logged; no upstream header is forwarded; the upstream URL is never logged or shown.
  * --sha256 HEX or --sums SHA256SUMS verifies the page bytes before serving (mismatch = refuse to start). The sha256 is always printed.

Usage: python3 serve.py [--port 8787] [--file recovery.html] [--rpc URL] [--bundler URL --allow-submit] [--submit-rpc URL --allow-submit]
                        [--sha256 HEX | --sums SHA256SUMS] [--bind 127.0.0.1] [--timeout-ms N] [--max-response N]
TRUST: a proxy can see, delay, alter or fabricate traffic; the page does not rely on it for correctness.
"""
import base64
import hashlib
import http.client
import json
import os
import re
import ssl
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

READ_METHODS = ['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getCode', 'eth_getStorageAt', 'eth_getBalance', 'eth_getTransactionCount', 'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'net_version', 'web3_clientVersion']
BUNDLER_METHODS = ['eth_sendUserOperation', 'eth_getUserOperationByHash', 'eth_getUserOperationReceipt', 'eth_supportedEntryPoints', 'eth_chainId']
SUBMIT_RPC_METHODS = ['eth_sendRawTransaction', 'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_getBalance', 'eth_chainId']
MAX_BODY, MAX_BATCH = 256 * 1024, 20
HOST_RE = re.compile(r'^(127\.0\.0\.1|localhost):(\d{1,5})$')
CSP_RE = re.compile(r'<meta http-equiv="Content-Security-Policy" content="([^"]*)">')


class Fatal(Exception):
    pass


def parse_upstream(u, flag):
    try:
        x = urlsplit(u)
        if x.scheme not in ('http', 'https') or not x.hostname:
            raise ValueError
        x.port  # noqa: B018 - validates the port
        return x
    except ValueError:
        raise Fatal('%s must be an http(s) URL' % flag)


def sums_lookup(text, path):
    name = os.path.basename(path)
    for line in text.split('\n'):
        m = re.match(r'^([0-9a-fA-F]{64}) [ *](.+?)\s*$', line)
        if m and os.path.basename(m.group(2).lstrip('*')) == name:
            return m.group(1).lower()
    raise Fatal('no entry for %s in the SHA256SUMS file' % name)


def _no_const(c):
    raise ValueError(c)  # NaN / Infinity are not JSON


def _safe(s):
    return re.sub(r'[^A-Za-z0-9_.]', '?', str(s))[:48]


def create_server(file, rpc=None, bundler=None, submit_rpc=None, allow_submit=False, sha256=None, timeout_s=30.0, max_response=8 * 1024 * 1024, log=None):
    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    up = {'rpc': parse_upstream(rpc, '--rpc') if rpc else None, 'bundler': parse_upstream(bundler, '--bundler') if bundler else None,
          'submit': parse_upstream(submit_rpc, '--submit-rpc') if submit_rpc else None}
    if not allow_submit and (up['bundler'] or up['submit']):
        raise Fatal('--bundler and --submit-rpc need --allow-submit (submission paths are off unless explicitly enabled)')
    if allow_submit and not (up['bundler'] or up['submit'] or up['rpc']):
        raise Fatal('--allow-submit needs --bundler, --submit-rpc or --rpc')
    if allow_submit:
        up['submit'] = up['submit'] or up['rpc']
    routes = {}
    if up['rpc']:
        routes['/rpc'] = (up['rpc'], frozenset(READ_METHODS))
    if allow_submit and up['bundler']:
        routes['/bundler'] = (up['bundler'], frozenset(BUNDLER_METHODS))
    if allow_submit and up['submit']:
        routes['/rpc-submit'] = (up['submit'], frozenset(SUBMIT_RPC_METHODS))
    with open(file, 'rb') as f:
        html = f.read()
    digest = hashlib.sha256(html).hexdigest()
    if sha256 and sha256.lower() != digest:
        raise Fatal('sha256 mismatch: the page file is %s, expected %s' % (digest, sha256.lower()))
    m = CSP_RE.search(html.decode('utf-8', 'replace'))
    if not m:
        raise Fatal('the page has no Content-Security-Policy meta tag: refusing to serve it')
    csp = m.group(1) + "; frame-ancestors 'none'"
    security = [('content-security-policy', csp), ('x-content-type-options', 'nosniff'), ('referrer-policy', 'no-referrer'), ('cache-control', 'no-store'),
                ('cross-origin-opener-policy', 'same-origin'), ('cross-origin-resource-policy', 'same-origin')]

    class H(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.0'  # one request per connection
        timeout = 30

        # no Server / Date headers, no default logging (never logs bodies or the upstream)
        def send_response(self, code, message=None):
            self.send_response_only(code, message)

        def log_message(self, *a):
            pass

        def send_error(self, code, message=None, explain=None):
            self._send(code, b'bad request', close=True)

        def _send(self, code, body, ctype='text/plain; charset=utf-8', extra=(), close=False, head=False):
            head = head or self.command == 'HEAD'
            self.send_response(code)
            for k, v in security:
                self.send_header(k, v)
            self.send_header('content-type', ctype)
            for k, v in extra:
                self.send_header(k, v)
            self.send_header('content-length', str(len(body)) if not isinstance(body, int) else str(body))
            self.send_header('connection', 'close')
            self.end_headers()
            if not head and not isinstance(body, int):
                self.wfile.write(body)

        def _refuse(self, code, why, body=None, extra=()):
            log('refused: ' + why)
            self._send(code, (body or why).encode(), extra=extra)

        def _rpc_error(self, http_code, id_, code, message):
            self._send(http_code, json.dumps({'jsonrpc': '2.0', 'id': id_, 'error': {'code': code, 'message': message}}, separators=(',', ':')).encode(), 'application/json')

        def _handle(self):
            try:
                self._route()
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                pass

        do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _handle

        def _route(self):
            host = self.headers.get('Host')
            hm = HOST_RE.match(host) if host else None
            if not hm or int(hm.group(2)) != self.server.server_address[1]:
                return self._refuse(421, 'unexpected Host header')
            origin = self.headers.get('Origin')
            if origin is not None and origin != 'http://' + host:
                return self._refuse(403, 'foreign or malformed Origin', 'foreign Origin')
            path = self.path.split('?')[0]
            if path in ('/', '/recovery.html'):
                if self.command in ('GET', 'HEAD'):
                    return self._send(200, html if self.command == 'GET' else len(html), 'text/html; charset=utf-8', head=self.command == 'HEAD')
                return self._send(405, b'GET only', extra=[('allow', 'GET, HEAD')])
            route = routes.get(path)
            if not route:
                return self._send(404, b'not found')
            if self.command != 'POST':
                return self._send(405, b'POST only', extra=[('allow', 'POST')])
            if origin is None:
                return self._refuse(403, 'proxy POST without Origin', 'Origin required')
            if self.headers.get('Content-Type') != 'application/json':
                return self._refuse(415, 'Content-Type is not exactly application/json', 'Content-Type must be application/json')
            cl = self.headers.get('Content-Length')
            if self.headers.get('Transfer-Encoding') is not None or cl is None or not re.fullmatch(r'\d{1,10}', cl):
                return self._refuse(411, 'Content-Length required (chunked bodies are not accepted)', 'Content-Length required')
            if int(cl) > MAX_BODY:
                return self._refuse(413, 'request body too large', 'request too large')
            body = self.rfile.read(int(cl))
            if len(body) != int(cl):
                return None
            upstream, allowed = route
            try:
                parsed = json.loads(body.decode('utf-8'), parse_constant=_no_const)
            except (ValueError, RecursionError):
                log('refused: body is not JSON')
                return self._rpc_error(400, None, -32700, 'parse error')
            batch = isinstance(parsed, list)
            items = parsed if batch else [parsed]
            if batch and not 1 <= len(items) <= MAX_BATCH:
                log('refused: batch of %d (limit %d)' % (len(items), MAX_BATCH))
                return self._rpc_error(413, None, -32600, 'batch must have 1 to %d requests' % MAX_BATCH)
            bad = ['invalid' if not isinstance(it, dict) or not isinstance(it.get('method'), str) else (None if it['method'] in allowed else it['method']) for it in items]
            if any(b is not None for b in bad):
                names = list(dict.fromkeys(_safe(b) for b in bad if b not in (None, 'invalid')))
                log("refused on %s: %s" % (path, ('method(s) %s not in this path\'s allowlist' % ', '.join(names)) if names else 'malformed JSON-RPC request'))

                def err(it, b):
                    i = it.get('id') if isinstance(it, dict) else None
                    i = i if (isinstance(i, (int, float)) and not isinstance(i, bool)) or isinstance(i, str) else None
                    if b is None:
                        e = {'code': -32600, 'message': 'batch refused: it contains a request the local proxy does not forward'}
                    else:
                        e = {'code': -32601, 'message': 'invalid request' if b == 'invalid' else 'method not allowed by the local proxy'}
                    return {'jsonrpc': '2.0', 'id': i, 'error': e}
                out = [err(it, b) for it, b in zip(items, bad)] if batch else err(items[0], bad[0])
                return self._send(200, json.dumps(out, separators=(',', ':')).encode(), 'application/json')
            self._forward(path, upstream, body)
            return None

        def _forward(self, path, u, body):
            deadline = time.monotonic() + timeout_s
            conn = None
            try:
                cls = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
                kw = {'context': ssl.create_default_context()} if u.scheme == 'https' else {}
                conn = cls(u.hostname, u.port, timeout=timeout_s, **kw)
                headers = {'content-type': 'application/json', 'content-length': str(len(body)), 'accept': 'application/json', 'accept-encoding': 'identity'}
                if u.username is not None:
                    from urllib.parse import unquote
                    headers['authorization'] = 'Basic ' + base64.b64encode(('%s:%s' % (unquote(u.username), unquote(u.password or ''))).encode()).decode()
                conn.request('POST', (u.path or '/') + ('?' + u.query if u.query else ''), body, headers)
                resp = conn.getresponse()
                status = resp.status
                if 300 <= status < 400:
                    return self._fail(path, 'upstream redirect refused')
                parts, n = [], 0
                while True:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        raise TimeoutError
                    if conn.sock:
                        conn.sock.settimeout(left)
                    c = resp.read(65536)
                    if not c:
                        break
                    n += len(c)
                    if n > max_response:
                        return self._fail(path, 'upstream answer too large')
                    parts.append(c)
            except (TimeoutError, OSError) as e:
                if isinstance(e, TimeoutError) or 'timed out' in str(e):
                    return self._fail(path, 'upstream timeout')
                return self._fail(path, 'upstream unreachable')
            except Exception:
                return self._fail(path, 'upstream unreachable')
            finally:
                if conn:
                    conn.close()
            return self._send(status, b''.join(parts), 'application/json')

        def _fail(self, path, msg):
            log('upstream (%s): %s' % (path, msg))
            self._send(502, msg.encode())

    class S(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = True

    return S, H, routes, digest


def main(argv):
    def opt(n, d=None):
        return argv[argv.index(n) + 1] if n in argv and argv.index(n) + 1 < len(argv) else d

    def die(m):
        print(m, file=sys.stderr)
        return 2
    here = os.path.dirname(os.path.abspath(__file__))
    cands = [os.path.join(here, 'recovery.html'), os.path.join(here, '..', 'dist', 'recovery.html')]
    file = os.path.abspath(opt('--file', next((c for c in cands if os.path.exists(c)), cands[0])))
    bind = opt('--bind', '127.0.0.1')
    if bind not in ('127.0.0.1', 'localhost'):
        return die('refusing to bind %s: this server listens on loopback (127.0.0.1) only' % bind)
    ps = opt('--port', '8787')
    if not re.fullmatch(r'\d{1,5}', ps) or int(ps) > 65535:
        return die('bad --port')
    timeout_s, max_response = 30.0, 8 * 1024 * 1024
    for flag, mx in (('--timeout-ms', 120000), ('--max-response', 64 * 1024 * 1024)):
        v = opt(flag)
        if v is not None:
            if not re.fullmatch(r'\d+', v) or not 1 <= int(v) <= mx:
                return die('bad ' + flag)
            if flag == '--timeout-ms':
                timeout_s = int(v) / 1000
            else:
                max_response = int(v)
    try:
        sha = opt('--sha256')
        sums = opt('--sums')
        if sha and sums:
            return die('give --sha256 or --sums, not both')
        if sha and not re.fullmatch(r'[0-9a-fA-F]{64}', sha):
            return die('--sha256 must be 64 hex digits')
        if sums:
            with open(sums, 'r', encoding='utf-8') as f:
                sha = sums_lookup(f.read(), file)
        S, H, routes, digest = create_server(file, rpc=opt('--rpc', opt('--proxy')), bundler=opt('--bundler'), submit_rpc=opt('--submit-rpc'), allow_submit='--allow-submit' in argv,
                                             sha256=sha, timeout_s=timeout_s, max_response=max_response)
        srv = S(('127.0.0.1', int(ps)), H)
    except (Fatal, OSError) as e:
        return die(str(e))
    print('Serving %s at http://127.0.0.1:%d/ (loopback only)' % (file, srv.server_address[1]), flush=True)
    print('sha256 of the page: %s%s' % (digest, ' (verified)' if sha else ' (not verified: give --sha256 or --sums)'), flush=True)
    for p, (u, allowed) in routes.items():
        print('%s -> %s://%s%s (path and key not shown): %s' % (p, u.scheme, u.hostname, ':%d' % u.port if u.port else '', ', '.join(sorted(allowed))), flush=True)
    if not routes:
        print('No proxy paths: the page talks directly to the node you type in (the node must allow CORS).', flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
