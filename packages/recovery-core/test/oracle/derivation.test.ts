// ORACLE: the Bunker derivation path builder against @bunker/core derivation.ts (spec v2) over seeded random and boundary inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@bunker/core';
import { bunkerPath, bunkerPathString, parseBunkerPath } from '../../src/index.ts';

test('path builder, string form, validation errors and parsing agree with core', () => {
  let seed = 5; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  const vals = [0, 1, 2, 9999, 0x7fffffff - 1, 0x7fffffff, 0x80000000, -1, 1.5, rnd(), rnd() % 1000];
  const pick = () => vals[rnd() % vals.length]!;
  let ok = 0, bad = 0;
  for (let i = 0; i < 3000; i++) {
    const id = { family: pick(), chainId: pick(), index: pick(), role: ([0, 1, 2] as const)[rnd() % 3] as 0 | 1, key: pick() };
    let a: number[] | null = null, b: number[] | null = null;
    try { a = bunkerPath(id); } catch { /* refused */ }
    try { b = core.bunkerPath(id); } catch { /* refused */ }
    assert.deepEqual(a, b, JSON.stringify(id));
    if (a) { ok++; assert.equal(bunkerPathString(id), core.bunkerPathString(id)); assert.deepEqual(parseBunkerPath(core.bunkerPathString(id)), core.parseBunkerPath(a)); } else bad++;
  }
  assert.ok(ok > 100 && bad > 100);
  assert.equal(core.DERIVATION_SPEC_VERSION, 2);
});
