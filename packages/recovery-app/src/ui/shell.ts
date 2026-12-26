// The page shell. ONE set of step modules and ONE in-memory state, two presentations (R5b):
//   guided (default)   an opening screen and five stages: Find my account / Access my recovery key / Choose new keys and remove compromised ones / Review and recover / Confirm recovery
//   advanced           the original 13-step workflow, unchanged
// The five stages are a presentation layer over the existing step modules: each step's element is moved into the stage that hosts it (an element lives in exactly one place), the technical parts carry
// `adv-only` and are hidden in the guided view, short guidance carries `g-only`. Nothing here signs, sends or decides: every action is the step module's own, with every security check it always had.
import { badge, button, h, notice, p, replace } from '../dom.ts';
import { explainError } from '../errors.ts';
import type { Explained } from '../errors.ts';
import { findAccount } from '../flow.ts';
import { accountStatus, worthDiscovering } from '../account-status.ts';
import { operationState } from '../opstate.ts';
import { P } from '../plan-state.ts';
import { RESUME } from '../signing.ts';
import { notify, state, subscribe } from '../state.ts';
import { shortAddress } from '../format.ts';
import { selectedSubject } from '../submission.ts';
import { runDiscovery } from '../discover.ts';
import { UI, applyFolds, fold, onMode, setGuided } from './mode.ts';
import { createStep1 } from './step1.ts';
import { createStep2 } from './step2.ts';
import { createStep3 } from './step3.ts';
import { createStep4 } from './step4.ts';
import { createStep5 } from './step5.ts';
import { createStep6 } from './step6.ts';
import { createStep7 } from './step7.ts';
import { createStep8 } from './step8.ts';
import { createStep9 } from './step9.ts';
import { createStep10 } from './step10.ts';
import { createStep11 } from './step11.ts';
import { createStep12 } from './step12.ts';
import { createStep13 } from './step13.ts';
import { renderWarnings } from './warnings.ts';
import { createOpening, createResumeScreen, renderAccountResult, renderReach } from './guided.ts';
import { createGuidedSubmit } from './guided-submit.ts';
import { runAction } from './common.ts';

const TITLES: [string, 'offline' | 'network' | 'mixed'][] = [
  ['Identify the account', 'mixed'], ['Check the account', 'network'], ['Reach an authority', 'mixed'], ['Discover authorities', 'network'], ['What it means', 'offline'],
  ['Choose an action', 'offline'], ['Authenticating authority', 'offline'], ['Replacements and retirements', 'mixed'], ['Review', 'network'], ['Sign', 'mixed'], ['Submit', 'network'], ['Verify the result', 'network'], ['Save and resume', 'offline'],
];
const LAST = 12;
const WHERE: Record<string, string> = { offline: 'Works offline', network: 'Needs your node (network)', mixed: 'Partly offline: reading files and keys is offline, reading the chain needs your node' };
const STAGES = ['Find my account', 'Access my recovery key', 'Choose new keys and remove compromised ones', 'Review and recover', 'Confirm recovery'];
type Section = 'review' | 'sign' | 'submit';
/** the stage (and section of the review stage) that shows each of the 13 steps in the guided view */
const STEP_TO_STAGE: [number, Section?][] = [[0], [0], [1], [0], [0], [2], [1], [2], [3, 'review'], [3, 'sign'], [3, 'submit'], [4], [4]];

