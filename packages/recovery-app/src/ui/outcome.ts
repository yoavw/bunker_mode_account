// R5b: the concise outcome of "Confirm recovery". A presentation of the CompletionResult the core computed (nothing is re-derived here): the success line appears ONLY when the core reports that the execution
// was observed AND the intended key states were verified on-chain; execution, confirmation depth and node-reported finality are three short separate lines; newly active and retired keys are prominent; a standing
// qualification is always visible; nothing claims exclusive control or that the account is secure. The full engineering view stays in the expandable details.
import type { CompletionResult } from '@bunker/recovery-core/submit';
import { accountStatus } from '../account-status.ts';
import { badge, button, h, notice, p } from '../dom.ts';
import { plural } from '../format.ts';
import { state } from '../state.ts';
import type { Subject } from '../submission.ts';
import { STANDING_QUALIFICATION } from '../words.ts';

const addr = (a: string): HTMLElement => h('span', { class: 'mono addr' }, a);
const keyList = (xs: readonly string[], none: string): HTMLElement | string => (xs.length ? h('ul', { class: 'plain' }, ...xs.map((x) => h('li', null, addr(x)))) : none);

export interface OutcomeHandlers { checkAgain(): void; lookForKeys(): void; planContinuation(): void; busy: boolean }

export function renderOutcome(s: Subject, o: OutcomeHandlers): HTMLElement {
  const r: CompletionResult | null = s.completion;
  const plan = s.artifact.plan;
  const box = h('section', { class: 'card outcome', id: 'outcome' });
  if (!r) return h('section', { class: 'card outcome', id: 'outcome', 'data-kind': 'checking' }, p(o.busy ? 'Checking the chain for the result...' : 'The result has not been checked yet.'), h('div', { class: 'actions' }, button('Check the chain now', () => o.checkAgain(), 'primary')));
  const ok = r.executionObservedAndKeyStatesVerified;
  const lead = ok
    ? notice('info', h('strong', { id: 'outcome-lead' }, 'Recovery successful — all requested changes have been verified on-chain.'))
    : r.status === 'incomplete' ? notice('fail', h('strong', { id: 'outcome-lead' }, 'Recovery INCOMPLETE: the operation ran, but not everything you asked for took effect.'))
    : r.status === 'not-included' ? notice('warn', h('strong', { id: 'outcome-lead' }, 'Not executed yet: this page found no inclusion of the operation on the chain.'), ' Nothing is lost. Check the status again in a moment, or send the identical signed operation again.')
    : r.status === 'implementation-unknown-or-changed' ? notice('warn', h('strong', { id: 'outcome-lead' }, 'The operation was included, but the present state of the account cannot be confirmed.'), ' The account\'s code is unknown or changed, so the key states are not asserted.')
    : r.status === 'inconsistent' ? notice('fail', h('strong', { id: 'outcome-lead' }, 'The observations are inconsistent: do not rely on this result.'))
    : notice('warn', h('strong', { id: 'outcome-lead' }, 'The result could not be established: the chain could not be read well enough.'));
  box.dataset.kind = ok ? 'success' : r.status;
  const inc = r.inclusion;
  const execution = inc ? (inc.execution.success ? badge('info', 'Executed successfully') : badge('fail', 'Reverted after validation')) : badge('warn', 'Not found on the chain');
  const depth = r.confirmationDepth;
  const fin = r.protocolFinality.finalized;
  box.append(lead);
  // ---- the keys: newly active and retired, prominent
  if (r.presentState.asserted) {
    const newly = [...plan.replacements.map((x) => x.address)];
    const retired = [plan.authenticator, ...plan.retirements];
    box.append(h('div', { class: 'cols keys' },
      h('section', { 'aria-labelledby': 'out-active-h' }, h('h3', { id: 'out-active-h' }, 'Newly active keys'), h('div', { 'data-fact': 'newly-active' }, keyList(newly, 'none')), !r.replacementActive || !r.intendedChangesDone ? p(badge('warn', 'Not everything is active as planned: see the details')) : null),
      h('section', { 'aria-labelledby': 'out-retired-h' }, h('h3', { id: 'out-retired-h' }, 'Retired keys'), h('div', { 'data-fact': 'retired' }, keyList(retired, 'none')), !r.authenticatorRetired || !r.intendedChangesDone ? p(badge('warn', 'Not everything is retired as planned: see the details')) : null)));
    if (state.discovery) box.append(h('section', null, h('h3', null, 'Keys found earlier that are still active'), h('div', { 'data-fact': 'still-active', id: 'still-active-concise' }, keyList(r.otherKnownActive, 'none among the keys the tool found'))));
  }
  // ---- execution / depth / finality, concise
  box.append(h('dl', { class: 'facts concise', id: 'outcome-facts' },
    h('dt', null, 'Execution'), h('dd', { 'data-fact': 'execution' }, execution, inc ? ` in block ${inc.blockNumber}` : '', inc ? h('span', { class: 'hint' }, ` (transaction ${inc.transactionHash})`) : null),
    h('dt', null, 'Confirmation depth'), h('dd', { 'data-fact': 'depth' }, `${depth.reached ?? 0n} of ${depth.required} blocks on top of the inclusion block`, depth.satisfied ? badge('info', 'reached') : badge('warn', 'not reached yet')),
    h('dt', null, 'Node-reported finality'), h('dd', { 'data-fact': 'finality' }, !fin.available ? 'the node does not report it' : fin.inclusionAtOrBelow === true ? 'the node reports the inclusion block as finalized' : 'the node does not yet report the inclusion block as finalized')));
  if (r.status === 'incomplete' && r.continuation) {
    box.append(notice('warn', h('strong', null, 'Next action. '), r.continuation.note, ' The signing key is retired and the new key is active, but the extra changes did not run. Prepare a continuation with a key that is still active; you review and sign it yourself.'),
      h('div', { class: 'actions' }, button('Prepare the continuation (nothing is signed)', () => o.planContinuation(), 'primary')));
  }
  if (r.snapshotProblems.length) box.append(notice('fail', h('strong', null, 'Problems with the observations: '), h('ul', null, ...r.snapshotProblems.map((x) => h('li', null, x)))));
  // ---- the standing qualification and the fresh discovery offer
  box.append(h('p', { class: 'standing', id: 'standing-qualification' }, STANDING_QUALIFICATION));
  if (!state.discovery && state.verified) box.append(notice('unknown', h('strong', null, 'Look for the account\'s keys again? '), 'You resumed from a saved signed operation, so this session never looked up which keys the account has. A fresh look shows the keys that are active now.', h('div', { class: 'actions' }, button('Look for the account\'s keys now', () => o.lookForKeys(), 'primary'))));
  else if (state.discovery && state.verified) {
    // R6a: the counts must describe the state AFTER the recovery. A discovery pinned at or after the inclusion block was read after it (the page refreshes it by itself once the result is verified);
    // an older one is the reading from BEFORE the recovery and is labelled as such, never as the present state.
    const st = accountStatus(state.verified, state.discovery); const after = !!inc && state.discovery.pinnedBlock.number >= inc.blockNumber;
    const counts = st.counts ? `${plural(st.counts.active, 'active key')}, ${st.counts.retired} retired` : st.headline;
    box.append(h('p', { id: 'keys-now', 'data-current': String(after) }, h('strong', null, after ? 'Keys now: ' : 'Keys found BEFORE this recovery (an earlier reading, not the present state): '), `${counts}`, after ? ' (read again after the recovery, among the keys the tool found; others cannot be ruled out).' : ' (the tool could not read them again after the recovery: use "Check again").'));
  }
  box.append(h('div', { class: 'actions' }, button('Check again', () => o.checkAgain())));
  return box;
}
