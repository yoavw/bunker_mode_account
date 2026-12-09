// Browser diagnostics UI. Bundled with esbuild into dist/index.html.
import Eth from '@ledgerhq/hw-app-eth';
import TransportWebHID from '@ledgerhq/hw-transport-webhid';
import TransportWebUSB from '@ledgerhq/hw-transport-webusb';
import { createWebUsbTransport } from '@bunker/signer-trezor/browser';
import { makeLedgerAdapter } from '../src/adapters/ledger.mjs';
import { makeTrezorDirectAdapter } from '../src/adapters/trezor-direct.mjs';
import { runSuite } from '../src/runner.mjs';
import { analyse, humanSummary } from '../src/report.mjs';
import { TEST_PATHS, formatPath } from '../src/paths.mjs';
import { announce, automaticSummary, DISPLAY_CHOICES, NEWLINE_CHOICES } from '../src/interact.mjs';

const $ = (id) => document.getElementById(id);
const log = (t) => { $('log').textContent += t + '\n'; $('log').scrollTop = 1e9; };

const env = () => `${navigator.userAgent.replace(/\s+/g, ' ').slice(0, 120)} | secureContext=${globalThis.isSecureContext ?? 'unknown'} | origin=${location.protocol}//${location.hostname}`;

function adapterFor(choice) {
  if (choice === 'ledger-webhid' || choice === 'ledger-webusb') {
    const T = choice === 'ledger-webhid' ? TransportWebHID : TransportWebUSB;
    return makeLedgerAdapter({ Eth, transportName: choice === 'ledger-webhid' ? 'WebHID' : 'WebUSB', environment: env(), openTransport: () => T.create() });
  }
  const safetyWorkflow = $('safetyWf').checked;
  return makeTrezorDirectAdapter({
    createTransport: () => createWebUsbTransport(), transportName: '@bunker/signer-trezor over WebUSB (no Trezor Connect/Suite/Bridge)', environment: env(), safetyWorkflow,
    requestConsent: async (c) => confirm([c.title, '', ...c.reasons.map((r) => 'WHY: ' + r), ...c.sideEffects.map((r) => 'NOTE: ' + r), 'PLAN: ' + c.restorePlan, '', 'OK = request temporary Prompt mode on the device (you still confirm on the device). Cancel = change nothing.'].join('\n')),
    notify: (e) => log('[safety] ' + JSON.stringify(e)),
  });
}

// Announce BEFORE the operation (what will happen, what to count), observe IMMEDIATELY AFTER it.
const waitButtons = (buttons) => new Promise((resolve) => {
  const f = $('askForm'); f.innerHTML = '';
  for (const [label, value] of buttons) { const b = document.createElement('button'); b.textContent = label; b.onclick = () => { f.innerHTML = ''; resolve(value); }; f.append(b); }
});
const interactUi = {
  async before({ test, ctx }) {
    $('ask').hidden = false; $('askText').textContent = announce(test, ctx);
    const r = await waitButtons([['Start', 'go'], ['Skip this test (recorded as skipped)', 'skip'], ['Stop the run', 'abort']]);
    $('ask').hidden = true; return r;
  },
  async after({ test, automatic }) {
    $('ask').hidden = false; $('askText').textContent = `Done. Automatically captured: ${automaticSummary(automatic)}\n\nRecord what you saw for THIS operation now ("unknown" is fine; blank/skip is fine):`;
    const o = {}; const f = $('askForm'); f.innerHTML = '';
    const sel = (key, label, choices) => { const l = document.createElement('label'); l.textContent = label + ' '; const s = document.createElement('select'); s.append(new Option('(not recorded)', '')); for (const [v, t] of choices) s.append(new Option(t, v)); l.append(s); f.append(l); return () => { if (s.value) o[key] = s.value; }; };
    const numIn = (key, label) => { const l = document.createElement('label'); l.textContent = label + ' '; const i = document.createElement('input'); i.placeholder = 'number, or "unknown"'; l.append(i); f.append(l); return () => { const t = i.value.trim().toLowerCase(); if (t === '') return; o[key] = /^\d+$/.test(t) ? Number(t) : 'unknown'; }; };
    const txt = (key, label) => { const l = document.createElement('label'); l.textContent = label + ' '; const i = document.createElement('input'); i.size = 40; l.append(i); f.append(l); return () => { const t = i.value.trim().slice(0, 160); if (t) o[key] = t; }; };
    const getters = [];
    for (const k of test.observe ?? []) {
      if (k === 'display') getters.push(sel('display', 'What did the device show for the message?', DISPLAY_CHOICES));
      if (k === 'newlines') getters.push(sel('newlines', 'How did the line breaks look?', NEWLINE_CHOICES));
      if (k === 'screens') getters.push(numIn('screens', 'Screens/pages you went through:'));
      if (k === 'confirmations') getters.push(numIn('confirmations', 'Physical confirmations (presses/taps/holds):'));
      if (k === 'fields') getters.push(txt('fields', 'EIP-712 fields shown:'));
    }
    getters.push(txt('note', 'Note (no addresses/secrets):'));
    await new Promise((resolve) => { const b = document.createElement('button'); b.textContent = 'Record and continue'; b.onclick = () => { getters.forEach((g) => g()); resolve(); }; f.append(b); });
    f.innerHTML = ''; $('ask').hidden = true; return o;
  },
};

$('paths').textContent = `Signing tests use ONLY: ${formatPath(TEST_PATHS.strictShaped.path)}  and  ${formatPath(TEST_PATHS.hardened.path)}`;
$('run').onclick = async () => {
  $('run').disabled = true; $('log').textContent = ''; $('out').hidden = true;
  const choice = $('device').value; const suite = $('suite').value;
  const userSupplied = Object.fromEntries(Object.entries({ model: $('model').value, firmware: $('fw').value, appVersion: $('app').value, notes: $('notes').value }).filter(([, v]) => v));
  try {
    const list = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
    let resume = null;
    const rf = $('resume').files?.[0];
    if (rf) { resume = JSON.parse(await rf.text()); if (/^MOCK/.test(resume.resultType ?? '')) throw new Error('refusing to resume from a MOCK report'); }
    const report = await runSuite({
      adapter: adapterFor(choice), suite, userSupplied, interact: $('askOn').checked ? interactUi : null, only: list($('only').value), skip: list($('skip').value), resume,
      onProgress: (r) => log(`${(r.status ?? '').padEnd(14)} ${r.id}${r.error ? `  [${r.error.category}${r.error.statusCode ? ' ' + r.error.statusCode : ''}] ${r.error.message.slice(0, 100)}` : ''}${r.devicePrompts?.length ? '  (device prompt: ' + r.devicePrompts.join(',') + ')' : ''}`),
    });
    report.analysis = analyse(report);
    const json = JSON.stringify(report, null, 2); const txt = humanSummary(report);
    $('summary').textContent = txt;
    const dl = (name, data, type) => { const a = $(name); a.href = URL.createObjectURL(new Blob([data], { type })); a.download = `hwdiag-${choice}-browser-${suite}-${Date.now()}.${name === 'dlJson' ? 'json' : 'txt'}`; };
    dl('dlJson', json, 'application/json'); dl('dlTxt', txt, 'text/plain'); $('out').hidden = false;
  } catch (e) { log('FATAL: ' + (e?.message ?? e)); }
  $('run').disabled = false;
};
