// Step 8: replacements (mandatory rotation replacement + optional additions), what to retire, and the plan check. The planner's refusals (ALL of them) and its lock-out result are
// shown in plain words. Nothing is signed here.
import { crossOutcome, platformRpcClient, strictAddress } from '@bunker/recovery-core';
import type { Plan } from '@bunker/recovery-core/plan';
import { badge, button, details, field, h, input, notice, p, replace } from '../dom.ts';
import { labelsFor } from '../discover.ts';
import { resolveEndpoint } from '../chain.ts';
import { adoptPlan, buildFromDraft, controlsForOthers, exposureOf, lc, newSlot, P } from '../plan-state.ts';
import { notify, state } from '../state.ts';
import { refusalLine } from '../words.ts';
import { createChooser } from './chooser.ts';
import { liveRegion, runAction } from './common.ts';
import { UI, adv, at, gOnly } from './mode.ts';
import { EQUAL_AUTHORITY_PLAIN } from '../words.ts';
import { createUnfinishedPanel } from './unfinished.ts';

export function renderLockout(plan: Plan): HTMLElement {
  const lo = plan.lockout;
  return h('div', null, h('h4', null, 'What this plan leaves behind (among the authorities the tool found)'),
    h('ul', null, h('li', null, `${lo.activeAfter.length} authorit${lo.activeAfter.length === 1 ? 'y' : 'ies'} active afterwards: `, h('span', { class: 'mono addr' }, lo.activeAfter.join(', ') || 'none')),
      h('li', null, `${lo.controllableAfter.length} of them with a control path: `, h('span', { class: 'mono addr' }, lo.controllableAfter.map((c) => `${c.address} (${c.kind}, ${c.strength})`).join(', ') || 'none')),
      h('li', null, 'Basis of your future control: ', lo.assurance === 'verified' ? 'a verified control path' : lo.assurance === 'pending' ? 'a generated key whose backup is not verified yet' : 'only your own statement (a claim)')),
    notice('warn', lo.note));
}

