#!/usr/bin/env node
// Exports the shared test plan (paths, synthetic messages, expected digests, suite orderings) as JSON so the
// Python diagnostics execute EXACTLY the same tests as the JS ones. `--check` fails if python/plan.json is stale.
import { writeFileSync, readFileSync } from 'node:fs';
import { bytesToHex } from 'viem';
import { CATALOGUE, TEST_PATHS } from '../src/paths.mjs';
import { buildPlan, SUITES } from '../src/plan.mjs';
import * as M from '../src/messages.mjs';

const out = { schema: 'bunker-hw-plan/v2', testPaths: {}, catalogue: CATALOGUE.map((e) => ({ id: e.id, group: e.group, path: e.path, note: e.note ?? '', realWalletPath: !!e.realWalletPath })), messages: {}, suites: {} };
for (const tp of Object.values(TEST_PATHS)) out.testPaths[tp.id] = { id: tp.id, path: tp.path, shape: tp.shape };
for (const suite of SUITES) {
  out.suites[suite] = buildPlan(suite).map((t) => {
    const item = { kind: t.kind, id: t.id, group: t.group, title: t.title };
    if (t.entry) { item.entryId = t.entry.id; item.entry = { id: t.entry.id, path: t.entry.path, note: t.entry.note ?? '', realWalletPath: !!t.entry.realWalletPath }; }
    if (t.families) item.families = t.families;
    if (t.observe) item.observe = t.observe;
    if (t.phase) item.phase = t.phase;
    if (t.needsRelaxed) item.needsRelaxed = true;
    if (t.path) item.path = t.path;
    if (t.base) item.base = t.base;
    if (t.n) item.n = t.n;
    if (t.testPath) item.testPathId = t.testPath.id;
    if (t.kind === 'sign') { item.mode = t.mode; item.msgId = t.msgId; }
    if (t.msgId && !out.messages[t.msgId]) {
      const m = { mode: t.mode, label: t.msg.label, digest: t.mode === 'typedhash' ? M.hashedTypedDigest(M.typedHashes(t.msg).domainSeparator, M.typedHashes(t.msg).messageHash) : M.expectedDigest(t.msg) };
      if (t.msg.kind === 'personal') { m.hex = bytesToHex(t.msg.bytes); if (t.msg.text) m.text = t.msg.text; }
      else { m.typedData = t.msg.data; const h = M.typedHashes(t.msg); m.domainSeparator = h.domainSeparator; m.messageHash = h.messageHash; }
      out.messages[t.msgId] = m;
    }
    return item;
  });
}
// rotation steps use these (same as JS runner)
for (const [id, msg, mode] of [['rot.personal', M.rotationBytesMessage(), 'personal'], ['rot.personalText', M.textMessage(), 'personal'], ['rot.typed', M.typedRotationSmall(), 'typed'], ['rot.typedHashed', M.typedRotationSmall(), 'typedhash']]) {
  const m = { mode, label: msg.label, digest: mode === 'typedhash' ? M.hashedTypedDigest(M.typedHashes(msg).domainSeparator, M.typedHashes(msg).messageHash) : M.expectedDigest(msg) };
  if (msg.kind === 'personal') m.hex = bytesToHex(msg.bytes); else { m.typedData = msg.data; const h = M.typedHashes(msg); m.domainSeparator = h.domainSeparator; m.messageHash = h.messageHash; }
  out.messages[id] = m;
}
const text = JSON.stringify(out, null, 1) + '\n';
const file = new URL('../python/plan.json', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(file, 'utf8') !== text) { console.error('python/plan.json is stale: run `node bin/export-plan.mjs`'); process.exit(1); }
  console.log('python/plan.json is up to date');
} else { writeFileSync(file, text); console.log(`wrote python/plan.json (${text.length} bytes)`); }
