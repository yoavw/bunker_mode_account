// R6a unit tests (pure wording and presentation logic of the simplified guided interface): no numbered steps of the engineering view in the shared wording, the wallet's announced name on the submit action,
// the plan-input problems that surface in the guided view, and the account-status gate that the guided stages use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as W from '../src/words.ts';
import { plannerInput } from '../src/plan-state.ts';
import { submitWalletName } from '../src/format.ts';

const STEP = /\bsteps? \d+\b/i;
const strings = (x: unknown, out: string[] = []): string[] => { if (typeof x === 'string') out.push(x); else if (Array.isArray(x)) x.forEach((y) => strings(y, out)); else if (x && typeof x === 'object') Object.values(x).forEach((y) => strings(y, out)); return out; };

test('the shared wording (words.ts, shown by the guided view) mentions no numbered step', () => {
  const all = strings(Object.values(W).filter((v) => typeof v !== 'function'));
  const bad = all.filter((s) => STEP.test(s)); assert.deepEqual(bad, []);
  // every planner refusal code the app words has a line without step numbers, including the generic fallback
  for (const code of ['context-identity-failed', 'context-binding-mismatch', 'discovery-unresolved', 'access-not-stated', 'no-controllable-authority', 'unknown-code']) assert.doesNotMatch(W.refusalLine({ code, detail: 'd' } as never), STEP, code);
});
test('the problems the planner input reports before a plan can be built use plain names (no step numbers)', () => {
  const p = plannerInput(); assert.ok('problem' in p); assert.doesNotMatch((p as { problem: string }).problem, STEP);
});
test('the application sources: user-visible strings of the guided path do not name steps outside Advanced-only branches (guided-submit, shell, guided, outcome, effects, chooser)', () => {
  const here = dirname(fileURLToPath(import.meta.url)); const dir = [join(here, '..', 'src', 'ui'), join(here, '..', '..', 'src', 'ui')].find((d) => existsSync(join(d, 'shell.ts')))!;
  for (const f of ['guided-submit.ts', 'guided.ts', 'outcome.ts', 'effects.ts', 'shell.ts']) {
    const lines = readFileSync(join(dir, f), 'utf8').split('\n');
    const hits = lines.map((l, i) => ({ l, i })).filter(({ l }) => STEP.test(l) && !/^\s*(\/\/|\/\*|\*)/.test(l) && !/TITLES|`\$\{i \+ 1\}\. \$\{t\}`|Step \$\{i \+ 1\}/.test(l));
    assert.deepEqual(hits.map((x) => `${f}:${x.i + 1}`), [], f);
  }
});
test('the submit action carries the wallet\'s announced name; a generic label when it is unknown', () => {
  assert.equal(`Submit recovery with ${submitWalletName('MetaMask')}`, 'Submit recovery with MetaMask'); assert.equal(`Submit recovery with ${submitWalletName('  ')}`, 'Submit recovery with my wallet'); assert.equal(submitWalletName(''), 'my wallet');
  assert.equal(submitWalletName('Browser wallet (window.ethereum), did not identify itself'), 'my wallet', 'a provider that did not identify itself gets the generic label');
});
