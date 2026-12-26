// Step 1: identify the account. Offline-capable parts: reading a descriptor / lists. The RPC endpoint is typed by the user; no endpoint is built in.
import { DESCRIPTOR_LIMITS, ParseError, parseDescriptor, parseExpectedAddresses, parseTrustList, strictAddress } from '@bunker/recovery-core';
import type { Address, Hex } from 'viem';
import { button, details, field, h, input, notice, p, replace, textarea } from '../dom.ts';
import { explainError } from '../errors.ts';
import { chainLabel, parseOptionalBlock, parseUint, shortAddress } from '../format.ts';
import { makeReader } from '../chain.ts';
import type { VerifyInput } from '../verify.ts';
import { notify, resetDerived, state } from '../state.ts';
import { liveRegion, runAction } from './common.ts';
import { adv, gOnly } from './mode.ts';
import { createImportPanel } from './artifacts.ts';

export interface Step1Values { account?: string; chain?: string; rpc1?: string; rpc2?: string; genesis?: string; factory?: string; /** the chain id was taken from a saved operation file (a claim, shown as such) */ chainFromFile?: boolean }
export interface Step1 { el: HTMLElement; refresh(): void; /** R6b: reads a descriptor text and fills the fields (the opening-screen resume of a descriptor) */ useDescriptor(text: string): Promise<void>; collect(): VerifyInput; defaults(): { family?: number; chainId?: number; index?: number }; /** R5b: fills the fields programmatically (the guided resume flow); a changed field invalidates everything derived from the old verification, exactly as typing does */ apply(v: Step1Values): void; values(): Required<Pick<Step1Values, 'account' | 'chain' | 'rpc1' | 'rpc2'>> }

async function readFileText(f: File, maxBytes: number): Promise<string> {
  if (f.size > maxBytes) throw new ParseError('too-large', `the file is larger than ${Math.round(maxBytes / 1024)} KiB`);
  return f.text();
}

