// Behaviour of the diagnostics workflow itself (mock + fake devices): preflight-before-device, outcome classes,
// selection, resume, announce/observe ordering, Strict short-circuit, D6 transition.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UsbTransport } from '@bunker/signer-trezor';
import { createFakeTrezor } from '@bunker/signer-trezor/testing';
import { makeMockAdapter } from '../src/adapters/mock.mjs';
import { makeTrezorDirectAdapter } from '../src/adapters/trezor-direct.mjs';
import { runSuite } from '../src/runner.mjs';
import { analyse } from '../src/report.mjs';
import { announce } from '../src/interact.mjs';
import { buildPlan } from '../src/plan.mjs';
import { canonicalMessage } from '../src/messages.mjs';

const get = (r, id) => r.tests.find((t) => t.id === id);
const spyAdapter = (family = 'ledger', opts = {}) => {
  const a = makeMockAdapter({ family, policy: opts.policy ?? 'default', ...opts });
  const calls = [];
  for (const k of ['open', 'getAddress', 'signPersonal', 'signTyped', 'signTypedHashed']) { const f = a[k]; a[k] = async (...x) => { calls.push(k); return f.apply(a, x); }; }
  return { a, calls };
};
const trezorFake = (fakeOpts = {}, extra = {}) => {
  const fake = createFakeTrezor(fakeOpts);
  const adapter = makeTrezorDirectAdapter({ createTransport: async () => new UsbTransport({ usbInterface: fake.usbInterface, kind: 'node' }), transportName: 'fake', environment: 'test', ...extra });
  adapter.isMock = true;
  return { adapter, fake };
};

test('host prerequisite failure: no device contact, every test not_executable, outcome is host_dependency_problem (never a device failure)', async () => {
  const { a, calls } = spyAdapter();
  a.hostCheck = async () => { throw new Error("No module named 'eth_keys'"); };
  const r = await runSuite({ adapter: a, suite: 'focus' });
  assert.deepEqual(calls, []);
  assert.equal(r.hostPreflight, 'failed');
  assert.equal(get(r, 'host.preflight').outcome, 'host_dependency_problem');
  assert.ok(r.tests.filter((t) => t.id !== 'host.preflight').every((t) => t.status === 'not_executable'));
});

test('five outcome classes are kept apart: verified / produced-but-unverifiable (host) / verification mismatch / refused / unsupported', async () => {
  const run = (verifier, a) => runSuite({ adapter: a, suite: 'focus', verifier, only: ['sign.test.hardened.personal.text'] });
  let r = await run(undefined, makeMockAdapter({ family: 'ledger' }));
  assert.equal(get(r, 'sign.test.hardened.personal.text').outcome, 'signed_and_verified');
  r = await run(async () => { throw new Error("No module named 'eth_keys'"); }, makeMockAdapter({ family: 'ledger' }));
  const hostErr = get(r, 'sign.test.hardened.personal.text');
  assert.equal(hostErr.status, 'host_error'); assert.equal(hostErr.signature.produced, true); assert.equal(hostErr.outcome, 'host_dependency_problem'); assert.equal(hostErr.signatureVerifiedAgainstDerivedAddress, null);
  r = await run(async () => false, makeMockAdapter({ family: 'ledger' }));
  assert.equal(get(r, 'sign.test.hardened.personal.text').outcome, 'signed_but_local_verification_failed');
  const rej = makeMockAdapter({ family: 'ledger' }); rej.signPersonal = async () => { throw Object.assign(new Error('rejected'), { statusCode: 0x6985 }); };
  r = await run(undefined, rej);
  assert.equal(get(r, 'sign.test.hardened.personal.text').outcome, 'device_refused');
  const uns = makeMockAdapter({ family: 'ledger' }); uns.signPersonal = async () => { throw Object.assign(new Error('x'), { statusCode: 0x6d00 }); };
  r = await run(undefined, uns);
  assert.equal(get(r, 'sign.test.hardened.personal.text').outcome, 'device_unsupported');
  const dead = makeMockAdapter({ family: 'ledger' }); dead.signPersonal = async () => { throw new Error('disconnected'); }; dead.probe = async () => { throw new Error('disconnected'); };
  r = await run(undefined, dead);
  assert.equal(get(r, 'sign.test.hardened.personal.text').outcome, 'device_communication_failure');
});

