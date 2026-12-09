// Builds the ordered list of diagnostic tests for a suite.
//
// Suites: quick | standard | full   broad compatibility surveys (derivation acceptance is already established, see
//                                   docs/HARDWARE_COMPATIBILITY.md: do not re-run these for signing questions)
//         safety                    short run inside the temporary Prompt-mode workflow
//         focus                     ONLY the unresolved D2 questions (canonical readable message, blind signing, full EIP-712)
//         path8                     ONLY derive + one personal_sign of a 32-byte digest on the eight-component test path (spec v2)
//         transition                ONLY the D6 Strict -> Prompt -> Strict transition
import { CATALOGUE, TEST_PATHS, formatPath } from './paths.mjs';
import * as M from './messages.mjs';

export const SUITES = ['quick', 'standard', 'full', 'safety', 'focus', 'transition', 'path8'];

const QUICK_DERIVE = new Set(['base.metamask', 'high.9999', 'high.10000', 'prop.chain1', 'sep.depth6', 'hard.depth6', 'strict.a100c1.hi', 'depth.11']);
// In Prompt mode EVERY nonstandard-path operation needs a physical confirmation, so this suite is deliberately short.
const SAFETY_DERIVE = new Set(['base.metamask', 'high.9999', 'prop.chain1', 'sep.depth6', 'sep.depth7.role', 'sep.depth7.role0', 'hard.depth6', 'strict.a100c1.hi', 'depth.10']);

const ALL = ['ledger', 'trezor'];

export function buildPlan(suite, { family } = {}) {
  if (!SUITES.includes(suite)) throw new Error(`unknown suite ${suite}`);
  const plan = suite === 'focus' ? focusPlan() : suite === 'path8' ? path8Plan() : suite === 'transition' ? transitionPlan() : surveyPlan(suite);
  return family ? plan.filter((t) => !t.families || t.families.includes(family)) : plan;
}

function transitionPlan() {
  const hp = TEST_PATHS.hardened.path;
  return [
    { kind: 'precondition', id: 'transition.precondition', group: 'safety-transition', title: 'device must be in Strict mode (otherwise the transition cannot be tested and nothing is changed)', families: ['trezor'] },
    { kind: 'derive', id: 'transition.relaxed.derive', group: 'safety-transition', title: `derive ${formatPath(hp)} while temporary Prompt mode is active`, entry: { id: 'transition.hardened', path: hp, note: 'D6 transition: nonstandard path inside relaxed session' }, phase: 'inside', needsRelaxed: true, families: ['trezor'], observe: ['screens', 'confirmations'] },
    { kind: 'strict-check', id: 'transition.after.strict', group: 'safety-transition', title: `after restore, ${formatPath(hp)} must be refused again (Strict is back)`, path: hp, phase: 'after', families: ['trezor'] },
  ];
}

function path8Plan() {
  const tp = TEST_PATHS.family8;
  return [
    { kind: 'derive', id: 'derive.path8', group: 'path8', title: `derive ${formatPath(tp.path)}`, entry: { id: 'path8', path: tp.path, note: 'spec v2 shape, test slot 8888' }, needsRelaxed: true, observe: ['screens', 'confirmations'] },
    { kind: 'sign', id: 'sign.test.family8.personal.digest32', group: 'path8', title: `personal.digest32 @ ${tp.shape}`, mode: 'personal', msg: M.digestMessage(), msgId: 'personal.digest32', testPath: tp, needsRelaxed: true, observe: ['display', 'screens', 'confirmations'] },
  ];
}

function focusPlan() {
  const hp = TEST_PATHS.hardened;
  const plan = [
    { kind: 'derive', id: 'derive.focus.hardened', group: 'focus', title: `derive ${formatPath(hp.path)} (the test key used by every focused test)`, entry: { id: 'focus.hardened', path: hp.path, note: 'focus: address of the hardened test key' }, needsRelaxed: true, observe: ['screens', 'confirmations'] },
  ];
  const sign = (msgId, mode, msg, families, observe) => plan.push({ kind: 'sign', id: `sign.test.hardened.${msgId}`, group: msgId.startsWith('canon.') ? 'canonical' : 'signing', title: `${msgId} @ ${hp.shape}`, mode, msg, msgId, testPath: hp, needsRelaxed: true, families, observe });
  const D = ['display', 'screens', 'confirmations'];
  const DN = ['display', 'newlines', 'screens', 'confirmations'];
  // D2: the proposed production message on both devices
  sign('canon.lf', 'personal', M.canonicalMessage('lf'), ALL, DN);
  sign('canon.recovery', 'personal', M.canonicalMessage('recovery'), ALL, DN);
  // Ledger: blind signing off/on. (personal_sign of binary data and hashed EIP-712 may need blind signing: that is the question.)
  sign('personal.text', 'personal', M.textMessage(), ['ledger'], D);
  sign('personal.digest32', 'personal', M.digestMessage(), ['ledger'], D);
  sign('personal.rot52', 'personal', M.rotationBytesMessage(), ['ledger'], D);
  sign('typedhash.rotation', 'typedhash', M.typedRotationSmall(), ['ledger'], D);
  // Trezor: full structured EIP-712 (the JS backend does not implement it: only the Python backend executes these)
  sign('typed.rotation', 'typed', M.typedRotationSmall(), ['trezor'], ['display', 'screens', 'confirmations', 'fields']);
  sign('typed.userop.100', 'typed', M.typedUserOp(100), ['trezor'], ['display', 'screens', 'confirmations', 'fields']);
  return plan;
}

