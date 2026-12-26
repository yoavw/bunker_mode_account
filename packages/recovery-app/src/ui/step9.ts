// Step 9: review. The R2a review model (R2_SPEC section 7) in plain language: authenticator and its tradeoff, replacements and additions with method/backup/eligibility, retirements,
// the resulting active set, discovery conditions, maximum fee and payer, the canonical userOpHash for device comparison, what remains uncertain. No green mark for unknown exposure.
import { canonicalPlanBody, decodeRecoveryCallData, bodyOfPlan } from '@bunker/recovery-core/plan';
import type { ReviewFact, ReviewModel } from '@bunker/recovery-core/plan';
import { badge, button, details, h, notice, p, replace } from '../dom.ts';
import { discardCurrent, adoptPlan, P, reserveCurrent } from '../plan-state.ts';
import { EQUAL_AUTHORITY_TEXT } from '../explain.ts';
import { scenarioAdvice } from '../words.ts';
import { renderLockout } from './step8.ts';
import { liveRegion, runAction } from './common.ts';
import { UI, adv, fold } from './mode.ts';
import { renderEffects } from './effects.ts';
import { createUnfinishedPanel } from './unfinished.ts';

const GROUPS: { id: ReviewFact['group']; title: string }[] = [
  { id: 'account', title: 'The account and the chain' }, { id: 'authenticator', title: 'Who signs (the authenticating authority)' }, { id: 'replacement', title: 'The replacement authority' },
  { id: 'additions', title: 'Additional authorities' }, { id: 'retirements', title: 'Authorities that will be retired' }, { id: 'result', title: 'The result, among the authorities the tool found' },
  { id: 'discovery', title: 'How complete the discovery is' }, { id: 'fees', title: 'Fee and who pays' }, { id: 'signing', title: 'What your device or wallet will sign' },
];
export const jsonSafe = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

export function renderReview(model: ReviewModel): HTMLElement {
  const sev = (s: string) => (s === 'critical' ? badge('fail', 'Critical') : s === 'warning' ? badge('warn', 'Warning') : badge('info', 'Note'));
  return h('div', null,
    ...GROUPS.map((g) => { const fs = model.facts.filter((f) => f.group === g.id); return fs.length ? h('section', { class: 'review-group' }, h('h3', null, g.title), h('dl', { class: 'facts' }, ...fs.flatMap((f) => [h('dt', null, f.label), h('dd', { 'data-fact': f.id, class: f.group === 'signing' || f.id.includes('address') ? 'addr' : '' }, f.value)]))) : null; }),
    h('h3', null, 'Please read'), h('ul', null, ...model.statements.map((s) => h('li', null, s))),
    model.warnings.length ? h('div', null, h('h3', null, 'Warnings'), h('ul', { class: 'review-warnings' }, ...model.warnings.map((w) => h('li', { 'data-severity': w.severity }, sev(w.severity), ' ', w.text)))) : null,
    h('h3', null, 'What remains uncertain'), h('ul', null, ...model.uncertainties.map((u) => h('li', null, u))));
}