test('selection by id, group and prefix; unmatched selectors are reported; a needed derivation is an explicit recorded step', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'ledger' }), suite: 'focus', only: ['canonical'], skip: ['sign.test.hardened.canon.recovery', 'sign.test.hardened.canon.lf'] });
  const ids = r.tests.map((t) => t.id);
  assert.ok(!ids.includes('sign.test.hardened.canon.lf') && !ids.includes('sign.test.hardened.canon.recovery') && !ids.includes('sign.test.hardened.personal.text'));
  const r1 = await runSuite({ adapter: makeMockAdapter({ family: 'ledger' }), suite: 'focus', only: ['canonical'] });
  assert.ok(r1.tests.some((t) => t.id === 'sign.test.hardened.canon.lf') && r1.tests.some((t) => t.id === 'sign.test.hardened.canon.recovery'));
  const r2 = await runSuite({ adapter: makeMockAdapter({ family: 'ledger' }), suite: 'focus', only: ['sign.test.hardened.canon.*', 'nope.*'] });
  assert.deepEqual(r2.selection.unmatchedSelectors, ['nope.*']);
  assert.ok(r2.tests.some((t) => t.id === 'derive.implicit.test.hardened'), 'no hidden device interaction');
});

test('resume carries over established results under the same conditions and re-runs the rest', async () => {
  const first = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', blindSigning: false }), suite: 'focus' });
  const { a, calls } = spyAdapter('ledger', { blindSigning: false });
  const again = await runSuite({ adapter: a, suite: 'focus', resume: first });
  assert.equal(again.resumedFrom.sameDevice, true);
  assert.ok(again.resumedFrom.carried >= 5);
  assert.ok(!calls.includes('signPersonal'), 'nothing established was repeated');
  assert.ok(get(again, 'sign.test.hardened.canon.lf').carriedOver);
  // blind signing now ON: results that depend on it must be re-run
  const { a: b, calls: c2 } = spyAdapter('ledger', { blindSigning: true });
  const other = await runSuite({ adapter: b, suite: 'focus', resume: first });
  assert.ok(c2.includes('signPersonal'));
  assert.equal(get(other, 'sign.test.hardened.canon.lf').carriedOver, undefined);
  // failed / skipped / not_executable are never carried over; --force repeats everything
  const forced = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', blindSigning: false }), suite: 'focus', resume: first, force: true });
  assert.equal(forced.resumedFrom.carried, 0);
  // different device: nothing carried over, and it says so
  const mm = makeMockAdapter({ family: 'ledger', blindSigning: false }); const info = mm.info; mm.info = async () => ({ ...(await info()), model: 'other' });
  const diff = await runSuite({ adapter: mm, suite: 'focus', resume: first });
  assert.equal(diff.resumedFrom.carried, 0); assert.match(diff.notes.join(' '), /different device/);
});

test('announce BEFORE and observe IMMEDIATELY AFTER each operation, never batched; skipping and aborting are recorded, not failed', async () => {
  const events = [];
  const { a } = spyAdapter();
  for (const k of ['signPersonal']) { const f = a[k]; a[k] = async (...x) => { events.push('device:sign'); return f.apply(a, x); }; }
  const interact = {
    async before({ test }) { events.push(`before:${test.id}`); return test.id.endsWith('canon.recovery') ? 'skip' : 'go'; },
    async after({ test, automatic }) { events.push(`after:${test.id}`); assert.equal(automatic.source, 'not_exposed'); return { display: 'unknown', screens: 'unknown' }; },
  };
  const r = await runSuite({ adapter: a, suite: 'focus', interact, only: ['sign.test.hardened.canon.*'] });
  const signs = events.filter((e) => e.startsWith('before:sign') || e.startsWith('device:') || e.startsWith('after:sign'));
  assert.deepEqual(signs.slice(0, 3), ['before:sign.test.hardened.canon.lf', 'device:sign', 'after:sign.test.hardened.canon.lf']);
  assert.equal(get(r, 'sign.test.hardened.canon.recovery').status, 'skipped');
  assert.equal(get(r, 'sign.test.hardened.canon.recovery').outcome, 'skipped_by_user');
  assert.equal(get(r, 'sign.test.hardened.canon.lf').observed.screens, 'unknown');
  assert.equal(get(r, 'sign.test.hardened.canon.lf').status, 'pass'); // 'unknown' is not a failure
  const ab = await runSuite({ adapter: makeMockAdapter({ family: 'ledger' }), suite: 'focus', only: ['sign.test.hardened.canon.*'], interact: { before: async () => 'abort', after: async () => ({}) } });
  assert.ok(ab.tests.filter((t) => t.id.startsWith('sign.')).every((t) => t.status === 'skipped' || t.status === 'not_executable'));
});

