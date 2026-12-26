// R4b: RESUME an UNSIGNED operation artifact after the page was closed and reopened (R4 review section 1). It needs no original browser session, no checkpoint and no storage: only the file, the account
// check (steps 1 and 2) and this panel. BEFORE any signer is touched the panel (1) runs the authority discovery of THIS session, (2) runs the independent verification of the core (`resumeUnsignedOperation`:
// artifact consistency, chain binding, chain id / genesis / EntryPoint, authority state, replacement eligibility, exposure evidence, and a REAL lock-out analysis computed from the discovery), (3) shows
// the result and (4) asks for an explicit authorization: the exact statement of the reviewed operation and, for a replacement with recorded exposure, the exact binding of the current evidence.
// Nothing here signs or sends anything; the signing buttons of step 10 stay disabled until the authorization is given.
import type { Risk } from '@bunker/recovery-core/submit';
import { badge, button, details, field, h, notice, p, replace, textarea } from '../dom.ts';
import { adv, fold, gOnly } from './mode.ts';
import { explainError } from '../errors.ts';
import { runDiscovery } from '../discover.ts';
import { adoptResumedPlan, lc, P } from '../plan-state.ts';
import type { AuthChoice } from '../plan-state.ts';
import { RESUME, authorizeResumed, peekArtifact, resumeUnsigned, revokeResumeAuthorization } from '../signing.ts';
import type { ResumeView } from '../signing.ts';
import { notify, state } from '../state.ts';
import { STALE_WORDS } from '../words.ts';
import { liveRegion, runAction } from './common.ts';
import { renderRisk } from './step11.ts';
import { renderReview } from './step9.ts';
import { renderLockout } from './step8.ts';
import { review } from '@bunker/recovery-core/plan';

const VERDICT: Record<string, { tone: 'info' | 'warn' | 'fail'; label: string; text: string }> = {
  reviewable: { tone: 'info', label: 'Verified and ready for your review', text: 'The file is consistent, bound to this account and chain, and the chain checks below passed just now. Nothing has been signed or requested.' },
  'needs-risk-confirmation': { tone: 'warn', label: 'Verified, but a risk needs your explicit confirmation', text: 'The operation passed the checks, but an authority it would authorize has recorded exposure evidence. You must confirm that specific risk below before signing.' },
  stale: { tone: 'warn', label: 'STALE: this operation can no longer be signed', text: 'The chain or the session has moved on (see the reasons). Nothing was signed. The signing authority stays recorded as possibly exposed because the package was exported. If the operation already ran, verifying the result needs the signed operation; otherwise build a new plan.' },
  invalid: { tone: 'fail', label: 'INVALID: not usable', text: 'The file does not verify for this account and chain, or a check failed. Nothing was signed or requested.' },
  'already-signed': { tone: 'warn', label: 'This file already carries a signature', text: 'It is not an unsigned package. To submit it, use "Resume a saved recovery operation" on the start page.' },
};

