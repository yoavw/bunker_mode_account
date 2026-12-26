// R6b: the user-facing side of the BOUNDED wallet connection (shared by the external-wallet submission panel and the "another Ethereum wallet" access card). One attempt at a time: starting a new one, or pressing
// Cancel, supersedes the old one, and a late answer of a superseded attempt is never applied (the core's `startConnection` settles once and drops the rest). Reads are bounded because NO signature has been handed
// to the wallet at this point (that is different for the pending wallet send request, which keeps its own 10-minute wait, its `ambiguous` state and its reconciliation; nothing here touches it).
import { WALLET_PROMPT_TIMEOUT_MS } from '@bunker/recovery-core';
import type { ConnectOutcome, ConnectionAttempt, ProviderDetail } from '@bunker/recovery-core';
import { startConnection, walletId, walletName } from '../dev-provider.ts';
import { button, h, notice, p, replace } from '../dom.ts';

export const WALLET_TIMEOUT_TEXT = 'The wallet did not answer in time. It may be busy, locked, or conflicting with another wallet extension. Try again, or disable other wallet extensions and reload this page.';
let current: { seq: number; attempt: ConnectionAttempt } | null = null; let seq = 0;
/** ends the wait of the attempt in progress, if any (used when the wallet is chosen again or the panel is left) */
export function cancelConnection(): void { current?.attempt.cancel(); current = null; }
export type Connected = Extract<ConnectOutcome, { state: 'connected' }>;
/**
 * Connects to the EXPLICITLY selected wallet and shows what is going on in `box`: waiting (with Cancel), then the plain result (with Try again). Resolves with the connection only when it is the CURRENT attempt and
 * succeeded; null otherwise (timeout, cancel, rejection, superseded). `eth_accounts` is asked first: an existing authorisation is used without a new prompt.
 */
export async function connectWithUi(box: HTMLElement, wallet: ProviderDetail, again: () => void): Promise<Connected | null> {
  cancelConnection();
  const mine = ++seq; const attempt = startConnection(wallet.provider); current = { seq: mine, attempt };
  const name = walletName(wallet);
  const cancel = button('Cancel', () => attempt.cancel(), ''); cancel.id = 'wallet-connect-cancel';
  replace(box, h('div', { id: 'wallet-connect-status', 'data-state': 'waiting', class: 'working' }, p(`Waiting for ${name}. If it shows a window or a prompt, approve the connection there. No transaction and no signature is requested. This page waits up to ${Math.round(WALLET_PROMPT_TIMEOUT_MS / 1000)} seconds.`), h('div', { class: 'actions' }, cancel)));
  const r = await attempt.outcome;
  if (!current || current.seq !== mine) return null;          // superseded by a newer attempt: nothing of this one is applied
  current = null;
  const retry = () => h('div', { class: 'actions' }, (() => { const b = button('Try again', again, 'primary'); b.id = 'wallet-connect-retry'; return b; })());
  const fail = (state: string, ...c: (Node | string)[]) => replace(box, h('div', { id: 'wallet-connect-status', 'data-state': state }, notice('warn', ...c), retry()));
  if (r.state === 'connected') { replace(box); return r; }
  if (r.state === 'timeout') fail('timeout', h('strong', null, `${name} did not answer. `), WALLET_TIMEOUT_TEXT, ` (No answer to ${r.method} within ${Math.round(r.waitedMs / 1000)} seconds. Nothing was sent to the wallet except this read.) If the wallet answers later, that late answer is ignored.`);
  else if (r.state === 'cancelled') fail('cancelled', h('strong', null, 'Cancelled. '), 'You stopped waiting. Nothing was connected and nothing was sent. If the wallet still shows a prompt, you can close it; its answer is ignored here.');
  else if (r.state === 'rejected') fail('rejected', h('strong', null, 'The connection was declined in the wallet. '), 'Nothing was connected. You can try again and approve it.');
  else if (r.state === 'no-accounts') fail('no-accounts', h('strong', null, 'The wallet shared no account. '), 'Unlock the wallet, choose an account for this page, then try again.');
  else fail('error', h('strong', null, 'The wallet could not be connected. '), r.detail, ' ', WALLET_TIMEOUT_TEXT.split('. ').slice(-1)[0] ?? '');
  return null;
}
export { walletId, walletName };
