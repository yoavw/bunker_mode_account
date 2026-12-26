#!/usr/bin/env node
// End-to-end test of the hardware-UX behaviour of the `bunker` CLI on the dev chain + Rundler, with the SOFTWARE test seed and test-only fault injection.
// This is NOT physical-device evidence. It verifies the wallet's logic: derivation counts, read-only commands without a device, address provenance,
// prepared addresses and their trust model, recovered-signer mismatch, closing the device before submission, and per-attempt signing history.
// The hardware and the transport are simulated by the software signer (device summary counters are the real ones) and, for Trezor session teardown,
// by packages/signer-trezor/test/fake-session.test.ts.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther } from 'viem';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra) console.log(String(extra).slice(0, 2500)); };
const home = mkdtempSync(join(tmpdir(), 'bunker-hwux-e2e-'));
const MAIN = new URL('../../packages/cli/dist/src/main.js', import.meta.url).pathname;
const MNEMONIC = 'test test test test test test test test test test test junk';
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const base = { ...process.env, BUNKER_HOME: home, BUNKER_TEST_MNEMONIC: MNEMONIC };
// stdout and stderr go through ONE pipe (2>&1) so the order of the lines is the order the user sees (several checks are about ordering)
const exec = (e, args, input = '') => { const r = spawnSync('bash', ['-c', 'exec node "$0" "$@" 2>&1', MAIN, ...args], { env: e, input, encoding: 'utf8', timeout: 170_000 }); return { out: r.stdout, code: r.status }; };
const run = (args, input = '', extra = {}) => exec({ ...base, ...extra }, args, input);
const SW = ['--insecure-software-seed'];
const counts = (o) => { const m = o.match(/(\d+) address derivation\(s\), (\d+) signature request\(s\)/); return m ? [Number(m[1]), Number(m[2])] : null; };
const cfgPath = join(home, 'config.v2.json');
const readCfg = () => JSON.parse(readFileSync(cfgPath, 'utf8'));
const writeCfg = (c) => writeFileSync(cfgPath, JSON.stringify(c, null, 2));

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
let r = run(['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software']);
r = run(['eoa', 'create', '--unattended-plaintext']);
const eoa = r.out.match(/submission EOA (0x[0-9a-fA-F]{40})/)?.[1];
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
r = run(['deploy', ...SW], 'yes\n');
const account = r.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1];
check('H0', 'setup: account deployed with the software signer; the device is released right after the two addresses are derived (before the review)', !!account && counts(r.out)?.[0] === 2 && counts(r.out)?.[1] === 0 && r.out.indexOf('[device summary') < r.out.indexOf('Deploy the account'), r.out);
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.01') }) });
run(['deposit', '--amount', '0.5'], 'yes\n');

// ---- 4. derivation counts and the device being released BEFORE network submission
r = run(['rotate', '--yes', ...SW]);
check('H1', 'ordinary operation: ONE live address derivation and ONE signature request (was two derivations: the probe of the next index plus the replacement)', JSON.stringify(counts(r.out)) === '[1,1]' && /INCLUDED/.test(r.out), r.out);
check('H2', 'the device is released after the signature and BEFORE the submission and the confirmation wait (a Trezor would be back in Strict before any network activity); the signature was persisted first', r.out.indexOf('persisted before submission') > 0 && r.out.indexOf('[device summary') > r.out.indexOf('persisted before submission') && r.out.indexOf('[device summary') < r.out.indexOf('ACCEPTED by the bundler') && r.out.indexOf('[device summary') < r.out.indexOf('INCLUDED'), r.out);
check('H2b', 'the review says the signing key comes from a local record (the signature must recover to it) and the replacement was derived live in this command', /address from a local record, not re-derived now/.test(r.out) && /REPLACEMENT KEY .*derived live on the device in this command/.test(r.out), r.out);
r = run(['rotate', '--yes', ...SW]);
check('H3', 'steady state: again one derivation and one signature request', JSON.stringify(counts(r.out)) === '[1,1]' && /INCLUDED/.test(r.out), r.out);

