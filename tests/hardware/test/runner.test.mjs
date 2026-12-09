import test from 'node:test';
import assert from 'node:assert/strict';
import { runSuite } from '../src/runner.mjs';
import { makeMockAdapter } from '../src/adapters/mock.mjs';
import { analyse, humanSummary } from '../src/report.mjs';
import { sanitizeText, classifyError } from '../src/errors.mjs';
import { assertSigningPathIsTestOnly, parsePath, TEST_PATHS, CATALOGUE, formatPath } from '../src/paths.mjs';

const get = (r, id) => r.tests.find((t) => t.id === id);

test('mock trezor strict: schema-shaped paths pass, high/hardened rejected, signing verified', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'trezor', policy: 'strict' }), suite: 'standard' });
  assert.match(r.resultType, /^MOCK/);
  assert.equal(get(r, 'derive.base.metamask').status, 'pass');
  assert.equal(get(r, 'derive.high.9999').error.category, 'path_forbidden');
  assert.equal(get(r, 'derive.sep.depth6').status, 'fail');
  assert.equal(get(r, 'derive.strict.idx1M').status, 'pass');
  assert.equal(get(r, 'derive.strict.idx1M1').status, 'fail');
  assert.equal(get(r, 'derive.high.100').status, 'pass');
  assert.equal(get(r, 'derive.high.101').status, 'fail');
  assert.equal(get(r, 'sign.test.strict.typed.rotation').status, 'pass');
  assert.equal(get(r, 'sign.test.strict.typed.rotation').signatureVerifiedAgainstDerivedAddress, true);
  assert.equal(get(r, 'sign.test.hardened.personal.digest32').status, 'not_executable'); // Strict known up front: not attempted
  assert.equal(get(r, 'derive.distinctness').status, 'pass');
});

test('mock trezor with prompts: out-of-schema paths accepted WITH device warning', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'trezor', policy: 'prompt' }), suite: 'quick' });
  const a = analyse(r);
  assert.equal(a.pathAcceptance.find((p) => p.id === 'sep.depth6').result, 'accepted_with_device_warning');
  assert.equal(a.pathAcceptance.find((p) => p.id === 'base.metamask').result, 'accepted_silently');
  assert.equal(get(r, 'sign.test.hardened.typed.rotation').status, 'pass');
});

test('mock ledger: any path under 44/60 up to depth 10 accepted; depth 11 rejected', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'ledger' }), suite: 'standard' });
  for (const id of ['high.9999', 'sep.depth6', 'hard.depth6', 'depth.10', 'range.acct.max']) assert.equal(get(r, `derive.${id}`).status, 'pass', id);
  assert.equal(get(r, 'derive.depth.11').status, 'fail');
  assert.equal(get(r, 'rotation.sim.hardened').status, 'pass');
  assert.equal(get(r, 'rotation.sim').interactions.signCalls, 4);
});

test('blind signing disabled surfaces as a classified failure, other tests continue', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', blindSigning: false }), suite: 'quick' });
  assert.equal(get(r, 'sign.test.strict.typedhash.rotation').error.category, 'path_or_data_rejected');
  assert.equal(get(r, 'sign.test.strict.personal.digest32').status, 'pass');
});

test('fatal device error aborts remaining tests as not_executable', async () => {
  const bad = makeMockAdapter({ family: 'ledger' });
  bad.getAddress = async () => { throw Object.assign(new Error('x'), { statusCode: 0x6e00 }); };
  bad.probe = async () => { throw Object.assign(new Error('running app is "Dashboard"'), { statusCode: 0x6e01 }); };
  const r = await runSuite({ adapter: bad, suite: 'quick' });
  assert.equal(get(r, 'derive.base.metamask').error.deviceStillResponsive, false);
  assert.match(get(r, 'derive.high.9999').reason, /app_not_open/);
  assert.ok(r.tests.filter((t) => t.status === 'not_executable').length > 5);
});

test('open failure still yields a report', async () => {
  const a = makeMockAdapter({ family: 'ledger' }); a.open = async () => { throw new Error('No device found'); };
  const r = await runSuite({ adapter: a, suite: 'quick' });
  assert.equal(get(r, 'device.info').error.category, 'transport_unavailable');
  assert.ok(r.tests.every((t) => t.id === 'device.info' || t.id === 'host.preflight' || t.status === 'not_executable'));
});

