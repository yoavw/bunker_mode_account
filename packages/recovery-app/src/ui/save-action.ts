// R6b: ONE clearly labelled "save" action for the operation of this page, reusable wherever a plan or a signature exists (R6a places it in its signing screen; the other screens use it too).
//   savePlanAction()  -> an element with the primary action that fits the state of the page:
//      a signed operation exists -> "Save the signed operation to a file" (bunker-recovery-operation/1, signature included; with it the operation can be submitted later without the signing key);
//      only an unsigned plan     -> "Save the unsigned operation to a file" (for offline signing or to resume later; recording the INTENT first, so the signing key is marked possibly exposed, and said so);
//      nothing                   -> nothing (null-like empty element).
//   plus the session file (public record of plans, reservations and exposure) as a second, quieter action. Nothing is stored: files are Blobs the user downloads. Saving is never required.
import { button, download, h, notice, p, replace } from '../dom.ts';
import { explainError } from '../errors.ts';
import { P, sessionRef } from '../plan-state.ts';
import { exportUnsigned } from '../signing.ts';
import { notify } from '../state.ts';
import { selectedSubject, syncSubjects } from '../submission.ts';
import { downloadSession, downloadSigned } from './save.ts';
import { showError } from './common.ts';

export function savePlanAction(o: { heading?: string } = {}): HTMLElement {
  const out = h('div', { class: 'live', role: 'status', 'aria-live': 'polite' });
  const subj = selectedSubject() ?? syncSubjects()[0] ?? null; const held = P.current; const auth = P.draft.authenticator;
  const parts: (Node | null)[] = [];
  if (subj) {
    const b = button('Save the signed operation to a file', () => { downloadSigned(subj); replace(out, p('The signed operation was offered as a file (bunker-recovery-operation/1). Keep it: with it the operation can be submitted later without the signing key. Saving is never required.')); }, 'primary save-signed-operation');
    parts.push(h('div', { class: 'actions' }, b));
  } else if (held && auth) {
    const b = button('Save the unsigned operation to a file', async (e) => {
      const btn = e.currentTarget as HTMLButtonElement; btn.disabled = true;
      try {
        const ref = sessionRef(); if (!ref) throw new Error('check the account first');
        const r = await exportUnsigned(held.plan, auth.address, ref);
        if (r.status !== 'exported') { replace(out, notice('fail', `Not saved: ${r.detail} (${r.code})`)); return; }
        download(`bunker-recovery-unsigned-${held.plan.planHash.slice(2, 10)}.json`, r.json, 'application/json'); notify();
        replace(out, notice('warn', h('strong', null, 'Saved. '), `Your intent was recorded first, and ${auth.address} is now recorded as possibly exposed: the tool cannot know whether you sign elsewhere. Load this file with "Resume a saved recovery operation" to continue.`));
      } catch (err) { showError(out, err, explainError); } finally { btn.disabled = false; }
    }, 'primary save-unsigned-operation');
    parts.push(h('div', { class: 'actions' }, b), p(h('span', { class: 'hint' }, 'Saving the unsigned operation records that the signing key may be used elsewhere, so that key is marked possibly exposed from then on.')));
  }
  const sess = button('Save the session file (plans, reservations, exposure evidence)', () => { replace(out, downloadSession() ? p('The session file was offered: public data only (addresses, hashes, exposure evidence). Load it on the start page ("Resume") to get the unfinished plans and the exposure record back.') : notice('warn', 'Check the account first.')); }, 'save-session');
  return h('div', { class: 'save-plan-action' }, o.heading ? h('h4', null, o.heading) : null, ...parts, h('div', { class: 'actions' }, sess), out);
}
