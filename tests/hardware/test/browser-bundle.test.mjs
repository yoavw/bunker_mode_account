// Smoke test: the browser bundle initialises in a DOM, wires its controls, and
// reports a clean failure (not a crash) when no WebHID/WebUSB device exists.
// This is NOT a WebHID/WebUSB test; those need a real browser and device.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { JSDOM } from 'jsdom';

test('browser bundle loads and runs with no device', { skip: !existsSync(new URL('../dist/index.html', import.meta.url)) && 'run `npm run build:browser` first' }, async () => {
  const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
  const errors = [];
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'http://localhost:8765/', beforeParse(w) {
    w.addEventListener('error', (e) => errors.push(e.message));
    w.crypto ??= globalThis.crypto; Object.defineProperty(w, 'crypto', { value: globalThis.crypto, configurable: true });
    w.URL.createObjectURL = () => 'blob:stub'; w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder; w.Uint8Array = Uint8Array;
  } });
  const d = dom.window.document;
  assert.deepEqual(errors, []);
  assert.match(d.getElementById('paths').textContent, /8888/);
  d.getElementById('device').value = 'ledger-webhid'; d.getElementById('suite').value = 'quick'; d.getElementById('askOn').checked = false;
  d.getElementById('run').click();
  for (let i = 0; i < 100 && d.getElementById('out').hidden; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(d.getElementById('out').hidden, false, d.getElementById('log').textContent);
  assert.match(d.getElementById('summary').textContent, /NO DEVICE REACHED|not_executable|transport/i);
  assert.doesNotMatch(d.getElementById('log').textContent, /FATAL/);
});
