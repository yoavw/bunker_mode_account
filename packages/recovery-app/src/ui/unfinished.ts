// R6b: the "unfinished plan" panel. A plan of an earlier session that was restored from a session file (or built earlier in this page) still HOLDS its reservations; the panel makes it visible and gives the only
// safe actions, in plain words: continue with it, or discard it. It is mounted wherever the user looks for the plan (replacement step, review step, save step), in the guided and the Advanced view.
//   * prepared (reserved, never put in front of a signer, never exported, no signature): continue, or discard (its new key becomes free again);
//   * attempted / signed / submitted: a signature may exist outside this page. The signing key stays recorded as possibly exposed or exposed and the new key stays reserved BY DESIGN (never silently released); the
//     user continues with ANOTHER new key, or with the saved operation file. Nothing here signs, sends or lowers exposure.
import type { UnfinishedPlan } from '@bunker/recovery-core/plan';
import { badge, button, h, notice, p, replace } from '../dom.ts';
import { continueUnfinished, discardUnfinishedPlan, heldOf, P, planIdOf, unfinished as allUnfinished } from '../plan-state.ts';
import { subscribe } from '../state.ts';
import { savePlanAction } from './save-action.ts';

export interface UnfinishedCtx {
  /** navigates to a step of the 13 (0-based): 7 = replacement, 8 = review, 10 = submit */
  goto(n: number): void; pfx?: string;
  /** the review step shows the CURRENT plan with its own Continue / Discard: the panel then lists only the other (for example restored) plans */
  excludeCurrent?: boolean;
}
const act = (b: HTMLButtonElement, name: string): HTMLButtonElement => { b.dataset.act = name; return b; };
const addr = (a: string): HTMLElement => h('span', { class: 'mono addr' }, a);
const LABEL: Record<UnfinishedPlan['state'], [string, 'info' | 'warn' | 'fail']> = {
  prepared: ['Prepared', 'info'], attempted: ['Signing was requested or the operation was exported', 'warn'], signed: ['Signed', 'fail'], submitted: ['Signed and submitted', 'fail'],
};
export function createUnfinishedPanel(ctx: UnfinishedCtx): { el: HTMLElement; refresh(): void; hasPlans(): boolean } {
  const unfinished = (): UnfinishedPlan[] => allUnfinished().filter((u) => !(ctx.excludeCurrent && P.current && planIdOf(P.current.plan) === u.planId));
  const list = h('div'), out = h('div', { class: 'live unfinished-plans-out', role: 'status', 'aria-live': 'polite' });
  const el = h('section', { class: 'unfinished-plans', 'aria-label': 'Unfinished plans', ...(ctx.pfx ? { id: `${ctx.pfx}unfinished-plans` } : {}) }, list, out);
  const card = (u: UnfinishedPlan): HTMLElement => {
    const [lab, tone] = LABEL[u.state]; const held = heldOf(u.planId);
    const facts = h('dl', { class: 'facts' }, h('dt', null, 'Account'), h('dd', null, addr(u.account)), h('dt', null, 'Signing key (retired by the plan)'), h('dd', null, addr(u.authenticator)),
      h('dt', null, 'New key (reserved)'), h('dd', null, addr(u.replacement)), u.additions.length ? h('dt', null, 'Additional keys (reserved)') : null, u.additions.length ? h('dd', null, ...u.additions.map(addr)) : null,
      h('dt', null, 'Other keys it retires'), h('dd', null, u.retirements.length ? h('span', null, ...u.retirements.map((r) => addr(r))) : 'none'), h('dt', null, 'State'), h('dd', { 'data-q': 'state' }, badge(tone, lab), u.exposure ? ` The signing key is recorded as ${u.exposure === 'exposed' ? 'EXPOSED' : 'possibly exposed'}.` : ' No signature was made.'));
    const msg = h('div', { class: 'live' }); const actions = h('div', { class: 'actions' });
    if (u.state === 'prepared') {
      actions.append(
        act(button(held ? 'Continue with this plan' : 'Continue: put it back in the form', () => {
          const r = continueUnfinished(u.planId);
          if (r.kind === 'plan') { ctx.goto(8); return; }
          if (r.kind === 'draft') { replace(out, notice('info', h('strong', null, 'The plan\'s inputs were put back. '), `Restored: ${r.filled.join(', ')}. Still needed: ${r.missing.join('; ')}. Its reservation was released because building the plan reserves the same keys again; the plan is checked against the chain again.`)); ctx.goto(7); }
        }, 'primary'), 'continue'),
        act(button('Discard this unfinished plan (free its new key)', () => {
          const r = discardUnfinishedPlan(u.planId);
          replace(out, notice('info', r === 'released' ? 'The plan was discarded: its new key and additional keys are free again (released). No signature had been made for it.' : 'This plan had a signing attempt: it cannot be released here. See its state above.'));
        }), 'discard'));
      if (!held) msg.append(p('This plan was restored from a session file: the file records the keys and the state, not the operation itself. "Continue" puts the keys back into the form so that the plan can be built and checked again.'));
    } else {
      const signedHere = held ? P.signed.get(held.plan.planHash) : undefined;
      msg.append(notice('warn', h('strong', null, u.state === 'attempted' ? 'A signature may exist outside this page. ' : 'A signature exists. '),
        'The signing key stays recorded as ', u.exposure === 'exposed' ? 'exposed' : 'possibly exposed', ' and the new key stays reserved: this tool never releases either after a signing attempt, because a signature may have left this page (an uncertain outcome counts as exposure). ',
        'You can continue with ANOTHER new key, or, if you saved the operation file, load it with "Resume a saved recovery operation" on the start page.'));
      actions.append(act(button('Choose another new key', () => ctx.goto(7), 'primary'), 'another'));
      if (signedHere) actions.append(act(button('Go to the submission of this signed operation', () => ctx.goto(10)), 'submit'));
      if (signedHere) msg.append(savePlanAction());
    }
    return h('div', { class: 'card unfinished-plan', 'data-plan-id': u.planId, 'data-state': u.state }, h('h4', null, 'An unfinished plan'), facts, msg, actions);
  };
  const render = (): void => {
    const plans = unfinished();
    replace(list, ...(plans.length ? [h('h3', null, plans.length === 1 ? 'There is an unfinished plan for this account' : `There are ${plans.length} unfinished plans for this account`),
      p('A plan keeps its new key reserved so that no second plan can use it. It is shown here so that you can continue with it or discard it.'), ...plans.map(card)] : []));
    el.hidden = plans.length === 0 && out.childNodes.length === 0;
  };
  const stop = subscribe(() => { if (el.isConnected) render(); }); void stop;
  render();
  return { el, refresh: render, hasPlans: () => unfinished().length > 0 };
}