export function createResumePanel(ctx: { goto(n: number): void; adopted(): void }): { el: HTMLElement; refresh(): void; run(text: string, source: string): Promise<void> } {
  const file = h('input', { type: 'file', accept: '.json,application/json', id: 'resume-unsigned-file' }), text = textarea(4); text.id = 'resume-unsigned-text';
  const out = liveRegion(), view = h('div', { class: 'live', id: 'resume-unsigned-view' });
  let current: ResumeView | null = null;

  const signerOptions = (v: ResumeView): AuthChoice[] => {
    const addr = v.review.operation?.authenticator; if (!addr) return [];
    const opts: AuthChoice[] = [];
    for (const r of state.access) for (const e of r.entries) if (lc(e.address) === lc(addr)) opts.push({ address: addr, kind: r.kind, accessId: r.id, ...(e.path ? { path: e.path } : {}), label: r.label });
    // devices and wallets already connected first, then the offline signer (the usual reason to resume an UNSIGNED file), then the keys typed here
    opts.push({ address: addr, kind: 'offline', label: 'An offline signer (I sign elsewhere and bring the signature back)' }, { address: addr, kind: 'private-key', label: 'A private key I will type' }, { address: addr, kind: 'keystore', label: 'A keystore file I will choose' });
    return opts;
  };

  const renderView = () => {
    const v = current; if (!v) { replace(view); return; }
    const r = v.review; const w = VERDICT[r.verdict]!;
    const rows: (Node | null)[] = [notice(w.tone, h('strong', null, `${w.label}. `), w.text)];
    rows.push(fold('How this file was verified', h('dl', { class: 'facts' }, 
      h('dt', null, 'File'), h('dd', null, v.source),
      h('dt', null, 'Bound to this account and chain'), h('dd', { 'data-q': 'binding' }, r.binding.matches ? badge('info', 'yes') : badge('fail', `NO (${r.binding.mismatches.join(', ') || 'unknown'})`)),
      h('dt', null, 'File consistent (shape, userOpHash, plan hash recomputed)'), h('dd', { 'data-q': 'contents' }, r.contents.shapeOk && r.contents.hashMatches && r.contents.planHashMatches ? badge('info', 'yes') : badge('fail', `NO${r.contents.reasons.length ? `: ${r.contents.reasons.map((x) => x.code).join(', ')}` : ''}`)),
      h('dt', null, 'Authorities discovered in this page'), h('dd', null, v.discoveryBlock !== null ? `yes, read at block ${v.discoveryBlock}` : 'NO: the lock-out analysis was not repeated (run the discovery with the button above)'),
      h('dt', null, 'The signing authority is recorded as possibly exposed'), h('dd', null, r.authenticatorExposure.length ? 'yes: the package was exported, so a signature may exist outside this page' : 'no evidence recorded'))));
    if (r.operation) {
      const o = r.operation;
      rows.push(h('h4', null, 'What this operation does (decoded from its calldata, not from the file\'s own summary)'),
        h('dl', { class: 'facts', id: 'resume-operation' }, h('dt', null, 'To be signed by (retired by the operation)'), h('dd', { class: 'mono addr' }, o.authenticator), h('dt', null, 'Replacement authority (activated)'), h('dd', { class: 'mono addr' }, o.replacement),
          h('dt', null, 'Additional authorities'), h('dd', { class: 'mono addr' }, o.additions.join(', ') || 'none'), h('dt', null, 'Authorities retired'), h('dd', { class: 'mono addr' }, o.retirements.join(', ') || 'none'),
          h('dt', null, 'Account nonce'), h('dd', null, String(o.nonce)), h('dt', null, 'Maximum fee the account may pay'), h('dd', null, `${o.maxFee} wei`)));
    }
    if (r.chain) rows.push(details('The chain checks that were run just now', h('ul', null, ...r.chain.checks.map((c) => h('li', null, c.ok ? badge('info', 'ok') : badge('fail', 'FAILED'), ` ${c.id}: ${c.detail}`)))));
    if (r.failures.length) rows.push(h('ul', { class: 'stale-reasons' }, ...r.failures.map((f) => h('li', { 'data-code': f.code }, h('strong', null, `${f.code}: `), STALE_WORDS[f.code] ?? '', ` ${f.detail}`))));
    if (v.resumed) {
      const plan = v.resumed.plan;
      rows.push(renderLockout(plan), notice('warn', h('strong', null, 'Discovery: '), plan.discovery.statement), plan.warnings.length ? h('ul', null, ...plan.warnings.map((x) => h('li', null, x))) : null,
        details('Full review of the operation (the same review as before signing)', renderReview(review(plan, r.chain))));
      rows.push(...authorizationBlock(v));
    }
    replace(view, ...rows);
  };

  const authorizationBlock = (v: ResumeView): Node[] => {
    if (RESUME.authorization && RESUME.authorization.resumed === v.resumed) return [notice('info', h('strong', null, 'Authorized for ONE signing action. '), 'Nothing has been signed yet; the signing controls below ask your signer only when you press the signing button. ',
      button('Revoke this authorization', () => { revokeResumeAuthorization(); renderView(); ctx.adopted(); }))];
    const r = v.review; const risks: Risk[] = r.risks; const opts = signerOptions(v);
    const authBox = h('input', { type: 'checkbox', id: 'resume-authorize' });
    const riskBoxes = risks.map((k) => ({ k, el: renderRisk(k, true) }));
    const sel = h('select', { id: 'resume-signer' }, h('option', { value: '' }, '(choose how you will sign)'), ...opts.map((o, i) => h('option', { value: String(i) }, `${o.label}${o.path ? ` (${o.path})` : ''}`)));
    const msg = liveRegion(), prereq = h('p', { class: 'hint', id: 'resume-prereq' });
    const showPrereq = () => { const need: string[] = []; if (!(authBox as HTMLInputElement).checked) need.push('tick the authorization'); for (const { el } of riskBoxes) { const c = el.querySelector<HTMLInputElement>('.risk-confirm'); if (c && !c.checked) need.push('confirm the risk shown for an address'); } if ((sel as HTMLSelectElement).value === '') need.push('choose how you will sign'); replace(prereq, need.length ? `Still needed before you can continue: ${need.join('; ')}.` : 'Everything needed is done: you can continue.'); };
    const go = button('Continue to signing with this authorization', () => {
      if (!(authBox as HTMLInputElement).checked) { replace(msg, notice('warn', 'Tick the authorization first: you must review the operation above and authorize ONE signature.')); return; }
      const confirmations = riskBoxes.map(({ el }) => el.querySelector<HTMLInputElement>('.risk-confirm')).filter((c): c is HTMLInputElement => !!c);
      if (confirmations.some((c) => !c.checked)) { replace(msg, notice('warn', 'Confirm the risk of every listed authority first.')); return; }
      const choice = opts[Number((sel as HTMLSelectElement).value)]; if ((sel as HTMLSelectElement).value === '' || !choice) { replace(msg, notice('warn', 'Choose how you will sign (the signing authority is fixed by the operation).')); return; }
      authorizeResumed(v, confirmations.map((c) => ({ address: c.dataset.address!, statement: c.dataset.statement! })));
      P.draft.authenticator = choice; adoptResumedPlan(v.resumed!.plan, r.chain ?? null); notify();
      replace(msg, notice('info', h('strong', null, 'Authorized for ONE signing action. '), 'Nothing has been signed yet. Use the signing controls below: your signer is asked only when you press the signing button.')); ctx.adopted();
    }, 'primary'); go.id = 'resume-continue';
    return [h('div', { class: 'card', id: 'resume-authorization' }, h('h4', null, 'Authorize ONE signature'),
      ...riskBoxes.map(({ el }) => el),
      p('By ticking the box you authorize exactly this statement, which names this operation, its hashes, the account, the chain and what it changes:'), h('blockquote', { class: 'risk-statement', id: 'resume-statement' }, r.authorizationStatement ?? ''),
      h('div', { class: 'field' }, h('label', { for: 'resume-authorize' }, authBox, ' I reviewed this operation, the lock-out analysis and the discovery limits above, and I authorize ONE signature as stated.')),
      field('resume-signer', 'How will you sign', sel, 'The signing authority is fixed by the operation. To use a recovery phrase or a device, connect it first (then it is listed here).').wrap,
      prereq, h('div', { class: 'actions' }, go), msg)].map((x) => { x.addEventListener('change', showPrereq); showPrereq(); return x; });
  };

  const read = async (): Promise<{ text: string; source: string }> => {
    const f = (file as HTMLInputElement).files?.[0]; if (f && f.size > 256 * 1024) throw new Error('that file is larger than 256 KiB');
    const t = (f ? await f.text() : text.value).trim(); if (t === '') throw new Error('choose the unsigned operation file or paste its text');
    return { text: t, source: f ? f.name.slice(0, 60) : 'pasted text' };
  };
  /** the verification of the unsigned operation (also used by the guided opening screen): discovery of THIS session, then the core's independent analysis; nothing is signed or requested */
  const run = async (text: string, source: string): Promise<void> => {
    const v = state.verified; if (!v) throw new Error('check the account first');
    revokeResumeAuthorization();
    const d = await runDiscovery(v, state, {}); state.discovery = d; notify();
    current = await resumeUnsigned(text, source); renderView();
  };
  const go = button('Discover the authorities and verify this operation', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Reading the account\'s history, then verifying the operation against the chain. Nothing is signed...', async () => {
    current = null; replace(view);
    const t = await read(); const peek = peekArtifact(t.text);
    if (!peek) { replace(out, notice('fail', 'That is not a recovery operation file (bunker-recovery-operation/1).')); return; }
    const v = state.verified;
    if (!v) { replace(out, notice('warn', h('strong', null, 'Check the account first. '), `This file is bound to account ${peek.account} on chain ${peek.chainId}. Enter them in step 1 together with your node address and run the check (step 2); then come back here. You do not need the original session.`)); return; }
    await run(t.text, t.source); (file as HTMLInputElement).value = ''; replace(out);
  }, explainError), 'primary'); go.id = 'resume-unsigned-go';
  const el = details('Resume an UNSIGNED operation (after closing and reopening this page)',
    adv(p('You exported an unsigned operation earlier (to sign it offline, or because you stopped before signing). Reopen this page, check the account (steps 1 and 2) and load that file here. This page does not need the original session and stores nothing. It reads the authorities again, verifies the file independently against the chain as it is now, shows what the operation does and what it leaves behind, and signs only after your explicit authorization.')),
    adv(field('resume-unsigned-file', 'Unsigned operation file', file).wrap), adv(details('or paste its text', field('resume-unsigned-text', 'File text', text).wrap)), adv(h('div', { class: 'actions' }, go)), out, view);
  el.id = 'resume-unsigned-panel'; el.open = true;
  return { el, run, refresh() { if (RESUME.view && RESUME.view !== current) current = RESUME.view; renderView(); } };
}
