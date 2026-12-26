// The DIRECT-submission setup panel (R3 review section 3, "Direct"): a SEPARATE ordinary EOA pays the outer gas for EntryPoint.handleOps; the recovery authority never needs ETH. This panel is shared by step 10 (the
// feasibility check BEFORE the recovery authority is asked to sign) and step 11 (broadcast, retransmission, fee replacement). The outer signer is a LOCAL KEY only in this release (generated here with a saved backup, or
// imported); it is held in memory only and never stored.
import { verifyBackup } from '@bunker/recovery-core/replacement';
import { badge, button, details, download, field, h, input, notice, p, replace } from '../dom.ts';
import { explainError } from '../errors.ts';
import { recommendFunding } from '@bunker/recovery-core';
import { ethExact } from '../format.ts';
import { resolveEndpoint } from '../chain.ts';
import { workerFactory, workerSupported } from '../worker.ts';
import { S, forgetSigner, generateSigner, importSignerFromKeyText, importSignerFromKeystore, feasibility, signerKeystore, submitRpcUrl, suggestedSubmit } from '../submission.ts';
import type { SubmissionLedger } from '@bunker/recovery-core/submit';
import { liveRegion, runAction, showError } from './common.ts';
import { UI, adv } from './mode.ts';

export interface DirectTarget { operation: Parameters<typeof feasibility>[0]; key: string; ledger?: SubmissionLedger }
/** R5b: exact amounts (the former six-decimal display rounded DOWN, which understated what must be sent) */
const eth = (wei: bigint): string => ethExact(wei);