export function createStep8(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void } {
  const repBox = h('div'), addBox = h('div'), retBox = h('div'), result = liveRegion(), ackBox = h('div'), head = h('div', { class: 'live' }), listsBox = gOnly(h('div', { class: 'live', id: 'key-lists' }));
  /** R5b: what happens to every key the discovery found: stays active / retired automatically (the signing key) / retired because the user chose it. Presentation of the draft only. */
  const renderLists = () => {
    const d = state.discovery, a = P.draft.authenticator; if (!d || !UI.guided) { replace(listsBox); return; }
    const active = d.authorities.filter((x) => x.state === 1).map((x) => x.address);
    const chosen = active.filter((x) => P.draft.retirements.has(lc(x)) && !(a && lc(x) === lc(a.address)));
    const stays = active.filter((x) => !(a && lc(x) === lc(a.address)) && !P.draft.retirements.has(lc(x)));
    const ul = (xs: readonly string[], none: string) => (xs.length ? h('ul', { class: 'plain' }, ...xs.map((x) => h('li', null, h('span', { class: 'mono addr' }, x)))) : p(none));
    replace(listsBox, h('h3', null, 'What happens to the keys found'),
      h('div', { class: 'cols' },
        h('section', { id: 'list-stays' }, h('h4', null, 'Stay active'), ul(stays, 'none'), stays.length ? h('p', { class: 'hint' }, 'These keep full power over the account.') : null),
        h('section', { id: 'list-auto' }, h('h4', null, 'Retired automatically'), a ? ul([a.address], 'none') : p('Choose the signing key first.'), p(h('span', { class: 'hint' }, 'The key you sign with is always retired by the operation.'))),
        h('section', { id: 'list-chosen' }, h('h4', null, 'Retired because you chose it'), ul(chosen, 'none'))),
      notice('unknown', EQUAL_AUTHORITY_PLAIN));
  };
  const siblings = () => [P.draft.replacement, ...P.draft.additions];
  let repShown: unknown = null; let addShown: unknown[] = [];
  const renderAdds = () => {
    addShown = [...P.draft.additions];
    replace(addBox, ...P.draft.additions.map((s) => createChooser(s, { role: 'addition', changed: () => notify(), remove: () => { s.generated?.release(); P.draft.additions = P.draft.additions.filter((x) => x !== s); renderAdds(); }, siblings })));
  };
  const renderRet = () => {
    const d = state.discovery, a = P.draft.authenticator;
    if (!d) { replace(retBox, notice('warn', 'Run discovery first.')); return; }
    const cands = d.authorities.filter((x) => x.state === 1 && !(a && lc(x.address) === lc(a.address)));
    const held = new Set(controlsForOthers(a?.address ?? '').map((c) => lc(c.address)));
    replace(retBox, cands.length === 0 ? p('There is no other active authority that could be retired.') : h('div', null, ...cands.map((x) => {
      const id = `ret-${lc(x.address).slice(2, 10)}`; const cb = h('input', { type: 'checkbox', id, ...(P.draft.retirements.has(lc(x.address)) ? { checked: true } : {}) });
      cb.addEventListener('change', () => { if ((cb as HTMLInputElement).checked) P.draft.retirements.add(lc(x.address)); else P.draft.retirements.delete(lc(x.address)); renderLists(); });
      const ex = exposureOf(x.address), l = labelsFor(x.address, state);
      return h('div', { class: 'field' }, h('label', { for: id }, cb, ' Retire ', h('span', { class: 'mono addr' }, x.address)),
        h('p', { class: 'hint' }, held.has(lc(x.address)) ? 'You can reach it with what you provided. ' : 'Nothing you provided reaches it. ', l.paths.length ? `Path: ${l.paths.join(', ')}. ` : '', ex && ex.level ? `Recorded exposure: ${ex.level}. ` : 'No exposure recorded (this does not mean none). '));
    })), p('The signing authority is retired automatically by the rotation: you do not need to tick it. Retiring a known compromised authority is possible even if discovery is incomplete, but the plan then does NOT secure the account: undiscovered authorities cannot be excluded.'));
    // a key to retire that the discovery did not list (an incomplete history, or a key you know by its address): it can be added by address, and it stays visible and removable
    const listed = new Set(cands.map((x) => lc(x.address)));
    const extra = [...P.draft.retirements].filter((x) => !listed.has(x) && !(a && lc(a.address) === x));
    const addIn = input({ placeholder: '0x... a key of this account to retire' }); addIn.id = 'ret-extra-address'; const addOut = h('div', { class: 'live', id: 'ret-extra-out' });
    const addBtn2 = button('Add this key to the retirement list', () => { try { const ad = strictAddress(addIn.value.trim(), 'the key to retire'); if (a && lc(ad) === lc(a.address)) { replace(addOut, notice('info', 'That is the signing key: it is retired automatically.')); return; } P.draft.retirements.add(lc(ad)); addIn.value = ''; renderRet(); renderLists(); } catch (e) { replace(addOut, notice('warn', (e as Error).message)); } }); addBtn2.id = 'ret-extra-add';
    retBox.append(...extra.map((x) => { const id = `ret-${x.slice(2, 10)}`; const cb = h('input', { type: 'checkbox', id, checked: true }); cb.addEventListener('change', () => { if ((cb as HTMLInputElement).checked) P.draft.retirements.add(x); else P.draft.retirements.delete(x); renderLists(); });
      return h('div', { class: 'field' }, h('label', { for: id }, cb, ' Retire ', h('span', { class: 'mono addr' }, x)), h('p', { class: 'hint' }, 'Added by address: the discovery did not list it as active. The plan is checked as usual before anything can be signed.')); }),
      h('div', { class: 'field' }, h('label', { for: 'ret-extra-address' }, 'A key the list above does not show (for example when the history could not be read completely)'), addIn, h('div', { class: 'actions' }, addBtn2), addOut));
  };
  const renderAcks = () => {
    const d = state.discovery; const have = (k: string) => P.draft.acks.some((x) => x.kind === k);
    const mk = (kind: 'unresolved-canonicality' | 'uncertain-authenticator' | 'primary-alone', id: string, label: string, text: string) => { const cb = h('input', { type: 'checkbox', id, ...(have(kind) ? { checked: true } : {}) }); cb.addEventListener('change', () => { P.draft.acks = P.draft.acks.filter((x) => x.kind !== kind); if ((cb as HTMLInputElement).checked) P.draft.acks.push({ kind, text }); }); return h('div', { class: 'field' }, h('label', { for: id }, cb, ` ${label}`)); };
    const cross = d ? crossOutcome(d) : 'not-configured';
    replace(ackBox,
      cross === 'unavailable' ? notice('warn', h('strong', null, 'The second node was unavailable. '), 'The independent cross-check was NOT completed, so the discovery is unresolved. You can continue with the first node alone, knowing that nothing but that node vouches for the history.', mk('primary-alone', 'ack-primary-alone', 'Continue with the primary node ALONE: I understand the independent cross-check was not completed.', 'The user explicitly continued with the primary endpoint alone: the configured second endpoint was unavailable and the independent cross-check was not completed.')) : null,
      cross === 'disagreement' ? notice('fail', h('strong', null, 'The second node DISAGREES with the first. '), 'This cannot be acknowledged away and no plan can be built from this discovery. Run the check and discovery again with endpoints you trust.') : null,
      d?.canonicality === 'unresolved' ? notice('warn', 'The pinned block could not be re-checked after discovery.', mk('unresolved-canonicality', 'ack-canon', 'I accept that the pinned block is unresolved and continue anyway.', 'The user accepted that the canonicality of the pinned block is unresolved.')) : null,
      P.lastBuildFailure?.includes('authenticator-uncertain-outcome') || have('uncertain-authenticator') ? notice('warn', 'An earlier signing attempt with this authority was uncertain.', mk('uncertain-authenticator', 'ack-uncertain', 'I understand an earlier signature by this authority may exist, and I still want a DIFFERENT plan with it.', 'The user acknowledged an earlier uncertain signing attempt with this authority and asked for a different plan.')) : null);
  };
  const reqFallback = h('input', { type: 'checkbox', id: 'require-fallback' }); reqFallback.addEventListener('change', () => { P.draft.requireFallback = (reqFallback as HTMLInputElement).checked; });
  const sched = h('select', { id: 'gas-schedule' }, h('option', { value: 'prague' }, 'Ethereum Prague rules (verification gas 120 000)'), h('option', { value: 'eip8037' }, 'Amsterdam / EIP-8037 state gas (verification gas 400 000)'), h('option', { value: 'other' }, 'Other: I enter the verification gas limit'));
  sched.addEventListener('change', () => { P.draft.gas.schedule = (sched as HTMLSelectElement).value; });
  const vgl = input({ inputmode: 'numeric', placeholder: 'only for "Other"' }); vgl.addEventListener('input', () => { P.draft.gas.verificationGasLimit = vgl.value; });
  const bundler = input({ placeholder: 'optional bundler endpoint https://...' }); bundler.addEventListener('input', () => { P.draft.bundler = bundler.value; });

  const build = button('Build and check the plan', (e) => runAction(e.currentTarget as HTMLButtonElement, result, 'Reading the chain and checking every rule (nothing is signed or sent)...', async () => {
    renderAcks();
    // R6a (guided): the address checks of the replacement slots run by themselves as part of building (the planner then repeats them as part of its own refusals); no separate "check" click exists
    if (UI.guided) for (const f of repBox.querySelectorAll('fieldset.chooser')) f.dispatchEvent(new Event('recheck'));
    const r = await buildFromDraft((u) => platformRpcClient(resolveEndpoint(u)));
    renderAcks();
    if ('problem' in r) { replace(result, notice('warn', r.problem)); return; }
    if (!r.ok) { replace(result, notice('fail', h('strong', null, 'The plan was refused. Nothing can be signed.'), h('ul', null, ...r.refusals.map((x) => h('li', null, refusalLine(x)))))); renderAcks(); return; }
    const held = await adoptPlan(r.plan);
    replace(result, notice('info', h('strong', null, 'The plan passed the planner. '), `It changes ${1 + r.plan.additions.length} authorit${1 + r.plan.additions.length === 1 ? 'y' : 'ies'} to active and ${r.plan.retirements.length + 1} to retired. Nothing was signed or sent.`),
      renderLockout(r.plan), r.warnings.length ? h('ul', null, ...r.warnings.map((w) => h('li', null, w))) : null,
      held.verification && !held.verification.ok ? notice('fail', 'The independent verification failed: ', h('ul', null, ...held.verification.failures.map((f) => h('li', null, f.detail)))) : null,
      h('div', { class: 'actions' }, button('Continue: review the plan', () => ctx.goto(8), 'primary')));
    // R6a (guided): a plan that passed the planner AND its independent verification goes straight to the review; a failed verification stays here with its reasons
    const unbacked = [P.draft.replacement, ...P.draft.additions].filter((sl) => sl.method === 'generated' && sl.choice && !P.backups.isVerified(sl.choice.address));
    if (UI.guided && unbacked.length) result.append(notice('warn', h('strong', { id: 'g-backup-pending' }, 'Signing stays closed until the saved backup of the generated key is verified. '), 'Create the backup file, save it, then select the SAVED file above and verify it. Then build the plan again.'));
    else if (UI.guided && held.verification?.ok) ctx.goto(8);
  }), 'primary');

  const addBtn = button('Add another authority', () => { P.draft.additions.push(newSlot()); renderAdds(); });
  const unfinishedPanel = createUnfinishedPanel({ goto: ctx.goto, pfx: 's8-' });   // R6b
  const el = h('div', null, head, unfinishedPanel.el,
    p('Choose the authority that REPLACES the one that signs. The simplest way is to paste a fresh address from a wallet or device you control. The tool never keeps a replacement key for you.'),
    h('h3', null, '1. The mandatory replacement'), repBox,
    h('h3', null, '2. Authorities to retire'), p(`Prefer retiring authorities you believe are compromised or possibly exposed. They are listed from the discovery (${at(4, 'stage 1')}).`), retBox, listsBox,
    adv(details('3. Optional: add more authorities', p('Additional independent authorities (for example an emergency authority on another device). Each needs the same eligibility checks.'), addBox, h('div', { class: 'actions' }, addBtn))),
    adv(details('Advanced settings', h('div', { class: 'field' }, h('label', { for: 'require-fallback' }, reqFallback, ' Require that another independent authority (besides the replacement) stays active and reachable by me')),
      field('gas-schedule', 'Gas schedule of the chain', sched, 'Verification gas is never lowered by an estimate.').wrap, field('gas-vgl', 'Verification gas limit (only for "Other")', vgl).wrap,
      field('bundler', 'Bundler endpoint (optional)', bundler, 'Used only to raise gas estimates, with a throw-away dummy signature of an ephemeral key (never your real signature). It is separate from the bundler you submit to in step 11. The local server\'s /bundler path forwards no estimation method, so with the local server leave this empty: fixed conservative limits are used.').wrap)),
    ackBox, h('div', { class: 'actions' }, build), result);
  return { el, refresh() {
    replace(head, !state.discovery ? notice('warn', `Check the account and run discovery first (${at(4, 'stage 1')}).`) : !P.draft.authenticator ? notice('warn', `Choose the authenticating authority first (${at(7, 'stage 2')}).`) : p('Authenticating authority: ', h('span', { class: 'mono addr' }, P.draft.authenticator.address), badge('info', P.draft.authenticator.label)));
    if (repShown !== P.draft.replacement) { repShown = P.draft.replacement; replace(repBox, createChooser(P.draft.replacement, { role: 'replacement', changed: () => notify(), siblings })); }
    if (addShown.length !== P.draft.additions.length || addShown.some((x, i) => x !== P.draft.additions[i])) renderAdds();
    renderRet(); renderAcks(); renderLists(); unfinishedPanel.refresh();
    (reqFallback as HTMLInputElement).checked = P.draft.requireFallback; (sched as HTMLSelectElement).value = P.draft.gas.schedule; vgl.value = P.draft.gas.verificationGasLimit; bundler.value = P.draft.bundler;
  } };
}