test('announcement tells the human what is about to happen and what to count BEFORE the operation', () => {
  const t = buildPlan('focus', { family: 'trezor' }).find((x) => x.id === 'sign.test.hardened.canon.lf');
  const text = announce(t, { family: 'trezor', safety: 'PromptTemporarily', index: 2, total: 6 });
  for (const needle of ['ABOUT TO', 'personal_sign', 'Bunker Mode v1: approve UserOperation', 'unknown derivation path', 'SCREENS', 'CONFIRMATIONS', 'line breaks', 'Count screens and confirmations NOW']) assert.match(text, new RegExp(needle, 'i'), needle);
  assert.match(announce(t, { family: 'ledger', blindSigning: false }), /Blind signing is currently OFF/);
});

test('only an actual path warning counts as a path warning (passphrase entry etc. do not)', () => {
  const mk = (prompts) => ({ tests: [{ id: 'derive.x', path: "m/44'/60'/0'/0/0", status: 'pass', devicePrompts: prompts }] });
  assert.equal(analyse(mk(['PassphraseEntry'])).pathAcceptance[0].result, 'accepted_silently');
  assert.equal(analyse(mk(['PassphraseEntry', 'UnknownDerivationPath'])).pathAcceptance[0].result, 'accepted_with_device_warning');
});

test('a stale user-supplied model from another device family is flagged; the detected device is authoritative', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'trezor', policy: 'prompt' }), suite: 'focus', userSupplied: { model: 'Nano S' }, only: ['derive.focus.hardened'] });
  assert.match(r.userSuppliedWarnings[0], /does not look like a trezor/);
});

test('Trezor JS backend: full EIP-712 is known-unsupported up front, the human is never asked to confirm it', async () => {
  const { adapter } = trezorFake({ initialSafety: 'PromptAlways' });
  const asked = [];
  const r = await runSuite({ adapter, suite: 'focus', interact: { before: async ({ test }) => { asked.push(test.id); return 'go'; }, after: async () => ({}) } });
  assert.equal(get(r, 'sign.test.hardened.typed.rotation').status, 'not_executable');
  assert.match(get(r, 'sign.test.hardened.typed.rotation').reason, /Python backend/);
  assert.ok(!asked.some((id) => id.includes('typed')));
  assert.equal(get(r, 'sign.test.hardened.canon.lf').status, 'pass');
  assert.deepEqual(get(r, 'sign.test.hardened.canon.lf').automatic.source, 'protocol');
});

test('focus on a Strict Trezor without the workflow: nothing pointless is attempted', async () => {
  const { adapter, fake } = trezorFake({});
  const asked = [];
  const r = await runSuite({ adapter, suite: 'focus', interact: { before: async ({ test }) => { asked.push(test.id); return 'go'; }, after: async () => ({}) } });
  assert.deepEqual(asked, []);
  assert.ok(r.tests.filter((t) => t.id.startsWith('sign.') || t.id.startsWith('derive.focus')).every((t) => t.status === 'not_executable' && /strict_mode/.test(t.reason)));
  assert.deepEqual(fake.log.applySettings, []);
});

