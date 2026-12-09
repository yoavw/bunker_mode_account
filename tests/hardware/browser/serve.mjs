// Serves dist/index.html on http://localhost:8765 (a secure context, which WebHID/WebUSB require).
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../dist/index.html', import.meta.url));
createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); })
  .listen(8765, '127.0.0.1', () => console.log('Open http://localhost:8765 in Chrome/Chromium/Edge (WebHID/WebUSB are not available in Firefox/Safari).'));
