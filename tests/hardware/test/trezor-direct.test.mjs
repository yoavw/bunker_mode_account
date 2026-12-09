// End to end: diagnostics runner -> trezor-direct adapter -> REAL @bunker/signer-trezor ->
// REAL @trezor/transport-common + @trezor/protobuf framing -> FAKE device (a model of firmware source).
// Proves wiring and logic only. Says nothing about physical Trezor behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UsbTransport } from '@bunker/signer-trezor';
import { createFakeTrezor } from '@bunker/signer-trezor/testing';
import { makeTrezorDirectAdapter } from '../src/adapters/trezor-direct.mjs';
import { runSuite } from '../src/runner.mjs';
import { analyse, humanSummary } from '../src/report.mjs';

const get = (r, id) => r.tests.find((t) => t.id === id);
function adapterFor(fakeOpts, extra = {}) {
  const fake = createFakeTrezor(fakeOpts);
  const adapter = makeTrezorDirectAdapter({ createTransport: async () => new UsbTransport({ usbInterface: fake.usbInterface, kind: 'node' }), transportName: 'fake', environment: 'test', ...extra });
  adapter.isMock = true; // stamp the report as non-physical
  return { adapter, fake };
}

test('Strict device, no workflow: nonstandard paths are rejected as path_forbidden, settings never touched, in-schema signing works', async () => {
  const { adapter, fake } = adapterFor({});
  const r = await runSuite({ adapter, suite: 'quick' });
  assert.equal(get(r, 'device.info').details.safetyChecks, 'Strict');
  assert.equal(get(r, 'derive.base.metamask').status, 'pass');
  assert.equal(get(r, 'derive.high.9999').error.category, 'path_forbidden');
  assert.equal(get(r, 'derive.sep.depth6').error.category, 'path_forbidden');
  assert.equal(get(r, 'sign.test.strict.personal.digest32').status, 'pass');
  assert.equal(get(r, 'sign.test.strict.typedhash.rotation').status, 'pass');
  // Strict is known up front: the human is never asked to confirm an operation that cannot work
  assert.equal(get(r, 'sign.test.hardened.personal.digest32').status, 'not_executable');
  assert.match(get(r, 'sign.test.hardened.personal.digest32').reason, /strict_mode/);
  assert.deepEqual(fake.log.applySettings, []);
});

test('safety workflow with consent: hardened paths work with device warnings, Strict is restored, outcome reported', async () => {
  const { adapter, fake } = adapterFor({}, { safetyWorkflow: true, requestConsent: async () => true });
  const r = await runSuite({ adapter, suite: 'safety' });
  assert.equal(get(r, 'derive.sep.depth7.role0').status, 'pass');
  assert.deepEqual(get(r, 'derive.sep.depth7.role0').devicePrompts, ['UnknownDerivationPath']);
  assert.equal(get(r, 'sign.test.hardened.personal.digest32').status, 'pass');
  assert.equal(get(r, 'sign.test.hardened.typedhash.rotation').status, 'pass');
  assert.equal(get(r, 'safety.workflow').status, 'pass');
  assert.deepEqual({ ...r.safetyWorkflow, buttonRequests: undefined }, { initialLevel: 'Strict', changed: true, restored: true, finalLevel: 'Strict', buttonRequests: undefined });
  assert.ok(r.safetyWorkflow.buttonRequests, 'protocol button requests per phase are captured automatically');
  assert.deepEqual(fake.log.applySettings, ['PromptTemporarily', 'Strict']);
  assert.equal(fake.device.effective(), 'Strict');
});

test('safety workflow without consent: nothing changes, all tests reported not_executable', async () => {
  const { adapter, fake } = adapterFor({}, { safetyWorkflow: true, requestConsent: async () => false });
  const r = await runSuite({ adapter, suite: 'safety' });
  assert.equal(get(r, 'safety.workflow').status, 'fail');
  assert.equal(get(r, 'safety.workflow').error.trezorKind, 'safety_declined');
  assert.ok(r.tests.filter((t) => t.id !== 'device.info' && t.id !== 'host.preflight' && t.id !== 'safety.workflow').every((t) => t.status === 'not_executable'));
  assert.deepEqual(fake.log.applySettings, []);
});

test('safety workflow on a PromptAlways device: untouched', async () => {
  const { adapter, fake } = adapterFor({ initialSafety: 'PromptAlways' }, { safetyWorkflow: true, requestConsent: async () => { throw new Error('must not ask'); } });
  const r = await runSuite({ adapter, suite: 'safety' });
  assert.equal(r.safetyWorkflow.changed, false);
  assert.deepEqual(fake.log.applySettings, []);
  assert.equal(fake.device.safetyStored, 'PromptAlways');
  assert.equal(get(r, 'sign.test.hardened.personal.digest32').status, 'pass');
});

test('restore refused on device: reported as FAIL with restored=false', async () => {
  const { adapter } = adapterFor({ rejectApplySettings: ['Strict'] }, { safetyWorkflow: true, requestConsent: async () => true });
  const r = await runSuite({ adapter, suite: 'safety' });
  assert.equal(get(r, 'safety.workflow').status, 'fail');
  assert.equal(r.safetyWorkflow.restored, false);
});

test('report is clean of addresses/signatures even for the direct adapter', async () => {
  const { adapter } = adapterFor({}, { safetyWorkflow: true, requestConsent: async () => true });
  const r = await runSuite({ adapter, suite: 'safety' });
  const text = JSON.stringify(r) + humanSummary({ ...r, analysis: analyse(r) });
  assert.doesNotMatch(text, /0x[0-9a-fA-F]{40}/);
  assert.doesNotMatch(text, /[0-9a-fA-F]{64}/);
});