test('D6 transition from Strict: Prompt applied with consent, used once, Strict restored, hardened path refused again', async () => {
  const events = [];
  const { adapter, fake } = trezorFake({}, { safetyWorkflow: true, requestConsent: async () => { events.push('consent'); return true; } });
  const r = await runSuite({ adapter, suite: 'transition', interact: { before: async ({ test }) => { events.push('before:' + test.id); return 'go'; }, after: async ({ test }) => { events.push('after:' + test.id); return { screens: 'unknown' }; } } });
  assert.equal(get(r, 'transition.precondition').status, 'pass');
  assert.equal(get(r, 'transition.relaxed.derive').status, 'pass');
  assert.deepEqual(get(r, 'transition.relaxed.derive').devicePrompts, ['UnknownDerivationPath']);
  assert.equal(get(r, 'transition.after.strict').status, 'pass');
  assert.equal(r.safetyWorkflow.restored, true);
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily', 'Strict']);
  assert.equal(fake.device.effective(), 'Strict');
  assert.ok(events.indexOf('consent') < events.indexOf('before:transition.relaxed.derive'));
});

test('D6 transition precondition: a device NOT in Strict cannot test the transition; nothing is changed or restored', async () => {
  for (const level of ['PromptTemporarily', 'PromptAlways']) {
    const { adapter, fake } = trezorFake({ initialSafety: level }, { safetyWorkflow: true, requestConsent: async () => { throw new Error('must not ask'); } });
    const r = await runSuite({ adapter, suite: 'transition' });
    const pre = get(r, 'transition.precondition');
    assert.equal(pre.status, 'not_executable');
    assert.match(pre.reason, new RegExp(`${level}.*cannot be tested.*preserved`, 's'));
    assert.ok(get(r, 'transition.relaxed.derive').status === 'not_executable' && get(r, 'transition.after.strict').status === 'not_executable');
    assert.deepEqual(fake.log.applySettings, []);
    assert.equal(fake.device.safetyStored, level === 'PromptAlways' ? 'PromptAlways' : fake.device.safetyStored);
  }
});

test('D6 transition: if Strict is NOT back after the restore, the final check fails loudly', async () => {
  const { adapter } = trezorFake({}, { safetyWorkflow: true, requestConsent: async () => true });
  // sabotage: after the session ends, make the "restored" device keep accepting the path
  const orig = adapter.getAddress; let n = 0;
  adapter.getAddress = async (p) => { n++; if (n >= 2) return { address: '0x' + '11'.repeat(20), prompts: ['UnknownDerivationPath'] }; return orig(p); };
  const r = await runSuite({ adapter, suite: 'transition' });
  assert.equal(get(r, 'transition.after.strict').status, 'fail');
  assert.equal(get(r, 'transition.after.strict').error.category, 'restore_not_effective');
});

test('canonical readable messages used by the diagnostics', () => {
  const m = canonicalMessage('lf');
  assert.ok(m.text.startsWith('Bunker Mode v1: approve UserOperation\nAccount: 0x'));
  assert.match(canonicalMessage('recovery').text, /RETIRE signers[\s\S]*Retire: 0x[\s\S]*Retire: 0x[\s\S]*UserOp hash/);
});

test('resume from a v1 report: conditions derived from its device block, retroactive observations dropped', async () => {
  const fresh = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', blindSigning: true }), suite: 'focus', only: ['sign.test.hardened.personal.text'] });
  const legacy = JSON.parse(JSON.stringify(fresh));
  legacy.schema = 'bunker-hw-diagnostics/v1';
  for (const t of legacy.tests) { delete t.conditions; if (t.id.startsWith('sign.')) t.observed = { display: 'full-readable' }; }
  const again = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', blindSigning: true }), suite: 'focus', only: ['sign.test.hardened.personal.text'], resume: legacy });
  const t = get(again, 'sign.test.hardened.personal.text');
  assert.equal(t.carriedOver, true); assert.equal(t.observed, undefined); assert.equal(t.legacyObservationsDiscarded, true);
  const off = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', blindSigning: false }), suite: 'focus', only: ['sign.test.hardened.personal.text'], resume: legacy });
  assert.equal(get(off, 'sign.test.hardened.personal.text').carriedOver, undefined); // blind signing differs: re-run
});
