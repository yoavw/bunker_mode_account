// R5b: the guided (default) view, pieces that are NEW presentation: the opening screen with its two options, the "resume a saved operation" screen, the concise account result and the reach summary of the
// access stage. Every action here calls the SAME functions the 13 steps call (identity checks, discovery, operation import / resume, planner); nothing here signs, sends or decides.
import type { DiscoveryResult } from '@bunker/recovery-core';
import { accountStatus, worthDiscovering } from '../account-status.ts';
import type { AccountStatus } from '../account-status.ts';
import { badge, button, details, field, h, notice, p, replace, textarea } from '../dom.ts';
import { explainError } from '../errors.ts';
import { chainLabel, shortAddress } from '../format.ts';
import { runVerification } from '../verify.ts';
import { revokeResumeAuthorization } from '../signing.ts';
import { classifyFile } from '../resume-route.ts';
import type { FileKind } from '../resume-route.ts';
import { importSessionText, unfinished } from '../plan-state.ts';
import { runDiscovery } from '../discover.ts';
import { resumeFromText } from '../submission.ts';
import { notify, state } from '../state.ts';
import type { VerifiedAccount } from '../state.ts';
import { liveRegion, runAction, showError } from './common.ts';
import { renderReadiness } from './step11.ts';
import type { Step1 } from './step1.ts';

const addr = (a: string): HTMLElement => h('span', { class: 'mono addr' }, a);
export const KIND_ADVICE: Record<Exclude<AccountStatus['kind'], 'verified'>, string> = {
  'missing-data': 'This is a problem with reading data (the node, the connection or the history), not a finding about the account. Try again, or use another node.',
  unrecognized: 'The tool does not build a recovery for code it does not recognise: its key states cannot be interpreted. Check the address and the network, or ask whoever built the account.',
  conflict: 'Conflicting observations are never overridden silently. Use nodes you trust, or correct what you entered, and look again.',
};

/** the account result: ONE of four classes. A success is a single concise line with the normal limitations one click away; every other class says what kind of problem it is */
export function renderAccountResult(v: VerifiedAccount, d: DiscoveryResult | null): HTMLElement {
  const st = accountStatus(v, d);
  const tone = st.kind === 'verified' ? 'info' : st.kind === 'missing-data' ? 'warn' : 'fail';
  const head = st.kind === 'verified'
    ? notice(tone, h('strong', { id: 'account-status', 'data-kind': st.kind }, st.headline), ' Normal limitations apply.')
    : notice(tone, h('strong', { id: 'account-status', 'data-kind': st.kind }, st.headline), h('ul', { id: 'account-reasons' }, ...st.reasons.slice(0, 8).map((r) => h('li', null, r))), p(KIND_ADVICE[st.kind]));
  return h('div', { id: 'account-result', 'data-kind': st.kind }, head,
    st.kind === 'verified' ? details('What this check can and cannot tell you', h('ul', null, ...st.limitations.map((l) => h('li', null, l))), p('It tells you what the chain and your node currently say about this account. It does not tell you who controls each key, or that no other key exists.')) : null);
}

/** which of the account's active keys the access methods provided so far can reach (names and addresses only) */
export function renderReach(missing: HTMLElement | null = null): HTMLElement {
  const d = state.discovery; if (!d) return h('div', { id: 'reach' }, missing);
  const active = d.authorities.filter((a) => a.state === 1).map((a) => a.address);
  const mine = new Set(state.access.flatMap((r) => r.entries.map((e) => e.address.toLowerCase())));
  const reach = active.filter((a) => mine.has(a.toLowerCase()));
  return h('div', { class: 'card', id: 'reach' }, h('p', null, h('strong', null, `The account has ${active.length} active key${active.length === 1 ? '' : 's'}. `),
    state.access.length === 0 ? 'You have not connected anything yet.' : reach.length ? `You can reach ${reach.length} of them with what you provided.` : 'None of them is reachable with what you provided so far.'),
  reach.length ? h('ul', { class: 'plain' }, ...reach.map((a) => h('li', null, addr(a), ' ', badge('info', 'reachable')))) : null);
}

// ---- opening screen ------------------------------------------------------------------------------------------------------------------------
export interface OpeningCtx { recover(): void; resume(): void }
export function createOpening(ctx: OpeningCtx): HTMLElement {
  const choice = (id: string, title: string, text: string, go: () => void) => { const b = button(title, go, 'primary big'); b.id = id; return h('div', { class: 'bigchoice' }, b, p(text)); };
  return h('div', { id: 'g-open' }, h('h2', { tabindex: '-1', id: 'open-h' }, 'What do you want to do?'),
    h('div', { class: 'cols' },
      choice('open-recover', 'Recover my account', 'I know my Bunker Mode account address (or have a recovery descriptor file) and want to replace keys that were lost or may be compromised.', ctx.recover),
      choice('open-resume', 'Resume a saved recovery operation', 'I saved a session file or a signed or unsigned recovery operation file earlier and want to continue from where I stopped.', ctx.resume)));
}

