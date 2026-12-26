// R6b unit tests: file classification of the opening-screen resume (session / signed op / unsigned op / descriptor / explained unsupported kinds), unfinished plans in the page state (discard releases an
// unsigned plan's reservation, an attempted plan never is), and the rules that keep the wallet naming honest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { newSession, serializeSession } from '@bunker/recovery-core';
import type { SessionState } from '@bunker/recovery-core';
import { addPlan, updatePlan } from '@bunker/recovery-core';
import { createSessionRef } from '@bunker/recovery-core/plan';
import { classifyFile, SUPPORTED_FILES_TEXT } from '../src/resume-route.ts';
import { continueUnfinished, discardUnfinishedPlan, heldOf, P, sessionRef, unfinished } from '../src/plan-state.ts';
import { state } from '../src/state.ts';
import type { VerifiedAccount } from '../src/state.ts';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;
const FIX = join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'recovery-core', 'test', 'fixtures');
const fx = (n: string) => readFileSync(join(FIX, n), 'utf8');
const GEN = `0x${'0a'.repeat(32)}` as `0x${string}`, EP = '0x433709009B8330FDa32311DF1C2AFA402eD8D009' as const, ACC = A(0xacc);

const sess = (): SessionState => newSession(ACC, 1337, { genesisHash: GEN, entryPoint: EP });
const planOf = (id: string, rep: number) => ({ planId: id, authenticator: A(1), replacement: A(rep), additions: [], retirements: [A(3)], userOpHash: `0x${'ab'.repeat(32)}` as `0x${string}` });

test('classify: a session file is recognised with its unfinished plans; a bound/unbound flag is kept', () => {
  const s = addPlan(sess(), planOf('p-1', 10)); const c = classifyFile(serializeSession(s));
  assert.equal(c.kind, 'session'); if (c.kind !== 'session') return; assert.equal(c.unfinished.length, 1); assert.equal(c.unfinished[0]!.state, 'prepared'); assert.equal(c.bound, true); assert.equal(c.record.account.toLowerCase(), ACC);
  const un = classifyFile(serializeSession(newSession(ACC, 1337))); assert.equal(un.kind, 'session'); if (un.kind === 'session') assert.equal(un.bound, false);
});
test('classify: signed operation, unsigned operation, descriptor', () => {
  const signed = classifyFile(fx('operation-signed-ts.json')); assert.equal(signed.kind, 'operation'); if (signed.kind === 'operation') assert.equal(signed.signed, true);
  const j = JSON.parse(fx('operation-signed-ts.json')); j.operation.signature = '0x'; const un = classifyFile(JSON.stringify(j));
  assert.equal(un.kind, 'operation'); if (un.kind === 'operation') assert.equal(un.signed, false);
  const d = classifyFile(fx('descriptor-counterfactual.json')); assert.equal(d.kind, 'descriptor');
});
test('classify: everything else is EXPLAINED, never just refused', () => {
  const cases: [string, RegExp, RegExp][] = [
    ['', /empty/, /Supported/], ['not json at all', /not JSON/, /Supported/], ['{"a":1}', /not a recovery file/, /Supported/], ['[1,2]', /not a recovery file/, /Supported/],
    [fx('keystore-scrypt-r8p1.json'), /encrypted key backup|not a recovery file|not a file this page knows/, /access stage|Supported/],
    [JSON.stringify({ format: 'bunker-recovery-submission/1' }), /outer-transaction/, /submit stage/], [JSON.stringify({ format: 'bunker-implementation-trust/1' }), /trust list/, /Advanced/],
    [JSON.stringify({ format: 'bunker-recovery-discovery-report/1' }), /discovery report/, /never imported/], [JSON.stringify({ format: 'something/9' }), /something\/9/, /Supported/],
    [JSON.stringify({ format: 'bunker-recovery-session/1', account: 'x' }), /session file, but it is not valid/, /Export the file again/], [JSON.stringify({ format: 'bunker-recovery-operation/1' }), /operation file, but it is not valid/, /Nothing from it was used/],
  ];
  for (const [text, title, expl] of cases) { const c = classifyFile(text); assert.equal(c.kind, 'unsupported', text.slice(0, 40)); if (c.kind === 'unsupported') { assert.match(c.title, title, text.slice(0, 40)); assert.match(c.explanation, expl, text.slice(0, 40)); assert.ok(c.explanation.length > 40); } }
  const big = classifyFile(`{"format":"x","pad":"${'a'.repeat(300_000)}"}`); assert.equal(big.kind, 'unsupported'); assert.match(SUPPORTED_FILES_TEXT, /SESSION[\s\S]*SIGNED or UNSIGNED[\s\S]*DESCRIPTOR/);
});

