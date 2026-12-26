// Step 3: choose how to reach a recovery authority. Every method is READ-ONLY here: addresses are derived or read, nothing is ever signed.
import { RecoveryError, encodeKeys, decodeKeyState } from '@bunker/recovery-core';
import type { ConsentInfo, ProviderDetail } from '@bunker/recovery-core';
import type { Address } from 'viem';
import { badge, button, details, field, h, input, notice, p, replace } from '../dom.ts';
import { explainError, explainLedger } from '../errors.ts';
import { shortAddress } from '../format.ts';
import { authorizeLedger, authorizeTrezor, readLedger, readTrezor } from '../dev-hardware.ts';
import { findProviders, currentAccounts, verifyAddress, walletId, walletName, watch } from '../dev-provider.ts';
import { connectWithUi } from './wallet-connect.ts';
import { addressOfKeystore, addressOfRawKey, deriveFromMnemonic, inspectKeystore, KDF_BOUNDS_TEXT } from '../dev-local.ts';
import { nextId, notify, resetDiscoveryOnly, state, subscribe } from '../state.ts';
import type { AccessRecord, DerivedEntry } from '../state.ts';
import { readKeyStatesFresh } from '@bunker/recovery-core/plan';
import { entriesTable, liveRegion, rangeForm, runAction, showError, warnBox } from './common.ts';
import { adv, gOnly } from './mode.ts';

export interface Step3 { el: HTMLElement; refresh(): void }

/** the account's own answer for each address at the pinned block (read-only calls to OUR node); undefined if there is no verified account */
let statesError: string | null = null;
async function statesOf(entries: readonly DerivedEntry[]): Promise<Map<string, 0 | 1 | 2 | null> | undefined> {
  statesError = null; const v = state.verified; if (!v || entries.length === 0) return undefined;
  try {
    // R4b: ALWAYS a fresh snapshot (the block of step 2 may be far behind when the user is slow); a state-unavailable answer retries on a newer block
    const r = await readKeyStatesFresh(v.reader, v.account, entries.map((e) => e.address));
    return new Map(entries.map((e) => [e.address.toLowerCase(), r.states.get(e.address.toLowerCase()) ?? null] as const));
  } catch (e) { statesError = e instanceof Error ? e.message : String(e); return undefined; }
}
function addRecord(r: AccessRecord): void { state.access = [...state.access.filter((x) => x.id !== r.id), r]; resetDiscoveryOnly(); notify(); }

