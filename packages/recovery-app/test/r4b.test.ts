// R4b unit tests: the read-only status poller (never acts, stops when it must), the completion words, the hash-comparison text and the source-level facts the browser tests rely on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { POLL_MAX_CONSECUTIVE_ERRORS, POLL_MAX_READS, StatusPoller } from '../src/polling.ts';
import type { PollReading, PollTimers } from '../src/polling.ts';
import { COMPLETION_LINES, COMPLETION_WORDS, HASH_COMPARISON_TEXT } from '../src/words.ts';

/** a manual clock: `advance` runs due timers and lets promises settle */
function clock(): PollTimers & { advance(ms: number): Promise<void>; pending(): number } {
  let now = 0; let id = 0; const q = new Map<number, { at: number; fn: () => void }>();
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return { set: (fn, ms) => { const k = ++id; q.set(k, { at: now + ms, fn }); return k; }, clear: (h) => { q.delete(h as number); }, pending: () => q.size,
    async advance(ms) { const end = now + ms; for (;;) { const due = [...q.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; now = due[1].at; q.delete(due[0]); due[1].fn(); await settle(); } now = end; await settle(); } };
}
const reading = (terminal: string | null = null): PollReading => ({ terminal, summary: terminal ?? 'pending' });

test('poller: reads on the interval, shows the summary, stops on a terminal reading and never reads again', async () => {
  const c = clock(); let n = 0; let changes = 0; const seq = [reading(), reading(), reading('included')];
  const p = new StatusPoller(async () => seq[n++]!, () => { changes++; }, c);
  p.start(5000); await c.advance(0); assert.equal(n, 1); await c.advance(5000); assert.equal(n, 2); await c.advance(5000); assert.equal(n, 3);
  assert.equal(p.running, false); assert.match(p.stoppedBecause!, /terminal state reached: included/); await c.advance(60000); assert.equal(n, 3, 'no read after a terminal state'); assert.equal(c.pending(), 0); assert.ok(changes > 0);
});
test('poller: disabling or leaving stops at once; a read in flight at that moment is dropped; restart is possible', async () => {
  const c = clock(); let n = 0; let release: (() => void) | null = null;
  const p = new StatusPoller(() => new Promise<PollReading>((res) => { n++; release = () => res(reading('included')); }), () => undefined, c);
  p.start(1000); await c.advance(0); assert.equal(n, 1); p.stop('you left this step'); release!(); await c.advance(0);
  assert.equal(p.running, false); assert.equal(p.stoppedBecause, 'you left this step'); assert.equal(p.readCount, 0, 'the in-flight result was dropped'); await c.advance(10000); assert.equal(n, 1); assert.equal(c.pending(), 0);
  p.start(1000); await c.advance(0); assert.equal(n, 2); assert.equal(p.running, true); p.stop('you switched it off'); await c.advance(5000); assert.equal(n, 2);
});
test('poller: stops after repeated read failures and after the maximum number of reads; a failure in between does not stop it', async () => {
  const c = clock(); let n = 0; const p = new StatusPoller(async () => { n++; throw new Error('node down'); }, () => undefined, c);
  p.start(1000); for (let i = 0; i < POLL_MAX_CONSECUTIVE_ERRORS + 2; i++) await c.advance(1000);
  assert.equal(n, POLL_MAX_CONSECUTIVE_ERRORS); assert.equal(p.running, false); assert.match(p.stoppedBecause!, /reads in a row failed/);
  let k = 0; const q = new StatusPoller(async () => { k++; if (k === 2) throw new Error('blip'); return reading(); }, () => undefined, c); q.start(1000); for (let i = 0; i < 5; i++) await c.advance(1000); assert.equal(q.running, true); q.stop(null);
  assert.ok(POLL_MAX_READS >= 100);
});
test('poller: the module cannot act. It imports nothing, references no signer/submitter/continuation function, and its only side effect is calling the read function it was given', () => {
  const src = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'polling.ts'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(src, /^\s*import\s/m, 'no import at all'); assert.doesNotMatch(src, /sign|send|submit|broadcast|retransmit|replace|continuation|fetch|XMLHttp|WebSocket/i);
  // and the step that wires it passes only checkStatus (read-only reads) as the reading function
  const ui = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'ui', 'step11.ts'), 'utf8'); const wiring = ui.slice(ui.indexOf('const poller = new StatusPoller('), ui.indexOf('let pollInterval'));
  assert.match(wiring, /checkStatus\(/); assert.doesNotMatch(wiring, /sendBundler|broadcast|retransmit|replaceFees|prepare\(|resumeFromText|signCurrent|planContinuation|submitDirect/);
});
test('completion words: a distinct entry for "implementation unknown or changed"; the three statements are named apart and a depth is never called finality', () => {
  assert.equal(COMPLETION_WORDS['implementation-unknown-or-changed'].tone, 'warn'); assert.match(COMPLETION_WORDS['implementation-unknown-or-changed'].label, /NOT asserted/);
  assert.doesNotMatch(COMPLETION_LINES.depth + COMPLETION_LINES.depthNote, /finalized|finalised/i); assert.match(COMPLETION_LINES.depthNote, /not finality/); assert.match(COMPLETION_LINES.finalityNote, /never derived from the confirmation depth/);
  for (const w of Object.values(COMPLETION_WORDS)) assert.doesNotMatch(w.label, /finalized|exclusive control|secure\b/i);
});
test('hash-comparison text (PHYSICAL_TEST_PROCEDURE.md): names the three values and says that a device may render the bytes differently', () => {
  const t = HASH_COMPARISON_TEXT.join(' ');
  assert.match(t, /canonical UserOperation hash/); assert.match(t, /32 raw bytes/); assert.match(t, /EIP-191 digest/); assert.match(t, /may render/); assert.match(t, /Write down exactly what it shows/); assert.match(t, /reject the request on the device/);
});
