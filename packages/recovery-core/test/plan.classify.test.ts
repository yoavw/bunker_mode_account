import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyExecution, continuationInput } from '../src/plan/classify.ts';
import { buildPlan } from '../src/plan/planner.ts';
import { baseInput, K, makeWorld, pasted, planOk, SKIP } from './planworld.ts';

const set = (w: ReturnType<typeof makeWorld>, m: Record<string, 0 | 1 | 2>) => { for (const [a, s] of Object.entries(m)) w.chain.keys.set(a.toLowerCase(), s); };
test('classification: not executed, complete, incomplete (rotation without the additional changes), inconsistent, unreadable', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w, { additions: [pasted(K.F2)], retirements: [K.B] });
  const c0 = await classifyExecution(plan, w.reader, 1000n); assert.equal(c0.status, 'not-executed'); assert.equal(c0.rotation, 'not-confirmed');
  set(w, { [K.A]: 2, [K.F1]: 1, [K.F2]: 1, [K.B]: 2 }); const c1 = await classifyExecution(plan, w.reader, 1000n); assert.equal(c1.status, 'complete'); assert.equal(c1.rotation, 'confirmed'); assert.equal(c1.additional, 'confirmed'); assert.match(c1.statement, /not a claim that the account is secured/);
  set(w, { [K.A]: 2, [K.F1]: 1, [K.F2]: 0, [K.B]: 1 }); const c2 = await classifyExecution(plan, w.reader, 1000n);
  assert.equal(c2.status, 'incomplete'); assert.equal(c2.rotation, 'confirmed'); assert.equal(c2.additional, 'not-confirmed'); assert.deepEqual(c2.remainingRetirements, [K.B]); assert.deepEqual(c2.remainingAdditions, [K.F2]); assert.ok(c2.uncertainties.some((u) => /STILL BE ACTIVE/.test(u)));
  set(w, { [K.A]: 2, [K.F1]: 1, [K.F2]: 1, [K.B]: 1 }); assert.equal((await classifyExecution(plan, w.reader, 1000n)).additional, 'partial');
  set(w, { [K.A]: 2, [K.F1]: 0, [K.F2]: 0, [K.B]: 1 }); assert.equal((await classifyExecution(plan, w.reader, 1000n)).status, 'inconsistent');
  set(w, { [K.A]: 1, [K.F1]: 0, [K.F2]: 1, [K.B]: 2 }); assert.equal((await classifyExecution(plan, w.reader, 1000n)).status, 'inconsistent');
  const prev = w.chain.override!; w.chain.override = (m, p) => { if (m === 'eth_call' && String((p[0] as { data: string }).data).toLowerCase().endsWith(K.B.slice(2).toLowerCase())) throw { code: -32000, message: 'x' }; return prev(m, p); };
  const cu = await classifyExecution(plan, w.reader, 1000n); assert.equal(cu.status, 'unreadable'); assert.equal(cu.rotation === 'unreadable' || cu.additional === 'unreadable', true);
});
test('continuation input after an incomplete execution: the replacement authenticates, the missing changes are asked again, already-active additions are not', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w, { additions: [pasted(K.F2), pasted(K.F3)], retirements: [K.B] });
  set(w, { [K.A]: 2, [K.F1]: 1, [K.F2]: 1 /* authorized by someone else */, [K.F3]: 0, [K.B]: 1 });
  const c = await classifyExecution(plan, w.reader, 1000n); assert.equal(c.status, 'incomplete'); const cont = continuationInput(plan, c);
  assert.equal(cont.authenticator.address, K.F1); assert.deepEqual(cont.retirements, [K.B]); assert.deepEqual(cont.additions.map((a) => a.address), [K.F3]); assert.deepEqual(cont.alreadyActive, [K.F2]);
  // and the planner builds it (with a NEW replacement) from the new state
  const next = await buildPlan({ ...(await baseInput(w, {})), authenticator: cont.authenticator, replacement: pasted(K.F4), additions: cont.additions, retirements: cont.retirements, controls: [{ address: K.F2, kind: 'user-statement' }] }); assert.ok(next.ok, JSON.stringify(!next.ok && next.refusals));
});