// ---- resume screen -------------------------------------------------------------------------------------------------------------------------
export interface ResumeCtx {
  s1: Step1;
  showVerification(v: VerifiedAccount): void;
  /** runs the unsigned-operation verification of the resume panel (discovery of this session, then the core's independent analysis) */
  resumeUnsigned(text: string, source: string): Promise<void>;
  /** navigates to a stage (and a section of the review stage) */
  go(stage: number, section?: 'review' | 'sign' | 'submit'): void;
  back(): void;
}
export function createResumeScreen(ctx: ResumeCtx): { el: HTMLElement; show(): void } {
  const file = h('input', { type: 'file', accept: '.json,application/json', id: 'g-resume-file' }), text = textarea(4); text.id = 'g-resume-text';
  const out = liveRegion(), claimsBox = h('div', { class: 'live', id: 'g-resume-claims' }), askBox = h('div', { class: 'live' }), result = h('div', { class: 'live', id: 'g-resume-result' });
  let held: { text: string; source: string; kind: Exclude<FileKind, { kind: 'unsupported' }> } | null = null;
  const rpc1 = h('input', { type: 'text', id: 'g-resume-rpc', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://... or http://127.0.0.1:8545', inputmode: 'url' }), rpc2 = h('input', { type: 'text', id: 'g-resume-rpc2', autocomplete: 'off', spellcheck: 'false', placeholder: 'optional second node', inputmode: 'url' });

  const read = button('Read the file', (e) => runAction(e.currentTarget as HTMLButtonElement, out, 'Reading...', async () => {
    held = null; replace(claimsBox); replace(askBox); replace(result);
    const f = (file as HTMLInputElement).files?.[0]; if (f && f.size > 256 * 1024) throw new Error('that file is larger than 256 KiB');
    const t = (f ? await f.text() : text.value).trim(); if (t === '') throw new Error('choose the file or paste its text');
    // R6b: ANY supported file is recognised and routed (session, signed or unsigned operation, descriptor); an unsupported one is explained
    const kind = classifyFile(t);
    if (kind.kind === 'unsupported') { replace(out, notice('warn', h('strong', { id: 'g-resume-unsupported' }, kind.title), ' ', kind.explanation)); return; }
    const source = f ? f.name.slice(0, 60) : 'pasted text';
    held = { text: t, source, kind }; replace(out);
    if (kind.kind === 'operation') {
      const claims = kind.claims;
      replace(claimsBox, notice('info', h('strong', { id: 'g-resume-kind' }, claims.signed ? 'A signed operation.' : 'An unsigned operation.'), ' What the file claims is shown below. Nothing in it is trusted: it is checked against the chain next.'),
        h('dl', { class: 'facts' }, h('dt', null, 'Account (claimed)'), h('dd', null, addr(claims.account)), h('dt', null, 'Network (claimed)'), h('dd', null, chainLabel(claims.chainId)),
          h('dt', null, 'Signing key'), h('dd', null, addr(claims.authenticator)), h('dt', null, 'New key'), h('dd', null, claims.replacement ? addr(claims.replacement) : 'none'), h('dt', null, 'Retires'), h('dd', null, claims.retirements.length ? claims.retirements.map(shortAddress).join(', ') : 'none besides the signing key')));
      replace(askBox, p(claims.signed ? 'To continue, the tool needs only a node to read the chain and to check the signature against. Nothing else is asked.' : 'To continue, the tool needs only a node to read the chain. After checking, you review the operation, then sign it.'),
        field('g-resume-rpc', 'Your RPC endpoint (node)', rpc1, 'Complete address of an Ethereum node on that network.').wrap, field('g-resume-rpc2', 'Second node for cross-checking (optional)', rpc2).wrap,
        h('div', { class: 'actions' }, go));
    } else if (kind.kind === 'session') {
      const s = kind.record, un = kind.unfinished;
      replace(claimsBox, notice('info', h('strong', { id: 'g-resume-kind' }, 'A session file.'), ' It is a public record of an earlier attempt on one account: exposure evidence, plans and reservations. Nothing in it is trusted: its retirement statements are claims, and the account and the chain are checked next.'),
        h('dl', { class: 'facts' }, h('dt', null, 'Account (claimed)'), h('dd', null, addr(s.account)), h('dt', null, 'Network (claimed)'), h('dd', null, chainLabel(s.chainId)),
          h('dt', null, 'Plans recorded'), h('dd', null, `${s.plans.length}${un.length ? `, of which ${un.length} unfinished (${un.map((x) => x.state).join(', ')})` : ''}`), h('dt', null, 'Exposure records'), h('dd', null, String(s.exposure.length))),
        kind.bound ? null : notice('warn', h('strong', null, 'This session file is not bound to a chain identity. '), 'It was made by an older version. It cannot be applied to an account here; any exposure it records is still kept as evidence.'));
      replace(askBox, p('To continue, the tool needs only a node to read the chain. It checks the account, finds its keys, restores this record and takes you to the unfinished plan, if there is one.'),
        field('g-resume-rpc', 'Your RPC endpoint (node)', rpc1, 'Complete address of an Ethereum node on that network.').wrap, field('g-resume-rpc2', 'Second node for cross-checking (optional)', rpc2).wrap,
        h('div', { class: 'actions' }, go));
    } else {
      const d = kind.descriptor.descriptor;
      replace(claimsBox, notice('info', h('strong', { id: 'g-resume-kind' }, 'A recovery descriptor.'), ' It is public information about the account, not a saved operation. Everything in it is a claim that is checked against the chain.'),
        h('dl', { class: 'facts' }, h('dt', null, 'Account (claimed)'), h('dd', null, addr(d.account)), h('dt', null, 'Network (claimed)'), h('dd', null, d.chain ? chainLabel(d.chain.chainId) : 'not stated')));
      replace(askBox, p('A descriptor starts a recovery from the beginning: its account and network are filled in for you, and you then enter your node in the first stage.'), h('div', { class: 'actions' }, descGo));
    }
  }), 'primary'); read.id = 'g-resume-read';

  const descGo = button('Use this descriptor and find my account', () => { const hd = held; if (!hd || hd.kind.kind !== 'descriptor') return; void ctx.s1.useDescriptor(hd.text).then(() => ctx.go(0)).catch((e) => replace(result, notice('fail', explainError(e).title))); }, 'primary'); descGo.id = 'g-resume-descriptor';
  const go = button('Verify and continue', (e) => runAction(e.currentTarget as HTMLButtonElement, result, 'Checking the network and the account on your node...', async () => {
    const hd = held; if (!hd) throw new Error('read the file first');
    if (hd.kind.kind === 'descriptor') return;
    const c = hd.kind.kind === 'operation' ? hd.kind.claims : null, sess = hd.kind.kind === 'session' ? hd.kind.record : null;
    // the account, the chain id and the genesis hash are the FILE'S claims: they are given to the same identity checks as typed values; a node that disagrees shows up as a conflict
    ctx.s1.apply({ account: (c?.account ?? sess!.account), chain: String(c?.chainId ?? sess!.chainId), rpc1: rpc1.value, rpc2: rpc2.value, genesis: c?.genesisHash ?? sess?.genesisHash ?? '', factory: c?.factory ?? sess?.factory ?? '', chainFromFile: true });
    const input = ctx.s1.collect();
    state.verified = null; state.discovery = null; notify();
    const v = await runVerification(input); state.verified = v; notify(); ctx.showVerification(v);
    if (!worthDiscovering(v)) { replace(result, renderAccountResult(v, null)); return; }
    if (sess) {
      // R6b: a session file. The keys of the account are looked up (the same discovery as "find my account"), then the file is merged by the strict, conservative importer (it only ever ADDS exposure) and the
      // user lands where its unfinished plan can be seen and continued or discarded
      state.discovery = await runDiscovery(v, state, {}); notify();
      const r = importSessionText(hd.text, hd.source); notify();
      if (!r.applied) { replace(result, notice('warn', h('strong', null, 'The session file does not match this account and chain. '), `It was NOT applied (${r.mismatches.join('; ')}); it is kept only as foreign evidence, and any exposure it records still counts.`)); return; }
      const un = unfinished();
      replace(result, notice('info', h('strong', { id: 'g-resume-restored' }, 'The session file was restored. '), un.length ? `It carried ${un.length} unfinished plan${un.length === 1 ? '' : 's'}: you land where you can continue with it or discard it.` : 'It carried no unfinished plan; its exposure evidence is now part of this page.'));
      if (un.length) { ctx.go(2); return; }
      replace(result, notice('info', h('strong', { id: 'g-resume-restored' }, 'The session file was restored. '), 'It carried no unfinished plan; its exposure evidence is now part of this page.'), h('div', { class: 'actions' }, button('Continue: access my recovery key', () => ctx.go(1), 'primary')));
      return;
    }
    if (c!.signed) {
      const r = await resumeFromText(hd.text, hd.source); notify();
      if (!r.subject) { replace(result, notice('fail', h('strong', null, 'This signed operation cannot be used for this account. '), 'See the reasons below; any valid signature in it was still recorded as exposure.'), renderReadiness(r.readiness)); return; }
      replace(result); ctx.go(3, 'submit'); return;
    }
    revokeResumeAuthorization();
    await ctx.resumeUnsigned(hd.text, hd.source);
    replace(result); ctx.go(3, 'sign');
  }, explainError), 'primary'); go.id = 'g-resume-go';

  const el = h('div', { id: 'g-resume' }, h('h2', { tabindex: '-1', id: 'resume-h' }, 'Resume a saved recovery operation'),
    p('Load a file you saved earlier: a session file, or a signed or unsigned recovery operation (a recovery descriptor of the account also works). The tool reads which account and network it is for, asks only for what is missing, verifies everything against the chain by itself and takes you straight to the right place.'),
    field('g-resume-file', 'Session or operation file', file).wrap, details('or paste its text', field('g-resume-text', 'File text', text).wrap), h('div', { class: 'actions' }, read), out, claimsBox, askBox, result,
    h('div', { class: 'actions' }, button('Back to the start', () => ctx.back(), 'link')));
  return { el, show() { replace(out); } };
}
export { showError };