export function createStep9(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void } {
  const body = h('div', { class: 'live' }), out = liveRegion(), unfinishedPanel = createUnfinishedPanel({ goto: ctx.goto, pfx: 's9-', excludeCurrent: true });   // R6b
  const render = () => {
    const held = P.current;
    if (!held) { replace(body, notice('warn', unfinishedPanel.hasPlans() ? 'There is no plan in this page yet, but an unfinished plan is listed above: continue with it, or discard it. Otherwise build one first.' : 'There is no plan yet. Build one first.')); return; }
    const pl = held.plan, m = held.model!, v = held.verification;
    const failed = !v || !v.ok;
    const advanced = details('Advanced: operation, calldata, hashes',
      h('p', { class: 'hint' }, 'For people who want to check the plan independently. Everything is derived from the same operation that is hashed and signed.'),
      h('dl', { class: 'facts' }, h('dt', null, 'userOpHash (EntryPoint v0.9)'), h('dd', { class: 'addr', id: 'review-userophash' }, pl.userOpHash), h('dt', null, 'Plan hash'), h('dd', { class: 'addr', id: 'review-planhash' }, pl.planHash), h('dt', null, 'EIP-191 digest actually signed'), h('dd', { class: 'addr' }, m.eip191Digest)),
      h('h4', null, 'Calldata decoded again from the operation'), h('pre', { class: 'preview', tabindex: '0', id: 'review-decode' }, jsonSafe(decodeRecoveryCallData(pl.operation.callData, pl.binding.account))),
      h('h4', null, 'The operation (unsigned)'), h('pre', { class: 'preview', tabindex: '0', id: 'review-operation' }, jsonSafe(pl.operation)),
      h('h4', null, 'Canonical plan body (hashed into the plan hash)'), h('pre', { class: 'preview', tabindex: '0' }, canonicalPlanBody(bodyOfPlan(pl))),
      v ? h('div', null, h('h4', null, 'Independent verification'), h('ul', null, ...v.checks.map((c) => h('li', null, c.ok ? badge('info', 'checked') : badge('fail', 'FAILED'), ` ${c.id}: ${c.detail}`)))) : null);
    const advice = scenarioAdvice(P.draft.scenario);
    replace(body,
      failed ? notice('fail', h('strong', null, 'The independent verification FAILED. Signing is blocked.'), h('ul', null, ...(v?.failures ?? [{ detail: 'verification could not run' }]).map((f) => h('li', null, f.detail)))) : notice('info', h('strong', null, 'Independent verification passed against a fresh block. '), `Read at block ${v!.freshBlock?.number}. It re-decoded the calldata, recomputed the hashes and re-read the chain.`),
      UI.guided ? renderEffects(pl, P.draft.authenticator?.label) : null,
      adv(notice('warn', h('strong', null, 'Your device signs a hash, not this plan. '), 'It cannot show you the authorities, the fee or the calldata; this page is the only place they are shown, and the hash binds them. Three values are involved: the canonical userOpHash, the 32 raw bytes given to the signer (the same bytes) and the EIP-191 digest actually signed (all under "Advanced" below). Your device may render the bytes in its own way: record what it shows and compare it with these values (the exact rules are shown in step 10, before you sign).')),
      fold('Full review: every fact, hash, the calldata and the checks', renderReview(m), renderLockout(pl),
        h('h3', null, 'Your answers to the scenario questions'), h('ul', null, ...advice.map((a) => h('li', null, a))),
        notice('warn', h('strong', null, 'Equal-authority limitation. '), EQUAL_AUTHORITY_TEXT), advanced),
      h('div', { class: 'actions' },
        adv(button('Verify again against the chain now', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Reading a fresh block...', async () => { await adoptPlan(pl); render(); }))),
        button('Discard this plan', () => { const r = discardCurrent(); render(); replace(out, notice('info', r === 'released' ? 'The plan was discarded and its replacements are free again.' : r === 'kept-after-attempt' ? 'The plan was discarded, but a signing attempt had been recorded: its exposure and reservations stay in force.' : 'Nothing to discard.')); }),
        button(UI.guided ? 'Continue to signing (I approve this plan)' : 'Continue to signing', () => { const r = reserveCurrent(); if (!r.ok) { replace(out, notice('fail', `The replacements could not be reserved: ${r.detail}`)); return; } ctx.goto(9); }, failed ? 'link' : 'primary')));
    const cont = body.querySelector<HTMLButtonElement>('.actions button:last-child'); if (cont && failed) cont.disabled = true;
  };
  return { el: h('div', null, p('This is the last look before anything is signed. Nothing has been signed or sent.'), unfinishedPanel.el, body, out), refresh: () => { unfinishedPanel.refresh(); render(); } };
}
