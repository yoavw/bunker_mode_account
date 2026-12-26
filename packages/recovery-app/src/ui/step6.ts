// Step 6: choose an action. A restore/discover (read-only), B secure the account (rotation + retirements, guided), C advanced authority management (same planner, free selection).
import { badge, button, details, h, notice, p } from '../dom.ts';
import { P } from '../plan-state.ts';
import type { Mode } from '../plan-state.ts';
import { state } from '../state.ts';

export function createStep6(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void } {
  const gate = h('div', { class: 'live' });
  const mk = (id: string, value: string, title: string, text: string): HTMLElement => {
    const r = h('input', { type: 'radio', name: 'action', id, value }); r.addEventListener('change', () => { P.draft.mode = value === 'secure' ? 'secure' : value === 'advanced' ? 'advanced' : null; chosen = value; render(); });
    return h('div', { class: 'card' }, h('label', { for: id }, r, ' ', h('strong', null, title)), p(text));
  };
  let chosen = '';
  const next = h('div', { class: 'actions' });
  const render = () => {
    next.replaceChildren(
      chosen === 'discover' ? button('Go to: save and resume (public exports)', () => ctx.goto(12), 'primary')
        : chosen === 'secure' || chosen === 'advanced' ? button('Continue: choose the authenticating authority', () => ctx.goto(6), 'primary') : h('span', { class: 'hint' }, 'Choose one of the three options. Nothing is preselected.'));
  };
  const el = h('div', null,
    p('What do you want to do? Nothing below sends or signs anything until you reach the signing step and confirm it there.'), gate,
    h('div', { class: 'radios', role: 'radiogroup', 'aria-label': 'Action' },
      mk('act-discover', 'discover', 'A. Look and understand (read-only)', 'Restore access, see which authorities exist and which you can reach. You already did this in steps 1 to 5; you can export the result.'),
      mk('act-secure', 'secure', 'B. Secure the account', 'Replace the authority you sign with, retire authorities you believe are compromised or possibly exposed, and optionally add new independent authorities. This is the usual choice after a suspected compromise.'),
      mk('act-advanced', 'advanced', 'C. Advanced authority management', 'The same planner with free selection: several additions, several retirements, explicit settings. Only authority changes are possible: this tool never moves funds, upgrades the account or changes anything else.')),
    details('The usual path: replace an authority with a fresh address from another wallet, through a bundler (click to read)', h('ol', { id: 'quick-path' },
      h('li', null, h('strong', null, 'Choose B above. '), 'Steps 1 to 4 (account, node, discovery) are already done when you are here.'),
      h('li', null, h('strong', null, 'Step 7: '), 'choose the active authority you can still reach and sign with (or "an offline signer"). The operation retires it.'),
      h('li', null, h('strong', null, 'Step 8: '), 'paste a FRESH address from another wallet or device that is independent of the keys you are recovering from, tick that you control it, and tick the compromised authorities to retire.'),
      h('li', null, h('strong', null, 'Step 9: '), 'read the review. Step 10: leave "Through a bundler" selected and sign. Step 11: type your bundler\'s address and send; it asks for nothing else (no gas key, no funding). Step 12: verify the result.'))),
    notice('warn', h('strong', null, 'Prefer retiring compromised authorities. '), 'Every authority has equal power; there is no special emergency key. Adding a new authority without retiring a compromised one leaves the compromised one fully able to act.'), next);
  render();
  return { el, refresh() {
    gate.replaceChildren(!state.verified || !state.discovery ? notice('warn', 'Check the account (steps 1 and 2) and discover its authorities (step 4) first: a plan is built only from a checked account.')
      : state.verified.chainIdSource === 'endpoint' ? notice('warn', 'You did not state the chain id in step 1: the tool will not plan against a chain identity it only read from your node.')
      : p(badge('info', 'Checked'), ` Account ${state.verified.account}, the chain is read again at a fresh block whenever a plan is prepared or checked.`));
  } };
}
export type { Mode };
