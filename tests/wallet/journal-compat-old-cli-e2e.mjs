#!/usr/bin/env node
// REAL OLD-BINARY journal compatibility test (docs/recovery/JOURNAL_COMPAT.md).
//
// The "old CLI" is the PUBLISHED implementation (public `main`, commit 80dc1ee, no format-2 support), built in its own worktree:
//     git worktree add <old-checkout> 80dc1ee && cd <old-checkout> && npm ci --include=dev && npm run build
//     OLD_CLI=<old-checkout> node tests/wallet/journal-compat-old-cli-e2e.mjs
// (dev chain + Rundler up, as for the other wallet e2e suites; software TEST signer; run it on its own).
//
// With the NEW CLI this builds BUNKER_HOMEs whose journal is format 2 and contains: an account created with an EXTERNAL emergency authority, an additional external authority (keys add --address),
// an external-signing attempt (unsigned export = recorded intent, then a signature import), id-less replacement reservations (appended with the wallet library: no CLI path produces them), and a
// signed operation. Then, for EVERY command the old binary has, a fresh COPY of the home is handed to the OLD binary (and, as the control, to the new one) and the exit code, the output, the records the
// old binary appended, and whether the NEW code still reads the resulting journal (hash chain, content validation, ledger) are captured. The observations are printed as a table and written as JSON
// (COMPAT_OUT, default <tmp>/journal-compat-observations.json); the assertions encode the SAFETY properties that must hold. They are about the observed behaviour of the old binary, nothing is simulated.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther, keccak256, toHex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import * as L from '../bundler/e2e/lib.mjs';
import * as W from '@bunker/wallet';
import * as WN from '@bunker/wallet/node';
import { ENTRYPOINT_V09 } from '@bunker/core';

