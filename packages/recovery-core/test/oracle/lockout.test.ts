// ORACLE: the independent lock-out implementation against @bunker/core `checkKeyOutcome` on the shared table. The recovery rules may be STRICTER (refuse what the wallet accepts) but must
// never be more lenient: whenever the wallet check refuses, the recovery rules refuse; every case marked `stricter` is one where they differ, and every other case must agree exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkKeyOutcome, encodeAddKeysCall, encodeRetireKeysCall } from '@bunker/core';
import { getAddress } from 'viem';
import { LOCK_CASES, L, a, runLockout } from '../lockoutCases.ts';
import { addr } from '../helpers.ts';

const ACCOUNT = getAddress(addr(0xacc0001));
for (const c of LOCK_CASES.filter((x) => !x.oursOnly)) {
  test(`oracle lock-out: ${c.name}`, () => {
    const states: Record<string, 0 | 1 | 2> = Object.fromEntries(Object.entries(c.states).map(([k, v]) => [L[k as keyof typeof L], v as 0 | 1 | 2]));
    const calls = [...(c.adds?.length ? [encodeAddKeysCall(ACCOUNT, c.adds.map(a))] : []), ...(c.rets?.length ? [encodeRetireKeysCall(ACCOUNT, c.rets.map(a))] : [])];
    const core = checkKeyOutcome({ account: ACCOUNT, signer: a(c.auth ?? 'A'), next: a(c.repl), states, controlled: c.controlled.map(a), exposed: (c.exposed ?? []).map(a), calls });
    const mine = runLockout(c);
    const coreRefuses = core.problems.length > 0, mineRefuses = mine.refusals.length > 0;
    if (coreRefuses) assert.ok(mineRefuses, `the wallet refuses (${core.problems.join('; ')}) but the recovery rules accept`);
    if (c.stricter) { assert.equal(coreRefuses, false, 'a "stricter" case must be accepted by the wallet check'); assert.equal(mineRefuses, true); }
    else assert.equal(mineRefuses, coreRefuses, `decisions differ: core ${core.problems.join('; ') || 'accepts'} / recovery ${mine.refusals.map((x) => x.code).join(',') || 'accepts'}`);
    assert.equal(mineRefuses, c.refuse);
    // the simulated final states agree wherever the wallet check defines them
    if (!coreRefuses && !mineRefuses) for (const s of mine.summary.finalStates) { const k = core.finalStates.get(s.address.toLowerCase()); if (k !== undefined) assert.equal(s.state, k, s.address); }
  });
}