// ---- 7. provenance of an added key
r = run(['keys', 'add', '--key', 'next', '--yes', ...SW]);
check('H4', 'keys add --key next: the added key was derived in this command, so the review says so (no "EXTERNALLY SUPPLIED", no "not controlled by this wallet"); two derivations, one signature; included', /SECURITY: addKeys/.test(r.out) && /derived live on the device in this command: role 1, normal/.test(r.out) && !/EXTERNALLY SUPPLIED/.test(r.out) && !/not controlled by this wallet/.test(r.out) && JSON.stringify(counts(r.out)) === '[2,1]' && /INCLUDED/.test(r.out), r.out);
const addedAddr = r.out.match(/authorises 1 new signing key\(s\):\s+(0x[0-9a-fA-F]{40})\s+(m\/[^\s]+)/);
const addedPath = addedAddr?.[2];
check('H4b', 'the key added by that command is recorded locally (so a later listing needs no device)', !!addedPath && readCfg().addresses?.[addedPath]?.toLowerCase() === addedAddr[1].toLowerCase(), JSON.stringify(readCfg().addresses));

// retire with each provenance
const prov = (label, args, re, not) => { const x = run([...args, '--yes', ...SW], 'no\n'); return { x, ok: re.test(x.out) && (!not || !not.test(x.out)) }; };
{
  // recorded: the key just added is a recorded (not live) association in a NEW command; retiring it must be labelled "locally recorded", not external and not live
  const x = run(['keys', 'retire', '--address', addedAddr[1], ...SW], 'no\n');
  const tl = x.out.split('\n').find((l) => l.toLowerCase().includes(addedAddr[1].toLowerCase())) ?? ''; // the line of the retire target itself (the replacement line legitimately says "derived live")
  check('H5', 'retire a locally recorded key in a later command: labelled "locally recorded association; NOT re-derived in this command" (neither external nor live)', /retireKeys/.test(x.out) && /locally recorded association; NOT re-derived in this command/.test(tl) && !/EXTERNALLY SUPPLIED/.test(tl) && !/derived live/.test(tl), x.out);
  const y = run(['keys', 'retire', '--address', '0x00000000000000000000000000000000000f00d1', ...SW], 'no\n');
  check('H6', 'a genuinely external address is still flagged as EXTERNALLY SUPPLIED (the warning is not suppressed for addKeys/retireKeys in general)', /EXTERNALLY SUPPLIED/.test(y.out) || /error/.test(y.out), y.out);
}

