// The save prompts (R3 review section 1, "Session downloads"): prominent, NEVER automatic and NEVER required before signing or submission. Downloads are Blobs generated in the browser; nothing is uploaded or stored.
import { serializeSession } from '@bunker/recovery-core';
import { button, download, h, notice, p, replace } from '../dom.ts';
import { evidenceNow } from '../plan-state.ts';
import { SAVE_PROMPT_TEXT } from '../words.ts';
import { exportLedger, serializeSigned, syncSubjects } from '../submission.ts';
import type { Subject } from '../submission.ts';

export function downloadSigned(s: Subject): void { download(`bunker-recovery-operation-signed-${s.planHash.slice(2, 10)}.json`, serializeSigned(s), 'application/json'); }
export function downloadSession(): boolean {
  const ev = evidenceNow()?.evidence; if (!ev) return false;
  download(`recovery-session-${ev.account.slice(2, 10)}.json`, serializeSession(ev), 'application/json'); return true;
}
export function downloadOuter(s: Subject): void { download(`bunker-recovery-submission-${s.planHash.slice(2, 10)}.json`, exportLedger(s), 'application/json'); }

/** `urgent`: the submission outcome is uncertain or a signature was just produced: the prompt is a warning, not a footnote */
export function savePanel(subjects: readonly Subject[] = syncSubjects(), o: { urgent?: boolean; heading?: string } = {}): HTMLElement {
  const out = h('div', { class: 'live', 'aria-live': 'polite' });
  const rows = subjects.map((s) => h('div', { class: 'actions save-actions', 'data-op': s.userOpHash },
    button(`Download the signed operation (${s.userOpHash.slice(0, 10)}...)`, () => { downloadSigned(s); replace(out, p('The signed operation was offered as a file (bunker-recovery-operation/1). Keep it: with it the operation can be submitted again without the original signing authority.')); }, 'primary save-signed'),
    s.ledger.outer.length ? button('Download the outer transaction (exact bytes)', () => { downloadOuter(s); replace(out, p('The exact serialized outer transaction was offered as a file (bunker-recovery-submission/1).')); }, 'save-outer') : null));
  return h('div', { class: `savebox${o.urgent ? ' urgent' : ''}` }, notice(o.urgent ? 'warn' : 'info', h('strong', null, o.heading ?? 'Save your work. '), SAVE_PROMPT_TEXT),
    subjects.length ? h('div', null, ...rows) : p('There is no signed operation in this page yet.'),
    h('div', { class: 'actions' }, button('Download the session file (exposure evidence, plans)', () => { replace(out, downloadSession() ? p('The session file was offered: public data only (addresses, hashes, exposure evidence). Import it next time to keep the exposure record.') : notice('warn', 'Check the account first.')); }, 'save-session')), out);
}