/** `pfx` keeps the element ids unique when the panel appears in two steps (step 10: before signing, step 11: submission) */
export function createDirectPanel(ctx: { target(): DirectTarget | null; changed(): void; pfx?: string }): { el: HTMLElement; refresh(): void } {
  const pfx = ctx.pfx ?? '';
  const keyBox = h('div', { class: 'live' }), feasBox = h('div', { class: 'live', id: (pfx + 'feasibility-box') }), out = liveRegion();
  const rpc = input({ placeholder: suggestedSubmit() || 'https://... (empty: the node of step 1)', inputmode: 'url' }); rpc.addEventListener('input', () => { S.submitUrl = rpc.value; dest(); });
  const destBox = h('p', { class: 'hint', id: (pfx + 'sub-rpc-dest') });
  const dest = () => { let d = ''; try { d = resolveEndpoint(submitRpcUrl()); } catch { d = '(not a valid address yet)'; } replace(destBox, `The outer transaction, which carries the real signature, would be sent to exactly this address (including its path): ${d}. Reads (nonce, balance, fees, receipts) go to the node of step 1.`); };
  const gas = input({ inputmode: 'numeric', placeholder: 'only if the gas schedule is not Prague' }); gas.addEventListener('input', () => { S.outerGas = gas.value; });

  const renderKey = () => {
    if (!S.signer) {
      const pk = input({ type: 'password' }), ksFile = h('input', { type: 'file', accept: '.json,application/json,*/*', id: (pfx + 'eoa-ks-file') }), ksPw = input({ type: 'password' });
      const bOut = liveRegion();
      const gen = button('Generate a fresh submission key', () => { generateSigner(); ctx.changed(); renderKey(); renderFeas(); }, 'primary'); gen.id = (pfx + 'eoa-generate');
      const usePk = button('Use this key', (e) => runAction(e.currentTarget as HTMLButtonElement, bOut, 'Reading the key...', async () => { importSignerFromKeyText(pk.value); pk.value = ''; ctx.changed(); renderKey(); renderFeas(); }, explainError)); usePk.id = (pfx + 'eoa-use-pk');
      const useKs = button('Use this keystore', (e) => runAction(e.currentTarget as HTMLButtonElement, bOut, 'Decrypting (this can take several seconds)...', async () => {
        const f = (ksFile as HTMLInputElement).files?.[0]; if (!f) throw new Error('choose the keystore file'); if (f.size > 64 * 1024) throw new Error('that file is too large for a keystore');
        const t = await f.text(); const pw = ksPw.value; ksPw.value = ''; (ksFile as HTMLInputElement).value = ''; await importSignerFromKeystore(t, pw); ctx.changed(); renderKey(); renderFeas();
      }, explainError)); useKs.id = (pfx + 'eoa-use-ks');
      replace(keyBox,
        p('Choose the key that pays the outer gas. It must be an ordinary account that has never been, and is not, an authority of the Bunker account.'),
        h('div', { class: 'actions' }, gen), p('A generated key is random, made in this page; you must save a backup before funding it.'),
        details('or import a key I already have (it is held in memory only)', field((pfx + 'eoa-pk'), 'Private key (64 hex digits)', pk).wrap, h('div', { class: 'actions' }, usePk),
          field((pfx + 'eoa-ks-file'), 'or a keystore file', ksFile).wrap, field((pfx + 'eoa-ks-pw'), 'Keystore password', ksPw).wrap, h('div', { class: 'actions' }, useKs)), bOut);
      return;
    }
    const k = S.signer; const bkOut = liveRegion();
    const pw1 = input({ type: 'password' }), pw2 = input({ type: 'password' }), bkFile = h('input', { type: 'file', accept: '.json,application/json,*/*', id: (pfx + 'eoa-bk-file') }), bkPw = input({ type: 'password' });
    const skip = h('input', { type: 'checkbox', id: (pfx + 'eoa-skip-backup') }); (skip as HTMLInputElement).checked = S.backupSkipped; skip.addEventListener('change', () => { S.backupSkipped = (skip as HTMLInputElement).checked; renderKey(); });
    replace(keyBox,
      h('dl', { class: 'facts' }, h('dt', null, 'Submission key'), h('dd', { class: 'mono addr', id: (pfx + 'eoa-address') }, k.address), h('dt', null, 'Origin'), h('dd', null, S.signerOrigin === 'generated' ? 'generated in this page' : 'imported (held in memory only)'),
        h('dt', null, 'Backup'), h('dd', { id: (pfx + 'eoa-backup-state') }, S.signerOrigin === 'imported' ? badge('info', 'you already hold this key') : S.backupVerified ? badge('pass', 'saved backup verified') : S.backupSkipped ? badge('warn', 'no backup (you accepted the risk)') : badge('warn', 'NOT backed up yet: do not fund this address'))),
      S.signerOrigin === 'generated' && !S.backupVerified ? h('div', { class: 'card' }, h('h4', null, 'Back up the submission key before sending it any funds'), p('Choose a password (8 or more characters), create the encrypted keystore file, save it, then select the saved file here and decrypt it again to verify. Make a second copy with a different password if you like: independent copies are the best protection.'),
        field((pfx + 'eoa-pw1'), 'Password', pw1).wrap, field((pfx + 'eoa-pw2'), 'Repeat the password', pw2).wrap,
        h('div', { class: 'actions' }, button('Create the encrypted backup file', (e) => runAction(e.currentTarget as HTMLButtonElement, bkOut, 'Encrypting (scrypt)...', async () => {
          if (pw1.value !== pw2.value) throw new Error('the two passwords differ'); if (pw1.value.length < 8) throw new Error('use a password of at least 8 characters');
          const r = signerKeystore(pw1.value); pw1.value = ''; pw2.value = ''; download(`bunker-submission-key-${r.address.slice(2, 10).toLowerCase()}.json`, r.json, 'application/json');
          replace(bkOut, notice('info', 'The encrypted keystore was offered for download. Save it, then verify the saved file below.'));
        }, explainError), 'primary')),
        field((pfx + 'eoa-bk-file'), 'The SAVED backup file', bkFile).wrap, field((pfx + 'eoa-bk-pw'), 'Its password', bkPw).wrap,
        h('div', { class: 'actions' }, button('Verify the saved backup', (e) => runAction(e.currentTarget as HTMLButtonElement, bkOut, 'Decrypting the saved file...', async () => {
          const f = (bkFile as HTMLInputElement).files?.[0]; if (!f) throw new Error('choose the saved backup file'); if (f.size > 64 * 1024) throw new Error('that file is too large for a keystore');
          const text = await f.text(); const pw = bkPw.value; bkPw.value = ''; (bkFile as HTMLInputElement).value = '';
          const r = await verifyBackup(text, pw, k.address, workerSupported() ? { workerFactory } : {});
          if (r.ok) { S.backupVerified = true; ctx.changed(); renderKey(); renderFeas(); } else replace(bkOut, notice('fail', `Not verified: ${r.detail} (${r.code})`));
        }, explainError))),
        h('div', { class: 'field' }, h('label', { for: (pfx + 'eoa-skip-backup') }, skip, ' I will not back this key up. I understand that any ETH I send to it is lost if this page closes before the transaction is mined.')), bkOut) : null,
      h('div', { class: 'actions' }, button('Forget this key (clear it from memory)', () => { forgetSigner(); ctx.changed(); renderKey(); renderFeas(); })));
  };
  /** R5b (guided view): the feasibility is read automatically once per operation and key as soon as both exist (reads only: no signature, nothing sent); the button stays for a later refresh, for example after funding */
  const autoDone = new Set<string>(); let recheckTimer: ReturnType<typeof setTimeout> | undefined;
  const renderFeas = () => {
    const f = S.feasibility; const t = ctx.target();
    if (UI.guided && S.signer && t && (!f || f.for !== t.key)) { const k = `${t.key}|${S.signer.address}`; if (!autoDone.has(k)) { autoDone.add(k); void feasibility(t.operation, t.key, t.ledger).then(() => { ctx.changed(); renderFeas(); }, () => undefined); } }
    const btn = button('Check feasibility now (reads only: no signature, nothing is sent)', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Reading balance, nonce, fees and the key status...', async () => {
      const tt = ctx.target(); if (!tt) throw new Error('there is no operation to check yet'); await feasibility(tt.operation, tt.key, tt.ledger); ctx.changed(); renderFeas(); replace(out);
    }, explainError), 'primary'); btn.id = (pfx + 'eoa-feasibility'); if (!S.signer || !t) btn.disabled = true;
    const r = f && t && f.for === t.key ? f.result : null;
    // guided view: while the check says "not feasible", look again every 10 seconds (reads only) so that a funding transaction is noticed without pressing anything; stops when the panel is gone or hidden
    clearTimeout(recheckTimer);
    if (UI.guided && r && !r.ready && t) recheckTimer = setTimeout(() => { if (el.isConnected && el.offsetParent !== null && S.feasibility === f && S.signer) void feasibility(t.operation, t.key, t.ledger).then(() => { ctx.changed(); renderFeas(); }, () => undefined); }, 10_000);
    replace(feasBox, h('div', { class: 'actions' }, r ? adv(btn) : btn),
      r ? h('div', { class: 'card', id: (pfx + 'feasibility-result'), 'data-ready': String(r.ready) }, notice(r.ready ? 'info' : 'fail', h('strong', null, r.ready ? 'Direct submission looks feasible. ' : 'Direct submission is NOT feasible yet. '), r.ready ? `Worst-case outer cost ${r.worstCaseCost !== undefined ? `${eth(r.worstCaseCost)} ETH` : 'unknown'}; balance ${r.balance !== undefined ? `${eth(r.balance)} ETH` : 'unknown'}. Fees and balance are not part of the recovery signature and are checked again right before the broadcast.` : 'Fix the points below. The recovery authority is not asked to sign while direct submission is chosen and this check fails.'),
        h('ul', null, ...r.checks.map((c) => h('li', null, c.ok ? badge('info', 'ok') : badge('fail', 'FAILED'), ` ${c.id}: ${c.detail}`))),
        !r.ready && r.worstCaseCost !== undefined && r.balance !== undefined && r.balance < r.worstCaseCost ? (() => { const rec = recommendFunding(r.worstCaseCost, r.balance); return p(`Send at least ${rec.recommendedEth} ETH more to ${S.signer?.address} on this chain (exactly ${rec.exactEth} ETH is needed; the recovery authority itself needs no ETH).`); })() : null) : p('Not checked yet.'));
  };
  const el = h('div', { id: (pfx + 'direct-panel') },
    notice('info', h('strong', null, 'Direct submission. '), 'A separate ordinary account sends one transaction, EntryPoint.handleOps with your signed operation, and pays its gas. It is not an authority of your account and the recovery authority never needs ETH. Limitation in this release: the outer transaction can only be signed with a LOCAL key (generated here or imported); hardware and wallet signing of the outer transaction are not offered. The key is kept in memory only.'),
    field((pfx + 'sub-rpc'), 'Node that receives the outer transaction (optional)', rpc, 'With the local server this is /rpc-submit (needs --allow-submit). Empty: the node of step 1 (which must accept raw transactions and, opened from a file, CORS).').wrap, destBox,
    keyBox, details('Advanced: explicit outer gas limit', field((pfx + 'eoa-gas'), 'Outer gas limit', gas, 'Needed only when the chain\'s gas schedule is not the Prague schedule the conservative bound was validated for.').wrap), feasBox, out);
  return { el, refresh() { rpc.value = S.submitUrl; gas.value = S.outerGas; dest(); renderKey(); renderFeas(); } };
}
export { showError };