export function createStep3(ctx: { defaults(): { family?: number; chainId?: number; index?: number } }): Step3 {
  const forms: ReturnType<typeof rangeForm>[] = [];
  const mkRange = (prefix: string) => { const f = rangeForm(prefix); forms.push(f); return f; };
  const card = (id: string, title: string, ...children: (Node | string | null)[]) => h('details', { class: 'card method', id }, h('summary', null, title), ...children);

  // ---- Ledger ----
  const ledgerRange = mkRange('ledger'), ledgerOut = liveRegion(), ledgerAuthOut = liveRegion();
  const ledgerAuth = button('Authorize Ledger', (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const pending = authorizeLedger();                      // FIRST-AWAIT RULE: the chooser is requested before anything else happens in this handler
    return runAction(btn, ledgerAuthOut, 'Waiting for the browser\'s device chooser...', async () => {
      const r = await pending;
      replace(ledgerAuthOut, r.cancelled && r.devices.length === 0 ? p('Nothing changed: no device was chosen.') : notice('info', r.devices.length ? `Authorized: ${r.devices.join(', ')}. You can now read addresses.` : 'No Ledger is authorized for this page.'));
    }, explainLedger);
  });
  const furtherBox = (key: 'ledger' | 'trezor') => gOnly(h('div', { class: 'live', id: `${key}-further` }));
  /** R5b: guided, BOUNDED discovery: when none of the addresses read is an active key of the account, offer the next block of key numbers (the same bounded read, never an open-ended scan) */
  const offerFurther = (box: HTMLElement, key: 'ledger' | 'trezor', range: ReturnType<typeof rangeForm>, entries: readonly DerivedEntry[], states: Map<string, 0 | 1 | 2 | null> | undefined, again: () => void): void => {
    const anyActive = !!states && entries.some((x) => states.get(x.address.toLowerCase()) === 1);
    if (!anyActive && states) (range.el as HTMLDetailsElement).open = true;   // the account index and the key numbers are the two things to look at next: the settings open by themselves
    replace(box, anyActive || !states ? null : notice('info', h('strong', { id: `${key}-none-active` }, 'None of these addresses is an active key of this account. '), h('ul', null, h('li', null, 'Your device may hold the key at a later key number of the same account index: "Look further" reads the next 8 key numbers.'), h('li', null, 'Or the account was created with another account index: open "Account index and derivation settings" (just above), enter the index your wallet used, and read again. Looking further does not help when the account index is wrong.')), h('div', { class: 'actions' }, button('Look further (the next 8 key numbers)', () => { range.shift(8); again(); }))));
  };
  const ledgerFurther = furtherBox('ledger');
  const ledgerRead = button('Read addresses from the Ledger', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement; let req;
    try { req = ledgerRange.read(); } catch (err) { showError(ledgerOut, err); return; }
    await runAction(btn, ledgerOut, 'Unlock the Ledger and open the Ethereum app...', async () => {
      const entries = await readLedger(req, (d, t) => replace(ledgerOut, h('p', { class: 'working' }, `Reading address ${d} of ${t}...`)));
      addRecord({ id: nextId('ledger'), kind: 'ledger', label: 'Ledger', entries, warnings: [] });
      const st = await statesOf(entries);
      replace(ledgerOut, notice('info', `${entries.length} address(es) read from the Ledger. No signature was requested and nothing was shown for approval.`), entriesTable('Addresses on your Ledger', entries, st, statesError));
      offerFurther(ledgerFurther, 'ledger', ledgerRange, entries, st, () => ledgerRead.click());
    }, explainLedger);
  }, 'primary');

  // ---- Trezor ----
  const trezorRange = mkRange('trezor'), trezorFurther = furtherBox('trezor'), trezorOut = liveRegion(), trezorAuthOut = liveRegion(), consentBox = h('div', { class: 'consent' });
  const askConsent = (info: ConsentInfo): Promise<boolean> => new Promise((resolve) => {
    const done = (v: boolean) => { replace(consentBox); resolve(v); };
    const allow = button('Allow temporary Prompt mode', () => done(true), 'primary'), deny = button('Cancel: change nothing', () => done(false));
    const hd = h('h4', { tabindex: '-1' }, info.title);
    replace(consentBox, h('section', { class: 'notice warn', role: 'alertdialog', 'aria-labelledby': 'consent-h', 'aria-describedby': 'consent-d' }, h('div', { id: 'consent-h' }, hd), h('div', { id: 'consent-d' }, h('p', null, h('strong', null, 'Why: ')), h('ul', null, ...info.reasons.map((r) => h('li', null, r))), h('p', null, h('strong', null, 'Side effects: ')), h('ul', null, ...info.sideEffects.map((r) => h('li', null, r))), h('p', null, h('strong', null, 'Restore: '), info.restorePlan)), h('div', { class: 'actions' }, allow, deny)));
    hd.focus();
  });
  const trezorAuth = button('Authorize Trezor', (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const pending = authorizeTrezor();                      // FIRST-AWAIT RULE
    return runAction(btn, trezorAuthOut, 'Waiting for the browser\'s device chooser...', async () => {
      const r = await pending;
      replace(trezorAuthOut, r.cancelled && r.devices.length === 0 ? p('Nothing changed: no device was chosen.') : notice('info', r.devices.length ? `Authorized: ${r.devices.join(', ')}. You can now read addresses.` : 'No Trezor is authorized for this page.'));
    });
  });
  const trezorRead = button('Read addresses from the Trezor', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement; let req;
    try { req = trezorRange.read(); } catch (err) { showError(trezorOut, err); return; }
    await runAction(btn, trezorOut, 'Connecting to the Trezor...', async () => {
      const r = await readTrezor(req, { consent: askConsent, notify: (m) => replace(trezorOut, h('p', { class: 'working' }, m)) }, (d, t) => replace(trezorOut, h('p', { class: 'working' }, `Reading address ${d} of ${t}...`)));
      addRecord({ id: nextId('trezor'), kind: 'trezor', label: 'Trezor', entries: r.entries, warnings: [], safety: r.safety });
      const st = await statesOf(r.entries);
      replace(trezorOut, notice(r.safety.startsWith('WARNING') ? 'warn' : 'info', `${r.entries.length} address(es) read. ${r.safety}`), entriesTable('Addresses on your Trezor', r.entries, st, statesError));
      offerFurther(trezorFurther, 'trezor', trezorRange, r.entries, st, () => trezorRead.click());
    });
  }, 'primary');

  // ---- EIP-1193 ----
  const provList = h('div', { class: 'providers' }), provOut = liveRegion();
  const showProviders = async () => {
    const found = await findProviders();
    replace(provList, found.length === 0 ? p('No browser wallet announced itself to this page. Wallet extensions may need permission to run on this page (for example "Allow access to file URLs" for a page opened from a file). You can also use another method.')
      : h('ul', null, ...found.map((d) => h('li', null, d.info.icon ? h('img', { src: d.info.icon, alt: '', width: '24', height: '24' }) : null, ' ', h('strong', null, walletName(d)), ' ', h('span', { class: 'hint' }, `(${walletId(d)}) `), button(`Connect ${d.info.name}`, (e) => connectProvider(e.currentTarget as HTMLButtonElement, d))))));
  };
  const connectProvider = (btn: HTMLButtonElement, d: ProviderDetail) => runAction(btn, provOut, 'Approve the connection in your wallet. No signature will be requested...', async () => {
    // R6b: bounded and cancellable (eth_accounts first: an existing authorisation needs no new prompt); a late answer is dropped; Cancel and Try again are shown
    const r = await connectWithUi(provOut, d, () => void connectProvider(btn, d)); if (!r) return;
    const { selected, accounts } = r;
    const id = `eip1193-${d.info.uuid}`;
    const rec: AccessRecord = { id, kind: 'eip1193', label: walletName(d), entries: accounts.map((a) => ({ address: a, path: '' })), provider: d.provider, connected: true, accounts, selected, warnings: [] };
    const recheck = async () => {
      delete rec.authority;
      if (rec.selected && state.verified) { try { const c = await verifyAddress(state.verified, rec.selected); rec.authority = { state: c.state, active: c.active, block: c.block, warnings: c.warnings }; } catch (e) { rec.authority = { error: explainError(e).title }; } }
      notify();
    };
    watch(d.provider, {
      onAccountsChanged: (list: Address[]) => { rec.accounts = list; rec.entries = list.map((a) => ({ address: a, path: '' })); if (list.length === 0) { rec.connected = false; delete rec.selected; rec.warnings = ['The wallet no longer shares any account with this page.']; } else { rec.connected = true; rec.selected = list[0]!; rec.warnings = ['The wallet changed the shared account. The selection was updated.']; } void recheck(); },
      onDisconnect: () => { rec.connected = false; rec.warnings = ['The wallet disconnected from this page.']; notify(); },
    });
    addRecord(rec); await recheck(); renderConnected();
    replace(provOut, notice('info', 'Connected. This tool only reads the address; it never asks the wallet to sign anything.'));
  });
  const connectedBox = h('div', { class: 'live' });
  const renderConnected = () => {
    const recs = state.access.filter((r) => r.kind === 'eip1193');
    replace(connectedBox, ...recs.map((r) => h('section', { class: 'card' }, h('h4', null, r.label), r.connected ? h('p', null, 'Selected address: ', h('span', { class: 'mono addr' }, r.selected ?? '(none)')) : h('p', null, badge('warn', 'Not connected')),
      r.accounts && r.accounts.length > 1 ? h('p', { class: 'hint' }, `${r.accounts.length} accounts are shared with this page; all of them are looked up.`) : null,
      r.authority ? ('error' in r.authority ? notice('warn', `Could not check this address in the account: ${r.authority.error}`)
        : h('div', null, h('p', null, r.authority.state === 1 ? badge('info', 'Active authority of this account') : r.authority.state === 2 ? badge('warn', 'Retired authority: it cannot authorize anything') : badge('warn', 'Not an authority of this account'), ` (read through your node at block ${r.authority.block})`), ...r.authority.warnings.map((w) => notice('warn', w))))
        : (r.connected ? p(state.verified ? 'Checking...' : 'Find the account first to see whether this address is one of its authorities.') : null),
      ...r.warnings.map((w) => notice('warn', w)),
      button('Check connection again (no prompt)', async () => { if (!r.provider) return; try { const a = await currentAccounts(r.provider); r.accounts = a; r.entries = a.map((x) => ({ address: x, path: '' })); r.selected = a[0] as Address; r.connected = a.length > 0; } catch { r.connected = false; } notify(); renderConnected(); }))));
  };
  subscribe(renderConnected);

  // ---- private key ----
  const pkInput = input({ type: 'password', autocomplete: 'off' }), pkOut = liveRegion();
  const pkBtn = button('Use this key (read its address only)', (e) => runAction(e.currentTarget as HTMLButtonElement, pkOut, 'Working...', async () => {
    const text = pkInput.value; pkInput.value = '';        // cleared immediately: the secret exists only in this local variable
    const entry = addressOfRawKey(text);
    addRecord({ id: nextId('key'), kind: 'private-key', label: 'Private key', entries: [entry], warnings: [] });
    replace(pkOut, notice('info', `The key controls ${entry.address}. The key itself was dropped and the field cleared.`), entriesTable('Address of this key', [entry], await statesOf([entry]), statesError));
  }), 'primary');

  // ---- keystore ----
  const ksFile = h('input', { type: 'file', accept: '.json,application/json,*/*', id: 'ks-file' }), ksPw = input({ type: 'password', autocomplete: 'off' }), ksOut = liveRegion(), ksInfo = liveRegion();
  const ksAdv = h('input', { type: 'checkbox', id: 'ks-advanced' });
  let ksText: string | null = null;
  const weakNotice = (w: { reason: string; belowFloor: boolean }): HTMLElement => notice('warn', h('strong', null, w.belowFloor ? 'Weak backup (below the default floors). ' : 'Weak key derivation. '), w.reason, ' Replace this backup with a new one made with the approved settings (scrypt N=2^17).');
  const inspectKs = () => {
    replace(ksInfo); if (ksText === null) return;
    try { const i = inspectKeystore(ksText, ksAdv.checked); replace(ksInfo, notice('info', `Valid structure. Unlocking uses ${i.detail}${i.memory !== 'small' ? ` and about ${i.memory} of memory` : ''}. This can take several seconds.`), i.weak ? weakNotice(i.weak) : null); }
    catch (e) { showError(ksInfo, e); }
  };
  ksFile.addEventListener('change', async () => {
    ksText = null; replace(ksInfo); const f = ksFile.files?.[0]; if (!f) return;
    try { if (f.size > 64 * 1024) throw new RecoveryError('too-large', 'too large'); ksText = await f.text(); } catch (e) { ksText = null; showError(ksInfo, e); return; }
    inspectKs();
  });
  ksAdv.addEventListener('change', inspectKs);
  const ksBtn = button('Unlock (read its address only)', (e) => runAction(e.currentTarget as HTMLButtonElement, ksOut, 'Unlocking...', async () => {
    if (ksText === null) throw new RecoveryError('no-file', 'choose a keystore file first');
    const pw = ksPw.value; ksPw.value = '';                // cleared immediately
    replace(ksOut, h('p', { class: 'working' }, 'Unlocking the keystore. This can take several seconds', h('progress', { 'aria-label': 'Unlocking' })));
    const { entry, mode, weakKdf } = await addressOfKeystore(ksText, pw, { allowBelowFloor: ksAdv.checked });
    ksText = null; ksFile.value = ''; ksAdv.checked = false; replace(ksInfo);
    addRecord({ id: nextId('keystore'), kind: 'keystore', label: 'Keystore file', entries: [entry], warnings: [] });
    replace(ksOut, notice('info', `The keystore controls ${entry.address}. ${mode === 'inline' ? 'The page could not start a background worker, so the page was unresponsive while unlocking. ' : ''}The key was dropped and the password field cleared.`), weakKdf ? weakNotice({ reason: weakKdf.reason, belowFloor: weakKdf.belowFloor }) : null, entriesTable('Address of this keystore', [entry], await statesOf([entry]), statesError));
  }), 'primary');

  // ---- mnemonic ----
  const mnRange = mkRange('mn'), mnPhrase = input({ type: 'password', autocomplete: 'off' }), mnPass = input({ type: 'password', autocomplete: 'off' }), mnOut = liveRegion();
  const mnBtn = button('Derive addresses (addresses only)', (e) => { let req; try { req = mnRange.read(); } catch (err) { showError(mnOut, err); return; }
    return runAction(e.currentTarget as HTMLButtonElement, mnOut, 'Deriving...', async () => {
      const phrase = mnPhrase.value, pass = mnPass.value; mnPhrase.value = ''; mnPass.value = '';   // cleared immediately
      await new Promise((r) => setTimeout(r, 0));
      const entries = deriveFromMnemonic(phrase, pass, req);
      addRecord({ id: nextId('mnemonic'), kind: 'mnemonic', label: 'Recovery phrase', entries, warnings: [] });
      replace(mnOut, notice('info', `${entries.length} address(es) derived. The phrase was dropped and the fields cleared. To look up other paths, enter the phrase again.`), entriesTable('Addresses from your recovery phrase', entries, await statesOf(entries), statesError));
    }); }, 'primary');

  // ---- summary of provided access ----
  const summary = h('div', { class: 'live' });
  const renderSummary = () => {
    replace(summary, state.access.length === 0 ? p('No access method provided yet. You can skip this and still look up the authorities; you just will not see which ones you can reach.')
      : h('ul', null, ...state.access.map((r) => h('li', null, h('strong', null, r.label), `: ${r.entries.length} address(es)`, r.entries.length ? ` (${r.entries.slice(0, 3).map((e) => shortAddress(e.address)).join(', ')}${r.entries.length > 3 ? ', ...' : ''}) ` : ' ', button('Forget', () => { state.access = state.access.filter((x) => x.id !== r.id); resetDiscoveryOnly(); notify(); }, 'link')))));
  };
  subscribe(renderSummary); renderSummary();

  const el = h('div', null,
    adv(notice('warn', h('strong', null, 'Use a computer you trust. '), 'Typing a key, password or recovery phrase into any web page is risky. This page does not store or send them, but a compromised computer or browser extension can read what you type. Prefer a hardware wallet when you can. There is no guarantee that memory is wiped after use.')),
    adv(p('Pick any methods that apply. Each one only reads ADDRESSES. Nothing is signed, and no signature is requested from a device or wallet in this version.')),
    gOnly(p('What do you hold? Open the one that applies. The tool only reads addresses and checks them against the account; nothing is signed here. A hardware wallet is the safest choice. Typing a key or phrase into any web page is riskier: do it only on a computer you trust.')),
    h('h3', null, 'Access you have provided'), summary,
    card('m-ledger', 'Ledger', p('Chrome-style browsers only. Two steps: first authorize the device in the browser\'s chooser, then read addresses. Unlock the Ledger and open the Ethereum app first.'), h('div', { class: 'actions' }, ledgerAuth), ledgerAuthOut, ledgerRange.el, h('div', { class: 'actions' }, ledgerRead), ledgerOut, ledgerFurther),
    card('m-trezor', 'Trezor', p('Two steps: authorize the device, then read addresses. Bunker Mode paths are fully hardened, which a Trezor in its default "Strict" mode refuses. With your explicit consent the tool asks the device for a TEMPORARY relaxed mode only while it reads addresses, then asks it to go back to Strict and reads the setting back to confirm. You confirm each change on the device.'), h('div', { class: 'actions' }, trezorAuth), trezorAuthOut, trezorRange.el, consentBox, h('div', { class: 'actions' }, trezorRead), trezorOut, trezorFurther),
    card('m-wallet', 'Another Ethereum wallet (for example MetaMask)', p('Connect to see which address the wallet shares; the tool then checks through your node whether that address is an active authority of the account. The wallet is never asked to sign. A smart-contract wallet address only produces a warning, because contract signatures are not accepted by the account.'), h('div', { class: 'actions' }, button('Look for browser wallets', () => showProviders())), provList, provOut, connectedBox),
    card('m-key', 'Private key', warnBox(h('strong', null, 'Danger zone. '), 'Anyone who sees this key controls it. Only paste a key you already have to use, on a computer you trust.'), field('pk', 'Private key (64 hex digits, optional 0x)', pkInput).wrap, h('div', { class: 'actions' }, pkBtn), pkOut),
    card('m-ks', 'Saved encrypted backup (keystore file)', p('A standard Ethereum keystore (Web3 Secret Storage v3). Its structure is checked before any heavy computation.'), p(KDF_BOUNDS_TEXT), field('ks-file', 'Keystore file', ksFile).wrap, details('Advanced: existing weak backup', h('div', { class: 'field' }, h('label', { for: 'ks-advanced' }, ksAdv, ' Accept a backup below the default floors (scrypt N from 2^10, pbkdf2 from 10,000 iterations)'), h('p', { class: 'hint' }, 'Off by default. Such a backup is much easier to brute-force: anyone who obtained the file can try passwords quickly. Use it only to read an existing backup, then replace it with a new backup (approved scrypt settings). The upper limits and every other check stay unchanged.'))), ksInfo, field('ks-pw', 'Password', ksPw, 'The field is cleared as soon as you press the button.').wrap, h('div', { class: 'actions' }, ksBtn), ksOut),
    card('m-mn', 'Recovery phrase', warnBox(h('strong', null, 'Danger zone. '), 'A recovery phrase controls every account made from it. Only enter one on a computer you trust, and never into a page you did not obtain safely.'), field('mn-phrase', 'Recovery phrase (12 to 24 words)', mnPhrase).wrap, field('mn-pass', 'Passphrase (optional)', mnPass).wrap, mnRange.el, h('div', { class: 'actions' }, mnBtn), mnOut));
  return { el, refresh() { for (const f of forms) f.setDefaults({ ...ctx.defaults(), ...(state.verified ? { chainId: Number(state.verified.chainId) } : {}) }); void showProviders(); renderConnected(); renderSummary(); } };
}
