// The visible Warnings area: always on screen, collapsible, never hidden behind a step. The discovery line is dynamic (it reads the state of the page).
import { details, h, notice } from '../dom.ts';
import { lockSupport } from '../locks.ts';
import { state } from '../state.ts';
import { EQUAL_AUTHORITY_TEXT } from '../explain.ts';
import { CLOSE_PAGE_TEXT } from '../words.ts';

export function renderWarnings(): HTMLElement {
  const d = state.discovery;
  const items: [string, string][] = [
    ['Closing the page', CLOSE_PAGE_TEXT],
    ['Concurrent recovery attempts', `Do not run two independent recoveries for the same account at the same time, in this or any other browser, computer or copy of this file: the tool cannot see them. ${lockSupport() ? 'This browser offers Web Locks, which the tool uses as a best-effort check between pages of this tool in the same browser profile.' : 'This browser offers no Web Locks, so even that best-effort check is unavailable.'} Nothing in the tool depends on it.`],
    ['Untrusted computer', 'Use a computer you trust. A compromised computer, browser or extension can read what you type and see what you sign. Prefer a hardware wallet. This page cannot defend against malicious code inside itself: compare the file\'s SHA-256 with the published value.'],
    ['Equal authority', EQUAL_AUTHORITY_TEXT],
    ['Discovery can be incomplete', d ? (d.completeness === 'incomplete' ? 'The current discovery is INCOMPLETE: undiscovered authorities may exist and can act for the account. ' : 'The current discovery is CONDITIONAL, never complete. ') + 'The contract keeps no list of its authorities; they are rebuilt from your node\'s history. Unknown authorities may always exist.' : 'The contract keeps no list of its authorities, so the list is rebuilt from your node\'s history and is at best conditional. Unknown authorities may always exist.'],
    ['Importing secrets', 'Typing or importing a private key, keystore password or recovery phrase into any web page is risky. This page keeps no secret after use and stores nothing, but it cannot wipe memory and cannot protect you from a compromised computer. Use a hardware wallet when you can.'],
  ];
  return h('div', { class: 'warnings', id: 'warnings-area' }, details(`Warnings (${items.length}): read before you continue`, ...items.map(([t, x]) => notice('warn', h('strong', null, `${t}: `), x))));
}
