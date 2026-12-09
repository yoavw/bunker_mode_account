// Transport-independent test runner. Works in Node and in the browser bundle.
//
// Guarantees (see README "How a run behaves"):
//  * host prerequisites (local verification self-test, adapter host check) are checked BEFORE the first device contact;
//  * every test that needs the human is announced first and observed immediately afterwards (interact.before/after);
//  * outcomes are classified so that host problems, communication failures, refusals, unsupported operations,
//    produced-but-unverified signatures and verified signatures are never confused;
//  * a previous report can be resumed: results that are established under the same conditions are not repeated.
import { keccak256, concat, toHex } from 'viem';
import { buildPlan } from './plan.mjs';
import { classifyError, sanitizeText, withTimeout, failureClass, DiagnosticUnsupported, HostDependencyError, SUSPECT_FATAL, UNSUPPORTED } from './errors.mjs';
import { assertSigningPathIsTestOnly, formatPath, TEST_PATHS } from './paths.mjs';
import * as M from './messages.mjs';

export const SCHEMA = 'bunker-hw-diagnostics/v2';
export const TOOL_VERSION = '0.2.0';
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function randomSalt() {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return toHex(b);
}
function stats(ms) {
  const s = [...ms].sort((a, b) => a - b);
  const r = (x) => Math.round(x * 10) / 10;
  return { n: s.length, minMs: r(s[0]), medianMs: r(s[Math.floor(s.length / 2)]), maxMs: r(s[s.length - 1]) };
}

/** `only`/`skip`: list of test ids, group names, or prefix globs ("sign.test.hardened.*"). */
export function matchesSelector(t, sel) {
  return sel.some((s) => (s.endsWith('*') ? t.id.startsWith(s.slice(0, -1)) : t.id === s || t.group === s));
}
export function selectPlan(plan, { only = [], skip = [] } = {}) {
  const bad = [...only, ...skip].filter((s) => !plan.some((t) => matchesSelector(t, [s])));
  return { plan: plan.filter((t) => (!only.length || matchesSelector(t, only)) && !matchesSelector(t, skip)), unmatched: bad };
}

/** Outcome label per result: the five situations the maintainer must be able to tell apart. */
export function outcomeOf(r) {
  switch (r.status) {
    case 'pass': return r.signatureVerifiedAgainstDerivedAddress === true ? 'signed_and_verified' : 'ok';
    case 'verify_failed': return 'signed_but_local_verification_failed';
    case 'host_error': return 'host_dependency_problem';
    case 'unsupported': return 'device_unsupported';
    case 'skipped': return 'skipped_by_user';
    case 'not_executable': return 'not_run';
    case 'fail': return { comm_failure: 'device_communication_failure', device_refused: 'device_refused', unsupported: 'device_unsupported', host_dependency: 'host_dependency_problem', device_error: 'device_error' }[failureClass(r.error?.category)];
    default: return r.status;
  }
}