// ---- the page state: restored reservation -> visible plan -> discard / continue -------------------------------------------------------------
const setup = (s: SessionState): void => {
  state.verified = { account: ACC, chainId: 1337n, chainIdSource: 'user', entryPoint: EP, observedGenesis: GEN, pin: { number: 1n, hash: GEN, requested: 'latest' }, reader: {} as never } as unknown as VerifiedAccount;
  P.ref = null; P.refKey = ''; P.archive = []; P.plans = []; P.current = null; state.imported = [{ source: 'session.json', time: '2026-12-13T00:00:00Z', artifact: s }]; state.access = []; state.observed = [];
};
test('restored session: the reservation is listed (no plan object in the page), discard releases a never-attempted plan, a second plan can then use the replacement', () => {
  setup(addPlan(sess(), planOf('p-1', 10)));
  const u = unfinished(); assert.equal(u.length, 1); assert.equal(heldOf('p-1'), undefined, 'the page holds no plan object, only the record'); assert.equal(u[0]!.replacement, A(10));
  assert.equal(discardUnfinishedPlan('p-1'), 'released'); assert.equal(unfinished().length, 0);
  assert.doesNotThrow(() => addPlan(sessionRef()!.state, planOf('q-1', 10)));
});
test('restored session: an attempted or signed plan is NOT released by discard; reservation and exposure stay', () => {
  for (const patch of [{ status: 'intent-recorded' as const }, { status: 'signed' as const, outcome: 'signed' as const }]) {
    setup(updatePlan(addPlan(sess(), planOf('p-1', 10)), 'p-1', patch));
    assert.equal(discardUnfinishedPlan('p-1'), 'kept-after-attempt'); assert.equal(unfinished().length, 1); assert.throws(() => addPlan(sessionRef()!.state, planOf('q-1', 10)), /reserved/);
    assert.equal(continueUnfinished('p-1').kind, 'refused', 'continue puts nothing back for an attempted plan');
  }
});
test('continue with a restored prepared plan puts its inputs back into the draft and releases the old reservation (the rebuilt plan reserves it again)', () => {
  setup(addPlan(sess(), { ...planOf('p-1', 10), additions: [A(11)] })); state.access = [{ id: 'k1', kind: 'private-key', label: 'Private key', entries: [{ address: A(1), path: '' }], warnings: [] }];
  const r = continueUnfinished('p-1'); assert.equal(r.kind, 'draft'); assert.ok(r.filled.includes('the new key') && r.filled.includes('the signing key'), r.filled.join());
  assert.equal(P.draft.replacement.choice?.address, A(10)); assert.equal(P.draft.replacement.choice?.statedIndependentAccess, false, 'the statement of independent access is NOT carried over'); assert.deepEqual(P.draft.additions.map((x) => x.choice?.address), [A(11)]);
  assert.deepEqual([...P.draft.retirements], [A(3)]); assert.equal(P.draft.authenticator?.address, A(1)); assert.ok(r.missing.some((m) => /independent access/.test(m))); assert.equal(unfinished().length, 0, 'released');
  state.access = []; P.draft.authenticator = null;
});
test('foreign session (another chain binding): no reservation, no unfinished plan on this account', () => {
  setup(addPlan(newSession(ACC, 1337, { genesisHash: `0x${'22'.repeat(32)}` as `0x${string}`, entryPoint: EP }), planOf('p-1', 10)));
  assert.equal(unfinished().length, 0); void createSessionRef;
});

// ---- honesty rules of the wallet layer (source level) ---------------------------------------------------------------------------------
test('no wallet is ever named or selected from isMetaMask; window.ethereum is only a fallback for provider objects no EIP-6963 announcement carries', () => {
  const src = (f: string) => readFileSync(join(import.meta.dirname, '..', '..', 'src', f), 'utf8');
  for (const f of ['dev-provider.ts', 'ui/wallet-connect.ts', 'ui/wallet-submit.ts', 'ui/step3.ts', 'submission.ts']) assert.doesNotMatch(src(f).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''), /isMetaMask|isRabby|isAmbire/, f);
  const dp = src('dev-provider.ts'); assert.match(dp, /found\.some\(\(f\) => f\.provider === l\)/, 'a legacy provider is added only when no announcement carries the same object');
});
