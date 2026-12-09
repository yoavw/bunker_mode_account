// Derived analysis + human-readable summary. Purely factual; makes no decisions.
import { isPathWarningPrompt } from './errors.mjs';

export function analyse(report) {
  const derive = report.tests.filter((t) => t.id.startsWith('derive.') && t.path && !t.id.startsWith('derive.implicit'));
  const classify = (t) => {
    if (t.status === 'not_executable' || t.status === 'skipped') return 'not_run';
    if (t.status === 'unsupported') return `unsupported:${t.error?.category ?? 'unknown'}`;
    if (t.status === 'host_error') return 'host_dependency_problem';
    if (t.status === 'pass') return (t.devicePrompts ?? []).some(isPathWarningPrompt) ? 'accepted_with_device_warning' : 'accepted_silently';
    return `rejected:${t.error?.category ?? 'unknown'}`;
  };
  const pathAcceptance = derive.map((t) => ({ id: t.id.replace('derive.', ''), path: t.path, result: classify(t), prompts: t.devicePrompts ?? [], error: t.error?.message, ...(t.carriedOver ? { carriedOver: true } : {}) }));
  const signing = report.tests.filter((t) => t.id.startsWith('sign.')).map((t) => ({
    id: t.id, status: t.status, outcome: t.outcome, verified: t.signatureVerifiedAgainstDerivedAddress ?? null, localVerification: t.localVerification,
    category: t.error?.category, display: t.observed?.display, observed: t.observed, devicePrompts: t.devicePrompts, signMs: t.signMs, conditions: t.conditions, carriedOver: t.carriedOver,
  }));
  return { pathAcceptance, signing, rotation: report.tests.filter((t) => t.id.startsWith('rotation.')).map((t) => ({ id: t.id, status: t.status, steps: t.steps, interactions: t.interactions, totalMs: t.totalMs })) };
}

const fmtObs = (o) => {
  if (!o) return '';
  const parts = [];
  if (o.display) parts.push(`display=${o.display}`);
  if (o.newlines) parts.push(`newlines=${o.newlines}`);
  if (o.screens !== undefined && o.screens !== null) parts.push(`screens=${o.screens}`);
  if (o.confirmations !== undefined && o.confirmations !== null) parts.push(`confirmations=${o.confirmations}`);
  if (o.fields) parts.push(`fields=${o.fields}`);
  if (o.note) parts.push(`note="${o.note}"`);
  return parts.length ? '  [' + parts.join(' ') + ']' : '  [no observation recorded]';
};

