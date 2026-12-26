// Step 12: verify the result. The page establishes by itself (never from a bundler's word): the inclusion in an EntryPoint transaction, the outer receipt status, the UserOperation outcome, that the authenticating
// authority is retired and the replacement active, that every intended addition/retirement happened, which known authorities are still active, the limitations of the discovery, and the confirmation depth.
// It NEVER claims exclusive control. An execution revert after validation is INCOMPLETE even though the key rotated: a continuation plan through a still-active authority is offered, never auto-signed.
import { badge, button, field, h, input, notice, p, replace } from '../dom.ts';
import { explainError } from '../errors.ts';
import { newSlot, P } from '../plan-state.ts';
import { notify, state } from '../state.ts';
import { S, completion, selectedSubject, syncSubjects } from '../submission.ts';
import type { Subject } from '../submission.ts';
import type { CompletionResult } from '@bunker/recovery-core/submit';
import { liveRegion, runAction } from './common.ts';
import { savePanel } from './save.ts';
import { COMPLETION_LINES, COMPLETION_WORDS } from '../words.ts';
import { UI, at, fold } from './mode.ts';
import { renderOutcome } from './outcome.ts';
import { runDiscovery } from '../discover.ts';

const yn = (v: boolean, yes: string, no: string): HTMLElement => (v ? badge('info', yes) : badge('warn', no));

const tagLine = (name: string, t: { available: boolean; blockNumber?: bigint; inclusionAtOrBelow?: boolean }): string =>
  !t.available ? `${name}: the node does not report it (unavailable)` : `${name}: block ${t.blockNumber}; the inclusion block is ${t.inclusionAtOrBelow === true ? 'at or below it' : t.inclusionAtOrBelow === false ? 'not yet covered by it' : 'not established as covered (not canonical at the end of the check)'}`;

/** The completion view (R4b): the three statements are SEPARATE and never merged: (a) execution observed and the intended key states verified, (b) the confirmation depth, (c) the finality the node reports.
 *  A depth is never called finality; nothing claims exclusive control; with an unknown or changed implementation the historical inclusion is shown on its own and the present state is NOT asserted. */
