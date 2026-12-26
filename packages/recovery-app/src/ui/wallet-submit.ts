// R5b: the panel of the submission option "Pay with my existing wallet". It presents what recovery-core's external-wallet module (`submit/external.ts`, wired in src/submission.ts) decides and reports:
//   (a) the caveat and the limits of this mode, shown BEFORE the mode is chosen (this panel is only displayed after the choice, the pickers show the same texts first)
//   (b) connect (explicit user action; the only place that asks the wallet to share accounts)
//   (c) the PREFLIGHT, which works on the planned, unsigned operation, so that the recovery authority is not exposed before the submitter is known to be usable: selected account, the wallet's network against the
//       account's, ordinary non-delegated account, balance against OUR ESTIMATE of the outer cost (feasibility only), separation from every known authority
//   (d) after signing: review of the exact request (destination, value, beneficiary, calldata check, gas), the single send with a 10-minute wait, honest outcomes, reconciliation and the fallbacks
// The panel never signs and never requests another Bunker signature; an outcome that is not certain is shown as such.
import { recommendFunding } from '@bunker/recovery-core';
import type { ExternalReconciliation, ExternalSendResult } from '@bunker/recovery-core/submit';
import { badge, button, details, h, notice, p, replace } from '../dom.ts';
import { explainError } from '../errors.ts';
import { ethAmount } from '../format.ts';
import type { ProviderDetail } from '@bunker/recovery-core';
import { findProviders, walletId, walletName, watch } from '../dev-provider.ts';
import { WALLET_TIMEOUT_TEXT, connectWithUi } from './wallet-connect.ts';
import { EXTERNAL_WALLET_DISCLOSURE_TEXT, EXTERNAL_WALLET_LIMITS_TEXT, EXT_WAIT_MS, S, extConnected, extDisconnect, extInvalidate, extPreflight, extPrepare, extReconcile, extSend } from '../submission.ts';
import type { Subject } from '../submission.ts';
import { subscribe } from '../state.ts';
import { liveRegion, runAction } from './common.ts';
import { UI } from './mode.ts';