export function humanSummary(report) {
  const a = report.analysis ?? analyse(report);
  const L = [];
  L.push(`Bunker Mode hardware diagnostics, tool v${report.tool.version}`);
  L.push(`Result type : ${report.resultType}`);
  L.push(`Family      : ${report.family}   Transport: ${report.transport}   Env: ${report.environment}`);
  L.push(`Suite       : ${report.suite}${report.selection?.only?.length ? '  only=' + report.selection.only.join(',') : ''}${report.selection?.skip?.length ? '  skip=' + report.selection.skip.join(',') : ''}`);
  L.push(`Device      : ${JSON.stringify(report.device)}`);
  if (Object.keys(report.userSupplied ?? {}).length) L.push(`User-supplied: ${JSON.stringify(report.userSupplied)}`);
  for (const w of report.userSuppliedWarnings ?? []) L.push(`WARNING     : ${w}`);
  if (report.resumedFrom) L.push(`Resumed     : from ${report.resumedFrom.createdAt} (${report.resumedFrom.carried} established result(s) carried over, not repeated)`);
  for (const n of report.notes ?? []) L.push(`Note        : ${n}`);
  L.push(`Status      : ${JSON.stringify(report.counts)}`);
  L.push(`Outcomes    : ${JSON.stringify(report.outcomes ?? {})}`);
  if (report.safetyWorkflow) L.push(`Safety flow : ${JSON.stringify(report.safetyWorkflow)}`);
  L.push('');
  if (a.pathAcceptance.length) {
    L.push('== Derivation path acceptance (derive only, no signing) ==');
    for (const p of a.pathAcceptance) L.push(`  ${p.result.padEnd(34)} ${p.path}${p.prompts?.length ? '  prompts=' + p.prompts.join(',') : ''}${p.carriedOver ? '  (carried over)' : ''}${p.error ? '   // ' + p.error.slice(0, 90) : ''}`);
    L.push('');
  }
  if (a.signing.length) {
    L.push('== Signing (test namespace only; signature verified locally) ==');
    for (const s of a.signing) L.push(`  ${s.status.padEnd(14)} ${String(s.outcome ?? '').padEnd(36)} ${s.id}${s.category ? '  [' + s.category + ']' : ''}${s.conditions && Object.keys(s.conditions).length ? '  cond=' + JSON.stringify(s.conditions) : ''}${s.carriedOver ? '  (carried over)' : ''}${fmtObs(s.observed)}`);
    L.push('');
  }
  if (a.rotation.length) {
    L.push('== Rotation simulation (timings + automatic prompt capture; no questions asked) ==');
    for (const r of a.rotation) L.push(`  ${r.status}  ${r.id}  steps=${JSON.stringify(Object.fromEntries(Object.entries(r.steps ?? {}).map(([k, v]) => [k, v.status])))} ${JSON.stringify(r.interactions)} total=${r.totalMs}ms`);
    L.push('');
  }
  const others = report.tests.filter((t) => t.group === 'safety-transition' || t.group === 'focus');
  if (others.length) {
    L.push('== Focused / transition tests ==');
    for (const t of others) L.push(`  ${t.status.padEnd(14)} ${t.id}${t.reason ? '  // ' + t.reason.slice(0, 140) : ''}${t.devicePrompts?.length ? '  prompts=' + t.devicePrompts.join(',') : ''}${fmtObs(t.observed)}`);
    L.push('');
  }
  const lat = report.tests.find((t) => t.id === 'latency.derive'); const scan = report.tests.find((t) => t.id === 'latency.scan20');
  if (lat?.details || scan?.details) {
    L.push('== Latency ==');
    if (lat?.details) L.push(`  derive: cold ${lat.details.coldMs} ms, warm ${JSON.stringify(lat.details.warm)}`);
    if (scan?.details) L.push(`  sequential scan: ${JSON.stringify(scan.details)}`);
    L.push('');
  }
  const section = (title, rows, f) => { if (rows.length) { L.push(`== ${title} (${rows.length}) ==`); for (const r of rows) L.push('  ' + f(r)); L.push(''); } };
  section('HOST problems: nothing about the device was learned from these', report.tests.filter((t) => t.status === 'host_error'), (f) => `${f.id}: ${f.error?.message ?? ''}${f.error?.advice ? ' -> ' + f.error.advice : ''}`);
  section('Signature PRODUCED but local verification FAILED (investigate; do not treat as device failure or success)', report.tests.filter((t) => t.status === 'verify_failed'), (f) => `${f.id}: ${f.error?.message ?? ''}`);
  section('Unsupported by this device/app (a result, not a malfunction)', report.tests.filter((t) => t.status === 'unsupported'), (f) => `${f.id}: [${f.error?.category}] ${f.error?.statusCode ?? ''} ${f.error?.message ?? ''}${f.error?.deviceStillResponsive ? '  (device still responsive after error)' : ''}`);
  section('Skipped by the user (unknown, not failed)', report.tests.filter((t) => t.status === 'skipped'), (f) => `${f.id}: ${f.reason ?? ''}`);
  section('Not executed', report.tests.filter((t) => t.status === 'not_executable'), (f) => `${f.id}: ${f.reason ?? ''}`.slice(0, 220));
  section('Failures (device communication / refusal / error)', report.tests.filter((t) => t.status === 'fail'), (f) => `${f.id}: [${f.error?.category}] ${f.error?.statusCode ?? f.error?.sdkCode ?? ''} ${f.error?.message ?? ''}`);
  L.push('This report contains no seeds, keys, xpubs, public keys, raw signatures or real addresses.');
  if (report.resultType.startsWith('MOCK')) L.push('*** MOCK RESULT: proves nothing about physical devices. ***');
  return L.join('\n');
}