export function renderCompletion(r: CompletionResult, ctx: { plan: () => void }): HTMLElement {
  const w = COMPLETION_WORDS[r.status]; const inc = r.inclusion; const asserted = r.presentState.asserted;
  const notAsserted = (): HTMLElement => badge('unknown', 'not asserted: the account implementation is unknown or changed');
  const observed: HTMLElement = r.executionObservedAndKeyStatesVerified ? badge('info', 'yes') : badge('warn', 'no');
  const history: [string, string, HTMLElement | string][] = [
    ['included', 'Included in an EntryPoint transaction', inc ? h('span', null, badge('info', 'yes'), ` transaction `, h('span', { class: 'mono addr' }, inc.transactionHash), ` at block ${inc.blockNumber}${inc.blockStillCanonical ? '' : ' (that block is NO LONGER canonical)'}; ${inc.carriesOperation ? 'its calldata carries exactly this signed operation' : 'its calldata does NOT carry this operation as signed'}; ${inc.opsInBundle} operation(s) in the bundle`) : badge('warn', 'no inclusion found')],
    ['outer', 'Outer transaction receipt', inc ? (inc.outer.status === 'success' ? badge('info', 'status success') : badge('fail', 'status REVERTED')) : 'none'],
    ['execution', 'UserOperation execution outcome', inc ? (inc.execution.success ? badge('info', 'executed successfully') : h('span', null, badge('fail', 'REVERTED after validation'), inc.execution.revertReason ? ` revert data ${inc.execution.revertReason.slice(0, 74)}` : '')) : 'unknown'],
  ];
  const present: [string, string, HTMLElement | string][] = [
    ['retired', 'The authority that signed is permanently retired', asserted ? yn(r.authenticatorRetired, 'yes (state retired)', 'NOT retired') : notAsserted()],
    ['replacement', 'The mandatory replacement is active', asserted ? yn(r.replacementActive, 'yes (active)', 'NOT active') : notAsserted()],
    ['intended', 'Every intended addition and retirement occurred', asserted ? yn(r.intendedChangesDone, 'yes', 'NOT (all of them)') : notAsserted()],
  ];
  const three: [string, string, HTMLElement | string][] = [
    ['observed', `(a) ${COMPLETION_LINES.observed}`, h('span', null, observed, asserted ? '' : ' (the present state is not asserted, so this cannot be yes)')],
    ['confirmations', `(b) ${COMPLETION_LINES.depth}`, h('span', null, badge(r.confirmationDepth.satisfied ? 'info' : 'warn', r.confirmationDepth.satisfied ? 'reached' : 'not reached'), ` ${r.confirmationDepth.reached ?? 0n} of ${r.confirmationDepth.required} required. ${COMPLETION_LINES.depthNote}`)],
    ['finality', `(c) ${COMPLETION_LINES.finality}`, h('span', null, badge(r.protocolFinality.finalized.available && r.protocolFinality.finalized.inclusionAtOrBelow === true ? 'info' : 'unknown', r.protocolFinality.finalized.available ? (r.protocolFinality.finalized.inclusionAtOrBelow === true ? 'reported: covered' : 'reported: not covered') : 'unavailable'),
      ` ${tagLine('finalized tag', r.protocolFinality.finalized)}; ${tagLine('safe tag', r.protocolFinality.safe)}. ${COMPLETION_LINES.finalityNote}`)],
  ];
  const dl = (rows: [string, string, HTMLElement | string][]) => h('dl', { class: 'facts' }, ...rows.flatMap(([id, label, v]) => [h('dt', null, label), h('dd', { 'data-fact': id }, v)]));
  return h('div', { class: 'card completion', 'data-status': r.status },
    notice(r.status === 'complete' ? 'info' : r.status === 'incomplete' || r.status === 'inconsistent' ? 'fail' : 'warn', h('strong', null, `${w.label}. `), r.statement),
    h('h4', null, 'Three separate statements'), dl(three),
    h('h4', null, asserted ? 'What the chain history shows' : 'Historical inclusion (reported on its own: it is NOT evidence of the present state)'), dl(history),
    h('h4', null, 'The present authorization state'), asserted ? dl(present) : h('div', { id: 'present-not-asserted' }, notice('warn', h('strong', null, 'Not asserted. '), r.presentState.reason, r.presentState.changedSinceInclusion ? ' The implementation changed after the inclusion.' : ''), dl(present)),
    asserted ? h('div', null, h('h4', null, 'Authorities after this operation (read at the head block)'), h('ul', null, ...r.classification.authorities.map((a) => h('li', null, `${a.role} ${a.address}: ${a.note}`)))) : null,
    asserted ? h('div', null, h('h4', null, 'Other known authorities that are STILL ACTIVE'), r.otherKnownActive.length ? h('ul', { id: 'still-active' }, ...r.otherKnownActive.map((a) => h('li', null, h('span', { class: 'mono addr' }, a)))) : p('None among the authorities the discovery found (this does not mean there are none).')) : null,
    asserted && r.knownAuthoritiesUnreadable.length ? p(`The state of ${r.knownAuthoritiesUnreadable.length} known authorit${r.knownAuthoritiesUnreadable.length === 1 ? 'y' : 'ies'} could not be read.`) : null,
    r.snapshotProblems.length ? h('div', null, h('h4', null, 'Snapshot problems'), h('ul', { id: 'snapshot-problems' }, ...r.snapshotProblems.map((x) => h('li', null, x)))) : null,
    h('h4', null, 'Limitations'), h('ul', { id: 'limitations' }, ...r.limitations.map((l) => h('li', null, l))), r.notes.length ? h('ul', null, ...r.notes.map((n) => h('li', null, n))) : null,
    notice('warn', h('strong', null, 'No claim of exclusive control. '), 'Authorities that were never discovered cannot be ruled out, and retiring a key does not undo an exposure that already happened elsewhere.'),
    r.status === 'incomplete' && r.continuation ? h('div', { class: 'card', id: 'continuation' }, h('h4', null, 'The recovery is INCOMPLETE: a continuation is needed'),
      p(r.continuation.note), p(`A still-active authority must authenticate the continuation: ${r.continuation.authenticators.join(', ') || 'none known'}. ${r.continuation.input.additions.length} addition(s) and ${r.continuation.input.retirements.length} retirement(s) did not take effect.`),
      p('Nothing is signed automatically. The button below only prepares a new plan input; you review it and sign it yourself.'), h('div', { class: 'actions' }, button('Plan the continuation (nothing is signed)', ctx.plan, 'primary'))) : null);
}

