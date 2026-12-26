import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLockout } from '../src/plan/lockout.ts';
import type { ControlEvidence } from '../src/plan/types.ts';
import { L, LOCK_CASES, runLockout } from './lockoutCases.ts';

for (const c of LOCK_CASES) {
  test(`lock-out: ${c.name}`, () => {
    const r = runLockout(c); const got: string[] = r.refusals.map((x) => x.code);
    assert.equal(got.length > 0, c.refuse, `${c.name}: refusals ${got.join(',')}`);
    for (const code of c.codes ?? []) assert.ok(got.includes(code), `${c.name}: expected ${code}, got ${got.join(',')}`);
  });
}
test('lock-out: the summary lists the active set after the plan and never claims the account is secured', () => {
  const r = runLockout(LOCK_CASES[0]!);
  assert.deepEqual([...r.summary.activeAfter].sort(), [L.B, L.R].map((x) => x.toLowerCase()).sort()); assert.equal(r.summary.securedClaim, false); assert.match(r.summary.note, /NOT claimed to be secured/);
  assert.deepEqual(r.summary.finalStates.find((s) => s.address === L.A.toLowerCase())!.state, 2);
});
test('lock-out: assurance is the WEAKEST basis among the remaining controllable authorities: verified > pending > claimed', () => {
  const base = { authenticator: L.A, replacement: L.R, additions: [], retirements: [L.B], states: new Map([[L.A.toLowerCase(), 1], [L.B.toLowerCase(), 1], [L.R.toLowerCase(), 0]] as const), exposed: new Set<string>() };
  const mk = (kind: ControlEvidence['kind']) => evaluateLockout({ ...base, controls: new Map([[L.R.toLowerCase(), { kind }]]) }).summary.assurance;
  assert.equal(mk('hardware-derived'), 'verified'); assert.equal(mk('generated-pending-backup'), 'pending'); assert.equal(mk('user-statement'), 'claimed');
  const two = evaluateLockout({ ...base, retirements: [], controls: new Map<string, ControlEvidence>([[L.R.toLowerCase(), { kind: 'user-statement' }], [L.B.toLowerCase(), { kind: 'provider-listed' }]]) }); assert.equal(two.summary.assurance, 'verified');   // some verified path exists
});
test('lock-out: reports ALL problems', () => {
  const r = runLockout({ name: 'x', repl: 'B', adds: ['B', 'A'], rets: ['B', 'B'], states: { A: 2, B: 1 }, controlled: [], refuse: true });
  assert.ok(r.refusals.length >= 5, r.refusals.map((x) => x.code).join());
});