export function createStep1(ctx: { verify(): Promise<void>; find(btn: HTMLButtonElement): Promise<void> }): Step1 {
  const account = input({ placeholder: '0x...' }), chain = input({ inputmode: 'numeric', placeholder: 'for example 1' }), factory = input({ placeholder: '0x... (optional)' });
  const genesis = input({ placeholder: '0x... 32 bytes (optional)' }), family = input({ inputmode: 'numeric', placeholder: '0' }), index = input({ inputmode: 'numeric', placeholder: '0' });
  const fromBlock = input({ inputmode: 'numeric', placeholder: 'automatic' });
  const rpc1 = input({ placeholder: 'https://... or http://127.0.0.1:8545', inputmode: 'url' }), rpc2 = input({ placeholder: 'optional second node, https://...', inputmode: 'url' });
  const pin = h('select', null, h('option', { value: 'latest' }, 'Latest block'), h('option', { value: 'safe' }, 'Safe block (if the node supports it)'), h('option', { value: 'finalized' }, 'Finalized block (if the node supports it)'), h('option', { value: 'number' }, 'A block number I enter'));
  const pinNumber = input({ inputmode: 'numeric', placeholder: 'block number' });
  const out = liveRegion(), descOut = liveRegion(), trustOut = liveRegion(), listOut = liveRegion();
  let chainFromDescriptor = false, chainFromFile = false;

  // ---- descriptor ----
  const descFile = h('input', { type: 'file', accept: '.json,application/json', id: 'desc-file' }), descText = textarea(4);
  const useDescriptor = async (text: string) => {
    const parsed = parseDescriptor(text);
    state.descriptor = parsed; const d = parsed.descriptor;
    account.value = d.account; if (d.chain) { chain.value = String(d.chain.chainId); chainFromDescriptor = true; if (d.chain.genesisHash) genesis.value = d.chain.genesisHash; }
    if (d.factory) factory.value = d.factory; if (d.derivation) { family.value = String(d.derivation.family); index.value = String(d.derivation.index); }
    resetDerived(); notify();
    replace(descOut, notice('info', h('strong', null, 'Descriptor read. Everything in it is a claim, not a fact.'), h('p', null, 'The fields below were filled in from the file. They are checked against the blockchain; the file never makes anything trusted.'),
      h('ul', null, h('li', null, `Account: ${d.account}`), d.chain ? h('li', null, `Chain: ${chainLabel(d.chain.chainId)}`) : null, d.factory ? h('li', null, `Factory: ${d.factory}`) : null, h('li', null, `${d.authorities?.length ?? 0} authority record(s), shown as labels with the keys found`),
        parsed.counterfactual === 'match' ? h('li', null, 'The account address was recomputed offline from the recipe in the file: it matches.') : null, d.hints ? h('li', null, 'Hints are used to look at more addresses, never fewer.') : null)));
  };
  const descBtn = button('Read descriptor', async (e) => { await runAction(e.currentTarget as HTMLButtonElement, descOut, 'Reading...', async () => { const f = descFile.files?.[0]; const text = f ? await readFileText(f, DESCRIPTOR_LIMITS.maxBytes) : descText.value; if (text.trim() === '') throw new ParseError('empty', 'choose a file or paste the descriptor text'); await useDescriptor(text); descText.value = ''; descFile.value = ''; }); });

  // ---- advanced imports ----
  const trustFile = h('input', { type: 'file', accept: '.json,application/json', id: 'trust-file' }), trustText = textarea(4);
  const trustBtn = button('Import trust list', async (e) => { await runAction(e.currentTarget as HTMLButtonElement, trustOut, 'Reading...', async () => {
    const f = trustFile.files?.[0]; const text = f ? await readFileText(f, 64 * 1024) : trustText.value; const entries = parseTrustList(text);
    state.importedTrust = entries; resetDerived(); trustText.value = ''; trustFile.value = '';
    replace(trustOut, notice('warn', h('strong', null, `${entries.length} implementation(s) are now trusted because YOU imported them.`), h('ul', null, ...entries.map((x) => h('li', null, `${x.note} (code hash ${shortAddress(x.codeHashMasked)})`)))));
  }); });
  const listFile = h('input', { type: 'file', accept: '.json,application/json', id: 'list-file' }), listText = textarea(4);
  const listBtn = button('Import address list', async (e) => { await runAction(e.currentTarget as HTMLButtonElement, listOut, 'Reading...', async () => {
    const f = listFile.files?.[0]; const text = f ? await readFileText(f, 512 * 1024) : listText.value; const l = parseExpectedAddresses(text);
    state.expectedList = l; account.value ||= l.account; chain.value ||= String(l.chainId); family.value ||= String(l.family); index.value ||= String(l.index); resetDerived(); listText.value = ''; listFile.value = '';
    replace(listOut, notice('info', `${l.entries.length} expected address(es) read. They are only used as labels and extra addresses to look at.`));
  }); });

  const collect = (): VerifyInput => {
    let acc: Address;
    try { acc = strictAddress(account.value.trim(), 'the account address'); } catch (e) { throw new Error(`${(e as Error).message}. Type the account address starting with 0x.`); }
    const chainId = chain.value.trim() === '' ? undefined : BigInt(parseUint(chain.value, 'chain id', Number.MAX_SAFE_INTEGER));
    if (chainId === 0n) throw new Error('chain id must be at least 1');
    const g = genesis.value.trim(); if (g !== '' && !/^0x[0-9a-fA-F]{64}$/.test(g)) throw new Error('the genesis hash must be 0x followed by 64 hex digits');
    const f = factory.value.trim() === '' ? undefined : strictAddress(factory.value.trim(), 'the factory address');
    const reader = makeReader(rpc1.value, rpc2.value);
    const pinV = pin.value === 'number' ? (() => { const n = parseOptionalBlock(pinNumber.value); if (n === undefined) throw new Error('enter the block number to read at'); return n; })() : (pin.value as 'latest' | 'safe' | 'finalized');
    const fam = family.value.trim() === '' ? undefined : parseUint(family.value, 'family'), idx = index.value.trim() === '' ? undefined : parseUint(index.value, 'index');
    const fb = parseOptionalBlock(fromBlock.value);
    return { account: acc, ...(chainId !== undefined ? { chainId, chainIdFromDescriptor: chainFromDescriptor && state.descriptor?.descriptor.chain?.chainId === Number(chainId), ...(chainFromFile ? { chainIdFromFile: true } : {}) } : {}), ...(g ? { genesis: g.toLowerCase() as Hex } : {}), ...(f ? { factory: f } : {}), pin: pinV,
      ...(fam !== undefined ? { family: fam } : {}), ...(idx !== undefined ? { index: idx } : {}), ...(fb !== undefined ? { fromBlock: fb } : {}), ...(state.descriptor ? { descriptor: state.descriptor.descriptor } : {}), imported: state.importedTrust, reader };
  };
  const checkBtn = button('Check this account (reads from your node)', async (e) => {
    await runAction(e.currentTarget as HTMLButtonElement, out, 'Checking...', async () => { collect(); replace(out); await ctx.verify(); }, (err) => explainError(err));
  }, 'primary');
  for (const i of [account, chain, factory, genesis, rpc1, rpc2, family, index, fromBlock, pinNumber, pin]) i.addEventListener('input', () => { if (state.verified || state.discovery) resetDerived(); });
  chain.addEventListener('input', () => { chainFromDescriptor = false; chainFromFile = false; });

  const findBtn = button('Find my account', (e) => ctx.find(e.currentTarget as HTMLButtonElement), 'primary'); findBtn.id = 'find-account';
  const importPanel = createImportPanel('start-import');
  const el = h('div', null,
    adv(h('p', null, 'Tell the tool which account to look at and which node (RPC endpoint) to ask. This is the only place where you type an endpoint; the tool contacts nothing else.')),
    gOnly(h('p', null, 'Enter the account address (or load a recovery descriptor), the network and the node you use to read the chain. The tool then checks the account and finds its keys by itself. It only reads; nothing is signed or sent.')),
    h('div', { class: 'cols' },
      h('section', { 'aria-labelledby': 's1-acc' }, h('h3', { id: 's1-acc' }, 'The account'),
        field('account', 'Account address', account, 'The Bunker Mode account (smart account) address, starting with 0x.').wrap,
        details('I have a recovery descriptor file', p('A descriptor is a public file exported by a Bunker Mode wallet. It can fill in the fields below. It contains no secrets, but treat it as untrusted: every claim in it is verified on chain.'),
          field('desc-file', 'Descriptor file', descFile).wrap, field('desc-text', 'or paste its text', descText).wrap, descBtn, descOut),
        adv(h('p', { class: 'hint' }, 'The account address is required: it cannot be computed from chain, factory and family/index alone, because it also depends on the initial keys.')),
        h('div', { class: 'grid' }, field('chain', 'Chain id the account lives on', chain, 'Required for a trustworthy check. If left empty the tool will only repeat what your node says.').wrap,
          adv(field('factory', 'Factory address (optional)', factory, 'Lets the tool find when the account was created and check the factory.').wrap),
          adv(field('family', 'Derivation family (optional)', family).wrap), adv(field('index', 'Account index (optional)', index).wrap))),
      h('section', { 'aria-labelledby': 's1-rpc' }, h('h3', { id: 's1-rpc' }, 'The node'),
        field('rpc1', 'Your RPC endpoint', rpc1, 'Complete address of an Ethereum node.').wrap,
        notice('warn', h('strong', null, 'The node operator sees every address you ask about. '), 'They learn which account you are looking at and when. Use a node you run or trust. Nothing else is contacted.'),
        field('rpc2', 'Second node for cross-checking (optional)', rpc2, 'If given, reads that are fixed to one block are compared between the two nodes and any difference is shown.').wrap,
        adv(field('pin', 'Read the chain at', pin).wrap), adv(field('pin-number', 'Block number', pinNumber).wrap))),
    adv(details('Advanced: genesis hash, start block, trust list, address list',
      field('genesis', 'Genesis block hash (optional)', genesis, 'Strengthens the chain identity check beyond the chain id.').wrap,
      field('from-block', 'Start scanning logs at block (optional)', fromBlock, 'Overrides the creation block found through the factory. Events before it are not covered.').wrap,
      h('h4', null, 'Implementation trust list'), notice('warn', 'By default only the implementation built into this tool is recognised. Importing a trust list is your explicit decision to also recognise other builds. A descriptor can never do this.'),
      field('trust-file', 'Trust list file (bunker-implementation-trust/1)', trustFile).wrap, field('trust-text', 'or paste its text', trustText).wrap, trustBtn, trustOut,
      h('h4', null, 'Expected-address list'), p('A bunker-expected-addresses/1 file: public path-to-address pairs. Only used as labels and extra addresses to look at.'),
      field('list-file', 'List file', listFile).wrap, field('list-text', 'or paste its text', listText).wrap, listBtn, listOut)),
    adv(h('div', { class: 'actions' }, checkBtn)), gOnly(h('div', { class: 'actions' }, findBtn)), out,
    adv(details('I have a saved operation or session file: verify it', importPanel.el)));
  const apply = (v: Step1Values): void => {
    resetDerived();
    if (v.account !== undefined) account.value = v.account; if (v.chain !== undefined) { chain.value = v.chain; chainFromDescriptor = false; chainFromFile = v.chainFromFile === true; }
    if (v.rpc1 !== undefined) rpc1.value = v.rpc1; if (v.rpc2 !== undefined) rpc2.value = v.rpc2; if (v.genesis !== undefined) genesis.value = v.genesis; if (v.factory !== undefined) factory.value = v.factory;
    replace(out); notify();
  };
  return { el, refresh: () => importPanel.refresh(), useDescriptor, collect, apply, values: () => ({ account: account.value, chain: chain.value, rpc1: rpc1.value, rpc2: rpc2.value }), defaults: () => { const o: { family?: number; chainId?: number; index?: number } = {}; try { if (family.value.trim()) o.family = parseUint(family.value, 'f'); if (index.value.trim()) o.index = parseUint(index.value, 'i'); if (chain.value.trim()) o.chainId = parseUint(chain.value, 'c', Number.MAX_SAFE_INTEGER); } catch { /* ignore: defaults only */ } return o; } };
}