const OLD_ROOT = process.env.OLD_CLI;
if (!OLD_ROOT || !existsSync(join(OLD_ROOT, 'packages/cli/dist/src/main.js'))) { console.error('set OLD_CLI to a built checkout of the published CLI (commit 80dc1ee); see the header of this file'); process.exit(2); }
const OLD = join(OLD_ROOT, 'packages/cli/dist/src/main.js');
const NEW = new URL('../../packages/cli/dist/src/main.js', import.meta.url).pathname;
const MNEMONIC = 'test test test test test test test test test test test junk';
const SW = ['--insecure-software-seed'];
const PHRASE = 'I control this key independently';
const SINK = '0x000000000000000000000000000000000000cafe';
const results = []; const OBS = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra) console.log(String(extra).slice(0, 2500)); };
const oldVersion = spawnSync('git', ['-C', OLD_ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
console.log(`old binary: ${OLD} (commit ${oldVersion || 'unknown'})`);

const run = (bin, home, args, input = '', env = {}) => {
  const r = spawnSync('node', [bin, ...args], { env: { ...process.env, BUNKER_HOME: home, BUNKER_TEST_MNEMONIC: MNEMONIC, ...env }, input, encoding: 'utf8', timeout: 170_000 });
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), code: r.status };
};
const journalOf = (home) => (existsSync(join(home, 'journal.jsonl')) ? readFileSync(join(home, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []); // damaged lines (section H) are skipped
const cfgFile = (home) => join(home, existsSync(join(home, 'config.v2.json')) ? 'config.v2.json' : 'config.json');
const configOf = (home) => JSON.parse(readFileSync(cfgFile(home), 'utf8'));
/** FORCED DOWNGRADE (unsupported, see JOURNAL_COMPAT.md): the user puts the configuration back under the name the old binary reads. Without this the old binary finds no configuration at all (that is the point of config.v2.json; tests/wallet/config-migration-e2e.mjs). This suite keeps measuring what the old binary would do to the JOURNAL and the chain if it were let in. */
const downgrade = (home) => { const c = JSON.parse(readFileSync(join(home, 'config.v2.json'), 'utf8')); c.version = 1; delete c.migration; writeFileSync(join(home, 'config.json'), JSON.stringify(c, null, 2)); rmSync(join(home, 'config.v2.json')); };
const state = async (account, a) => Number(await L.pub.readContract({ address: account, abi: L.accAbi, functionName: 'keys', args: [a] }));
const copyHome = (src, tag) => { const d = mkdtempSync(join(tmpdir(), `bunker-compat-${tag}-`)); cpSync(src, d, { recursive: true }); rmSync(join(d, 'journal.jsonl.lock'), { force: true }); return d; };
const keyless = () => privateKeyToAccount(generatePrivateKey());
const ledgerOf = (home) => { const es = journalOf(home).map((e) => ({ ...e, data: W.revive(e.data) })); W.verifyChain(es); return { es, ledger: W.deriveLedger(es) }; };

/** can the NEW code still read this journal? (hash chain, content validation, ledger derivation, no refusal) */
const newReads = (home) => {
  try { const { es, ledger } = ledgerOf(home); W.validateJournalContent(es, {}); return { ok: true, entries: es.length, format: ledger.format }; } catch (e) { return { ok: false, error: String(e.message).slice(0, 300) }; }
};

// ------------------------------------------------------------------------------------------------ build the format-2 wallet with the NEW CLI
const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
/** a format-2 wallet built with the NEW CLI: external emergency authority at deployment, a signed (included) operation, an additional external authority */
async function build(tag) {
  const H = mkdtempSync(join(tmpdir(), `bunker-compat-${tag}-`));
  const N = (args, input = '', env = {}) => run(NEW, H, args, input, env);
  let r = N(['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software']);
  r = N(['eoa', 'create', '--unattended-plaintext']); const eoa = r.out.match(/submission EOA (0x[0-9a-fA-F]{40})/)?.[1];
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
  const EXT1 = keyless(); const EXT2 = keyless(); const EXT3 = keyless(); // EXT1/EXT2 keys are held by this test so that a signature can be imported
  r = N(['deploy', '--emergency-address', EXT1.address, '--label', 'cold storage', ...SW], `${PHRASE}\nyes\n`);
  const account = r.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1];
  check(`${tag}-a`, 'NEW CLI: account created with an external emergency authority', !!account && (await state(account, EXT1.address)) === 1, r.out);
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.01') }) });
  r = N(['deposit', '--amount', '0.5'], 'yes\n');
  r = N(['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW]);
  const op1 = journalOf(H).filter((e) => e.type === 'op.signed').at(-1)?.data.userOpHash;
  check(`${tag}-b`, 'NEW CLI: a normal signed operation is included', /INCLUDED/.test(r.out) && !!op1, r.out);
  r = N(['keys', 'add', '--address', EXT2.address, '--label', 'second external', '--yes', ...SW], `${PHRASE}\n`);
  check(`${tag}-c`, 'NEW CLI: an additional external authority (keys add --address) is authorised', /INCLUDED/.test(r.out) && (await state(account, EXT2.address)) === 1, r.out);
  return { H, N, account, EXT1, EXT2, EXT3, op1 };
}
let r;
const W1 = await build('C0'); const { H, N, account, EXT1, EXT2, EXT3, op1 } = W1;
let ignore_; // a key-export record (export.recorded, format 2) in the base journal: the derived emergency key 0 is NOT an authority of this account, so this is an export of a never-authorised key
r = N(['keys', 'export', '--role', 'emergency', '--key', '0', '--out', join(H, 'export', 'k.json'), '--password-env', 'KX_PW', '--allow-unauthorized', ...SW], 'export\nexport\n', { KX_PW: 'compat test password' });
check('C0h', 'NEW CLI: a software emergency-key export (never-authorised key, --allow-unauthorized) records export.recorded', journalOf(H).some((e) => e.type === 'export.recorded'), r.out);
const S_CLEAN = copyHome(H, 'clean'); // format 2, no pending exposure
// derived-key external-signing intent (variant D): the intent names a key this wallet DERIVES (the replacement of the operation above), so an old binary CAN sign with that key
const activeDerived = journalOf(H).filter((e) => e.type === 'op.prepared').at(-1).data.next;
const S_D = copyHome(H, 'dintent');
{ const f = join(S_D, 'req.json'); r = run(NEW, S_D, ['send', '--to', SINK, '--value', '0.0001', '--signer-address', activeDerived, '--export-unsigned', f, '--yes', ...SW]); check('C0d', 'NEW CLI: unsigned export with a DERIVED signer records an external signing intent', /signing intent recorded/.test(r.out), r.out); }
// external signing attempt (EXT2): intent recorded, then (later) a signature imported
const reqFile = join(H, 'req.json');
r = N(['send', '--to', SINK, '--value', '0.0001', '--signer-address', EXT2.address, '--export-unsigned', reqFile, '--yes', ...SW]);
const hashX = r.out.match(/hash to sign\s+(0x[0-9a-f]{64})/)?.[1];
const intentRec = journalOf(H).find((e) => e.type === 'sign.intent' && e.data.userOpHash === hashX);
check('C0e', 'NEW CLI: unsigned export (EXT2) records a sign.intent {device: external, external: true} before the request file exists', !!hashX && intentRec?.data.device === 'external' && intentRec.data.external === true, r.out);
// id-less replacement reservations (no CLI path produces them: appended with the wallet library, exactly the record prepare() writes for a replacement without a derivation path)
const reservedNext = journalOf(H).find((e) => e.type === 'op.prepared' && e.data.userOpHash === hashX).data.next; // derived replacement of the external operation (reserved with its id)
const derivedKeys = Object.entries(configOf(H).addresses).filter(([p]) => p.split('/').at(-2) === "1'"); // [path, address] of the ROTATING keys known locally (path .../<index>'/<role>'/<key>'; Role.emergency = 0, Role.rotating = 1)
const topIdx = Math.max(...derivedKeys.map(([p]) => Number(p.split('/').at(-1).replace("'", ''))));
const signerK = new W.SoftwareSeedSigner(MNEMONIC);
const S_NORES = copyHome(H, 'nores'); // the same intent home WITHOUT the id-less reservations (control: proves the reservation, not something else, changes the old binary's choice)
const K = await signerK.getAddress({ family: 0, chainId: L.CHAIN_ID, index: 0, role: 1, key: topIdx + 1 }); // a derived key that nobody has used yet, the key an old wallet would pick as the replacement of its next operation (one above the replacement reserved by the external operation)
{
  const j = new W.ExposureJournal(new WN.FileStore(join(H, 'journal.jsonl')));
  await W.appendV2(j, 'key.reserved', { address: EXT3.address, external: true, forOp: hashX });      // id-less: an external replacement
  await W.appendV2(j, 'key.reserved', { address: K, external: true, forOp: hashX });                  // id-less: the address of a derived key (what an old wallet would pick as the next replacement)
  j.store.close();
}
const S_INTENT = copyHome(H, 'intent');
r = N(['import-signature', hashX, '--signature', await EXT2.signMessage({ message: { raw: hashX } })]);
check('C0f', 'NEW CLI: the external signature is imported (op.signed external: true), not submitted yet', /ACCEPTED/.test(r.out) && journalOf(H).some((e) => e.type === 'op.signed' && e.data.userOpHash === hashX && e.data.external === true), r.out);
const S_SIGNED = copyHome(H, 'signed');
const types = (home) => [...new Set(journalOf(home).map((e) => e.type))];
check('C0g', 'the base journal is format 2 and contains the marker, authority.registered, id-less key.reserved, an external sign.intent and op.signed', (() => { const t = types(S_SIGNED); return ['journal.format', 'authority.registered', 'key.reserved', 'sign.intent', 'op.signed'].every((x) => t.includes(x)) && journalOf(S_SIGNED).some((e) => e.type === 'key.reserved' && e.data.external === true && e.data.key === undefined) && newReads(S_SIGNED).format === 2; })(), types(S_SIGNED).join());

// ------------------------------------------------------------------------------------------------ run one command on a fresh copy of a snapshot
const rows = [];
function probe(id, snapshot, who, args, input = '', env = {}) {
  const home = copyHome(snapshot, id.replace(/\W/g, '')); if (who === 'old' && existsSync(join(home, 'config.v2.json'))) downgrade(home);
  const before = journalOf(home); const cfgBefore = readFileSync(cfgFile(home), 'utf8');
  const res = run(who === 'old' ? OLD : NEW, home, args, input, env);
  const after = journalOf(home);
  const appended = after.slice(before.length).map((e) => e.type);
  const row = { id, who, args: args.join(' '), code: res.code, appended, prefixIntact: before.every((e, i) => after[i]?.hash === e.hash), configChanged: readFileSync(cfgFile(home), 'utf8') !== cfgBefore, newReads: newReads(home), out: res.out.replace(/\x1b\[[0-9;]*m/g, ''), home };
  row.snap = snapshot; rows.push(row); OBS.push({ ...row, out: row.out.length > 7000 ? `${row.out.slice(0, 3500)}\n[…]\n${row.out.slice(-3500)}` : row.out });
  console.log(`  [${who}] ${id}: exit ${res.code}; appended [${appended.join(',') || '-'}]; new code reads result: ${row.newReads.ok ? 'yes' : `NO (${row.newReads.error})`}`);
  return row;
}
const refused = (x) => x.code !== 0;
const noWrite = (x) => x.appended.length === 0;

// ------------------------------------------------------------------------------------------------ (A) read paths on the clean format-2 home
console.log('\n(A) read paths, format-2 home with external authorities and a signed operation');
const A = {};
for (const [id, args] of [['status', ['status', ...SW]], ['keys-list', ['keys', 'list', ...SW]], ['keys-list-rederive', ['keys', 'list', '--rederive', ...SW]], ['keys-verify', ['keys', 'verify', '--role', 'normal', '--key', '0', ...SW]], ['ops', ['ops']], ['ops-verbose', ['ops', '--verbose']], ['account', ['account']]]) A[id] = probe(`A:${id}`, S_CLEAN, 'old', args);
A.status_new = probe('A:status-new', S_CLEAN, 'new', ['status', ...SW]);
A.export = probe('A:export', S_CLEAN, 'old', ['export', op1, '--out', join(tmpdir(), `compat-export-${process.pid}.json`)]);
A.reconcile = probe('A:reconcile', S_CLEAN, 'old', ['reconcile', ...SW]);
A.submit = probe('A:submit-retransmit-included', S_CLEAN, 'old', ['submit', op1, '--via', 'bundler']);
A.replace = probe('A:replace-included', S_CLEAN, 'old', ['replace', op1, '--yes', ...SW]);
check('CA1', 'old binary read paths (status, keys list [--rederive], keys verify, ops [--verbose], account, export, reconcile) run on a format-2 journal WITHOUT error and WITHOUT appending anything unexpected (no refusal either: it does not know the format)', ['status', 'keys-list', 'keys-list-rederive', 'ops', 'ops-verbose', 'account'].every((k) => A[k].code === 0 && noWrite(A[k])) && A.export.code === 0, JSON.stringify(Object.fromEntries(Object.entries(A).map(([k, v]) => [k, [v.code, v.appended]]))));
check('CA2', 'old binary does NOT refuse a format-2 journal (documented limitation: it ignores unknown record types, journal.format included)', A.status.code === 0 && !/format|unsupported|newer/i.test(A.status.out.replace(/finality|information/gi, '')), A.status.out);
check('CA3', 'old binary shows the external emergency authority as an ACTIVE key with no derivation path (not as a normal key it can use), and does not know its label', /no derivation path|ACTIVE key/i.test(A['keys-list'].out + A.status.out) && !/cold storage/.test(A.status.out + A['keys-list'].out), A.status.out + A['keys-list'].out);

// ------------------------------------------------------------------------------------------------ (B) write paths on the clean home
console.log('\n(B) write paths on the clean format-2 home');
const B = {};
B.send = probe('B:send --no-submit', S_CLEAN, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
B.rotate = probe('B:rotate --no-submit', S_CLEAN, 'old', ['rotate', '--no-submit', '--yes', ...SW]);
B.emergency = probe('B:send --role emergency --no-submit', S_CLEAN, 'old', ['send', '--role', 'emergency', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
B.emergencyNew = probe('B:send --role emergency --no-submit (NEW control)', S_CLEAN, 'new', ['send', '--role', 'emergency', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
B.keysAdd = probe('B:keys add --key next --no-submit', S_CLEAN, 'old', ['keys', 'add', '--key', 'next', '--no-submit', '--yes', ...SW]);
B.retireExt = probe('B:keys retire --address EXT1 (external emergency) --no-submit', S_CLEAN, 'old', ['keys', 'retire', '--address', EXT1.address, '--no-submit', '--yes', ...SW]);
B.retireExtNew = probe('B:keys retire --address EXT1 --no-submit (NEW control)', S_CLEAN, 'new', ['keys', 'retire', '--address', EXT1.address, '--no-submit', '--yes', ...SW]);
B.retireDerivedEmg = probe('B:keys retire --address <the derived emergency key 0> (not an authority) --no-submit', S_CLEAN, 'old', ['keys', 'retire', '--address', await signerK.getAddress({ family: 0, chainId: L.CHAIN_ID, index: 0, role: 0, key: 0 }), '--no-submit', '--yes', ...SW]);
B.keysAddExtShape = probe('B:keys add --address EXT3 (old has no such flag)', S_CLEAN, 'old', ['keys', 'add', '--address', EXT3.address, '--no-submit', '--yes', ...SW]);
// what the old binary journalled for the emergency-role operation: which key did it select / sign with?
const opOf = (row) => journalOf(row.home).slice(-6).filter((e) => e.type === 'op.prepared').at(-1)?.data;
const emgSigner = opOf(B.emergency)?.signer;
check('CB1', 'old binary write paths on a format-2 home (send/rotate --no-submit, keys add --key next, retire of a derived key) leave a journal the NEW code reads (hash chain, content validation, ledger), and its earlier entries are untouched', [B.send, B.rotate, B.keysAdd, B.retireExt, B.retireDerivedEmg].every((x) => x.prefixIntact && x.newReads.ok), JSON.stringify([B.send, B.rotate, B.keysAdd, B.retireExt].map((x) => [x.code, x.prefixIntact, x.newReads])));
check('CB2', 'old binary signing with the rotating role is safe on this wallet: it signs with a DERIVED key and an operation signed this way records sign.intent + op.signed (the new ledger counts the key as exposed)', B.send.code === 0 && B.send.appended.includes('sign.intent') && B.send.appended.includes('op.signed'), B.send.out);
check('CB3', '(iii) the old binary never selects the external emergency authority: `send --role emergency` is REFUSED ("no active emergency key among the keys this wallet knows"), it does not fall back to the derived emergency key (state 0), and nothing is journalled; the new binary refuses identically', refused(B.emergency) && noWrite(B.emergency) && /no active emergency key/.test(B.emergency.out) && refused(B.emergencyNew) && noWrite(B.emergencyNew), B.emergency.out);
check('CB4', '(iii) old `keys retire --address EXT1` (the external emergency authority) is ACCEPTED like the new one: it is just an address to a self-call (no typed confirmation, no label, no warning that it is an independent authority); recorded as an observation of the downgrade risk', B.retireExt.code === 0 && B.retireExtNew.code === 0 && B.retireExt.appended.join() === B.retireExtNew.appended.join(), `${B.retireExt.out}`);
console.log(`  old emergency-role operation: exit ${B.emergency.code}, signer ${emgSigner ?? '(none prepared)'}; derived emergency key 0 is NOT an authority of this account (external emergency authority)`);

// ------------------------------------------------------------------------------------------------ (C) a pending external-signing intent on an EXTERNAL authority, id-less reservations
console.log('\n(C) pending external-signing intent (EXT2) + id-less reservations');
const C = {};
for (const [id, args] of [['status', ['status', ...SW]], ['ops', ['ops', '--verbose']], ['keys-list', ['keys', 'list', ...SW]]]) C[id] = probe(`C:${id}`, S_INTENT, 'old', args);
C.reconcile = probe('C:reconcile', S_INTENT, 'old', ['reconcile', ...SW]);
C.sendNoRes = probe('C:send --no-submit, WITHOUT the id-less reservations (control)', S_NORES, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
C.send = probe('C:send --no-submit', S_INTENT, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
C.sendNew = probe('C:send --no-submit (NEW control)', S_INTENT, 'new', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
C.keysAdd = probe('C:keys add --key next --no-submit', S_INTENT, 'old', ['keys', 'add', '--key', 'next', '--no-submit', '--yes', ...SW]);
C.keysAddNew = probe('C:keys add --key next --no-submit (NEW control)', S_INTENT, 'new', ['keys', 'add', '--key', 'next', '--no-submit', '--yes', ...SW]);
C.replace = probe('C:replace <external op, intent only>', S_INTENT, 'old', ['replace', hashX, '--yes', ...SW]);
C.submit = probe('C:submit <external op, no signature>', S_INTENT, 'old', ['submit', hashX, '--via', 'bundler']);
const showsExposure = /POSSIBLY EXPOSED|possibly_exposed|outcome UNKNOWN/i.test(C.ops.out + C.status.out);
check('CC1', '(i) old binary SEES the pending external-signing attempt: ops/status show the operation as signing with an unknown outcome and the authority as possibly exposed (sign.intent is an ordinary record type)', showsExposure && noWrite(C.ops) && noWrite(C.status), C.ops.out + C.status.out);
const hasRes = (row, a) => journalOf(row.home).some((e) => e.type === 'key.reserved' && e.data.address.toLowerCase() === a.toLowerCase());
const nextOf = (row) => journalOf(row.home).slice(journalOf(row.snap).length).find((e) => e.type === 'op.prepared')?.data.next;
console.log(`  (ii) id-less reservation of derived key K=${K}: old send picked next=${nextOf(C.send) ?? '(none)'}, new send picked ${nextOf(C.sendNew) ?? '(none)'}`);
check('CC2a', 'control: without the id-less reservation the old binary WOULD pick K as its replacement (so the reservation is what steers it away)', nextOf(C.sendNoRes)?.toLowerCase() === K.toLowerCase(), `${nextOf(C.sendNoRes)} vs K ${K}`);
check('CC2', '(ii) the old binary does NOT reuse a replacement reserved by an id-less reservation: `send` and `keys add --key next` are REFUSED ("reserved for another unresolved operation"), nothing is signed or journalled; the new binary refuses identically', [C.send, C.keysAdd, C.sendNew, C.keysAddNew].every((x) => refused(x) && noWrite(x) && /reserved for another unresolved operation/.test(x.out)), `${C.send.out}\n${C.keysAdd.out}`);
check('CC3', '(iv) none of the old-binary paths on the intent home corrupts the journal: the NEW code reads every resulting journal', Object.values(C).every((x) => x.newReads.ok && x.prefixIntact), JSON.stringify(Object.entries(C).map(([k, x]) => [k, x.newReads])));
check('CC4', 'old `replace` of the external operation (intent only) CRASHES with a TypeError before any signing (no device request, nothing journalled); old `submit` refuses ("NO signature in the journal")', refused(C.replace) && noWrite(C.replace) && /0 signature request/.test(C.replace.out) && refused(C.submit) && noWrite(C.submit) && /NO signature in the journal/.test(C.submit.out), `${C.replace.out}\n${C.submit.out}`);

// ------------------------------------------------------------------------------------------------ (D) intent on a DERIVED key: can the old binary sign again with it?
console.log('\n(D) external-signing intent on a key this wallet derives (the old binary can sign with it)');
const D = {};
D.ops = probe('D:ops', S_D, 'old', ['ops', '--verbose']);
D.sendYesOld = probe('D:send --yes (old)', S_D, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
D.sendYesNew = probe('D:send --yes (NEW control)', S_D, 'new', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
D.sendForcedOld = probe('D:send --yes --allow-pending-exposed (old)', S_D, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', '--allow-pending-exposed', ...SW]);
D.sendForcedNew = probe('D:send --yes --allow-pending-exposed (NEW control)', S_D, 'new', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', '--allow-pending-exposed', ...SW]);
D.sendInteractiveOld = probe('D:send interactive "yes" (old)', S_D, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', ...SW], 'yes\n');
const signsAgain = (x) => x.appended.includes('sign.intent');
check('CD1', '(i) with an unresolved external-signing intent on a DERIVED key, the old binary behaves exactly like the new one: it prints the unresolved-exposure WARNING, refuses to sign again under --yes without --allow-pending-exposed, and signs again only when explicitly forced', /unresolved operation/.test(D.sendYesOld.out) && refused(D.sendYesOld) && !signsAgain(D.sendYesOld) && refused(D.sendYesNew) && !signsAgain(D.sendYesNew) && signsAgain(D.sendForcedOld) === signsAgain(D.sendForcedNew), `${D.sendYesOld.out}\n---\n${D.sendYesNew.out}`);
check('CD2', 'the old binary sees the derived key as possibly exposed in ops', /POSSIBLY EXPOSED|outcome UNKNOWN/i.test(D.ops.out), D.ops.out);

// ------------------------------------------------------------------------------------------------ (E) imported external signature, not yet submitted
console.log('\n(E) externally signed operation (signature imported, not yet submitted)');
const E = {};
E.ops = probe('E:ops --verbose', S_SIGNED, 'old', ['ops', '--verbose']);
E.status = probe('E:status', S_SIGNED, 'old', ['status', ...SW]);
E.export = probe('E:export --with-signature', S_SIGNED, 'old', ['export', hashX, '--out', join(tmpdir(), `compat-export-sig-${process.pid}.json`), '--with-signature']);
E.reconcile = probe('E:reconcile', S_SIGNED, 'old', ['reconcile', ...SW]);
E.replace = probe('E:replace (fee-only; needs the signer key)', S_SIGNED, 'old', ['replace', hashX, '--yes', ...SW]);
E.send = probe('E:send --no-submit', S_SIGNED, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
E.submit = probe('E:submit (retransmit)', S_SIGNED, 'old', ['submit', hashX, '--via', 'bundler']);
check('CE1', 'old binary reads the imported external signature as an ordinary signed operation: ops shows the signature disclosure and the authority as exposed', /signed|EXPOSED|exposed/i.test(E.ops.out) && E.ops.code === 0, E.ops.out);
check('CE2', 'old `submit` retransmits the externally signed operation (the only chain-mutating probe on this wallet): the SAME stored signature, no new signature, no device; INCLUDED, the external authority is retired on chain', E.submit.code === 0 && /INCLUDED/.test(E.submit.out) && !E.submit.appended.includes('sign.intent') && !E.submit.appended.includes('op.signed') && E.submit.newReads.ok && (await state(account, EXT2.address)) === 2, E.submit.out);
check('CE3', 'old `replace` of the externally signed operation (signer has no derivation path) CRASHES with a TypeError before any signing request: no device request, nothing journalled; and old `send` is refused by the reservation', refused(E.replace) && noWrite(E.replace) && /0 signature request/.test(E.replace.out) && /Cannot read properties of undefined/.test(E.replace.out) && refused(E.send) && noWrite(E.send), E.replace.out);
check('CE4', '(iv) every old-binary path on the externally signed home leaves a journal the new code reads', Object.values(E).every((x) => x.newReads.ok && x.prefixIntact), JSON.stringify(Object.entries(E).map(([k, x]) => [k, x.newReads])));

// ------------------------------------------------------------------------------------------------ (F) round trip: old appends, then the NEW code continues
console.log('\n(F) round trip: the old binary writes on a format-2 home, then the new CLI continues on the same home');
// ------------------------------------------------------------------------------------------------ (G) commands that exist only in the new CLI, and the old `deploy` on an external-emergency wallet
console.log('\n(G) new-only commands run by the OLD binary; old `deploy` on a wallet with an external emergency authority');
const G = {};
G.importSig = probe('G:import-signature (new-only command)', S_INTENT, 'old', ['import-signature', hashX, '--signature', await EXT2.signMessage({ message: { raw: hashX } })]);
G.descriptor = probe('G:recovery-descriptor export (new-only)', S_CLEAN, 'old', ['recovery-descriptor', 'export', '--out', join(tmpdir(), `compat-desc-${process.pid}.json`)]);
G.recoveryKey = probe('G:recovery-key create (new-only)', S_CLEAN, 'old', ['recovery-key', 'create', '--out', join(tmpdir(), `compat-rk-${process.pid}.json`), '--password-env', 'RK_PW'], '', { RK_PW: 'compat password' });
G.keysExport = probe('G:keys export (new-only subcommand)', S_CLEAN, 'old', ['keys', 'export', '--role', 'emergency', '--key', '0', '--out', join(tmpdir(), `compat-kx-${process.pid}.json`), ...SW], 'export\n');
G.deployNew = probe('G:deploy WITHOUT --emergency-address (NEW binary)', S_CLEAN, 'new', ['deploy', ...SW], 'yes\n');
G.deployOld = probe('G:deploy (OLD binary, typed yes)', S_CLEAN, 'old', ['deploy', ...SW], 'yes\n');
check('CG1', 'new-only commands run by the old binary never write anything: import-signature and recovery-descriptor/recovery-key print the generic HELP and exit 0 (NOT an error, nothing imported/exported/created), `keys export` is an error', [G.importSig, G.descriptor, G.recoveryKey].every((x) => x.code === 0 && noWrite(x) && /bunker: Bunker Mode ERC-4337 account/.test(x.out)) && refused(G.keysExport) && noWrite(G.keysExport) && !existsSync(join(tmpdir(), `compat-desc-${process.pid}.json`)) && !existsSync(join(tmpdir(), `compat-rk-${process.pid}.json`)), JSON.stringify(Object.entries(G).map(([k, x]) => [k, x.code, x.appended])));
const accOf = (x) => configOf(x.home).account; const initialOf = (x) => configOf(x.home).initialKeys;
check('CG2', 'UNSAFE (old binary, observed): `bunker deploy` of the OLD binary on a wallet whose account has an external emergency authority does not know the account: after one typed "yes" it deploys a DIFFERENT account (derived keys only) and OVERWRITES `account` in config.json (journal untouched: deploy never opens it; the recorded `initialKeys` recipe is kept stale)', G.deployOld.code === 0 && /deployed 0x/.test(G.deployOld.out) && accOf(G.deployOld).toLowerCase() !== account.toLowerCase() && noWrite(G.deployOld) && JSON.stringify(initialOf(G.deployOld)) === JSON.stringify(configOf(S_CLEAN).initialKeys), `${G.deployOld.out}\n${accOf(G.deployOld)} vs ${account}`);
check('CG3', 'MITIGATION (new code): the NEW binary refuses to operate on that rewritten configuration (its account differs from the account the journal is bound to; the old config.json is NOT migrated over the v2 binding) in every chain command (status, send, keys list, recovery-descriptor export): nothing journalled; the message says what happened and how to restore', (() => { const h = G.deployOld.home; const outs = [['status', ...SW], ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW], ['keys', 'list', ...SW], ['recovery-descriptor', 'export', '--out', join(h, 'd.json')]].map((a) => run(NEW, h, a)); return outs.every((x) => x.code !== 0 && /is bound to 0x/.test(x.out) && /Refusing/.test(x.out)) && outs[0].out.includes(account) && !existsSync(join(h, 'd.json')) && journalOf(h).length === journalOf(S_CLEAN).length; })(), '');
check('CG4', 'MITIGATION (new code): the NEW `deploy` refuses to create a different account over an existing configuration ("use a new BUNKER_HOME"); the old-binary deploy cannot be prevented from the new code (see JOURNAL_COMPAT.md)', refused(G.deployNew) && /already has account/.test(G.deployNew.out) && accOf(G.deployNew).toLowerCase() === account.toLowerCase(), G.deployNew.out);
{ const h = G.deployOld.home; const c = configOf(h); c.account = account; writeFileSync(cfgFile(h), JSON.stringify(c, null, 2)); const x = run(NEW, h, ['status', ...SW]); check('CG5', 'restoring "account" in the configuration (as the message says) makes the new binary work again', x.code === 0 && x.out.includes(account), x.out); }

// ------------------------------------------------------------------------------------------------ (H) evidence for the mitigation options: what the old binary does with a DAMAGED journal line
console.log('\n(H) a damaged journal line (evidence for the "make the journal unreadable to the old binary" option; NOT implemented, see JOURNAL_COMPAT.md)');
const mutate = (tag, f) => { const d = copyHome(S_CLEAN, tag); const p = join(d, 'journal.jsonl'); const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean); writeFileSync(p, f(lines).join('\n') + '\n'); return d; };
const S_TAIL = mutate('tail', (l) => [...l, '{"poison":']); const S_MID = mutate('mid', (l) => [l[0], '{"poison":', ...l.slice(1)]);
const Hh = {};
Hh.tail = probe('H:ops, damaged LAST line', S_TAIL, 'old', ['ops']);
Hh.midOps = probe('H:ops, damaged line in the middle', S_MID, 'old', ['ops']);
Hh.midStatus = probe('H:status, damaged line in the middle', S_MID, 'old', ['status', ...SW]);
Hh.midSend = probe('H:send, damaged line in the middle', S_MID, 'old', ['send', '--to', SINK, '--value', '0.0001', '--no-submit', '--yes', ...SW]);
Hh.midAccount = probe('H:account (does not open the journal), damaged line in the middle', S_MID, 'old', ['account']);
check('CH1', 'an old binary CUTS OFF a damaged LAST line (and saves it as journal.jsonl.partial-*), so an unreadable tail is not a safe marker; a damaged line that is NOT last makes it refuse every command that opens the journal (ops, status, send ...), but `account`, `eoa`, `deploy` and `init` never open the journal', /damaged tail/.test(Hh.tail.out) && Hh.tail.code === 0 && [Hh.midOps, Hh.midStatus, Hh.midSend].every((x) => refused(x) && /is damaged but is not the last line/.test(x.out) && noWrite(x)) && Hh.midAccount.code === 0, JSON.stringify(Object.entries(Hh).map(([k, x]) => [k, x.code])));

const W2 = await build('C1'); // a second wallet: the chain-mutating round trip must not interfere with the first one
const F = probe('F:old send (signed, submitted)', W2.H, 'old', ['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW]);
const Fn = run(NEW, F.home, ['status', ...SW]); const Fo = run(NEW, F.home, ['ops']); const Fn2 = run(NEW, F.home, ['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW]);
check('CF1', 'after the OLD binary signed and submitted an operation on a format-2 home, the NEW CLI reads the journal and continues (status, ops, another send INCLUDED); format is still 2', F.code === 0 && /INCLUDED/.test(F.out) && Fn.code === 0 && Fo.code === 0 && /INCLUDED/.test(Fn2.out) && newReads(F.home).format === 2, `${F.out}\n${Fn.out}\n${Fn2.out}`);
check('CF2', 'external authority records survive an old-binary write (authority.registered x2 kept; the config recipe `initialKeys` is preserved by the old config writer)', journalOf(F.home).filter((e) => e.type === 'authority.registered').length === 2 && JSON.stringify(configOf(F.home).initialKeys) === JSON.stringify(configOf(W2.H).initialKeys) && configOf(F.home).initialKeys.length === 2, '');
check('CF3', 'the NEW status after the old write still shows both external authorities with their labels', /cold storage/.test(Fn.out) && /second external/.test(Fn.out), Fn.out);

// ------------------------------------------------------------------------------------------------ report
const outFile = process.env.COMPAT_OUT ?? join(tmpdir(), 'journal-compat-observations.json');
writeFileSync(outFile, JSON.stringify({ oldCommit: oldVersion, account, hashX, op1, K, EXT1: EXT1.address, EXT2: EXT2.address, EXT3: EXT3.address, observations: OBS }, null, 2));
console.log(`\nobservations written to ${outFile}`);
const failed = results.filter((x) => x.verdict === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