test('report leaks no addresses, signatures, or hashes', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'trezor', policy: 'prompt' }), suite: 'full' });
  const text = JSON.stringify(r) + humanSummary({ ...r, analysis: analyse(r) });
  assert.doesNotMatch(text, /0x[0-9a-fA-F]{40}/);
  assert.doesNotMatch(text, /[0-9a-fA-F]{64}/);
  assert.doesNotMatch(text, /xpub[0-9A-Za-z]{20,}|"r":|"s":|test test test/);
});

test('signing refuses any non-test path', () => {
  assert.throws(() => assertSigningPathIsTestOnly(parsePath("m/44'/60'/0'/0/0")), /refusing/);
  assert.throws(() => assertSigningPathIsTestOnly(parsePath("m/44'/60'/9999'/1'/0'/0'")), /refusing/);
  assertSigningPathIsTestOnly(TEST_PATHS.hardened.path);
});

test('test namespaces never collide with the production-candidate catalogue', () => {
  const cat = new Set(CATALOGUE.map((e) => formatPath(e.path)));
  for (const t of Object.values(TEST_PATHS)) assert.ok(!cat.has(formatPath(t.path)), t.id);
});

test('sanitizer and classifier', () => {
  assert.equal(sanitizeText('addr 0x' + 'a'.repeat(40)), 'addr 0x<redacted>');
  assert.equal(classifyError(Object.assign(new Error('x'), { statusCode: 0x6985 })).category, 'user_rejected');
  assert.equal(classifyError(new Error('Forbidden key path')).category, 'path_forbidden');
});

test('humanSummary renders and flags mock results', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'ledger' }), suite: 'quick' });
  const s = humanSummary({ ...r, analysis: analyse(r) });
  assert.match(s, /MOCK RESULT/);
  assert.match(s, /accepted_silently/);
});

test('classifier: transport and missing-device messages', () => {
  assert.equal(classifyError(new Error('No Ledger device found over HID')).category, 'transport_unavailable');
  assert.equal(classifyError(Object.assign(new Error('getFeatures: Transport is missing'), { code: 'Transport_Missing' })).category, 'transport_unavailable');
});

test('REGRESSION: 0x6d00 on EIP-712 (Nano S) is "unsupported", not "app not open"; other signing tests still run', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', fullTypedSupported: false }), suite: 'standard' });
  const typed = get(r, 'sign.test.strict.typed.rotation');
  assert.equal(typed.status, 'unsupported');
  assert.equal(typed.error.category, 'instruction_not_supported');
  assert.equal(typed.error.deviceStillResponsive, true);
  for (const id of ['sign.test.strict.personal.digest32', 'sign.test.strict.personal.text', 'sign.test.strict.typedhash.rotation',
    'sign.test.hardened.personal.digest32', 'sign.test.hardened.personal.text', 'sign.test.hardened.typedhash.rotation']) {
    assert.equal(get(r, id).status, 'pass', id);
  }
  assert.equal(get(r, 'sign.test.hardened.typed.rotation').status, 'unsupported');
  const rot = get(r, 'rotation.sim.hardened');
  assert.equal(rot.steps.typed.status, 'unsupported');
  assert.equal(rot.steps.personal.status, 'pass');
  assert.equal(rot.steps.typedHashed.status, 'pass');
  assert.equal(rot.status, 'pass');
  assert.equal(r.tests.filter((t) => t.status === 'not_executable').length, 0);
});

test('if the device really disappears after a 0x6d00, the run is aborted via the probe', async () => {
  const a = makeMockAdapter({ family: 'ledger', fullTypedSupported: false });
  a.probe = async () => { throw Object.assign(new Error('gone'), { statusCode: 0x6e01 }); };
  const r = await runSuite({ adapter: a, suite: 'standard' });
  assert.match(get(r, 'sign.test.strict.typedhash.rotation').reason, /app_not_open/);
});

test('a real error on the hashed path is not hidden by an earlier unsupported method', async () => {
  const r = await runSuite({ adapter: makeMockAdapter({ family: 'ledger', fullTypedSupported: false, blindSigning: false }), suite: 'standard' });
  assert.equal(get(r, 'sign.test.strict.typedhash.rotation').error.category, 'path_or_data_rejected');
  assert.equal(get(r, 'sign.test.strict.personal.text').status, 'pass');
});