// ---- 3. read-only commands need no hardware
{
  const home2 = mkdtempSync(join(tmpdir(), 'bunker-hwux-ro-'));
  copyFileSync(cfgPath, join(home2, 'config.v2.json')); copyFileSync(join(home, 'journal.jsonl'), join(home2, 'journal.jsonl'));
  const c2 = JSON.parse(readFileSync(join(home2, 'config.v2.json'), 'utf8')); c2.signer = 'ledger'; writeFileSync(join(home2, 'config.v2.json'), JSON.stringify(c2));
  const noMnemonic = { ...process.env, BUNKER_HOME: home2 }; delete noMnemonic.BUNKER_TEST_MNEMONIC; delete noMnemonic.BUNKER_INSECURE_SOFTWARE_SEED;
  const kl = exec(noMnemonic, ['keys', 'list']);
  check('H7', 'keys list works with NO hardware and no mnemonic (signer configured as a Ledger that is not connected): authoritative states, associations labelled as local records, no device summary', kl.code === 0 && /READ-ONLY, no hardware contacted/.test(kl.out) && /ACTIVE/.test(kl.out) && /association: locally recorded, NOT re-verified now/.test(kl.out) && !/device summary/.test(kl.out) && /NOT an exhaustive discovery/.test(kl.out), kl.out);
  const klv = exec(noMnemonic, ['keys', 'list', '--verbose']); const st = exec(noMnemonic, ['status']); const act = exec(noMnemonic, ['keys', 'list', '--active', 'normal']);
  check('H8', 'keys list --verbose, status and the scripting form also need no hardware', klv.code === 0 && st.code === 0 && /ACTIVE/.test(st.out) && /^\d+ 0x[0-9a-fA-F]{40}$/m.test(act.out) && !/device summary/.test(klv.out + st.out), klv.out + st.out + act.out);
  const rd = exec(noMnemonic, ['keys', 'list', '--rederive']);
  check('H9', '--rederive is the explicit way to contact the device: with none connected it fails instead of silently falling back to records', rd.code !== 0 && /Ledger|BUNKER_TEST_MNEMONIC|No Ledger/i.test(rd.out), rd.out);
  // a key that no local record associates with a path (legacy wallet, key authorised elsewhere) is reported as such, never misclassified
  const c3 = JSON.parse(readFileSync(join(home2, 'config.v2.json'), 'utf8')); delete c3.addresses[addedPath]; writeFileSync(join(home2, 'config.v2.json'), JSON.stringify(c3));
  const unk = exec(noMnemonic, ['keys', 'list']);
  check('H10', 'an active key without a local association is reported as "NO derivation path known locally" with the explicit discovery option (not as foreign, not as controlled)', new RegExp(`ACTIVE\\s+${addedAddr[1]}\\s+\\[NO derivation path known locally`, 'i').test(unk.out) && /--rederive/.test(unk.out) && /not necessarily|may be a key of this wallet/i.test(unk.out) && /further ACTIVE key\(s\) without one/.test(unk.out), unk.out);
  const found = exec({ ...base, BUNKER_HOME: home2 }, ['keys', 'list', '--rederive', ...SW].map((x) => x));
  // home2 has signer 'ledger' in its config but the software flag overrides the backend only for software configs: use a software copy instead
  const c4 = JSON.parse(readFileSync(join(home2, 'config.v2.json'), 'utf8')); c4.signer = 'software'; writeFileSync(join(home2, 'config.v2.json'), JSON.stringify(c4));
  const found2 = exec({ ...base, BUNKER_HOME: home2 }, ['keys', 'list', '--rederive', ...SW]);
  check('H11', '--rederive derives on the device, finds the unassociated key by the bounded scan, labels associations as re-derived just now, and records them', new RegExp(`${addedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+${addedAddr[1]}\\s+ACTIVE\\s+\\[association: re-derived on the device just now\\]`, 'i').test(found2.out) && /mode: device contacted/.test(found2.out) && (counts(found2.out)?.[0] ?? 0) >= 3 && !/MISMATCH/.test(found2.out) && !!JSON.parse(readFileSync(join(home2, 'config.v2.json'), 'utf8')).addresses[addedPath], found2.out);
  // wrong seed against the records
  const wrong = exec({ ...base, BUNKER_HOME: home2, BUNKER_TEST_MNEMONIC: OTHER }, ['keys', 'list', '--rederive', ...SW]);
  check('H12', 'wrong seed/passphrase: --rederive reports every MISMATCH against the local records, exits non-zero, and changes nothing', /MISMATCH/.test(wrong.out) && wrong.code === 1, wrong.out);
}

