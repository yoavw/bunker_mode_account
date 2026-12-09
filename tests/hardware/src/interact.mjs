// Shared (Node + browser) wording for the manual-observation protocol:
//   1. BEFORE every test that needs the human: say exactly what is about to happen and what to observe/count.
//   2. AFTER that one operation: collect the observation immediately (never after a sequence of operations).
// Missing observations are never a failure; 'unknown' and skipping are first-class answers.
import { formatPath } from './paths.mjs';

const MODE_TEXT = {
  personal: (t) => `personal_sign (EIP-191) of ${t.msg?.bytes ? `${t.msg.bytes.length} bytes` : 'a message'}: "${t.msg?.label ?? t.title}"`,
  typed: (t) => `full structured EIP-712 signing: "${t.msg?.label ?? t.title}"`,
  typedhash: (t) => `EIP-712 signing from a precomputed domain-separator + message hash: "${t.msg?.label ?? t.title}"`,
};

const OBSERVE_TEXT = {
  display: 'WHAT the device displayed for the message (full readable text / hex string / only a hash or blind-signing warning / truncated / other)',
  newlines: 'HOW line breaks looked in the text (real line breaks / a literal "\\n" / lost, lines run together / not applicable)',
  fields: 'WHICH EIP-712 fields were shown (domain, each message field by name, long bytes values complete or truncated)',
  screens: 'SCREENS: pages you had to scroll/swipe/page through to read everything',
  confirmations: 'CONFIRMATIONS: button presses / taps / holds that approve or reject (count them separately from screens)',
};

/** Pre-announcement for one test. `ctx` = { family, safety, index, total, blindSigning, relaxed } */
export function announce(t, ctx = {}) {
  const L = [];
  const where = ctx.index ? ` (${ctx.index} of ${ctx.total})` : '';
  L.push(`--- ${t.id}${where} ---`);
  if (t.kind === 'sign') {
    L.push(`ABOUT TO: ask the ${ctx.family ?? 'device'} to sign ${MODE_TEXT[t.mode](t)} with the dedicated test key at ${formatPath(t.testPath.path)}.`);
    if (t.msg?.text) L.push(`MESSAGE (ASCII, ${t.msg.bytes.length} bytes):\n${t.msg.text.split('\n').map((x) => '    | ' + x).join('\n')}`);
  } else if (t.kind === 'derive') {
    L.push(`ABOUT TO: ask the ${ctx.family ?? 'device'} for the address at ${formatPath(t.entry.path)} (no on-screen address display requested, nothing is signed).`);
  } else if (t.kind === 'strict-check') {
    L.push(`ABOUT TO: ask for the address at ${formatPath(t.path)} once more AFTER the restore. EXPECTED: the Trezor refuses it ("Forbidden key path"), with no screen to confirm. If it shows a warning instead, the restore did not take effect.`);
  } else L.push(`ABOUT TO: ${t.title}`);
  if (ctx.family === 'trezor') {
    if (ctx.relaxed || ctx.safety === 'PromptTemporarily' || ctx.safety === 'PromptAlways') L.push('EXPECT (Trezor, Prompt mode): an "unknown derivation path" warning screen first (this is a confirmation too), then the message screens.');
    else L.push('EXPECT (Trezor, Strict): standard-shaped paths proceed silently; any other path is refused with no screen.');
  } else if (ctx.family === 'ledger') {
    L.push(`EXPECT (Ledger): the message/review screens of the Ethereum app. Blind signing is currently ${ctx.blindSigning === undefined ? 'unknown' : ctx.blindSigning ? 'ON' : 'OFF'} (recorded automatically).`);
  }
  if (t.kind === 'derive' && ctx.family === 'ledger') L.push('EXPECT (Ledger): nothing on screen (derivation without display).');
  const obs = (t.observe ?? []).filter((k) => OBSERVE_TEXT[k]);
  if (obs.length) {
    L.push('OBSERVE DURING THIS OPERATION (you will be asked right afterwards; it is fine to answer "unknown"):');
    obs.forEach((k, i) => L.push(`  ${i + 1}. ${OBSERVE_TEXT[k]}`));
    if (obs.includes('screens') || obs.includes('confirmations')) L.push('  Count screens and confirmations NOW, separately. The tool also records protocol-level button requests itself where the protocol exposes them; those are not your presses.');
  } else L.push('NOTHING to count or note for this one.');
  return L.join('\n');
}

export const DISPLAY_CHOICES = [
  ['full-readable', 'the full message, readable'], ['hex-message', 'a hex string of the message'], ['hash-only-or-blind', 'only a hash, or a blind-signing warning'],
  ['truncated', 'partial / truncated'], ['other', 'other (add a note)'], ['unknown', "I did not look / can't tell"],
];
export const NEWLINE_CHOICES = [['line-breaks', 'real line breaks'], ['literal-backslash-n', 'a literal \\n'], ['lost', 'lines ran together'], ['not-applicable', 'n/a'], ['unknown', 'unknown']];

/** Summarise what the tool captured automatically for the post-operation question. */
export function automaticSummary(auto = {}) {
  if (auto.source === 'not_exposed') return `Not exposed by this device protocol (the ${auto.family ?? 'device'} gives the host no screen/button information): only your own observation exists.`;
  const n = auto.buttonRequests?.length ?? 0;
  return `${n} protocol-level button request(s)${n ? ': ' + auto.buttonRequests.join(', ') : ''}. These are what the device asked the host to wait for; they are not a count of your physical presses.`;
}
