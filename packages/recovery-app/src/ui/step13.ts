// Step 13: save and resume. Downloads are generated Blobs (nothing is stored): the signed operation artifact, the session artifact and the PUBLIC exports. Submission is step 11, verification step 12.
import { serializeSession } from '@bunker/recovery-core';
import { classifyExecution, continuationInput } from '@bunker/recovery-core/plan';
import { serializeOperationArtifact } from '@bunker/recovery-core/artifact';
import { badge, button, details, download, h, notice, p, replace } from '../dom.ts';
import { buildDescriptor, buildDiscoveryReport, buildSummaryText } from '../export.ts';
import { evidenceNow, newSlot, P, sessionRef } from '../plan-state.ts';
import { CLOSE_PAGE_TEXT, INTERRUPTION_TEXT, LOSS_TEXT } from '../words.ts';
import { createImportPanel } from './artifacts.ts';
import { createUnfinishedPanel } from './unfinished.ts';
import { savePlanAction } from './save-action.ts';
import { state } from '../state.ts';
import { UI } from './mode.ts';
import { liveRegion, showError } from './common.ts';

export function createStep13(ctx: { goto(n: number): void }): { el: HTMLElement; refresh(): void } {
  const out = liveRegion(), preview = h('pre', { class: 'preview', tabindex: '0' });
  const dBtn = button('Download recovery descriptor (public information)', () => {
    const v = state.verified, d = state.discovery; if (!v || !d) { replace(out, notice('warn', 'Run the check and discovery first.')); return; }
    try { const desc = buildDescriptor(v, d, state); download(`recovery-descriptor-${v.account.slice(2, 10)}.json`, JSON.stringify(desc, null, 2) + '\n', 'application/json'); replace(out, notice('info', 'Descriptor generated. It contains only public information and passed this tool\'s own strict parser. Store it anywhere; it can fill in step 1 next time.')); }
    catch (e) { showError(out, e); }
  }), sBtn = button('Download plain-text summary', () => {
    const v = state.verified, d = state.discovery; if (!v || !d) { replace(out, notice('warn', 'Run the check and discovery first.')); return; }
    download(`recovery-summary-${v.account.slice(2, 10)}.txt`, buildSummaryText(v, d, state), 'text/plain'); replace(out, notice('info', 'Summary generated.'));
  });
  const rBtn = button('Download discovery report (JSON, informational)', () => {
    const v = state.verified, d = state.discovery; if (!v || !d) { replace(out, notice('warn', 'Run the check and discovery first.')); return; }
    download(`recovery-discovery-${v.account.slice(2, 10)}.json`, buildDiscoveryReport(v, d), 'application/json'); replace(out, notice('info', 'Report generated. It states the observed gaps, the conditions and that unknown authorities remain possible; it contains no secrets.'));
  }), xBtn = button('Download session file (exposure evidence, claims)', () => {
    try {
      const ev = evidenceNow()?.evidence; if (!ev) { replace(out, notice('warn', 'Check the account first.')); return; }
      download(`recovery-session-${ev.account.slice(2, 10)}.json`, serializeSession(ev), 'application/json');
      replace(out, notice('info', 'Session file generated: public data only. Whoever imports it treats its retirement statements as claims; keep it to carry exposure evidence to your next session. This page stored nothing.'));
    } catch (e) { showError(out, e); }
  });
  // ---- signed operations and the session ----
  const saveBox = h('div', { class: 'live' }), signedBox = h('div', { class: 'live' }), chainOut = liveRegion(), importPanel = createImportPanel('save-import', () => refresh());
  const renderSigned = () => {
    const items = [...P.signed.entries()];
    replace(signedBox, items.length === 0 ? p('No signed operation exists in this page yet. If you signed in this page, it is listed here.') : h('div', null, ...items.map(([hash, s]) => h('div', { class: 'card' },
      h('p', null, badge('info', 'Signed operation'), ' plan ', h('span', { class: 'mono addr' }, hash), `; signer ${s.signer}; ${s.source}.`),
      h('div', { class: 'actions' }, button('Download the signed operation (bunker-recovery-operation/1)', () => { download(`bunker-recovery-operation-signed-${hash.slice(2, 10)}.json`, serializeOperationArtifact(s.artifact), 'application/json'); replace(chainOut, notice('info', 'The signed operation was offered as a file. Nothing was sent anywhere.')); }, 'primary'))))));
  };
  const classify = button('Check what the chain says about my plans', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement; btn.disabled = true;
    try {
      const v = state.verified, ref = sessionRef(); if (!v || !ref) { replace(chainOut, notice('warn', 'Check the account first.')); return; }
      const head = await v.reader.getBlock('latest'); const rows: HTMLElement[] = [];
      for (const held of P.plans) {
        const c = await classifyExecution(held.plan, v.reader, head.number);
        rows.push(h('div', { class: 'card classification', 'data-status': c.status }, h('p', null, h('strong', null, `Plan ${held.plan.planHash.slice(0, 14)}: ${c.status.toUpperCase()}`), ` at block ${c.block}. Rotation: ${c.rotation}. Additional changes: ${c.additional}.`), p(c.statement),
          h('ul', null, ...c.authorities.map((a) => h('li', null, `${a.role} ${a.address}: ${a.note}`))), c.uncertainties.length ? h('ul', null, ...c.uncertainties.map((u) => h('li', null, u))) : null,
          c.status === 'incomplete' ? h('div', null, notice('warn', h('strong', null, 'The rotation happened but the additional changes did NOT. '), 'The authority that signed is retired and the replacement is active, while authorities that were meant to be retired may STILL BE ACTIVE.'),
            button('Plan the continuation', () => { const ci = continuationInput(held.plan, c); P.draft.additions = ci.additions.map((a) => { const sl = newSlot(); sl.method = a.method; sl.choice = a; return sl; }); P.draft.retirements = new Set(ci.retirements.map((x) => x.toLowerCase())); P.draft.continuationOf = held.plan.planHash; P.draft.authenticator = null; P.draft.replacement = newSlot();
              replace(chainOut, notice('info', ci.note, UI.guided ? ' Next: connect a key that is still active (the access stage), choose it as the signing key, then choose a NEW replacement key.' : ' Next: re-run steps 2 and 4 (a new pinned block), add access to the earlier replacement in step 3, choose it as the authenticating authority in step 7 and a NEW replacement in step 8.')); ctx.goto(1); }, 'primary')) : null));
      }
      replace(chainOut, rows.length ? h('div', null, ...rows) : p('There are no plans in this page.'));
    } catch (er) { showError(chainOut, er); } finally { btn.disabled = false; }
  });
  const refresh = () => {
    renderSigned(); replace(saveBox, savePlanAction({ heading: 'Save this operation' })); importPanel.refresh();
    const v = state.verified, d = state.discovery; replace(preview, v && d ? buildSummaryText(v, d, state) : 'Nothing to summarise yet.');
  };
  const el = h('div', null,
    notice('info', h('strong', null, 'Saving is optional but prominent. '), 'Nothing here is automatic and nothing is required before signing or submitting. ' + (UI.guided ? 'This part collects what you can keep, and what to do after an interruption.' : 'Signing is step 10, submission step 11 and verification of the result step 12; this page collects what you can keep, and what to do after an interruption.')),
    notice('warn', h('strong', null, 'Closing this page loses the in-memory state. '), CLOSE_PAGE_TEXT),
    createUnfinishedPanel({ goto: ctx.goto, pfx: 's13-' }).el,
    h('h3', null, 'Signed operations'), saveBox, signedBox,
    h('h3', null, 'What you lose if every in-memory state and artifact is lost'), h('ul', null, ...LOSS_TEXT.map((t) => h('li', null, t))),
    h('h3', null, 'The session file'), p('The session file records plans, reservations and exposure evidence (public information only). Import it next time to keep exposure evidence: an authority that signed or may have signed stays marked exposed.'),
    h('div', { class: 'actions' }, xBtn),
    h('h3', null, 'What to do after an interruption'), h('ul', null, ...INTERRUPTION_TEXT.map((t) => h('li', null, t))),
    h('h3', null, 'Did the operation take effect?'), p((UI.guided ? 'The confirmation stage' : 'Step 12') + ' verifies a submitted operation completely. This quick check reads only the key states of every plan of this page. If the rotation happened but the additional changes did not, a continuation plan is offered.'), h('div', { class: 'actions' }, classify), chainOut,
    h('h3', null, 'Import a saved operation or session file'), p(UI.guided ? 'To SUBMIT a saved signed operation without the original signing authority, use "Resume a saved recovery operation" on the start page.' : 'To SUBMIT a saved signed operation without the original signing authority, check the account (steps 1 and 2) and import it in step 11.'), importPanel.el,
    h('h3', null, 'What you can do now'),
    h('ul', null, h('li', null, 'Keep the exported descriptor and summary with your other recovery notes. They contain no secrets.'), h('li', null, 'If an active authority is not reachable by you, or the result is incomplete, treat the account as possibly controlled by others.'), h('li', null, 'Do not share private keys, keystores or recovery phrases with anyone who offers to help recover the account.')),
    h('p', null, badge('info', 'Works offline'), ' Generating the files needs no network.'),
    h('div', { class: 'actions' }, dBtn, sBtn, rBtn), out, details('Preview of the plain-text summary', preview));
  return { el, refresh };
}