export function mount(root: HTMLElement): void {
  // =============================================================== the step modules (shared by both views)
  let currentStep = 0, screen: 'open' | 'resume' | number = 'open';
  let approvedPlan: string | null = null;
  const gotoAny = (n: number): void => { if (UI.guided) { const [st, sec] = STEP_TO_STAGE[Math.max(0, Math.min(LAST, n))]!; if (n === 8) approvedPlan = null;   /* a (re)built plan is always reviewed again: an earlier approval of an identical plan hash must not skip the review */ if (n === 9) approvedPlan = P.current?.plan.planHash ?? approvedPlan; showStage(st, sec); } else gotoAdv(n); };
  const accountBox = h('div', { class: 'live', id: 'g-account-box' });
  const s1 = createStep1({ verify: () => s2.run(), find: (btn) => find(btn) });
  const s2 = createStep2({ collect: () => s1.collect(), goto: gotoAny });
  const s3 = createStep3({ defaults: () => s1.defaults() });
  const s4 = createStep4({ goto: gotoAny });
  const s5 = createStep5();
  const s6 = createStep6({ goto: gotoAny });
  const s7 = createStep7({ goto: gotoAny });
  const s8 = createStep8({ goto: gotoAny });
  const s9 = createStep9({ goto: gotoAny });
  const s10 = createStep10({ goto: gotoAny });
  const s11 = createStep11({ goto: gotoAny });
  const s12 = createStep12({ goto: gotoAny });
  const s13 = createStep13({ goto: gotoAny });
  const bodies = [s1.el, s2.el, s3.el, s4.el, s5.el, s6.el, s7.el, s8.el, s9.el, s10.el, s11.el, s12.el, s13.el];
  const refreshers: (() => unknown)[] = [() => s1.refresh(), () => undefined, () => s3.refresh(), () => s4.refresh(), () => s5.refresh(), () => s6.refresh(), () => s7.refresh(), () => s8.refresh(), () => s9.refresh(), () => s10.refresh(), () => s11.refresh(), () => s12.refresh(), () => s13.refresh()];
  const leavers: (undefined | (() => void))[] = []; leavers[10] = () => s11.leave();

  // =============================================================== advanced view (the 13 steps)
  const advPanels: HTMLElement[] = [], advNav: HTMLButtonElement[] = [], advHeads: HTMLElement[] = [], advHosts: HTMLElement[] = [];
  const gotoAdv = (n: number, focus = true): void => {
    const to = Math.max(0, Math.min(LAST, n));
    if (to !== currentStep) leavers[currentStep]?.();
    currentStep = to;
    advPanels.forEach((pn, i) => { pn.hidden = i !== currentStep; });
    advNav.forEach((b, i) => { if (i === currentStep) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
    void refreshers[currentStep]!();
    if (focus) advHeads[currentStep]!.focus();
  };
  const advNavEl = h('nav', { 'aria-label': 'Steps' }, h('ol', { class: 'steps' }, ...TITLES.map(([t], i) => { const b = button(`${i + 1}. ${t}`, () => gotoAdv(i)); advNav.push(b); return h('li', null, b); })));
  TITLES.forEach(([title, where], i) => {
    const hd = h('h2', { tabindex: '-1', id: `step-h-${i}` }, `Step ${i + 1}: ${title}`); advHeads.push(hd);
    const host = h('div', { class: 'step-host' }); advHosts.push(host);
    const pager = h('div', { class: 'actions pager' }, i > 0 ? button('Back', () => gotoAdv(i - 1)) : null, i < LAST ? button('Next step', () => gotoAdv(i + 1)) : null);
    advPanels.push(h('section', { class: 'panel', 'aria-labelledby': `step-h-${i}`, hidden: true }, hd, h('p', { class: 'where' }, badge(where === 'offline' ? 'info' : where === 'network' ? 'warn' : 'unknown', WHERE[where]!)), host, pager));
  });
  const advRoot = h('div', { id: 'advanced-view' }, advNavEl, ...advPanels);

  // =============================================================== guided view
  const place = (el: HTMLElement, host: HTMLElement): void => { if (el.parentNode !== host) host.append(el); };
  const stagePanels: HTMLElement[] = [], stageNav: HTMLButtonElement[] = [], stageHeads: HTMLElement[] = [];
  const gsub = createGuidedSubmit({ goto: (stage) => showStage(stage) });
  const hosts = { s1: h('div'), tech: h('div'), keys: h('div'), s3: h('div'), s7: h('div'), s8: h('div'), s9: h('div'), s10: h('div'), s11: h('div'), s12: h('div'), s13: h('div') };
  const strip = (id: string): HTMLElement => h('div', { class: 'opstrip', id, 'aria-live': 'polite' });
  const strips = [strip('g-opstate-4'), strip('g-opstate-5')];
  const reachBox = h('div', { class: 'live' }), reviewSummary = h('div', { id: 'g-review-summary' });
  const secEls = { review: h('section', { class: 'sub', id: 'g-sec-review', 'aria-label': 'Review' }, h('h3', null, 'Review what will happen'), hosts.s9), sign: h('section', { class: 'sub', id: 'g-sec-sign', 'aria-label': 'Sign' }, h('h3', null, 'Sign'), hosts.s10), submit: h('section', { class: 'sub', id: 'g-sec-submit', 'aria-label': 'Submit' }, h('h3', null, 'Submit'), hosts.s11) };
  const contBtn = button('Continue: access my recovery key', () => showStage(1), 'primary'); contBtn.id = 'g-continue-1';
  const stage1Foot = h('div', { class: 'live', id: 'g-foot-1' });

  // ---- R6a: the account check and the lookup of its keys are ONE step. The lookup runs by itself whenever a verified account has none (after "Find my account", or after the access methods changed);
  // a failed lookup is explained and offers a retry; nothing later is open without a lookup (or, where the lookup is only PARTLY incomplete, the user's explicit acknowledgement).
  let finding = false, discRunning = false, discErr: Explained | null = null, discErrFor: unknown = null, incompleteAck = false;
  const lookupView = (): HTMLElement => {
    if (discRunning || finding) return h('p', { class: 'working', id: 'g-lookup-working' }, 'Looking up the account\'s keys in its history (this can take a moment for a long history)...');
    const x = discErr ?? { title: 'The lookup did not run', detail: 'The account\'s keys have not been looked up yet.', help: [] };
    return h('div', { id: 'account-result', 'data-kind': 'missing-data' }, notice('warn', h('strong', { id: 'account-status', 'data-kind': 'missing-data' }, 'The account looks genuine, but its keys could not be looked up.'), h('p', null, h('strong', null, x.title), ' ', x.detail), x.help.length ? h('ul', null, ...x.help.map((l) => h('li', null, l))) : null,
      p('This is a problem with reading data, not a finding about the account. Nothing can be planned without the keys.')), h('div', { class: 'actions' }, (() => { const b = button('Try the lookup again', () => { discErr = null; void ensureDiscovery(); }, 'primary'); b.id = 'g-lookup-retry'; return b; })()));
  };
  /** runs the SAME discovery as the engineering view, read-only; never started twice at once; a failure is remembered (no automatic retry loop) until the user retries or the account changes */
  const ensureDiscovery = async (): Promise<void> => {
    const v = state.verified; if (!v || state.discovery || discRunning || finding || !worthDiscovering(v)) return;
    if (discErr && discErrFor === v) return;
    discRunning = true; discErr = null; discErrFor = null; refreshGuided();
    try { const d2 = await runDiscovery(v, state, {}); if (state.verified === v) { state.discovery = d2; notify(); s4.show(d2); } }
    catch (e) { discErr = explainError(e); discErrFor = v; }
    finally { discRunning = false; refreshGuided(); }
  };
  const reachView = (): HTMLElement => renderReach(state.verified && !state.discovery && worthDiscovering(state.verified) ? lookupView() : null);
  const refreshGuided = (): void => { if (!UI.guided) return; if (screen === 0) renderStage1(); else if (screen === 1) replace(reachBox, reachView()); updateNav(); };
  /** stages 2 and 3 are open only with a lookup of the account's keys (done, or partly incomplete and acknowledged) */
  const gateOpen = (): boolean => { const v = state.verified, d = state.discovery; if (!v || !d) return false; const st = accountStatus(v, d); return st.canContinue || (st.kind === 'missing-data' && incompleteAck); };
  const gateReason = (): string => !state.verified ? 'Find the account first.' : !state.discovery ? 'The account\'s keys have not been looked up yet.' : 'The lookup of the account\'s keys is incomplete: acknowledge it on the first stage to continue.';
  const updateNav = (): void => { stageNav.forEach((b, k) => { const blocked = (k === 1 || k === 2) && !gateOpen(); b.disabled = blocked; if (blocked) b.title = gateReason(); else b.removeAttribute('title'); }); };
  const renderStage1 = (): void => {
    const v = state.verified, d = state.discovery;
    if (!v) { replace(accountBox); replace(stage1Foot); updateNav(); return; }
    if (!d && worthDiscovering(v)) { replace(accountBox, lookupView()); replace(stage1Foot); updateNav(); if (!discRunning && !(discErr && discErrFor === v)) void ensureDiscovery(); return; }
    const st = accountStatus(v, d);
    const partial = !!d && st.kind === 'missing-data';
    // a lookup that returned but could not read everything: retry, or (explicitly) continue knowing it is incomplete
    const ackBox = partial ? h('div', { class: 'card', id: 'g-incomplete' }, h('div', { class: 'actions' }, (() => { const b = button('Find my account again', (e) => void find(e.currentTarget as HTMLButtonElement), 'primary'); b.id = 'g-find-again'; return b; })()),
      (() => { const cb = h('input', { type: 'checkbox', id: 'g-incomplete-ack' }); (cb as HTMLInputElement).checked = incompleteAck; cb.addEventListener('change', () => { incompleteAck = (cb as HTMLInputElement).checked; renderStage1(); });
        return h('div', { class: 'field' }, h('label', { for: 'g-incomplete-ack' }, cb, ' I understand that the lookup of the account\'s keys is incomplete: keys the tool could not read may exist. Continue anyway (the plan is still checked against the chain).')); })()) : null;
    replace(accountBox, renderAccountResult(v, d), ackBox);
    const ok = gateOpen(); contBtn.disabled = !ok;
    hosts.s1.querySelector('#find-account')?.classList.toggle('primary', !ok);   // ONE obvious primary action: once the account is found it is "Continue"
    replace(stage1Foot, h('div', { class: 'actions' }, contBtn), ok ? null : h('p', { class: 'reason', id: 'g-continue-reason' }, partial ? 'To continue: look again, or tick the acknowledgement above.' : st.kind === 'verified' ? '' : 'The account could not be confirmed, so the next stage stays closed. Correct what you entered and try again.'));
    updateNav();
  };
  /** the guided "find my account": the SAME identity checks and discovery as steps 2 and 4, run automatically; only the presentation of the result differs */
  const find = async (btn: HTMLButtonElement): Promise<void> => {
    btn.disabled = true; btn.setAttribute('aria-busy', 'true'); incompleteAck = false; discErr = null; discErrFor = null; finding = true;
    try {
      const input = s1.collect();
      if (input.chainId === undefined) throw new Error('Enter the network (chain id) the account lives on. The tool does not guess it from your node.');
      replace(accountBox, h('p', { class: 'working' }, 'Checking the network and the account on your node...')); replace(stage1Foot);
      await findAccount(input, { verified: (v) => s2.show(v), discovered: (d) => s4.show(d), progress: (m) => replace(accountBox, h('p', { class: 'working' }, m)) });
      renderStage1();
    } catch (e) {
      // an actual failure (typing mistake, node unreachable, CORS, bad answer): the "could not complete" class, with the plain explanation and the remedy
      const x = explainError(e); replace(stage1Foot);
      // the identity checks passed but the key lookup itself failed: the account stays verified and only the lookup is retried
      if (state.verified && worthDiscovering(state.verified) && !state.discovery) { discErr = x; discErrFor = state.verified; renderStage1(); return; }
      replace(accountBox, h('div', { id: 'account-result', 'data-kind': 'missing-data' }, notice('warn', h('strong', { id: 'account-status', 'data-kind': 'missing-data' }, 'The check could not be completed.'), h('p', null, h('strong', null, x.title), ' ', x.detail), x.help.length ? h('ul', null, ...x.help.map((l) => h('li', null, l))) : null, p('This is a problem with reading data, not a finding about the account.'))));
    } finally { finding = false; btn.disabled = false; btn.removeAttribute('aria-busy'); }
  };

  const guidedNav = h('nav', { 'aria-label': 'Recovery stages', id: 'g-nav' }, h('ol', { class: 'stages' }, ...STAGES.map((t, i) => { const b = button(`${i + 1}. ${t}`, () => showStage(i)); stageNav.push(b); return h('li', null, b); })));
  const stageBody: HTMLElement[][] = [
    [h('p', { class: 'lead' }, 'Find the account and see which keys it has.'), hosts.s1, accountBox, stage1Foot, fold('Technical details of these checks', hosts.tech), fold('All keys found and whether you can reach them', hosts.keys)],
    [h('p', { class: 'lead' }, 'Connect the key you can still use. It is used to sign the recovery, so it needs to be one of the account\'s active keys.'), reachBox, hosts.s3, hosts.s7],
    [h('p', { class: 'lead' }, 'Pick the new key and decide which existing keys to retire. Every active key has the same power over the account.'), hosts.s8],
    [strips[0]!, reviewSummary, secEls.review, secEls.sign, secEls.submit],
    [strips[1]!, hosts.s12, fold('Save or export your records', hosts.s13)],
  ];
  STAGES.forEach((title, i) => {
    const hd = h('h2', { tabindex: '-1', id: `stage-h-${i}` }, `${i + 1}. ${title}`); stageHeads.push(hd);
    stagePanels.push(h('section', { class: 'panel stage', 'aria-labelledby': `stage-h-${i}`, 'data-stage': String(i + 1), hidden: true }, hd, ...stageBody[i]!,
      h('div', { class: 'actions pager' }, i > 0 ? button('Back', () => showStage(i - 1)) : button('Back to the start', () => showScreen('open')))));
  });

  // R6a: ONE section of the "Review and recover" stage at a time. review -> (approval) -> sign -> (signature) -> submit. A finished part collapses into a one-line summary with "Change".
  const phase4 = (): Section => {
    const resumed = !!RESUME.view, subj = selectedSubject(), cur = P.current;
    const signedForCur = !!cur && !!subj && subj.planHash.toLowerCase() === cur.plan.planHash.toLowerCase();
    if ((!cur && subj) || signedForCur) return 'submit';
    if (resumed || (cur && approvedPlan === cur.plan.planHash)) return 'sign';
    return 'review';
  };
  const sync4 = (): void => {
    const ph = phase4(), cur = P.current;
    secEls.review.hidden = ph !== 'review'; secEls.sign.hidden = ph !== 'sign';
    const wasHidden = secEls.submit.hidden; secEls.submit.hidden = ph !== 'submit'; if (wasHidden && ph === 'submit') gsub.refresh();   // the submit screen appears when a signed operation exists (signed here or resumed)
    replace(reviewSummary, ph === 'sign' && cur ? h('div', { class: 'summaryline', id: 'g-review-line' }, h('span', null, h('strong', null, 'Plan reviewed and approved. '), `Replaces ${shortAddress(cur.plan.authenticator.address)} with ${shortAddress(cur.plan.replacement.address)}.`), button('Change', () => { approvedPlan = null; sync4(); s9.refresh(); }, 'link')) : null);
  };
  const syncStrips = (): void => { const o = operationState(); for (const s of strips) replace(s, h('p', { class: 'opstate', 'data-phase': o.phase }, h('strong', null, 'Status: '), o.label, '. ', h('span', { class: 'hint' }, o.detail))); };

  const openingEl = createOpening({ recover: () => showStage(0), resume: () => showScreen('resume') });
  const resumeScreen = createResumeScreen({ s1, showVerification: (v) => s2.show(v), resumeUnsigned: (t, s) => s10.resume(t, s), go: (st, sec) => showStage(st, sec), back: () => showScreen('open') });
  const screens: Record<string, HTMLElement> = { open: h('section', { class: 'panel', hidden: true }, openingEl), resume: h('section', { class: 'panel', hidden: true }, resumeScreen.el) };

  function showScreen(name: 'open' | 'resume'): void {
    screen = name; for (const [k, el] of Object.entries(screens)) el.hidden = k !== name; stagePanels.forEach((pn) => { pn.hidden = true; }); stageNav.forEach((b) => b.removeAttribute('aria-current'));
    guidedNav.hidden = true; if (name === 'resume') resumeScreen.show();
    (name === 'open' ? root.querySelector<HTMLElement>('#open-h') : root.querySelector<HTMLElement>('#resume-h'))?.focus();
  }
  function showStage(i: number, section?: Section): void {
    if (typeof screen === 'number' && screen === 3 && i !== 3) gsub.leave();
    if ((i === 1 || i === 2) && !gateOpen()) { i = 0; section = undefined; }   // R6a: no later stage without the lookup of the account's keys
    screen = i; for (const el of Object.values(screens)) el.hidden = true; guidedNav.hidden = false;
    stagePanels.forEach((pn, k) => { pn.hidden = k !== i; }); stageNav.forEach((b, k) => { if (k === i) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
    if (i === 0) { s1.refresh(); renderStage1(); void s5.refresh(); }
    if (i === 1) { s3.refresh(); s7.refresh(); replace(reachBox, reachView()); }
    if (i === 2) s8.refresh();
    if (i === 3) { s9.refresh(); s10.refresh(); sync4(); if (phase4() === 'submit') gsub.refresh(); }
    if (i === 4) { s12.refresh(); s13.refresh(); s12.autoVerify(); }
    syncStrips();
    const target = i === 3 && section ? secEls[section].querySelector<HTMLElement>('h3') : stageHeads[i]!;
    if (target) { target.tabIndex = -1; target.focus(); }
  }

  // =============================================================== layout: where each step module's element lives in the current view
  const layout = (): void => {
    if (UI.guided) {
      place(s1.el, hosts.s1); place(s2.el, hosts.tech); place(s4.el, hosts.tech); place(s5.el, hosts.keys); place(s3.el, hosts.s3); place(s7.el, hosts.s7); place(s8.el, hosts.s8); place(s9.el, hosts.s9); place(s10.el, hosts.s10); place(gsub.el, hosts.s11); place(s12.el, hosts.s12); place(s13.el, hosts.s13);
    } else bodies.forEach((el, i) => place(el, advHosts[i]!));
  };

  // =============================================================== header, mode switch, mount
  const toggle = button('Advanced mode', () => setMode(!UI.guided)); toggle.id = 'mode-toggle';
  const header = h('header', null, h('h1', null, 'Bunker Mode recovery tool'),
    h('p', { class: 'lead g-only' }, 'Recover access to a Bunker Mode account: replace lost or compromised keys with new ones. The tool checks everything against the blockchain itself. ', h('strong', null, 'Nothing is sent until you have reviewed and signed. Reads go to the node you type; the signed operation goes to the bundler you type, or, if you choose to pay with your own wallet, to that wallet, which may pass it on to its own services.')),
    h('p', { class: 'lead adv-only' }, 'Look at a Bunker Mode account, find out which keys can act for it, and prepare, sign, submit and verify a recovery operation that replaces or retires keys. ', h('strong', null, 'Sending is explicit: only after you review and sign, and only to the bundler or node you type, or to your own wallet if you choose to pay with it (a wallet may pass the signed operation on to its own services).')),
    h('ul', { class: 'facts-inline' }, h('li', null, 'Stores nothing in your browser.'), h('li', null, 'Contacts only the node, bundler or wallet you choose.'), h('li', null, 'Use a computer you trust.')), h('div', { class: 'actions modebar' }, toggle));
  const warnings = h('div', { id: 'warnings-host' }, renderWarnings());
  subscribe(() => { const open = warnings.querySelector('details')?.open; warnings.replaceChildren(renderWarnings()); if (open) warnings.querySelector('details')!.open = true; });
  const guidedRoot = h('div', { id: 'guided-view' }, guidedNav, screens.open!, screens.resume!, ...stagePanels);

  function setMode(guided: boolean): void {
    setGuided(guided);
  }
  onMode(() => {
    root.dataset.mode = UI.guided ? 'guided' : 'advanced';
    toggle.textContent = UI.guided ? 'Advanced mode: all 13 steps' : 'Back to the guided recovery';
    guidedRoot.hidden = !UI.guided; advRoot.hidden = UI.guided;
    layout(); applyFolds(root);
    if (UI.guided) {
      // coming from the 13-step view with an account already checked: continue in the stage that shows the step the user was on
      if (screen === 'open' && state.verified) { const [st, sec] = STEP_TO_STAGE[currentStep]!; showStage(st, sec); }
      else if (typeof screen === 'number') showStage(screen); else showScreen(screen);
    } else { gsub.leave(); s11.leave(); gotoAdv(currentStep, false); }
  });
  subscribe(() => {
    if (!UI.guided) return;
    if (screen === 0) { if (!state.verified) renderStage1(); }
    if (screen === 3) sync4(); syncStrips();
    // the access methods changed (a key, a device or a wallet was added): the lookup of the account's keys is redone by itself (read-only; nothing the user entered is touched)
    if (typeof screen === 'number' && screen < 3 && state.verified && !state.discovery && !finding) void ensureDiscovery();
    updateNav();
    if (screen === 1) { replace(reachBox, reachView()); s7.refresh(); }
  });
  window.addEventListener('pagehide', () => { s11.leave(); gsub.leave(); });

  root.dataset.mode = 'guided';
  root.append(header, warnings, guidedRoot, advRoot);
  document.querySelector('#loading')?.remove();
  // the deep link #advanced opens the 13-step view directly (state is shared, so switching loses nothing)
  const wantAdvanced = typeof location !== 'undefined' && location.hash === '#advanced';
  UI.guided = true; layout(); advRoot.hidden = true; toggle.textContent = 'Advanced mode: all 13 steps'; showScreen('open');
  if (wantAdvanced) setMode(false);
}