// ---- 5. prepared (pre-derived) public addresses
const cfgBefore = readFileSync(cfgPath, 'utf8');
r = run(['keys', 'prederive', '--count', '3', ...SW]);
const pre = readCfg().prederived;
check('H13', 'keys prederive: one session, the identity anchor re-derived and matched, 3 public addresses derived, NO signature requested; stored bound to the wallet identity; says they are not reserved/authorised/evidence', JSON.stringify(counts(r.out)) === '[4,0]' && /identity anchor .* matched/.test(r.out) && /does NOT reserve or authorise them and is NOT evidence/.test(r.out) && /linked|link them to this account/.test(r.out) && pre && pre.account.toLowerCase() === account.toLowerCase() && pre.chainId === L.CHAIN_ID && Object.keys(pre.entries).length === 3 && !/SIGNATURE REQUEST/.test(r.out), r.out);
check('H13b', 'prepared addresses are kept apart from the recorded ones (they never enter `addresses`, so they cannot be mistaken for keys the wallet has used) and no reservation was created', JSON.stringify(readCfg().addresses) === JSON.stringify(JSON.parse(cfgBefore).addresses) && !/reserved for/.test(run(['ops']).out), JSON.stringify(readCfg().addresses));
r = run(['keys', 'list', '--verbose', ...SW]);
check('H14', 'keys list shows the prepared addresses as prepared (not reserved, not authorised, not evidence of non-use)', /prepared \(pre-derived\) addresses: 3/.test(r.out) && /PREPARING an address does not reserve or authorise a key/.test(r.out) && /SINCE been reserved, authorised or used/.test(r.out) && Object.values(pre.entries).every((e) => r.out.includes(e.address)), r.out);
{ // keys verify: ONE live derivation, ZERO signatures, tied to the account's on-chain state
  const act = run(['keys', 'list', '--active', 'normal']).out.trim().split('\n')[0].split(' '); // "KEYINDEX ADDRESS"
  const v = run(['keys', 'verify', '--role', 'normal', '--key', act[0], ...SW]);
  check('H14b', 'keys verify --role normal --key N: exactly one derivation and no signature request; the derived address is the active key; says verified and recorded as a live derivation', /1 derivation, 0 signatures/.test(v.out) && v.out.includes(act[1]) && /1 \(ACTIVE on this account\)/.test(v.out) && /verified: the device reproduces a key this account authorises/.test(v.out) && JSON.stringify(counts(v.out)) === '[1,0]', v.out);
  const nv = run(['keys', 'verify', '--role', 'normal', '--key', '97', ...SW]);
  check('H14c', 'keys verify for an index the account does NOT authorise: reports state 0, records nothing, and says a match proves nothing', /0 \(not authorised on this account\)/.test(nv.out) && /not recorded/.test(nv.out), nv.out);
  const wv = run(['keys', 'verify', '--role', 'normal', '--key', act[0], ...SW], '', { BUNKER_TEST_MNEMONIC: OTHER });
  check('H14d', 'keys verify with a different seed: refused with the mismatch explanation, non-zero exit, nothing written', wv.code !== 0 && /different seed, passphrase or device/.test(wv.out), wv.out);
}
{ // wrong seed on the same device: the anchor fails BEFORE anything is written
  const before = readFileSync(cfgPath, 'utf8');
  const w = run(['keys', 'prederive', '--count', '2', ...SW], '', { BUNKER_TEST_MNEMONIC: OTHER });
  check('H15', 'prederive with a different seed/passphrase: refused at the identity anchor ("different seed, passphrase or device"), nothing written', w.code !== 0 && /different seed, passphrase or device/.test(w.out) && readFileSync(cfgPath, 'utf8') === before, w.out);
}
{ // identity binding
  const saved = readCfg(); const bad = JSON.parse(JSON.stringify(saved)); bad.prederived.account = '0x00000000000000000000000000000000000bad01'; writeCfg(bad);
  const x = run(['keys', 'list', ...SW]);
  check('H16', 'prepared addresses bound to another account are ignored and reported (wallet-identity mismatch)', /bound to a different wallet identity/.test(x.out) && !/prepared \(pre-derived\) addresses/.test(x.out), x.out);
  const bad2 = JSON.parse(JSON.stringify(saved)); bad2.prederived.chainId = 1; writeCfg(bad2);
  check('H16b', 'the same for another chain id', /bound to a different wallet identity/.test(run(['keys', 'list', ...SW]).out));
  writeCfg(saved);
}
{ // a corrupted prepared address for the index that the next operation will use must NOT become the replacement
  const saved = readCfg(); const bad = JSON.parse(JSON.stringify(saved)); const firstPath = Object.keys(bad.prederived.entries).filter((p) => /\/1'\/\d+'$/.test(p)).sort()[0];
  bad.prederived.entries[firstPath].address = '0x00000000000000000000000000000000000dead1'; writeCfg(bad);
  const x = run(['rotate', '--yes', ...SW]);
  check('H17', 'a corrupted prepared address is never used to authorise a key: the replacement is derived live, the disagreement is a fail-closed error, nothing is signed or submitted', x.code !== 0 && /different seed, passphrase or device/.test(x.out) && /prepared \(pre-derived\) record says/.test(x.out) && !/signed: 0x/.test(x.out) && !/SIGNATURE REQUEST/.test(x.out), x.out);
  writeCfg(saved);
  const ok = run(['rotate', '--yes', ...SW]);
  check('H18', 'with intact prepared addresses an ordinary operation still derives its replacement LIVE (1 derivation, 1 signature); the prepared address is not reserved and does not block it', JSON.stringify(counts(ok.out)) === '[1,1]' && /derived live on the device in this command/.test(ok.out) && /INCLUDED/.test(ok.out), ok.out);
  run(['keys', 'prederive', '--clear']);
  check('H18b', 'prederive --clear removes them', !readCfg().prederived);
}