export function createStep12(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void; autoVerify(): void } {
  const top = h('div', { class: 'live' }), body = h('div', { class: 'live', id: 'completion-box' }), out = liveRegion();
  const conf = input({ inputmode: 'numeric', value: '12' }); conf.id = 'required-conf';
  const planContinuation = (s: Subject) => {
    const c = s.completion?.continuation; if (!c) return;
    P.draft.additions = c.input.additions.map((a) => { const sl = newSlot(); sl.method = a.method; sl.choice = a; return sl; }); P.draft.retirements = new Set(c.input.retirements.map((x) => x.toLowerCase())); P.draft.continuationOf = s.planHash; P.draft.authenticator = null; P.draft.replacement = newSlot(); notify();
    replace(out, notice('info', c.input.note, UI.guided ? ' Next: connect a key that is still active (the stage "Access my recovery key"), choose it as the signing key, then choose a NEW replacement key.' : ' Next: re-run steps 2 and 4 (a new pinned block), add access to a still-active authority in step 3, choose it as the authenticating authority in step 7 and a NEW replacement in step 8.')); ctx.goto(UI.guided ? 2 : 1);
  };
  const render = () => {
    const s = selectedSubject();
    replace(top, !state.verified ? notice('warn', `Check the account first (${at(1, 'stage 1')}).`) : null, s ? null : notice('info', UI.guided ? 'There is no signed operation to confirm yet: sign and submit one, or resume a saved one from the start page.' : 'There is no signed operation to verify: sign one (step 10) or resume a saved one (step 11).'));
    if (!s) { replace(body); return; }
    const all = syncSubjects(); const sel = h('select', { id: 'subject-select-12' }, ...all.map((x) => h('option', { value: x.userOpHash.toLowerCase(), ...(x.userOpHash === s.userOpHash ? { selected: true } : {}) }, `${x.userOpHash.slice(0, 14)}... (${x.source})`)));
    sel.addEventListener('change', () => { S.selected = (sel as HTMLSelectElement).value; render(); });
    const verifyNow = async (): Promise<void> => { const n = Number(conf.value.trim()); if (!Number.isInteger(n) || n < 1 || n > 100000) throw new Error('confirmations: enter a whole number from 1 to 100000'); await completion(s, n); await refreshKeys(s, n); notify(); };
    const go = button('Verify the result now', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Reading the chain: inclusion, receipt, event, key states...', async () => { await verifyNow(); render(); replace(out); }, explainError), 'primary'); go.id = 'verify-now';
    const outcome = UI.guided ? renderOutcome(s, {
      busy: running.has(s.userOpHash.toLowerCase()),
      checkAgain: () => { void runAction(go, out, 'Reading the chain: inclusion, receipt, event, key states...', async () => { await verifyNow(); render(); replace(out); }, explainError); },
      lookForKeys: () => { void runAction(go, out, 'Looking up the account\'s keys...', async () => { const v = state.verified; if (!v) throw new Error('check the account first'); state.discovery = await runDiscovery(v, state, {}); notify(); await verifyNow(); render(); replace(out); }, explainError); },
      planContinuation: () => planContinuation(s),
    }) : null;
    replace(body, outcome, fold('Full verification details (every check, the chain history, limitations)', all.length > 1 ? field('subject-select-12', 'Signed operation', sel).wrap : null, field('required-conf', 'Confirmations required before "complete" (default 12)', conf, 'The number of blocks on top of the inclusion block. The node\'s finalized and safe tags, where it reports them, are shown separately (as finality) and never waited for.').wrap,
      h('div', { class: 'actions' }, go), s.completion ? renderCompletion(s.completion, { plan: () => planContinuation(s) }) : p('Not verified yet.'), savePanel([s], { heading: 'Keep your records. ' })));
  };
  /** the guided stage verifies by itself when it is entered (read-only): a failed read is shown, never silently ignored */
  const running = new Set<string>();
  /** R6a: once the operation is included, the key states of the keys the discovery found are read AGAIN on a fresh snapshot (the scan continues from the earlier discovery, so keys this recovery added are included), so that the
   *  counts shown on the confirmation screen describe the state after the recovery. A failed re-read leaves the earlier discovery, which the screen then labels as the reading from before the recovery. */
  const refreshKeys = async (s: Subject, n: number): Promise<void> => {
    const v = state.verified, d = state.discovery, inc = s.completion?.inclusion; if (!v || !d || !inc || d.pinnedBlock.number >= inc.blockNumber) return;
    try { state.discovery = await runDiscovery(v, state, {}, d); notify(); await completion(s, n); } catch { /* the earlier counts stay, labelled as earlier */ }
  };
  const autoVerify = (): void => {
    const s = selectedSubject(); if (!s || !UI.guided || !state.verified) return;
    const k = s.userOpHash.toLowerCase(); if (running.has(k)) return;
    running.add(k); render();
    const n = Number(conf.value.trim()) || 12;
    void completion(s, n).then(() => refreshKeys(s, n)).then(() => replace(out), (e) => { const x = explainError(e); replace(out, notice('fail', h('strong', null, x.title), ' ', x.detail)); }).finally(() => { running.delete(k); notify(); render(); });
  };
  const el = h('div', null, p('This step checks the chain itself. A bundler saying "included" is only a hint; acceptance is not execution; an executed operation can still leave the recovery incomplete.'), top, body, out);
  return { el, refresh: render, autoVerify };
}