export interface WalletTarget { operation: Parameters<typeof extPreflight>[0]; key: string }
export function createWalletPanel(ctx: { target(): WalletTarget | null; subject?(): Subject | null; changed(): void; pfx?: string }): { el: HTMLElement; refresh(): void } {
  const pfx = ctx.pfx ?? '';
  const connBox = h('div', { class: 'live', id: `${pfx}ext-conn` }), repBox = h('div', { class: 'live', id: `${pfx}ext-report` }), sendBox = h('div', { class: 'live', id: `${pfx}ext-send` }), out = liveRegion();
  const autoDone = new Set<string>(); let waitingSince = 0; let waitTimer: ReturnType<typeof setInterval> | undefined; let poll: ReturnType<typeof setInterval> | undefined; let polling = false; let recheck: ReturnType<typeof setTimeout> | undefined;
  const addr = (a: string): HTMLElement => h('span', { class: 'mono addr' }, a);

  // ---- (b) connect (R6b: bounded, cancellable, explicit provider object, eth_accounts before eth_requestAccounts; see ui/wallet-connect.ts) ----
  const providers = h('div', { class: 'providers' }), attemptBox = h('div', { class: 'live', id: `${pfx}ext-attempt` });
  let unwatch: (() => void) | null = null; let listed: ProviderDetail[] = []; let connNote: string | null = null;
  const showProviders = async () => {
    const found = await findProviders(); listed = found;
    replace(providers, found.length === 0 ? p('No browser wallet announced itself to this page. A wallet extension may need permission to run on this page.')
      : h('div', null, found.length > 1 ? p(h('span', { class: 'hint' }, `${found.length} wallets were found. Choose the one you want to pay with: only that wallet is contacted, whatever else is installed.`)) : null,
        h('ul', null, ...found.map((d) => h('li', null, h('strong', null, walletName(d)), ' ', h('span', { class: 'hint' }, `(${walletId(d)}) `), button(`Connect ${d.info.name}`, () => void connectTo(d), 'primary'))))));
  };
  /** ONE wallet, chosen explicitly: its own provider object is used (never window.ethereum); the wait is bounded and can be cancelled; a late answer is dropped */
  const connectTo = async (d: ProviderDetail): Promise<void> => {
    if (S.ext.sendPending) { replace(attemptBox, notice('info', 'A request is pending in your wallet. The connection is not changed while it is pending.')); return; }
    const r = await connectWithUi(attemptBox, d, () => void connectTo(d));
    if (!r) return;
    extConnected(d.provider, walletName(d));
    unwatch?.();
    const mineProvider = d.provider; const live = () => S.ext.provider === mineProvider;
    unwatch = watch(d.provider, {
      onAccountsChanged: () => { if (!live()) return; changedByWallet('The wallet changed its selected account. What was checked for the earlier account no longer applies: it is checked again for the new account, and nothing was sent.'); },
      onChainChanged: () => { if (!live()) return; changedByWallet('The wallet changed its network. What was checked before no longer applies: it is checked again, and nothing was sent.'); },
      onDisconnect: () => { if (live()) { extDisconnect('The wallet disconnected from this page. Nothing was sent.'); ctx.changed(); render(); } },
    });
    connNote = r.prompted ? null : 'This page was already authorised in the wallet: no new connection prompt was needed.'; replace(attemptBox); ctx.changed(); render(); void autoPreflight(true);
  };
  /** an account or network change: the report and the prepared request are dropped and the preflight runs again by itself. While a wallet send request is pending nothing is invalidated or re-run: that request is the wallet's; the final guard of the core re-checks at the next send */
  const changedByWallet = (note: string): void => {
    if (S.ext.sendPending) { S.ext.note = 'The wallet changed its account or network while a request is pending. That request stays with the wallet: it may still be sent. Use "Check what happened" to see what the chain says.'; render(); return; }
    extInvalidate(note); ctx.changed(); render(); void autoPreflight(true);
  };
  const renderConn = () => {
    if (S.ext.sendPending && !S.ext.provider) { replace(connBox, notice('info', 'A request is pending in your wallet. Connection controls return when it is resolved.')); return; }
    if (!S.ext.provider) replace(connBox, S.ext.note ? notice('warn', S.ext.note) : null, p('Connect the wallet that will pay the gas. This page only reads its selected account and its network; it never switches either.'), h('div', { class: 'actions' }, button('Look for browser wallets', () => void showProviders())), providers, attemptBox);
    else replace(connBox, p(badge('info', 'Connected'), ` ${S.ext.label}. `, S.ext.sendPending ? null : button('Disconnect (forget this wallet in this page)', () => { if (S.ext.sendPending) return; unwatch?.(); unwatch = null; connNote = null; extDisconnect(); ctx.changed(); render(); }, 'link')), S.ext.note ? notice('warn', S.ext.note) : null, connNote ? p(h('span', { class: 'hint' }, connNote)) : null);
  };

  // ---- (c) preflight ----
  const runPreflight = async (): Promise<void> => { const t = ctx.target(); if (!t) throw new Error('there is no operation to check yet'); await extPreflight(t.operation, t.key); ctx.changed(); renderReport(); };
  const autoPreflight = async (force: boolean): Promise<void> => {
    const t = ctx.target(); if (!S.ext.provider || !t) return;   // R6b: automatic in both views; the manual button is only a quiet re-check
    const k = `${t.key}|${S.ext.label}`; if (!force && (autoDone.has(k) || S.ext.report?.for === t.key)) return; autoDone.add(k);
    replace(out, h('p', { class: 'working', id: `${pfx}ext-checking` }, 'Checking the wallet\'s account and network (reads only; the wallet has up to 20 seconds to answer)...'));
    try { await runPreflight(); } catch { /* shown by the quiet re-check */ } finally { replace(out); }
  };
  const renderReport = () => {
    const t = ctx.target(), rp = S.ext.report;
    const btn = button(UI.guided ? 'Check again (reads only: nothing is sent)' : 'Check the wallet now (reads only: nothing is sent)', (e) => void runAction(e.currentTarget as HTMLButtonElement, out, 'Asking the wallet for its account and network, then reading balance and fees from your node...', async () => { await runPreflight(); replace(out); }, explainError), UI.guided ? 'link' : 'primary'); btn.id = `${pfx}ext-check`; if (!S.ext.provider || !t) btn.disabled = true;
    const r = rp && t && rp.for === t.key ? rp.result : null;
    const rec = r && r.worstCaseCost !== undefined && r.balance !== undefined ? recommendFunding(r.worstCaseCost, r.balance) : null;
    replace(repBox, h('div', { class: 'actions' }, btn), r ? h('div', { class: 'card', id: `${pfx}ext-result`, 'data-ready': String(r.ready) },
      notice(r.ready ? 'info' : 'fail', h('strong', null, r.ready ? 'This wallet account can pay for the transaction. ' : 'This wallet cannot be used yet. '), r.ready ? 'Nothing has been signed and nothing was sent. The check is repeated right before the request.' : 'Fix the points below. The recovery authority is not asked to sign while this mode is chosen and this check fails.'),
      h('dl', { class: 'facts' }, h('dt', null, 'Wallet account that would pay'), h('dd', { id: `${pfx}ext-submitter` }, r.submitter ? addr(r.submitter) : 'none shared'),
        h('dt', null, 'Wallet network'), h('dd', null, r.providerChainId !== undefined ? `${r.providerChainId}${BigInt(r.targetChainId) === r.providerChainId ? '' : ` (this account is on ${r.targetChainId}: switch the network in your wallet)`}` : 'unknown'),
        h('dt', null, 'Balance'), h('dd', null, r.balance !== undefined ? ethAmount(r.balance) : 'unknown'), h('dt', null, 'Estimated outer cost (feasibility check only)'), h('dd', null, r.worstCaseCost !== undefined ? ethAmount(r.worstCaseCost) : 'unknown')),
      p('This is our estimate, used only to check that the wallet account can probably pay. It does not limit your wallet: the wallet chooses the real fee of its own transaction and shows it to you for approval.'),
      !r.ready && rec && rec.shortfallWei > 0n ? notice('warn', `Send at least ${rec.recommendedEth} ETH to ${r.submitter} on this network (exactly ${rec.exactEth} ETH is missing). This page re-reads the balance by itself.`) : null,
      details('Every check', h('ul', null, ...r.checks.map((c) => h('li', null, c.ok ? badge('info', 'ok') : badge('fail', 'FAILED'), ` ${c.id}: ${c.detail}`)))), r.problems.length ? h('ul', { class: 'stale-reasons' }, ...r.problems.map((x) => h('li', null, x))) : null) : p(S.ext.provider ? 'Not checked yet.' : 'Connect a wallet first.'));
    clearTimeout(recheck);
    const unanswered = !!r && r.checks.some((c) => !c.ok && /did not answer within/.test(c.detail));
    if (unanswered) repBox.append(notice('warn', h('strong', { id: `${pfx}ext-unanswered` }, 'The wallet did not answer in time. '), WALLET_TIMEOUT_TEXT.replace('The wallet did not answer in time. ', ''), ' Use "Check again" when it is ready; nothing was sent.'));
    if (UI.guided && r && !r.ready && t && !unanswered) recheck = setTimeout(() => { if (el.isConnected && el.offsetParent !== null && S.ext.report === rp && S.ext.provider) void runPreflight().catch(() => undefined); }, 10_000);
  };

  // ---- (d) the request, the send, the outcome ----
  const stopWait = () => { if (waitTimer) clearInterval(waitTimer); waitTimer = undefined; };
  const stopPoll = () => { if (poll) clearInterval(poll); poll = undefined; polling = false; };
  const startPoll = (s: Subject) => { stopPoll(); polling = true; poll = setInterval(() => void reconcile(s).catch(() => undefined), 5_000); };
  const reconcile = async (s: Subject): Promise<ExternalReconciliation> => { const r = await extReconcile(s); ctx.changed(); renderSend(); if (r.state === 'included' || r.state === 'reverted' || r.state === 'replaced' || r.state === 'no-transaction-found') stopPoll(); return r; };
  const outcomeText = (r: ExternalSendResult): HTMLElement => {
    if (r.state === 'submitted') return notice('info', h('strong', { id: `${pfx}ext-submitted` }, 'The wallet sent a transaction. '), `Its hash is ${r.txHash}. That is NOT inclusion: this page now checks the chain itself (below).`);
    if (r.state === 'rejected-by-wallet') return notice('warn', h('strong', { id: `${pfx}ext-rejected` }, 'Your wallet reports that you rejected the request. '), 'No transaction hash came back, but your recovery signature was already handed to the wallet and may have been forwarded: treat the recovery key as possibly exposed. A rejection is not proof that nothing was broadcast; this page checks the chain. Your signed operation is kept: after that check you can send it again, or use a bundler or a gas-paying key. Your recovery signature is not asked for again.', details('Details', p(r.detail)));
    if (r.state === 'refused') return notice('fail', h('strong', { id: `${pfx}ext-refused` }, 'Not sent: a check failed just before the request. '), r.detail, r.failures?.length ? h('ul', null, ...r.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null, p('Your wallet was not asked to send anything.'));
    if (r.state === 'busy') return notice('warn', h('strong', null, 'Busy. '), r.detail);
    return notice('warn', h('strong', { id: `${pfx}ext-ambiguous` }, 'Still waiting: the outcome is not known. '), `${r.detail} This is NOT a failure and NOT proof that nothing was sent: your wallet may still hold the request, or may have sent it. Look at what the chain says before doing anything else.`);
  };
  const renderSend = () => {
    const s = ctx.subject?.(); if (!s) { replace(sendBox); return; }
    const prep = S.ext.prepared && S.ext.prepared.for === s.userOpHash ? S.ext.prepared.prepared : null; const last = s.extLog[s.extLog.length - 1]; const recon = s.extRecon;
    const prepBtn = button('Review the exact request', (e) => void runAction(e.currentTarget as HTMLButtonElement, out, 'Checking the wallet again and building the request...', async () => {
      const r = await extPrepare(s); ctx.changed(); renderSend(); replace(out, r.state === 'refused' ? notice('fail', h('strong', null, 'The request was not prepared. '), r.detail, r.failures?.length ? h('ul', null, ...r.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null) : null);
    }, explainError), prep ? '' : 'primary'); prepBtn.id = `${pfx}ext-prepare`;
    const sendBtn = button('Send with my wallet', (e) => { const btn = e.currentTarget as HTMLButtonElement; waitingSince = Date.now(); stopWait();
      waitTimer = setInterval(() => { const m = Math.floor((Date.now() - waitingSince) / 60000); replace(out, h('p', { class: 'working', id: `${pfx}ext-waiting` }, `Waiting for your wallet. Confirm the transaction there. This page waits up to ${EXT_WAIT_MS / 60000} minutes (${m} so far).`)); }, 1000);
      void runAction(btn, out, `Your wallet is asking you to confirm. This page waits up to ${EXT_WAIT_MS / 60000} minutes.`, async () => { try { await extSend(s); } finally { stopWait(); } ctx.changed(); renderSend(); replace(out); const l = s.extLog[s.extLog.length - 1]; if (l && (l.result.state === 'submitted' || l.result.state === 'ambiguous' || l.result.state === 'rejected-by-wallet')) { await reconcile(s).catch(() => undefined); if (s.extRecon?.state !== 'included') startPoll(s); } }, explainError); }, 'primary'); sendBtn.id = `${pfx}ext-send-btn`; if (!prep || !!last && (last.result.state === 'submitted' || last.result.state === 'ambiguous') && recon?.state !== 'no-transaction-found' && recon?.fallback !== 'allowed') sendBtn.disabled = true;
    const checkBtn = button('Check what happened (reads only)', (e) => void runAction(e.currentTarget as HTMLButtonElement, out, 'Reading the chain...', async () => { await reconcile(s); replace(out); }, explainError)); checkBtn.id = `${pfx}ext-reconcile`;
    const pollBox = (() => { const cb = h('input', { type: 'checkbox', id: `${pfx}ext-poll` }); (cb as HTMLInputElement).checked = polling; cb.addEventListener('change', () => { stopPoll(); if ((cb as HTMLInputElement).checked) startPoll(s); }); return h('div', { class: 'field' }, h('label', { for: `${pfx}ext-poll` }, cb, ' Keep checking the chain automatically (optional, read-only)')); })();
    const review = prep ? h('div', { class: 'card', id: `${pfx}ext-review` }, h('h4', null, 'The exact request your wallet will receive'),
      h('dl', { class: 'facts' }, h('dt', null, 'From (the wallet account that pays)'), h('dd', null, addr(prep.review.submitter)), h('dt', null, 'To (the EntryPoint, not your account)'), h('dd', null, addr(prep.review.destination)),
        h('dt', null, 'Value'), h('dd', null, '0 ETH'), h('dt', null, 'Gas refund goes to'), h('dd', null, addr(prep.review.beneficiary)), h('dt', null, 'Network'), h('dd', null, String(prep.review.chainId)),
        h('dt', null, 'Maximum fee of the recovery operation'), h('dd', { id: `${pfx}ext-max-userop-fee` }, ethAmount(prep.review.maxUserOperationFee), h('p', { class: 'hint' }, 'Authorized by your recovery signature and enforced by the account and the EntryPoint.')),
        h('dt', null, 'Fee of the wallet transaction'), h('dd', { id: `${pfx}ext-wallet-fee` }, 'Chosen by your wallet. Check the maximum fee it shows and approve it there; it may differ from our estimate of ', prep.review.worstCaseCost !== undefined ? ethAmount(prep.review.worstCaseCost) : 'unknown', ' (used only for the feasibility check).'),
        h('dt', null, 'Calldata'), h('dd', null, `${prep.review.calldataBytes} bytes, re-encoded independently from your signed operation and equal to it byte for byte`)),
      details('Advanced: gas and fee details', h('ul', null, h('li', null, prep.review.gasLimit !== undefined && prep.review.requestCarriesGas ? `The request suggests a gas limit of ${prep.review.gasLimit}; the wallet may change it.` : 'The request carries no gas limit: the wallet estimates it with the real signature.'), h('li', null, 'The request carries no fee fields (no maxFeePerGas, no priority fee): the wallet chooses them.'), h('li', null, 'Our estimate is the conservative gas bound for the whole transaction times an estimated fee per gas. It is not a cap and is not enforced on the wallet.'), h('li', null, 'The recovery operation fee is (verification gas + call gas + pre-verification gas) x the operation maximum fee per gas, exact amount shown above.'))), details('The calldata (hex)', h('pre', { class: 'preview', tabindex: '0' }, prep.request.data)), notice('warn', h('strong', null, 'This request contains your signed operation. '), EXTERNAL_WALLET_DISCLOSURE_TEXT)) : null;
    const fb = recon && (recon.fallback === 'allowed' || recon.fallback === 'allowed-with-acknowledgement') ? notice('info', h('strong', null, 'Another way to submit the same signed operation. '), recon.fallback === 'allowed-with-acknowledgement' ? 'The wallet\'s transaction may still be alive; the worst case of sending the same operation another way is a wasted fee, never a double execution. ' : '', 'Your recovery signature is not asked for again.',
      h('div', { class: 'actions' }, button('Use a bundler instead', () => { S.method = 'bundler'; ctx.changed(); }), button('Use a gas-paying key instead', () => { S.method = 'direct'; ctx.changed(); }))) : null;
    replace(sendBox, h('p', { class: 'hint' }, 'No exact retransmission in this mode: your wallet signs and sends the transaction itself, so this page never holds its bytes. It checks the chain, not the wallet\'s answer.'),
      h('div', { class: 'actions' }, prepBtn, sendBtn), review, last ? outcomeText(last.result) : null,
      last && last.result.state === 'ambiguous' ? h('div', { class: 'actions' }, button('Keep waiting (checking the chain)', () => { startPoll(s); void reconcile(s).catch(() => undefined); }, 'primary')) : null,
      last && (last.result.state === 'submitted' || last.result.state === 'ambiguous') ? h('div', null, h('div', { class: 'actions' }, checkBtn), pollBox) : null,
      recon ? h('div', { class: 'card', id: `${pfx}ext-recon`, 'data-state': recon.state }, h('h4', null, 'What the chain says'), p(badge(recon.state === 'included' ? 'info' : recon.state === 'reverted' ? 'fail' : 'warn', recon.state), ` ${recon.detail}`), p(h('strong', null, 'Next: '), recon.next),
        recon.state === 'included' ? p('The operation is included. The next stage verifies the execution and the key states itself.') : null, recon.verification && recon.verification.problems.length ? h('ul', null, ...recon.verification.problems.map((x) => h('li', null, x))) : null) : null, fb);
  };

  const render = () => { renderConn(); renderReport(); renderSend(); };
  subscribe(() => { if (el.isConnected) { renderConn(); renderReport(); } });
  const el = h('div', { id: `${pfx}wallet-panel` },
    notice('warn', h('strong', null, 'Before you choose this: '), EXTERNAL_WALLET_DISCLOSURE_TEXT), details('What this mode cannot do', p(EXTERNAL_WALLET_LIMITS_TEXT)), connBox, repBox, sendBox, out);
  return { el, refresh() { render(); void autoPreflight(false); } };
}