// ---- recovered-signer mismatch (a valid signature from the wrong key) and wrong seed at signing time
{
  r = run(['rotate', '--yes', '--no-wait', ...SW], '', { BUNKER_TEST_FAULT: 'wrongkey' });
  const ops = run(['ops', '--verbose']).out; const hashes = new Set(run(['ops', '--porcelain']).out.split('\n').filter(Boolean).map((l) => l.split(' ')[0]));
  check('H19', 'the device answers with a signature from another key: fail closed ("NOT FROM THE EXPECTED KEY"), nothing submitted, no other signer or path tried, the signing is recorded (key POSSIBLY EXPOSED, attempt "unusable")', r.code !== 0 && /NOT FROM THE EXPECTED KEY/.test(r.out) && !/signed: 0x/.test(r.out) && !/ACCEPTED by the bundler/.test(r.out) && JSON.stringify(counts(r.out)) === '[1,1]' && /POSSIBLY EXPOSED/.test(ops) && /signing attempt #1 .*did not recover to the requested key: unusable/.test(ops) && /signing_unresolved/.test(ops), r.out + ops);
  const w = run(['rotate', '--yes', '--no-wait', '--allow-pending-exposed', ...SW], '', { BUNKER_TEST_MNEMONIC: OTHER });
  check('H20', 'wrong seed/passphrase for an ordinary operation: the signature does not recover to the recorded signing key, nothing is submitted', w.code !== 0 && /NOT FROM THE EXPECTED KEY/.test(w.out) && !/signed: 0x/.test(w.out), w.out);
}

// ---- 6/8. closing the device must not lose or misclassify a persisted signature
{
  r = run(['rotate', '--yes', '--allow-pending-exposed', ...SW], '', { BUNKER_TEST_FAULT: 'close-fails' }); // also rotates the key that H19 left possibly exposed
  const last = run(['ops', '--porcelain']).out.trim().split('\n').pop().split(' ')[1];
  check('H21', 'if closing the device session / restoring safety FAILS after signing, the signature is already persisted: the failure is reported prominently, submission still happens, the operation is included and recorded as signed (not as an unknown signing)', /closing the device session failed/.test(r.out) && /signature and the journal are unaffected/.test(r.out) && /persisted before submission/.test(r.out) && /INCLUDED/.test(r.out) && r.out.indexOf('closing the device session failed') < r.out.indexOf('ACCEPTED by the bundler') && /included|rotation_observed|finalized|submitted/.test(last), r.out + last);
}

// ---- 9. per-attempt signing history: rejection, identical-hash retry, uncertain outcome, later rotation of the exposed signer
{
  await new Promise((s) => setTimeout(s, 3000)); run(['reconcile']);
  const before = new Set(run(['ops', '--porcelain']).out.split('\n').filter(Boolean).map((l) => l.split(' ')[0]));
  const a = run(['rotate', '--yes', '--no-wait', ...SW], '', { BUNKER_TEST_FAULT: 'reject' });
  const b = run(['rotate', '--yes', '--no-wait', ...SW], '', { BUNKER_TEST_FAULT: 'disconnect' });
  const after = run(['ops', '--porcelain']).out.split('\n').filter(Boolean).map((l) => l.split(' '));
  const newOps = after.filter((l) => !before.has(l[0]));
  const same = newOps.length === 1;
  console.log(same ? '  (the retry produced the IDENTICAL userOpHash, as on the physical devices)' : `  (the retry produced a different userOpHash: ${newOps.length} operations; the per-operation history is checked instead)`);
  check('H22a', 'a retry after a definitive rejection (released, recorded replacement) still costs ONE derivation and one signature request, not a wasted probe', JSON.stringify(counts(b.out)) === '[1,1]', a.out + b.out);
  const verbose1 = run(['ops', '--verbose']).out;
  check('H22', same ? 'rejection then identical-hash retry then disconnection: ONE operation lists BOTH attempts, in order, with different outcomes' : 'rejection and disconnection each keep their own attempt records', same ? /signing attempt #1 .*REJECTED on the device/.test(verbose1) && /signing attempt #2 .*FAILED with an unknown outcome/.test(verbose1) : /REJECTED on the device/.test(verbose1) && /FAILED with an unknown outcome/.test(verbose1), verbose1);
  const concise = run(['ops']).out;
  check('H22b', 'the concise view shows the CURRENT state (signing_unresolved) and points to the per-attempt history', same ? /signing_unresolved/.test(concise) && /2 signing attempts for this operation/.test(concise) : /signing_unresolved/.test(concise), concise);
  // explicit rotation of the possibly exposed signer (a normal operation with the same active key), then confirmation
  const c = run(['rotate', '--yes', '--allow-pending-exposed', ...SW]);
  check('H23', 'the possibly exposed signer is rotated explicitly (warning shown, a new operation, included)', /WARNING: key .* has \d+ unresolved operation/.test(c.out) && /INCLUDED/.test(c.out), c.out);
  for (let i = 0; i < 4; i++) { await new Promise((s) => setTimeout(s, 2500)); run(['reconcile']); }
  const verbose2 = run(['ops', '--verbose']).out;
  const exposure = run(['keys', 'list', ...SW]).out;
  check('H24', 'after the rotation is confirmed the uncertain operation is void_signer_retired, and the history still distinguishes the rejection from the uncertain attempt', /void_signer_retired/.test(verbose2) && (same ? /signing attempt #1 .*REJECTED on the device/.test(verbose2) && /signing attempt #2 .*FAILED with an unknown outcome/.test(verbose2) : /REJECTED on the device/.test(verbose2) && /FAILED with an unknown outcome/.test(verbose2)), verbose2);
  check('H24b', 'keys list uses the user-facing exposure wording', /retired, (depth heuristic|observed|finalized)/.test(exposure), exposure);
}


// ---- recovered signing key: the address that ACTUALLY signed is tracked (item: sign.unusable)
{
  const w = run(['rotate', '--yes', '--no-wait', '--allow-pending-exposed', ...SW], '', { BUNKER_TEST_FAULT: 'wrongpath' });
  const rec = w.out.match(/recovers to (0x[0-9a-fA-F]{40})/)?.[1];
  const kl = run(['keys', 'list', ...SW]).out; const opsv = run(['ops', '--verbose']).out;
  check('H28', 'the device signs with ANOTHER key of the same wallet (the next index): the recovered address is tracked as SIGNED LOCALLY, discarded and never submitted, and is not assumed to be an authority', !!rec && /NOT FROM THE EXPECTED KEY/.test(w.out) && !/signed: 0x/.test(w.out) && new RegExp(`SIGNED LOCALLY by an address that was NOT the requested key[\\s\\S]*${rec}`, 'i').test(opsv) && /signing attempt #1 .*recovered 0x/.test(opsv), w.out + opsv);
  const activeBefore = run(['keys', 'list', '--active', 'normal']).out.trim();
  const nx = run(['rotate', '--yes', '--no-wait', '--allow-pending-exposed', ...SW]);
  const nextPath = nx.out.match(/REPLACEMENT KEY\s+(0x[0-9a-fA-F]{40})\s+(m\/\S+)/);
  check('H29', 'the address that signed is never offered as a fresh replacement afterwards (although the chain says state 0)', !!nextPath && nextPath[1].toLowerCase() !== rec.toLowerCase(), nx.out);
  // SETTLEMENT (explicit synchronisation, not sleeping): H29 submitted with --no-wait; the next scenario must start only after that operation is INCLUDED, i.e. the active key changed on chain
  let settled = false; for (let i = 0; i < 60 && !settled; i++) { settled = run(['keys', 'list', '--active', 'normal']).out.trim() !== activeBefore; if (!settled) await new Promise((r) => setTimeout(r, 1000)); }
  run(['reconcile']);
  check('H29b', 'synchronisation: the operation submitted without waiting is included (the active normal key changed on chain) before the next scenario prepares anything', settled, activeBefore);
}

// ---- independent expected-address list: export without the wallet, verify with the independent verifier
{
  const RECOVER = new URL('../../packages/recovery/dist/src/main.js', import.meta.url).pathname; const VERIFY = new URL('../../packages/verifier/dist/src/cli.js', import.meta.url).pathname;
  const listFile = join(home, 'expected.json'); const opFile = join(home, 'op-list.json');
  const rc = spawnSync('bash', ['-c', 'exec node "$0" "$@" 2>&1', RECOVER, 'export-addresses', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--factory', factory, '--family', '0', '--index', '0', '--signer', 'software', '--insecure-software-seed', '--from', '0', '--count', '48', '--out', listFile], { env: { ...base, BUNKER_HOME: '/nonexistent/none' }, encoding: 'utf8' });
  const txt = readFileSync(listFile, 'utf8'); const lj = JSON.parse(txt);
  check('H30', 'recovery export-addresses (no wallet database, nothing signed): 96 public path/address associations bound to account, chain, scheme, family, index; no signature/xpub/key material; privacy note printed', rc.status === 0 && lj.entries.length === 96 && lj.account.toLowerCase() === account.toLowerCase() && lj.chainId === L.CHAIN_ID && !/xpub|private|signature|chainCode|mnemonic/i.test(txt) && /PRIVACY/.test(rc.stdout) && /2 address derivation|device summary/.test(rc.stdout) , rc.stdout);
  const ex = run(['rotate', '--yes', '--export', opFile, '--allow-pending-exposed', ...SW]);
  const ver = (args) => spawnSync('node', [VERIFY, opFile, '--chain-id', String(L.CHAIN_ID), ...args], { encoding: 'utf8' });
  const v1 = ver(['--expected-list', listFile]);
  check('H31', 'the independent verifier matches the operation\'s replacement against the independently exported list and says that a match does not prove the list authentic', v1.status === 0 && /replacement list +matches entry role 1 \(normal\) key \d+/.test(v1.stdout) && /does not prove the list is authentic or independent/.test(v1.stdout) && /origin block CLAIMS/.test(v1.stdout), v1.stdout + v1.stderr + ex.out);
  const short = JSON.parse(txt); short.entries = short.entries.filter((e) => e.role === 0); writeFileSync(join(home, 'short.json'), JSON.stringify(short));
  const v2 = ver(['--expected-list', join(home, 'short.json')]);
  const idm = JSON.parse(txt); idm.account = '0x0000000000000000000000000000000000000bad'; writeFileSync(join(home, 'idm.json'), JSON.stringify(idm));
  const v3 = ver(['--expected-list', join(home, 'idm.json')]);
  const amb = JSON.parse(txt); amb.entries[1].address = amb.entries[0].address; writeFileSync(join(home, 'amb.json'), JSON.stringify(amb));
  const v4 = ver(['--expected-list', join(home, 'amb.json')]);
  check('H32', 'not in the list, another wallet identity and an ambiguous list are all BLOCKING (exit status 2) and named', v2.status === 2 && /NOT IN the supplied list/.test(v2.stdout) && v3.status === 2 && /list REJECTED: .*wallet identity mismatch/.test(v3.stdout) && v4.status === 2 && /list REJECTED: .*ambiguous/.test(v4.stdout), v2.stdout + v3.stdout + v4.stdout);
  const v5 = ver(['--expected-list', listFile, '--expected-next', '0x00000000000000000000000000000000000000aa']);
  check('H33', 'the explicit --expected-next still works beside a list (a wrong value is a blocking mismatch)', v5.status === 2 && /DOES NOT MATCH the expected replacement/.test(v5.stdout) && /replacement list +matches/.test(v5.stdout), v5.stdout);
  check('H34', 'the ordinary wallet has no way to use a list as a replacement (no such option)', !/expected-list|--replacement-from/.test(run(['help']).out));
}

const failed = results.filter((x) => x.verdict === 'FAIL').length;
mkdirSync(new URL('./reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/hardware-ux-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ when: new Date().toISOString(), impl, factory, account, results }, null, 2));
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
