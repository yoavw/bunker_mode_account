// R6a: the SUBMIT screen of the guided (default) view. After signing the page has ALREADY verified the signed operation independently (`prepare`), so this screen shows only what the user needs now: a short summary of
// the signed operation, ONE primary submission action for the chosen method (bundler / the user's own wallet / a gas-paying key), an optional "Save signed operation" action and, after sending, the automatic monitoring
// of the chain. Every action calls the SAME functions the 13-step view calls (`prepare`, `sendBundler`, `broadcast`, `retransmit`, `replaceFees`, `extPrepare`, `extSend`, `extReconcile`, `checkStatus`); the final
// guards inside them (fresh chain and session checks, wallet account/network/funding preflight) run on every send exactly as before. Nothing here signs anything or decides anything about security: it orders,
// automates and words what the library reports. The advanced view keeps the engineering version of this step (src/ui/step11.ts).
import { recommendFunding } from '@bunker/recovery-core';
import type { ExternalReconciliation, ExternalSendResult, ExternalSubmitterReport } from '@bunker/recovery-core/submit';
import { badge, button, details, field, h, input, notice, p, replace } from '../dom.ts';
import { explainError } from '../errors.ts';
import { resolveEndpoint } from '../chain.ts';
import type { ProviderDetail } from '@bunker/recovery-core';
import { findProviders, walletId, walletName as announcedName, watch } from '../dev-provider.ts';
import { connectWithUi } from './wallet-connect.ts';
import { savePlanAction } from './save-action.ts';
import { chainLabel, ethAmount, shortAddress, submitWalletName as walletName } from '../format.ts';
import { operationState } from '../opstate.ts';
import { POLL_INTERVALS_S, StatusPoller } from '../polling.ts';
import { notify, state } from '../state.ts';
import { EXTERNAL_WALLET_DISCLOSURE_TEXT, EXTERNAL_WALLET_LIMITS_TEXT, EXT_WAIT_MS, S, broadcast, checkStatus, extConnected, extDisconnect, extInvalidate, extPrepare, extReconcile, extSend, prepare, replaceFees, retransmit, selectedSubject, sendBundler, suggestedBundler, syncSubjects } from '../submission.ts';
import type { Subject } from '../submission.ts';
import type { Method } from '../submission.ts';
import { BUNDLER_STATE_WORDS, DIRECT_STATE_WORDS } from '../words.ts';
import { createDirectPanel } from './direct.ts';
import { runAction } from './common.ts';
import { renderReadiness } from './step11.ts';
import { downloadOuter } from './save.ts';

const addr = (a: string): HTMLElement => h('span', { class: 'mono addr' }, a);
const fee = (v: bigint | undefined): string => (v === undefined ? '?' : `${v} wei`);

export interface GuidedSubmitCtx { /** moves to a stage (4 = confirm recovery); used when the chain shows the operation included */ goto(n: number): void }
/** the narrow view of the wallet CONNECTION this screen needs (who is connected, the provider, the last preflight): everything else about connecting lives in the connection layer */
export interface WalletConnection { provider: typeof S.ext.provider; label: string; report: typeof S.ext.report }
export const walletConnection = (): WalletConnection => ({ provider: S.ext.provider, label: S.ext.label, report: S.ext.report });