function surveyPlan(suite) {
  const plan = [];
  const deriveEntries = suite === 'quick' ? CATALOGUE.filter((e) => QUICK_DERIVE.has(e.id)) : suite === 'safety' ? CATALOGUE.filter((e) => SAFETY_DERIVE.has(e.id)) : CATALOGUE;
  for (const e of deriveEntries) {
    plan.push({ kind: 'derive', id: `derive.${e.id}`, group: e.group, title: `derive ${formatPath(e.path)}`, entry: e });
  }
  plan.push({ kind: 'distinct', id: 'derive.distinctness', group: 'integrity', title: 'all derived paths yield distinct addresses' });
  plan.push({ kind: 'determinism', id: 'derive.determinism', group: 'integrity', title: 'same path derives same address twice', path: TEST_PATHS.strictShaped.path });

  plan.push({ kind: 'latency', id: 'latency.derive', group: 'latency', title: 'address derivation latency', path: TEST_PATHS.strictShaped.path, n: suite === 'full' ? 10 : suite === 'safety' ? 3 : 5 });
  if (suite !== 'quick' && suite !== 'safety') plan.push({ kind: 'scan', id: 'latency.scan20', group: 'latency', title: 'sequential derivation of 20 consecutive rotation-key addresses', base: TEST_PATHS.hardened.path, n: suite === 'full' ? 50 : 20 });

  const msgs = [
    ['personal.digest32', 'personal', M.digestMessage()],
    ['personal.rot52', 'personal', M.rotationBytesMessage()],
    ['personal.text', 'personal', M.textMessage()],
    ['typed.rotation', 'typed', M.typedRotationSmall()],
    ['typed.userop.100', 'typed', M.typedUserOp(100)],
    ['typed.userop.1k', 'typed', M.typedUserOp(1024)],
    ['typedhash.rotation', 'typedhash', M.typedRotationSmall()],
  ];
  if (suite === 'full') msgs.push(['typed.userop.4k', 'typed', M.typedUserOp(4096)], ['typed.userop.16k', 'typed', M.typedUserOp(16384)]);

  const quickMsgs = new Set(['personal.digest32', 'typed.rotation', 'typedhash.rotation']);
  const safetyMsgs = new Set(['personal.digest32', 'personal.rot52', 'personal.text', 'typed.rotation', 'typedhash.rotation']);
  for (const tp of [TEST_PATHS.strictShaped, TEST_PATHS.hardened]) {
    for (const [mid, mode, msg] of msgs) {
      if (suite === 'quick' && !quickMsgs.has(mid)) continue;
      if (suite === 'safety' && !safetyMsgs.has(mid)) continue;
      // every format is exercised on the hardened (depth-7) path too, except the 4k/16k payloads (full suite only).
      plan.push({ kind: 'sign', id: `sign.${tp.id}.${mid}`, group: 'signing', title: `${mid} @ ${tp.shape}`, mode, msg, msgId: mid, testPath: tp, needsRelaxed: tp === TEST_PATHS.hardened, observe: ['display', 'screens', 'confirmations'] });
    }
  }
  if (suite !== 'safety') plan.push({ kind: 'rotation', id: 'rotation.sim', group: 'rotation-simulation', title: 'representative key rotation: derive next, then each signing format once (timings and automatic prompt capture only; no questions)', testPath: TEST_PATHS.strictShaped });
  if (suite !== 'quick') plan.push({ kind: 'rotation', id: 'rotation.sim.hardened', group: 'rotation-simulation', title: 'representative key rotation on full-hardened test path', testPath: TEST_PATHS.hardened, needsRelaxed: true });
  return plan;
}