const sameConditions = (a = {}, b = {}) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export async function runSuite({ adapter, suite = 'standard', interact = null, onProgress = () => {}, salt, userSupplied = {}, timeouts = {}, only = [], skip = [], resume = null, force = false, verifier = M.signerMatches }) {
  const T = { derive: 30_000, sign: 180_000, info: 30_000, ...timeouts };
  salt = salt ?? randomSalt();
  const fp = (addr) => keccak256(concat([salt, addr.toLowerCase()])).slice(2, 10);
  const { plan: selected, unmatched } = selectPlan(buildPlan(suite, { family: adapter.family }), { only, skip });
  const plan = selected;
  const results = [];
  const derived = new Map(); // path string -> address (kept in memory only, never reported)
  const fpById = new Map();
  let fatal = null;
  let relaxedActive = false;
  let conds = {};
  let deviceSafety;
  const notes = [];

  const base = {
    schema: SCHEMA,
    tool: { name: 'bunker-hw-diagnostics', version: TOOL_VERSION },
    createdAt: new Date().toISOString(),
    resultType: adapter.isMock ? 'MOCK (NOT a physical-device result)' : 'physical-device',
    suite, family: adapter.family, transport: adapter.transportName, environment: adapter.environment ?? 'unknown',
    userSupplied,
    selection: { only, skip, ...(unmatched.length ? { unmatchedSelectors: unmatched } : {}) },
  };
  const push = (r) => { r.outcome = r.outcome ?? outcomeOf(r); results.push(r); onProgress(r); return r; };
  const finish = (device, extra = {}) => {
    const counts = results.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {});
    const outcomes = results.reduce((a, r) => ((a[r.outcome] = (a[r.outcome] || 0) + 1), a), {});
    const first = results.find((r) => r.id === 'device.info');
    if (first && first.status !== 'pass' && !adapter.isMock) base.resultType = 'NO DEVICE REACHED: nothing was tested (see device.info error)';
    return { ...base, device, counts, outcomes, ...extra, saltNote: 'addrFingerprint = first 4 bytes of keccak256(salt||address); salt is per-run and not included, so fingerprints cannot be reversed or matched to public addresses.', tests: results.map(sanitizeResult) };
  };

  // ---- 0. host prerequisites: BEFORE any device contact ---------------------------------------
  try {
    const n = await M.verificationSelfTest();
    await adapter.hostCheck?.();
    results.push({ id: 'host.preflight', group: 'host', title: 'host prerequisites and local signature-verification self-test', status: 'pass', outcome: 'ok', details: { verificationChecks: n } });
    onProgress(results.at(-1));
  } catch (e) {
    const c = classifyError(e); c.category = 'host_dependency'; c.class = 'host_dependency';
    push({ id: 'host.preflight', group: 'host', title: 'host prerequisites and local signature-verification self-test', status: 'host_error', error: { ...c, advice: 'Fix the host setup (see README: npm ci --include=dev at the repo root; for Python: pip install -r python/requirements.txt in a venv). No device was contacted.' } });
    for (const t of plan) push({ id: t.id, group: t.group, title: t.title, status: 'not_executable', reason: 'host prerequisites missing: no device was contacted' });
    return finish({}, { hostPreflight: 'failed' });
  }

  // ---- 1. open + device info -------------------------------------------------------------------
  let device = {};
  const openStart = now();
  try {
    await withTimeout(adapter.open(), T.info, 'open');
    device = await withTimeout(adapter.info(), T.info, 'info');
    push({ id: 'device.info', group: 'device', title: 'device detection', status: 'pass', durationMs: Math.round(now() - openStart), details: device });
  } catch (e) {
    const c = classifyError(e);
    push({ id: 'device.info', group: 'device', title: 'device detection', status: 'fail', durationMs: Math.round(now() - openStart), error: c });
    fatal = c;
  }
  // a stale "model" field from a previous run must not be taken for the detected device
  const sm = norm(userSupplied.model);
  const wrongFamily = sm && ((adapter.family === 'trezor' && /nano|ledger|stax|flex/.test(sm)) || (adapter.family === 'ledger' && /trezor|modelt|modelone|safe\d/.test(sm)));
  if (wrongFamily) base.userSuppliedWarnings = [`user-supplied model "${userSupplied.model}" does not look like a ${adapter.family} device; the detected device is authoritative`];

  // ---- resume: which earlier results may be carried over? -------------------------------------
  const prevById = new Map();
  if (resume) {
    const sameFamily = resume.family === adapter.family;
    const dev = (d) => norm(d?.model) + '|' + norm(d?.firmware ?? d?.appVersion);
    const sameDevice = sameFamily && !fatal && norm(resume.device?.model) === norm(device.model) && (resume.family === 'ledger' ? norm(resume.device?.appVersion) === norm(device.appVersion) : norm(resume.device?.firmware) === norm(device.firmware));
    if (!sameDevice) notes.push(`resume: the earlier report is for a different device/firmware (${dev(resume.device)} vs ${dev(device)}) or family: nothing carried over`);
    else {
      // v1 reports have no per-result `conditions`: derive them from the device block. Their observations were collected
      // retroactively over sequences of operations and are not carried over.
      const legacy = resume.schema !== SCHEMA;
      const legacyConds = resume.family === 'ledger' ? { blindSigning: resume.device?.blindSigningEnabled === undefined ? 'unknown' : resume.device.blindSigningEnabled ? 'on' : 'off' } : { safetyChecks: resume.device?.safetyChecks ?? 'unknown' };
      for (const r of resume.tests ?? []) {
        if (!legacy) { prevById.set(r.id, r); continue; }
        const { observed, ...rest } = r;
        prevById.set(r.id, { ...rest, conditions: r.conditions ?? (r.id.startsWith('sign.') || r.id.startsWith('derive.') ? legacyConds : {}), ...(observed ? { legacyObservationsDiscarded: true } : {}) });
      }
      if (legacy) notes.push('resume: the earlier report predates tool v0.2 (no per-test conditions, observations collected retroactively): conditions were taken from its device block and its observations were not carried over');
    }
    base.resumedFrom = { createdAt: resume.createdAt, suite: resume.suite, carried: 0, sameDevice };
  }

  const refreshConditions = async () => {
    try { const d = await adapter.info?.(); deviceSafety = d?.safetyChecks; } catch {}
    conds = adapter.conditions?.() ?? {};
  };

  // Decide whether an error ends the session. An error is only fatal if the device
  // fails a liveness probe afterwards; a method that the app does not implement
  // (e.g. 0x6d00 for full EIP-712 on a Nano S) must not hide the other tests.
  async function judge(e) {
    const c = classifyError(e);
    if (e instanceof DiagnosticUnsupported || !SUSPECT_FATAL.has(c.category)) return c;
    if (!adapter.probe) {
      if (!UNSUPPORTED.has(c.category) && c.category !== 'timeout' && c.category !== 'sdk_error' && c.category !== 'device_error' && c.category !== 'unknown') fatal = c;
      return c;
    }
    try {
      await withTimeout(adapter.probe(), T.info, 'probe');
      c.deviceStillResponsive = true; // probe passed: not fatal
    } catch (pe) {
      const pc = classifyError(pe);
      fatal = pc.category === 'unknown' || pc.category === 'timeout' ? { ...pc, category: 'device_unreachable' } : pc;
      c.deviceStillResponsive = false;
    }
    return c;
  }

  const getAddr = async (path, label) => {
    const key = formatPath(path);
    const t0 = now();
    const r = await withTimeout(adapter.getAddress(path), T.derive, label ?? 'getAddress', () => adapter.abort?.());
    const ms = now() - t0;
    derived.set(key, r.address);
    return { address: r.address, ms, prompts: r.prompts ?? [] };
  };

  const automatic = (prompts) => (adapter.promptSource === 'protocol' ? { source: 'protocol', buttonRequests: prompts } : { source: 'not_exposed', family: adapter.family });
  const ctxFor = (t, i, n) => ({ family: adapter.family, safety: deviceSafety, blindSigning: device.blindSigningEnabled, relaxed: relaxedActive, index: i, total: n });
  let userAborted = false;
  async function before(t, i, n) {
    const interactive = t.kind === 'sign' || t.kind === 'strict-check' || (t.kind === 'derive' && t.observe?.length);
    if (!interact || !interactive) return 'go';
    const r = await interact.before({ test: t, ctx: ctxFor(t, i, n) });
    if (r === 'abort') userAborted = true;
    return r;
  }
  async function after(t, prompts) {
    if (!interact || !(t.observe?.length)) return undefined;
    return interact.after({ test: t, automatic: automatic(prompts), ctx: ctxFor(t) });
  }

  // ---- individual test kinds --------------------------------------------------------------------
  async function ensureAddress(testPath) {
    const k = formatPath(testPath.path);
    if (derived.has(k)) return derived.get(k);
    // not derived yet in this run (e.g. only sign tests selected, or the derive result was carried over): do it as an
    // announced, recorded step rather than as a hidden device interaction.
    const t = { kind: 'derive', id: `derive.implicit.${testPath.id}`, group: 'derive-implicit', title: `derive ${k} (needed by a signing test)`, entry: { id: `implicit.${testPath.id}`, path: testPath.path }, needsRelaxed: testPath === TEST_PATHS.hardened || testPath === TEST_PATHS.family8, observe: ['screens', 'confirmations'] };
    const res = await runItem(t, 0, 0, true);
    if (res.status !== 'pass') throw Object.assign(new Error(`cannot derive the test key: ${res.error?.message ?? res.reason}`), { statusCode: undefined, implicitDeriveFailed: res });
    return derived.get(k);
  }

  async function produce(path, mode, msg) {
    assertSigningPathIsTestOnly(path);
    const t0 = now();
    let sig, digest;
    if (mode === 'personal') {
      if (!adapter.signPersonal) throw new DiagnosticUnsupported('adapter lacks personal_sign');
      sig = await withTimeout(adapter.signPersonal(path, msg.bytes), T.sign, 'signPersonal', () => adapter.abort?.());
      digest = M.expectedDigest(msg);
    } else if (mode === 'typed') {
      if (!adapter.signTyped) throw new DiagnosticUnsupported('adapter lacks EIP-712 signing');
      sig = await withTimeout(adapter.signTyped(path, msg.data), T.sign, 'signTyped', () => adapter.abort?.());
      digest = M.expectedDigest(msg);
    } else {
      if (!adapter.signTypedHashed) throw new DiagnosticUnsupported('adapter lacks hashed EIP-712 signing');
      const h = M.typedHashes(msg);
      sig = await withTimeout(adapter.signTypedHashed(path, msg.data, h.domainSeparator, h.messageHash), T.sign, 'signTypedHashed', () => adapter.abort?.());
      digest = M.hashedTypedDigest(h.domainSeparator, h.messageHash);
    }
    return { sig, digest, ms: Math.round(now() - t0), prompts: sig.prompts ?? [] };
  }

  /** Local verification, separate from production so a host problem can never look like a device failure. */
  async function verify(digest, sig, addr) {
    try { return { state: (await verifier(digest, sig, addr)) ? 'ok' : 'failed' }; }
    catch (e) { return { state: 'error', error: { ...classifyError(new HostDependencyError(e?.message ?? String(e))), class: 'host_dependency' } }; }
  }

  async function signOnce(testPath, mode, msg) {
    const addr = await ensureAddress(testPath);
    const p = await produce(testPath.path, mode, msg);
    return { ...p, v: await verify(p.digest, p.sig, addr) };
  }

  async function doSign(t) {
    const addr = await ensureAddress(t.testPath);
    const p = await produce(t.testPath.path, t.mode, t.msg);
    const v = await verify(p.digest, p.sig, addr);
    const out = {
      path: formatPath(t.testPath.path), messageKind: t.mode, messageLabel: t.msg.label, ...(t.msg.text ? { messageBytes: t.msg.bytes.length } : {}),
      confirmation: { required: true }, devicePrompts: p.prompts, signMs: p.ms,
      signature: { produced: true }, localVerification: v.state, automatic: automatic(p.prompts),
      signatureVerifiedAgainstDerivedAddress: v.state === 'ok' ? true : v.state === 'failed' ? false : null,
    };
    // observation immediately after THIS operation
    out.observed = await after(t, p.prompts);
    if (v.state === 'ok') out.status = 'pass';
    else if (v.state === 'failed') { out.status = 'verify_failed'; out.error = { category: 'signature_mismatch', class: 'verification', message: 'a signature was produced, but the recovered signer != the address derived for this path' }; }
    else { out.status = 'host_error'; out.error = v.error; }
    return out;
  }

  async function doRotation(t) {
    // Every step is independent: an unsupported signing method must not hide the others. No questions are asked here:
    // per-format observations come from the individual signing tests; this measures totals and records automatic prompt capture.
    const cur = t.testPath.path.slice(); const nxt = cur.slice();
    const last = cur.length - 1; nxt[last] = cur[last] + 1; // test-only next index
    const counters = { deriveCalls: 0, signCalls: 0, devicePrompts: [] };
    const steps = {};
    const t0 = now();
    const a = await getAddr(cur); counters.deriveCalls++; counters.devicePrompts.push(...a.prompts);
    const b = await getAddr(nxt); counters.deriveCalls++; counters.devicePrompts.push(...b.prompts);
    for (const [name, mode, msg] of [['personal', 'personal', M.rotationBytesMessage()], ['personalText', 'personal', M.textMessage()], ['typed', 'typed', M.typedRotationSmall()], ['typedHashed', 'typedhash', M.typedRotationSmall()]]) {
      if (fatal) { steps[name] = { status: 'not_executable', reason: `aborted: ${fatal.category}` }; continue; }
      try {
        const r = await signOnce(t.testPath, mode, msg); counters.signCalls++; counters.devicePrompts.push(...r.prompts);
        steps[name] = r.v.state === 'ok' ? { status: 'pass', ms: r.ms } : r.v.state === 'failed' ? { status: 'verify_failed', ms: r.ms } : { status: 'host_error', ms: r.ms };
      } catch (e) {
        if (e.implicitDeriveFailed) throw e;
        const c = await judge(e);
        steps[name] = { status: UNSUPPORTED.has(c.category) ? 'unsupported' : c.category === 'host_dependency' ? 'host_error' : 'fail', error: c };
      }
    }
    const attempted = Object.values(steps).filter((x) => ['pass', 'fail', 'verify_failed', 'host_error'].includes(x.status));
    const out = {
      path: formatPath(cur), nextPath: formatPath(nxt), steps,
      confirmation: { required: true }, interactions: { ...counters, devicePrompts: [...new Set(counters.devicePrompts)] },
      totalMs: Math.round(now() - t0),
      note: 'A real rotation = derive current + derive next (no confirmation) + ONE signature (confirmation). All signing formats are timed independently here for comparison.',
      automatic: automatic([...new Set(counters.devicePrompts)]),
    };
    out.status = attempted.some((x) => x.status === 'fail') ? 'fail' : attempted.some((x) => x.status === 'verify_failed') ? 'verify_failed' : attempted.some((x) => x.status === 'host_error') ? 'host_error' : attempted.length ? 'pass' : 'unsupported';
    if (out.status === 'fail' || out.status === 'verify_failed') out.error = { category: out.status === 'fail' ? 'device_error' : 'signature_mismatch', message: 'at least one rotation signing step did not succeed; see steps' };
    return out;
  }

  async function runItem(t, i, n, implicit = false) {
    const res = { id: t.id, group: t.group, title: t.title };
    // 1. carry over an established result (never repeat what is already known under the same conditions)
    const prev = prevById.get(t.id);
    if (prev && !force && (prev.status === 'pass' || prev.status === 'unsupported') && !implicit && sameConditions(prev.conditions, conds)) {
      // derive results whose address is needed later are re-derived on demand (ensureAddress); the result itself is kept
      base.resumedFrom.carried++;
      return push({ ...prev, carriedOver: true, carriedFrom: resume.createdAt });
    }
    res.conditions = { ...conds };
    // 2. things that cannot run (known in advance): never ask the human to confirm a pointless operation
    if (t.needsRelaxed && deviceSafety === 'Strict' && !relaxedActive) {
      return push({ ...res, status: 'not_executable', reason: 'strict_mode: this nonstandard path is forbidden while the Trezor is in Strict mode. Use --trezor-safety-workflow (asks for consent, restores Strict) or enable Prompt mode yourself.', error: { category: 'path_forbidden', class: 'device_refused', message: 'not attempted: Strict mode forbids this path' } });
    }
    const why = adapter.cannotRun?.(t);
    if (why) return push({ ...res, status: 'not_executable', reason: why });
    // 3. announce, run, observe
    const go = await before(t, i, n);
    if (go === 'skip' || go === 'abort') return push({ ...res, status: 'skipped', reason: go === 'abort' ? 'run aborted by user' : 'skipped by user' });
    const t0 = now();
    try {
      switch (t.kind) {
        case 'derive': {
          const r = await getAddr(t.entry.path);
          fpById.set(t.entry.id, fp(r.address));
          Object.assign(res, { status: 'pass', path: formatPath(t.entry.path), note: t.entry.note, confirmation: { required: false }, devicePrompts: r.prompts, automatic: automatic(r.prompts), addrFingerprint: fp(r.address), realWalletPath: !!t.entry.realWalletPath });
          if (t.observe?.length) res.observed = await after(t, r.prompts);
          break;
        }
        case 'strict-check': {
          try {
            const r = await getAddr(t.path);
            Object.assign(res, { status: 'fail', devicePrompts: r.prompts, error: { category: 'restore_not_effective', class: 'device_error', message: 'the hardened path was accepted after the restore: Strict is NOT back in effect' } });
          } catch (e) {
            const c = classifyError(e);
            if (c.category === 'path_forbidden') Object.assign(res, { status: 'pass', details: { observed: 'path refused as expected' } });
            else throw e;
          }
          break;
        }
        case 'precondition': {
          if (deviceSafety === 'Strict') Object.assign(res, { status: 'pass', details: { safetyChecks: 'Strict' } });
          else Object.assign(res, { status: 'not_executable', reason: `device is in ${deviceSafety ?? 'unknown'} mode, not Strict: the Strict -> Prompt -> Strict transition cannot be tested now, and nothing was changed (your setting is preserved). To test: restart the Trezor (a temporary Prompt mode lives in RAM and is cleared by a restart), or run \`trezorctl set safety-checks strict\` yourself, then repeat.` });
          break;
        }
        case 'distinct': {
          const seen = new Map(); const dups = [];
          for (const [id, f] of fpById) { if (seen.has(f)) dups.push([seen.get(f), id]); else seen.set(f, id); }
          if (fpById.size < 2) Object.assign(res, { status: 'not_executable', reason: 'fewer than two paths derived in this run' });
          else Object.assign(res, dups.length ? { status: 'fail', error: { category: 'path_collision', message: `distinct paths returned identical addresses: ${JSON.stringify(dups)}` } } : { status: 'pass', details: { comparedPaths: fpById.size } });
          break;
        }
        case 'determinism': {
          const a = await getAddr(t.path); const b = await getAddr(t.path);
          Object.assign(res, a.address.toLowerCase() === b.address.toLowerCase() ? { status: 'pass' } : { status: 'fail', error: { category: 'nondeterministic', message: 'two derivations of one path differed' } });
          break;
        }
        case 'latency': {
          const ms = []; let cold;
          for (let k = 0; k < t.n; k++) { const r = await getAddr(t.path); if (k === 0) cold = r.ms; else ms.push(r.ms); }
          Object.assign(res, { status: 'pass', details: { coldMs: Math.round(cold), warm: stats(ms) } });
          break;
        }
        case 'scan': {
          const ms = []; let done = 0;
          for (let k = 0; k < t.n; k++) {
            const p = t.base.slice(); p[p.length - 1] = (p[p.length - 1] & 0x80000000) ? (0x80000000 + 100 + k) : 100 + k;
            ms.push((await getAddr(p)).ms); done++;
          }
          Object.assign(res, { status: 'pass', details: { derived: done, totalMs: Math.round(ms.reduce((a, b) => a + b, 0)), perAddress: stats(ms) } });
          break;
        }
        case 'sign': Object.assign(res, await doSign(t)); break;
        case 'rotation': Object.assign(res, await doRotation(t)); break;
        default: throw new Error(`unknown test kind ${t.kind}`);
      }
    } catch (e) {
      if (e.implicitDeriveFailed) { Object.assign(res, { status: 'not_executable', reason: `needed derivation failed: ${e.message}` }); }
      else {
        const c = await judge(e);
        c.class = failureClass(c.category);
        const status = e instanceof DiagnosticUnsupported ? 'not_executable' : c.category === 'host_dependency' ? 'host_error' : UNSUPPORTED.has(c.category) ? 'unsupported' : 'fail';
        Object.assign(res, { status, error: c });
        if (e instanceof DiagnosticUnsupported) res.reason = e.message;
        // the operation was attempted: still capture what the human saw (a refusal screen is data)
        if (t.kind === 'sign' && interact && t.observe?.length && status !== 'not_executable') res.observed = await after(t, []).catch(() => undefined);
      }
    }
    res.durationMs = Math.round(now() - t0);
    return push(res);
  }

  const runPlan = async (items) => {
    await refreshConditions();
    let i = 0;
    for (const t of items) {
      i++;
      if (fatal || userAborted) {
        push({ id: t.id, group: t.group, title: t.title, status: 'not_executable', reason: userAborted ? 'run aborted by user' : `aborted: ${fatal.category}` });
        continue;
      }
      await runItem(t, i, items.length);
    }
  };

  let safetyWorkflow = null;
  const inside = plan.filter((t) => t.phase !== 'after');
  const after_ = plan.filter((t) => t.phase === 'after');
  if (adapter.relaxedSession && !fatal) {
    const t0 = now();
    // transition precondition runs first, outside the session: if the device is not in Strict, nothing is requested.
    const pre = inside.filter((t) => t.kind === 'precondition');
    const rest = inside.filter((t) => t.kind !== 'precondition');
    await refreshConditions();
    for (const t of pre) await runItem(t, 1, 1);
    const preFailed = results.some((r) => r.id === 'transition.precondition' && r.status !== 'pass');
    if (preFailed) {
      for (const t of [...rest, ...after_]) push({ id: t.id, group: t.group, title: t.title, status: 'not_executable', reason: 'precondition not met (see transition.precondition); nothing was changed' });
      safetyWorkflow = { initialLevel: deviceSafety, changed: false, restored: null, finalLevel: deviceSafety, note: 'not attempted: device not in Strict mode' };
    } else {
      try {
        safetyWorkflow = await adapter.relaxedSession(async () => { relaxedActive = true; try { await runPlan(rest); } finally { relaxedActive = false; } });
        push({ id: 'safety.workflow', group: 'safety-workflow', title: 'temporary safety-check relaxation: consent, apply, use, restore', status: safetyWorkflow.changed && safetyWorkflow.restored === false ? 'fail' : 'pass', durationMs: Math.round(now() - t0), details: safetyWorkflow });
        if (after_.length) await runPlan(after_);
      } catch (e) {
        relaxedActive = false;
        const c = classifyError(e);
        c.trezorKind = e.kind; c.class = failureClass(c.category);
        push({ id: 'safety.workflow', group: 'safety-workflow', title: 'temporary safety-check relaxation: consent, apply, use, restore', status: 'fail', durationMs: Math.round(now() - t0), error: c, details: e.safety });
        safetyWorkflow = e.safety ?? { aborted: e.kind ?? 'error' };
        // tests the workflow never reached (declined/rejected/not applied) did not run
        const done = new Set(results.map((r) => r.id));
        for (const t of plan) if (!done.has(t.id)) push({ id: t.id, group: t.group, title: t.title, status: 'not_executable', reason: `safety workflow: ${e.kind ?? c.category}` });
      }
    }
  } else {
    await runPlan(plan);
  }

  try { await adapter.close?.(); } catch {}
  return finish(device, { ...(safetyWorkflow ? { safetyWorkflow } : {}), ...(notes.length ? { notes } : {}) });
}

function sanitizeResult(r) {
  return JSON.parse(JSON.stringify(r, (k, v) => (typeof v === 'string' ? sanitizeText(v) : v)));
}