export function createGuidedSubmit(ctx: GuidedSubmitCtx): { el: HTMLElement; refresh(): void; leave(): void } {
  const root = h('div', { id: 'gs' }), out = h('div', { class: 'live', role: 'status', 'aria-live': 'polite', id: 'gs-out' });
  let changing = false;
  const attempted = new Set<string>();
  const sel = (): Subject | null => selectedSubject();

  // ---------------------------------------------------------------- automatic verification of the signed operation (the SAME `prepare` the engineering view runs by button)
  const autoPrepare = (s: Subject): void => { const k = s.userOpHash.toLowerCase(); if (s.readiness !== null || attempted.has(k) || !state.verified) return; attempted.add(k); void prepare(s).catch(() => undefined).finally(() => render()); };
  const canSend = (s: Subject): boolean => !!s.ready && s.readiness?.state === 'ready';

  // ---------------------------------------------------------------- automatic monitoring after a send (read-only) and the move to the confirmation stage
  let poller: StatusPoller;
  const bundlerForStatus = (): string | null => (S.method === 'bundler' ? (S.bundlerUrl.trim() || suggestedBundler() || null) : null);
  const terminal = (st: NonNullable<Subject['status']>): string | null => (st.inclusion.found ? 'included' : st.outer?.state === 'mined-success' || st.outer?.state === 'mined-reverted' ? `the outer transaction was mined (${st.outer.state})` : st.outer?.state === 'nonce-consumed-by-other' ? 'the outer transaction nonce was used by another transaction' : null);
  poller = new StatusPoller(async () => {
    const s = sel(); if (!s) return { terminal: 'no signed operation is selected', summary: 'no operation' };
    const st = await checkStatus(s, bundlerForStatus());
    return { terminal: terminal(st), summary: `read at ${st.at}: ${st.inclusion.found ? 'included' : 'not included yet'}${st.bundler ? `; bundler ${st.bundler.state}` : ''}${st.outer ? `; outer ${st.outer.state}` : ''}` };
  }, () => { onPollChange(); });
  const POLL_S = POLL_INTERVALS_S[0];
  const startPolling = (): void => { if (!poller.running) poller.start(POLL_S * 1000); };
  const onPollChange = (): void => {
    const s = sel(); if (!s) return;
    if (!poller.running && poller.stoppedBecause && s.status && terminal(s.status)) { toConfirm(); return; }
    render();
  };
  let moved = false;
  const toConfirm = (): void => { if (moved) return; moved = true; stopWalletPoll(); poller.stop(null); notify(); ctx.goto(4); setTimeout(() => { moved = false; }, 1500); };

  // ---------------------------------------------------------------- the wallet path
  let providersBox: HTMLElement = h('div', { class: 'providers' }), walletBusy = false, walletErr: string | null = null, walletRefusal: { detail: string; failures?: { code: string; detail: string }[]; report?: ExternalSubmitterReport } | null = null, sending = false, waitMin = 0;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined; let waitTimer: ReturnType<typeof setInterval> | undefined, walletPoll: ReturnType<typeof setInterval> | undefined;
  const stopWait = (): void => { if (waitTimer) clearInterval(waitTimer); waitTimer = undefined; };
  const stopWalletPoll = (): void => { if (walletPoll) clearInterval(walletPoll); walletPoll = undefined; };
  /** builds AND independently verifies the exact outer request for the signed operation (core `prepareExternalSubmission`: guard, wallet account and network, funding, calldata re-encoded and compared byte for byte). Automatic; reads only. */
  const prepareWallet = async (s: Subject): Promise<void> => {
    if (!S.ext.provider || !canSend(s) || walletBusy || S.ext.prepared?.for === s.userOpHash || walletRefusal || walletErr) return;
    walletBusy = true; walletErr = null; render();
    try { const r = await extPrepare(s); walletRefusal = r.state === 'refused' ? { detail: r.detail, ...(r.failures ? { failures: r.failures } : {}), ...(r.report ? { report: r.report } : {}) } : null; }
    catch (e) { const x = explainError(e); walletErr = `${x.title}: ${x.detail}`; walletRefusal = null; }
    finally { walletBusy = false; render(); }
    // not usable yet (funding, network, account): look again every 10 seconds, read-only, while this screen is shown
    if ((walletRefusal || walletErr) && !recheckTimer) recheckTimer = setTimeout(() => { recheckTimer = undefined; if (root.isConnected && root.offsetParent !== null && S.method === 'wallet') { walletRefusal = null; walletErr = null; const x = sel(); if (x) void prepareWallet(x); } }, 10_000);
  };
  // ---- the connection: the bounded, cancellable connection layer of R6b (ui/wallet-connect.ts: explicit provider object, eth_accounts before eth_requestAccounts, 20 s wait, Cancel / Try again). This screen only
  // needs its result through the narrow `walletConnection()` view above (who is connected, the provider, the latest preflight) and re-prepares the request after a (re)connection or a wallet change.
  let unwatch: (() => void) | null = null; const attemptBox = h('div', { class: 'live', id: 'gs-ext-attempt' });
  const showProviders = async (): Promise<void> => {
    const found = await findProviders();
    replace(providersBox, found.length === 0 ? p('No browser wallet announced itself to this page. A wallet extension may need permission to run on this page.')
      : h('div', null, found.length > 1 ? p(h('span', { class: 'hint' }, `${found.length} wallets were found. Choose the one you want to pay with: only that wallet is contacted.`)) : null,
        h('ul', null, ...found.map((d) => h('li', null, d.info.icon ? h('img', { src: d.info.icon, alt: '', width: '24', height: '24' }) : null, ' ', h('strong', null, announcedName(d)), ' ', h('span', { class: 'hint' }, `(${walletId(d)}) `), button(`Connect ${d.info.name}`, () => void connectTo(d), 'primary'))))));
  };
  /** this screen watches the CURRENT provider itself (it may have been connected by the sign step's panel): an account or network change re-checks and re-prepares by itself; while a request is pending nothing is touched */
  let watchedProvider: unknown = null;
  const attachWatch = (): void => {
    const mine = S.ext.provider; if (!mine || watchedProvider === mine) return; unwatch?.(); watchedProvider = mine; const live = (): boolean => S.ext.provider === mine;
    const changedByWallet = (note: string): void => {
      if (S.ext.sendPending || sending) { S.ext.note = 'The wallet changed its account or network while a request is pending. That request stays with the wallet: it may still be sent; this page checks the chain.'; render(); return; }
      extInvalidate(note); walletRefusal = null; walletErr = null; render(); const s = sel(); if (s) void prepareWallet(s);
    };
    unwatch = watch(mine, {
      onAccountsChanged: () => { if (live()) changedByWallet('The wallet changed its selected account. What was checked for the earlier account no longer applies: it is checked again for the new account, and nothing was sent.'); },
      onChainChanged: () => { if (live()) changedByWallet('The wallet changed its network. What was checked before no longer applies: it is checked again, and nothing was sent.'); },
      onDisconnect: () => { if (live()) { extDisconnect('The wallet disconnected from this page. Nothing was sent.'); render(); } },
    });
  };
  const connectTo = async (d: ProviderDetail): Promise<void> => {
    if (S.ext.sendPending || sending) { replace(attemptBox, notice('info', 'A request is pending in your wallet. The connection is not changed while it is pending.')); return; }
    const r = await connectWithUi(attemptBox, d, () => void connectTo(d)); if (!r) return;
    extConnected(d.provider, announcedName(d)); watchedProvider = null; attachWatch();
    replace(attemptBox); walletRefusal = null; walletErr = null; render(); const s = sel(); if (s) void prepareWallet(s);
  };
  const reconcile = async (s: Subject): Promise<ExternalReconciliation> => {
    const r = await extReconcile(s); notify();
    if (r.state === 'included') toConfirm(); else if (r.state === 'reverted' || r.state === 'replaced' || r.state === 'no-transaction-found') stopWalletPoll();
    render(); return r;
  };
  const startWalletPoll = (s: Subject): void => { stopWalletPoll(); walletPoll = setInterval(() => void reconcile(s).catch(() => undefined), 5_000); };
  const outcomeText = (r: ExternalSendResult): HTMLElement => {
    if (r.state === 'submitted') return notice('info', h('strong', { id: 'gs-ext-submitted' }, 'The wallet sent a transaction. '), `Its hash is ${r.txHash}. That is not yet inclusion: this page is checking the chain by itself.`);
    if (r.state === 'rejected-by-wallet') return notice('warn', h('strong', { id: 'gs-ext-rejected' }, 'Your wallet reports that you rejected the request. '), 'No transaction hash came back, but your recovery signature was already handed to the wallet and may have been forwarded: treat the recovery key as possibly exposed. A rejection is not proof that nothing was broadcast; this page checks the chain. Your signed operation is kept: you can submit it again, or use another way to submit. Your recovery signature is not asked for again.', details('Details', p(r.detail)));
    if (r.state === 'refused') return notice('fail', h('strong', { id: 'gs-ext-refused' }, 'Not sent: a check failed just before the request. '), r.detail, r.failures?.length ? h('ul', null, ...r.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null, p('Your wallet was not asked to send anything.'));
    if (r.state === 'busy') return notice('warn', h('strong', null, 'Busy. '), r.detail);
    return notice('warn', h('strong', { id: 'gs-ext-ambiguous' }, 'Still waiting: the outcome is not known. '), `${r.detail} This is NOT a failure and NOT proof that nothing was sent: your wallet may still hold the request, or may have sent it. This page looks at what the chain says before anything else is done.`);
  };
  /** the ONE request to the wallet. Prepared again first when needed (a changed wallet account, a reload); the core repeats its final guard and the wallet preflight immediately before the request to the wallet. */
  const sendWallet = async (btn: HTMLButtonElement, s: Subject): Promise<void> => {
    sending = true; waitMin = 0; stopWait(); render();   // the connection controls disappear AT ONCE (before the request), not at the next redraw
 waitTimer = setInterval(() => { waitMin = Math.floor((Date.now() - t0) / 60000); replace(out, h('p', { class: 'working', id: 'gs-ext-waiting' }, `Waiting for your wallet. Confirm the transaction there. This page waits up to ${EXT_WAIT_MS / 60000} minutes (${waitMin} so far).`)); }, 1000);
    const t0 = Date.now();
    await runAction(btn, out, `Your wallet is asking you to confirm. This page waits up to ${EXT_WAIT_MS / 60000} minutes.`, async () => {
      try {
        if (!(S.ext.prepared && S.ext.prepared.for === s.userOpHash)) { const r = await extPrepare(s); walletRefusal = r.state === 'refused' ? { detail: r.detail, ...(r.failures ? { failures: r.failures } : {}), ...(r.report ? { report: r.report } : {}) } : null; if (r.state === 'refused') { render(); replace(out); return; } }
        await extSend(s);
      } finally { stopWait(); sending = false; }
      notify(); render(); replace(out);
      const l = s.extLog[s.extLog.length - 1];
      if (l && (l.result.state === 'submitted' || l.result.state === 'ambiguous' || l.result.state === 'rejected-by-wallet')) { await reconcile(s).catch(() => undefined); if (s.extRecon?.state !== 'included') startWalletPoll(s); }
    }, explainError);
    stopWait(); sending = false; render();
  };

  // ---------------------------------------------------------------- pieces
  const summary = (s: Subject): HTMLElement => {
    const pl = s.artifact.plan, b = s.artifact.binding;
    const urgent = s.bundlerLog.some((e) => e.result.state === 'uncertain') || s.directLog.some((e) => e.result.state === 'unknown') || s.extLog.some((e) => e.result.state === 'ambiguous');
    const sent = s.bundlerLog.length + s.directLog.length + s.extLog.length > 0;
    const op = operationState();
    return h('section', { class: 'card', id: 'gs-summary', 'aria-label': 'The signed operation' }, h('h3', null, 'The recovery operation is signed'),
      h('p', { id: 'gs-state', 'data-phase': op.phase }, h('strong', null, op.label), '. ', sent ? '' : 'It is saved in this page only; nothing has been sent to any network yet.'),
      h('dl', { class: 'facts' }, h('dt', null, 'Account'), h('dd', null, addr(b.account)), h('dt', null, 'Network'), h('dd', null, chainLabel(b.chainId)), h('dt', null, 'Signed by (retired by this operation)'), h('dd', null, addr(pl.authenticator)),
        h('dt', null, 'New key enabled'), h('dd', null, addr(pl.replacements[0]?.address ?? '')), h('dt', null, 'Operation hash'), h('dd', { class: 'mono addr' }, shortAddress(s.userOpHash))),
      savePlanAction(), h('p', { class: 'hint' }, urgent ? 'The submission is uncertain: save the signed operation now, so that it can be submitted again whatever happens to this page.' : 'Optional but recommended: the signed operation exists only in this page until you save it. Closing the page loses it.'));
  };
  const readinessBox = (s: Subject): HTMLElement => {
    const r = s.readiness;
    const box = h('div', { class: 'live', id: 'readiness-box' });
    if (!r) { replace(box, p('Checking the signed operation against the chain...')); return box; }
    const card = renderReadiness(r, (confirmations) => { void runAction(box.querySelector('button') as HTMLButtonElement, out, 'Checking again with your confirmation...', async () => { await prepare(s, confirmations); render(); replace(out); }, explainError); });
    if (r.state === 'ready') replace(box, details('Verified: the signature and the operation were checked independently against the chain (details)', card)); else replace(box, card);
    return box;
  };
  const changeMethod = (): HTMLElement => {
    const mk = (id: string, value: Method, label: string): HTMLElement => { const rd = h('input', { type: 'radio', name: 'gs-method', id, value }); (rd as HTMLInputElement).checked = S.method === value; rd.addEventListener('change', () => { S.method = value; changing = false; render(); }); return h('label', { for: id, class: 'radio' }, rd, ` ${label}`); };
    return h('div', { class: 'card', id: 'gs-methods' }, h('p', null, h('strong', null, 'Submit it another way')), p('The same signed operation is used: you are not asked to sign again.'), h('div', { class: 'radios', role: 'radiogroup', 'aria-label': 'Way to submit' },
      mk('gs-m-bundler', 'bundler', 'Through a bundler'), mk('gs-m-wallet', 'wallet', 'With my existing wallet paying the gas'), mk('gs-m-direct', 'direct', 'With a gas-paying key')));
  };
  const methodName = (): string => (S.method === 'bundler' ? 'through a bundler' : S.method === 'wallet' ? `with ${walletName(S.ext.label)} paying the gas` : 'with a gas-paying key');
  const resultItems = (s: Subject): HTMLElement[] => {
    const items: HTMLElement[] = [];
    for (const e of s.bundlerLog) { const w = BUNDLER_STATE_WORDS[e.result.state]!; items.push(h('div', { class: 'card submit-event', 'data-kind': 'bundler', 'data-state': e.result.state }, p(badge(w.tone, w.label), ` to ${e.destination}`), p(w.text), p(h('small', null, e.result.detail)), e.result.failures?.length ? h('ul', null, ...e.result.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null)); }
    for (const e of s.directLog) { const w = DIRECT_STATE_WORDS[e.result.state]!; items.push(h('div', { class: 'card submit-event', 'data-kind': 'direct', 'data-state': e.result.state }, p(badge(w.tone, `${e.action}: ${w.label}`), ` to ${e.destination}`), p(w.text), p(h('small', null, e.result.detail)),
      e.result.txHash ? h('dl', { class: 'facts' }, h('dt', null, 'Outer transaction'), h('dd', { class: 'mono addr' }, e.result.txHash), h('dt', null, 'Nonce / gas / fees'), h('dd', null, `${e.result.nonce ?? '?'} / ${e.result.gas ?? '?'} / max ${fee(e.result.maxFeePerGas)}, tip ${fee(e.result.maxPriorityFeePerGas)}`)) : null, e.result.failures?.length ? h('ul', null, ...e.result.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null)); }
    return items;
  };
  const statusLine = (s: Subject): HTMLElement | null => {
    const st = s.status, sent = s.bundlerLog.some((e) => e.result.state === 'accepted') || s.directLog.some((e) => e.result.state === 'accepted') || s.extLog.some((e) => e.result.state === 'submitted' || e.result.state === 'ambiguous');
    if (!sent && !st?.inclusion.found) return null;
    const again = button('Check the chain now', (e) => void runAction(e.currentTarget as HTMLButtonElement, out, 'Asking the bundler and reading the chain...', async () => { await checkStatus(s, bundlerForStatus()); notify(); render(); replace(out); if (s.status?.inclusion.found) toConfirm(); }, explainError)); again.id = 'gs-check-status';
    return h('div', { class: 'card', id: 'gs-status' }, st?.inclusion.found ? p(badge('info', 'Included'), ` The operation was found in block ${st.inclusion.blockNumber}. Verifying the result...`)
      : poller.running ? p(`Waiting for the chain (checking every ${POLL_S} seconds, read-only). ${poller.lastSummary}`) : p(poller.stoppedBecause ? `Not watching the chain at the moment: ${poller.stoppedBecause}. ` : ''), st?.inclusion.found ? null : h('div', { class: 'actions' }, again));
  };

  // ---- bundler
  const bundlerView = (s: Subject): HTMLElement => {
    const url = input({ placeholder: suggestedBundler() || 'https://... (your bundler)', inputmode: 'url', value: S.bundlerUrl || suggestedBundler() }); const dest = h('p', { class: 'hint', id: 'bundler-dest' }); const reason = h('p', { class: 'reason', id: 'gs-reason' });
    const target = (): string => url.value.trim() || suggestedBundler();
    const destNote = (): void => { let d = '(none yet)'; try { const t = target(); if (t) d = resolveEndpoint(t); } catch { d = '(not a valid address yet)'; } replace(dest, `The signed operation, which carries the real signature, is sent to exactly this address (including its path): ${d}. It is separate from your chain node.`); };
    const sendB = button('Submit to the bundler', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Checking once more, then sending the signed operation to the bundler...', async () => { await sendBundler(s, target()); notify(); render(); replace(out); startPolling(); }, explainError), 'primary'); sendB.id = 'send-bundler';
    const again = button('Send the IDENTICAL operation again', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Checking once more, then sending the identical operation again (no signer is involved)...', async () => { await sendBundler(s, target()); notify(); render(); replace(out); startPolling(); }, explainError)); again.id = 'send-bundler-again';
    const update = (): void => {
      const why = !s.readiness ? 'Waiting for the automatic check of the signed operation.' : !canSend(s) ? 'The operation cannot be submitted as it stands (see the checks above).' : target() === '' ? 'Enter your bundler\'s address to submit.' : '';
      sendB.disabled = why !== ''; again.disabled = why !== '' || s.bundlerLog.length === 0; replace(reason, why);
    };
    url.addEventListener('input', () => { S.bundlerUrl = url.value; destNote(); update(); }); url.id = 'bundler-url'; destNote(); update();
    return h('div', { id: 'gs-bundler' }, h('p', null, 'A bundler is an ERC-4337 service you choose; it sends the operation and the gas is paid from your account\'s deposit or balance.'), field('bundler-url', 'Bundler endpoint', url).wrap, dest, h('div', { class: 'actions' }, sendB, s.bundlerLog.length ? again : null), reason);
  };

  // ---- gas-paying key
  let direct: ReturnType<typeof createDirectPanel> | null = null;
  const directView = (s: Subject): HTMLElement => {
    direct ??= createDirectPanel({ pfx: 's11-', target: () => { const x = sel(); return x ? { operation: x.artifact.operation, key: x.userOpHash, ledger: x.ledger } : null; }, changed: () => render() });
    const outers = s.ledger.outer; const reason = h('p', { class: 'reason', id: 'gs-reason' });
    const sendD = button('Broadcast the outer transaction', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Checking once more, signing the outer transaction with the submission key, holding its bytes, then broadcasting...', async () => { await broadcast(s); notify(); render(); replace(out); startPolling(); }, explainError), 'primary'); sendD.id = 'send-direct';
    sendD.disabled = !canSend(s) || !S.signer || !!s.ledger.newestOuter();
    const why = !s.readiness ? 'Waiting for the automatic check of the signed operation.' : !canSend(s) ? 'The operation cannot be submitted as it stands (see the checks above).' : !S.signer ? 'Create or import the submission key above first.' : s.ledger.newestOuter() ? '' : '';
    replace(reason, why);
    const reD = button('Retransmit the IDENTICAL outer transaction', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Re-sending the stored bytes (no key is used)...', async () => { await retransmit(s); notify(); render(); replace(out); startPolling(); }, explainError)); reD.id = 'retransmit-direct'; reD.disabled = !canSend(s) || !s.ledger.newestOuter();
    const repD = button('Replace with higher fees (same nonce, same operation)', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Signing a fee replacement with the submission key (no recovery signature is involved)...', async () => { await replaceFees(s); notify(); render(); replace(out); startPolling(); }, explainError)); repD.id = 'replace-fees'; repD.disabled = !canSend(s) || !S.signer || !s.ledger.newestOuter();
    return h('div', { id: 'gs-direct' }, direct.el, h('div', { class: 'actions' }, sendD), reason,
      outers.length ? details('If it stays pending: retransmit or replace the fees', p('A nonce is never released by a node answer: only the chain consuming it, an identical retransmission or an explicit same-nonce replacement move on. A fee replacement keeps sender, nonce, destination and the exact operation, so no new recovery signature is needed.'),
        h('div', { class: 'actions' }, reD, repD, button('Save the outer transaction (exact bytes)', () => downloadOuter(s)))) : null);
  };

  // ---- the user's own wallet
  const walletView = (s: Subject): HTMLElement => {
    const c = walletConnection(); const prep = S.ext.prepared && S.ext.prepared.for === s.userOpHash ? S.ext.prepared.prepared : null; const last = s.extLog[s.extLog.length - 1]; const recon = s.extRecon;
    if (!c.provider) {
      replace(providersBox);
      return h('div', { id: 'gs-wallet' }, S.ext.note ? notice('warn', S.ext.note) : null, p('Connect the wallet that will pay the gas. This page only reads its selected account and its network; it never switches either, and it does not ask the wallet to sign anything for Bunker.'),
        h('div', { class: 'actions' }, (() => { const b = button('Look for browser wallets', () => void showProviders(), 'primary'); b.id = 'gs-find-wallets'; return b; })()), providersBox, attemptBox);
    }
    const name = walletName(c.label);
    const done = !!last && (last.result.state === 'submitted' || last.result.state === 'ambiguous') && recon?.state !== 'no-transaction-found' && recon?.fallback !== 'allowed';
    const sendBtn = button(`Submit recovery with ${name}`, (e) => void sendWallet(e.currentTarget as HTMLButtonElement, s), 'primary'); sendBtn.id = 'gs-ext-send';
    const why = !canSend(s) ? 'The operation cannot be submitted as it stands (see the checks above).' : walletBusy || (!prep && !walletRefusal && !walletErr) ? `Checking ${name} and preparing the exact request...` : !prep ? 'Your wallet cannot be used yet (see above).' : done ? 'A request was already handed to the wallet; this page is checking the chain.' : '';
    sendBtn.disabled = why !== '' || sending;
    const rep = prep?.report ?? walletRefusal?.report; const rec = rep && rep.worstCaseCost !== undefined && rep.balance !== undefined ? recommendFunding(rep.worstCaseCost, rep.balance) : null;
    const review = prep ? h('div', { class: 'card', id: 'gs-ext-review' },
      h('dl', { class: 'facts' }, h('dt', null, 'Gas payer (your wallet account)'), h('dd', { id: 'gs-ext-submitter' }, addr(prep.review.submitter)), h('dt', null, 'Sent to (the EntryPoint, not your account)'), h('dd', null, addr(prep.review.destination)),
        h('dt', null, 'Network'), h('dd', null, chainLabel(prep.review.chainId)), h('dt', null, 'Value'), h('dd', null, '0 ETH'),
        h('dt', null, 'Maximum fee of the recovery operation'), h('dd', { id: 'gs-ext-max-userop-fee' }, ethAmount(prep.review.maxUserOperationFee), h('p', { class: 'hint' }, 'Authorized by your recovery signature and enforced by the account and the EntryPoint.')),
        h('dt', null, 'Our estimate (feasibility check only)'), h('dd', { id: 'gs-ext-estimate' }, prep.review.worstCaseCost !== undefined ? ethAmount(prep.review.worstCaseCost) : 'unknown', h('p', { class: 'hint' }, 'Used only to check that the wallet account can probably pay. It does not limit your wallet.')),
        h('dt', null, 'Fee of the wallet transaction'), h('dd', { id: 'gs-ext-wallet-fee' }, 'Chosen by your wallet. Check the maximum fee it shows and approve it there; it may differ from our estimate.')),
      details('Exact request: calldata and gas', h('ul', null, h('li', null, `The calldata is ${prep.review.calldataBytes} bytes, re-encoded independently from your signed operation and equal to it byte for byte.`), h('li', null, prep.review.gasLimit !== undefined && prep.review.requestCarriesGas ? `The request suggests a gas limit of ${prep.review.gasLimit}; the wallet may change it.` : 'The request carries no gas limit: the wallet estimates it.'), h('li', null, 'The request carries no fee fields: the wallet chooses them.'), h('li', null, `Gas refund goes to ${prep.review.beneficiary}.`)),
        h('pre', { class: 'preview', tabindex: '0' }, prep.request.data)), details('What this way of submitting cannot do', p(EXTERNAL_WALLET_LIMITS_TEXT))) : null;
    const problems = walletRefusal ? notice('fail', h('strong', null, 'Your wallet cannot be used yet. '), walletRefusal.detail, walletRefusal.failures?.length ? h('ul', null, ...walletRefusal.failures.map((f) => h('li', null, `${f.code}: ${f.detail}`))) : null,
      rec && rec.shortfallWei > 0n && rep?.submitter ? p(`Send at least ${rec.recommendedEth} ETH to ${rep.submitter} on this network (exactly ${rec.exactEth} ETH is missing); this page checks again by itself.`) : null) : walletErr ? notice('fail', walletErr) : null;
    const fb = recon && (recon.fallback === 'allowed' || recon.fallback === 'allowed-with-acknowledgement') ? notice('info', h('strong', null, 'Another way to submit the same signed operation. '), recon.fallback === 'allowed-with-acknowledgement' ? 'The wallet\'s transaction may still be alive; the worst case of sending the same operation another way is a wasted fee, never a double execution. ' : '', 'Your recovery signature is not asked for again. Use "Use another way to submit" below.') : null;
    return h('div', { id: 'gs-wallet' }, h('p', null, badge('info', 'Connected'), ` ${name}. `, (S.ext.sendPending || sending) ? null : button('Disconnect', () => { if (S.ext.sendPending || sending) return; unwatch?.(); unwatch = null; extDisconnect(); walletRefusal = null; render(); }, 'link')),
      S.ext.note ? notice('warn', S.ext.note) : null, h('p', { class: 'hint', id: 'gs-ext-state' }, `The recovery operation is signed and saved in this page; the wallet transaction that will carry it is not yet signed or sent: ${name} signs and sends it when you submit.`), review, problems,
      notice('warn', h('strong', null, 'Before you submit: '), EXTERNAL_WALLET_DISCLOSURE_TEXT),
      h('div', { class: 'actions' }, sendBtn), h('p', { class: 'reason', id: 'gs-reason' }, why),
      last ? outcomeText(last.result) : null,
      recon ? h('div', { class: 'card', id: 'gs-ext-recon', 'data-state': recon.state }, h('h4', null, 'What the chain says'), p(badge(recon.state === 'included' ? 'info' : recon.state === 'reverted' ? 'fail' : 'warn', recon.state), ` ${recon.detail}`), p(h('strong', null, 'Next: '), recon.next), recon.verification && recon.verification.problems.length ? h('ul', null, ...recon.verification.problems.map((x) => h('li', null, x))) : null) : null, fb);
  };

  // ---------------------------------------------------------------- render
  function render(): void {
    const s = sel();
    if (!state.verified) { replace(root, notice('warn', 'Find the account first: a signed operation is verified against the chain identity you checked.')); return; }
    if (!s) { replace(root, notice('info', 'There is no signed operation in this page yet. Sign one, or resume a saved one from the start page.')); return; }
    syncSubjects(); autoPrepare(s); attachWatch();
    if (S.method === 'wallet') void prepareWallet(s);
    const included = !!s.status?.inclusion.found;
    const body = S.method === 'bundler' ? bundlerView(s) : S.method === 'direct' ? directView(s) : walletView(s);
    if (S.method === 'direct' && direct) direct.refresh();
    replace(root, summary(s), readinessBox(s),
      h('section', { class: 'card', id: 'gs-submit', 'aria-label': 'Submit' }, h('h3', null, 'Submit the signed operation'), h('p', { class: 'hint', id: 'gs-method-name' }, `Submitting ${methodName()}. `, (sending || S.ext.sendPending) ? null : button('Use another way to submit', () => { changing = !changing; render(); }, 'link')), changing ? changeMethod() : null, included ? null : body),
      statusLine(s), h('div', { id: 'submit-result', class: 'live' }, ...resultItems(s)), out);
  }
  return { el: root, refresh: render, leave() { poller.stop(null); stopWalletPoll(); stopWait(); clearTimeout(recheckTimer); recheckTimer = undefined; } };
}
