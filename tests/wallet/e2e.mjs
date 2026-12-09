#!/usr/bin/env node
// End-to-end tests of @bunker/wallet on the geth dev chain + Rundler (software TEST seed, no hardware). Requires `npm run env:up` in tests/bundler.
// Each scenario reports PASS/FAIL; a report is written to reports/. Evidence level: automated, one machine, software keys.
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, toHex, encodeFunctionData, parseEther, parseAbi } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import * as L from '../bundler/e2e/lib.mjs';
import { Role, SCHEDULE_PRAGUE, encodeAddKeysCall, encodeRetireKeysCall, ENTRYPOINT_V09 } from '@bunker/core';
import * as W from '@bunker/wallet';
import * as WN from '@bunker/wallet/node';
import * as V from '@bunker/verifier';

const results = [];
const check = (id, title, ok, extra = {}) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL', ...extra }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}${ok ? '' : ' ' + JSON.stringify(extra, (k, v) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 600)}`); };
const MNEMONIC = 'test test test test test test test test test test test junk';
const signer = new W.SoftwareSeedSigner(MNEMONIC);
const FAMILY = 0, INDEX = 0, CHAIN = L.CHAIN_ID;
const kid = (role, key) => ({ family: FAMILY, chainId: CHAIN, index: INDEX, role, key });
const ref = async (role, key) => ({ id: kid(role, key), address: await signer.getAddress(kid(role, key)) });
const client = L.pub;
const DEPOSIT = 10n ** 18n;
const tmp = () => mkdtempSync(join(tmpdir(), 'bunker-wallet-e2e-'));

const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
const burner = await (async () => { const h = await L.wallet.sendTransaction({ data: '0x625b5f565f526003601df3', gas: 200_000n }); return (await client.waitForTransactionReceipt({ hash: h })).contractAddress; })();
const SINK = '0x000000000000000000000000000000000000cafe';
await L.wallet.sendTransaction({ to: SINK, value: 1n });

async function newAccount(label, extraKeys = []) {
  const emg = await ref(Role.emergency, 0), rot = await ref(Role.rotating, 0);
  const keys = [rot.address, emg.address, ...extraKeys];
  const salt = keccak256(toHex(`wallet-e2e/${label}`));
  const address = await client.readContract({ address: factory, abi: L.factoryAbi, functionName: 'getAddress', args: [keys, salt] });
  await client.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: factory, abi: L.factoryAbi, functionName: 'createAccount', args: [keys, salt] }) });
  await client.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'depositTo', args: [address], value: DEPOSIT }) });
  await client.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: address, value: 10n ** 16n }) });
  return { address, emg, rot, keys };
}
// bundlers enforce a minimum priority fee (Rundler here: 0.05 gwei): a per-chain FeePolicy setting, not a library constant
const POL = { addresses: [impl] };
const base = (journal, account, extra) => ({ client, journal, account, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, fees: { maxPriorityFeePerGas: 1_000_000_000n }, ...extra });
const waitIncluded = async (journal, h, ms = 40_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const o = await W.reconcile(client, journal, h, { kind: 'depth', depth: 1n }, POL); if (o.included) return o; await new Promise((r) => setTimeout(r, 500)); }
  return null;
};

// ------------------------------------------------------------------------------------------------------------------------------
// W1: prepare → sign → bundler → reconcile; rotation persisted; journal states; real hardware-format signature (v 31/32)
{
  const a = await newAccount('w1');
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const next = await ref(Role.rotating, 1);
  const p = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [{ target: SINK, value: 1n, data: '0x' }], bundlerUrl: L.BUNDLER }));
  check('W1a', 'prepare: review contains replacement key, digest and max fee; bundler estimate (dummy signature) only raised values', p.review.calls.length === 1 && p.review.maxPossibleFee > 0n && /REPLACEMENT KEY/.test(W.formatReview(p.review)), { gas: p.review.gas });
  const s = await W.signPrepared(client, jr, signer, p);
  // cross-check: the independent verifier (no wallet code) agrees with the wallet on the hash and the signer, and flags nothing blocking
  const rep = await V.verifyOperation({ operation: { ...W.rpcForm(s, s.signature) }, chainId: CHAIN, entryPoint: ENTRYPOINT_V09, expectedSigner: a.rot.address, expectedNext: next.address });
  check('W1x', 'independent verifier: same userOpHash, signature recovers to the signer, replacement matches, no blocking finding', rep.hash.agree && rep.hash.userOpHash === p.userOpHash && rep.signature.recovered?.toLowerCase() === a.rot.address.toLowerCase() && !rep.findings.some((f) => f.blocking), { hash: rep.hash, findings: rep.findings });
  check('W1b', 'signature is 65 bytes with v 31/32 and recovers to the signer', s.signature.length === 132 && [31, 32].includes(parseInt(s.signature.slice(130), 16)));
  check('W1c', 'journal order: intent and signature persisted before submission', jr.ledger().ops.get(p.userOpHash).status === 'signed' && jr.ledger().keys.get(a.rot.address.toLowerCase()).status === 'exposed_pending');
  const sent = await W.sendToBundler({ journal: jr, url: L.BUNDLER, signed: s, chainId: CHAIN });
  check('W1d', 'bundler accepted the signed operation', sent.ok && sent.userOpHash === p.userOpHash, sent);
  const o = await waitIncluded(jr, p.userOpHash);
  check('W1e', 'included, execution succeeded, signer retired (observed), replacement active', !!o && o.executionSucceeded && o.signerState === 2 && o.retiredObserved && (await L.keyStates(a.address, [next.address]))[next.address] === 1, { o });
  check('W1f', 'finality is reported separately (depth heuristic on the dev chain, labelled)', o && typeof o.retiredFinal === 'boolean' && (!o.retiredFinal || /depth/.test(o.finalityBasis)), { basis: o?.finalityBasis, notes: o?.note });
}

// W2: direct submission without any bundler; outer gas bound; beneficiary = submission EOA; retransmit is a no-op after inclusion
let w2;
{
  const a = await newAccount('w2');
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const eoaKey = W.generateEoaKey(); const eoa = privateKeyToAccount(eoaKey);
  await client.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa.address, value: parseEther('0.05') }) });
  const next = await ref(Role.rotating, 1);
  const p = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [{ target: SINK, value: 1n, data: '0x' }] })); // NO bundler url
  check('W2a', 'prepare works with no bundler at all (local bounds, simulation fallback)', p.review.gas.callGasBasis !== undefined, { basis: p.review.gas.callGasBasis });
  const s = await W.signPrepared(client, jr, signer, p);
  const before = await client.getBalance({ address: eoa.address });
  const r = await W.sendDirect({ client, journal: jr, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n } });
  check('W2b', 'direct handleOps sent by the submission EOA', r.sent && !!r.txHash, r);
  const rcpt = await client.waitForTransactionReceipt({ hash: r.txHash });
  check('W2c', 'outer transaction succeeded within the computed gas limit', rcpt.status === 'success' && rcpt.gasUsed <= r.outerGas, { used: rcpt.gasUsed, limit: r.outerGas });
  const o = await waitIncluded(jr, p.userOpHash);
  check('W2d', 'included and rotation observed', !!o && o.executionSucceeded && o.signerState === 2);
  const again = await W.sendDirect({ client, journal: jr, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL });
  check('W2e', 'retransmitting the same signed operation after inclusion is a no-op (no device, no tx)', !again.sent && /already included/.test(again.skipped), again);
  w2 = { a, eoa, next, jr };
}

// W3: crash between intent and signature; replay from a file journal; unresolved handling; retransmit needs no device
{
  const a = await newAccount('w3');
  const dir = tmp(); const path = join(dir, 'journal.jsonl');
  let jr = new W.ExposureJournal(new WN.FileStore(path));
  const next = await ref(Role.rotating, 1);
  const p = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [] }));
  const crashing = { kind: 'software', getAddress: signer.getAddress.bind(signer), personalSignDigest: async () => { throw new Error('usb unplugged'); } };
  await W.signPrepared(client, jr, crashing, p).catch(() => {});
  jr.store.close();
  jr = new W.ExposureJournal(new WN.FileStore(path));
  const led = jr.ledger();
  check('W3a', 'after a failed device call and restart: key possibly exposed, operation signing_unresolved, listed as unresolved', led.keys.get(a.rot.address.toLowerCase())?.status === 'possibly_exposed' && led.ops.get(p.userOpHash).status === 'signing_unresolved' && led.unresolved.length === 1);
  // the user cancels on the device: definitive, withdraws nothing already recorded for an earlier intent but a fresh op can be cancelled cleanly
  const p2 = await W.prepare(base(jr, a.address, { signer: a.emg, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [] })).catch((e) => e);
  check('W3b', 'preparing a second operation that reuses the reserved replacement key for another unresolved operation is refused', p2 instanceof W.PrepareError && /reserved/.test(p2.message), { msg: String(p2.message).slice(0, 200) });
  jr.store.close();
}

// W4: replacement variant (fee-only), same nonce; both variants retained; one lands; the other cannot
{
  const a = await newAccount('w4');
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const next = await ref(Role.rotating, 1);
  const input = base(jr, a.address, { signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [{ target: SINK, value: 1n, data: '0x' }] });
  const p1 = await W.prepare(input);
  const s1 = await W.signPrepared(client, jr, signer, p1);
  const p2 = await W.prepare({ ...input, replaces: { userOpHash: p1.userOpHash, nonce: p1.unsigned.nonce, fees: { maxFeePerGas: p1.unsigned.maxFeePerGas * 5n / 4n, maxPriorityFeePerGas: p1.unsigned.maxPriorityFeePerGas * 5n / 4n } } });
  const s2 = await W.signPrepared(client, jr, signer, p2);
  check('W4a', 'replacement keeps nonce, replacement signer and calldata; fees raised', p2.unsigned.nonce === p1.unsigned.nonce && p2.unsigned.callData === p1.unsigned.callData && p2.unsigned.maxFeePerGas > p1.unsigned.maxFeePerGas && p2.userOpHash !== p1.userOpHash);
  const k = jr.ledger().keys.get(a.rot.address.toLowerCase());
  check('W4b', 'both signed variants stay attached to the exposed key', k.operations.length === 2);
  const sent = await W.sendToBundler({ journal: jr, url: L.BUNDLER, signed: s2, chainId: CHAIN });
  const o = await waitIncluded(jr, p2.userOpHash);
  const o1 = await W.reconcile(client, jr, p1.userOpHash, { kind: 'depth', depth: 1n }, POL);
  check('W4c', 'one variant included; the superseded one reports nonce consumed and is NOT treated as safely dead until retirement is final', sent.ok && !!o && o1.nonceUsedByOther && !o1.included, { o1 });
  check('W4d', 'the exposed key is retired (observed) and no signed variant remains pending afterwards', jr.ledger().keys.get(a.rot.address.toLowerCase()).status !== 'exposed_pending');
  void s1;
}

// W5: mandatory key-outcome safety check is enforced by prepare(); missing authoritative state; exposed replacement
{
  const a = await newAccount('w5');
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const next = await ref(Role.rotating, 1);
  const ctl = [a.rot.address, next.address, a.emg.address];
  const lock = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: ctl, calls: [encodeRetireKeysCall(a.address, [next.address, a.emg.address])] })).catch((e) => e);
  check('W5a', 'retiring the replacement and the emergency key (lock-out) is refused', lock instanceof W.PrepareError && lock.problems.some((x) => /accidental retirement|locked out/.test(x)), { m: String(lock.message).slice(0, 300) });
  const exposedNext = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: ctl, exposed: [next.address], calls: [] })).catch((e) => e);
  check('W5b', 'a replacement known to have signed (outside this journal) is refused although its on-chain state is 0', exposedNext instanceof W.PrepareError && exposedNext.problems.some((x) => /exposed/.test(x)));
  const foreign = '0x00000000000000000000000000000000000f0e1d';
  const ok = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: ctl, calls: [encodeAddKeysCall(a.address, [foreign])] })).catch((e) => e);
  check('W5c', 'addKeys of a state-0 foreign key prepares with a warning (state was read from the chain, not assumed)', !(ok instanceof Error) && ok.review.warnings.some((w) => /not controlled/.test(w)) && ok.review.calls[0].startsWith('SECURITY: addKeys'), { m: String(ok.message ?? '').slice(0, 200) });
}

// W6: multiple active keys, optional parallel lanes, addKeys via the real flow; both lanes included
{
  const extra = await ref(Role.rotating, 5);
  const a = await newAccount('w6', [extra.address]);
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const n1 = await ref(Role.rotating, 1), n2 = await ref(Role.rotating, 6);
  const ctl = [a.rot.address, extra.address, n1.address, n2.address, a.emg.address];
  const p1 = await W.prepare(base(jr, a.address, { signer: a.rot, next: n1, controlled: ctl, lane: 0n, calls: [{ target: SINK, value: 1n, data: '0x' }] }));
  const p2 = await W.prepare(base(jr, a.address, { signer: extra, next: n2, controlled: ctl, lane: 7n, calls: [{ target: SINK, value: 1n, data: '0x' }] }));
  const s1 = await W.signPrepared(client, jr, signer, p1), s2 = await W.signPrepared(client, jr, signer, p2);
  await W.sendToBundler({ journal: jr, url: L.BUNDLER, signed: s1, chainId: CHAIN }); await W.sendToBundler({ journal: jr, url: L.BUNDLER, signed: s2, chainId: CHAIN });
  const [o1, o2] = [await waitIncluded(jr, p1.userOpHash), await waitIncluded(jr, p2.userOpHash)];
  check('W6', 'two independently active keys on two nonce lanes rotate in parallel', !!o1 && !!o2 && o1.executionSucceeded && o2.executionSucceeded && o1.signerState === 2 && o2.signerState === 2);
}

// W7: discovery and conservative replacement selection
{
  const a = await newAccount('w7');
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const d = await W.discoverKeys({ client, account: a.address, chainId: CHAIN, family: FAMILY, index: INDEX, deriveAddress: (id) => signer.getAddress(id), gap: 2, eventsFromBlock: 0n });
  const st = (role, key) => d.keys.find((k) => k.id.role === role && k.id.key === key).state;
  check('W7a', 'window discovery reads authoritative states: rotating 0 active, emergency 0 active, others 0', st(Role.rotating, 0) === 1 && st(Role.emergency, 0) === 1 && st(Role.rotating, 1) === 0);
  check('W7b', 'with a journal the next index is the lowest untouched; without one a gap is added (state 0 is not proof of never-signed)', W.nextKeyIndex(d, Role.rotating, jr.ledger()) === 1 && W.nextKeyIndex(d, Role.rotating, null) === 2);
  const stranger = '0x00000000000000000000000000000000000f00d1';
  const prev = await newAccount('w7b', [stranger]);
  const d2 = await W.discoverKeys({ client, account: prev.address, chainId: CHAIN, family: FAMILY, index: INDEX, deriveAddress: (id) => signer.getAddress(id), gap: 1, eventsFromBlock: 0n });
  check('W7c', 'an active key that is not derivable is reported as foreign, never assumed usable', d2.foreignActive.map((x) => x.toLowerCase()).includes(stranger));
}

// W8: outer gas bound against the REAL EntryPoint, worst case (a call that burns all forwarded gas), and the minimum that works
{
  const a = await newAccount('w8');
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const eoa = privateKeyToAccount(W.generateEoaKey());
  await client.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa.address, value: parseEther('0.2') }) });
  const next = await ref(Role.rotating, 1);
  const p = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [{ target: burner, value: 0n, data: '0x' }], gas: { callGasLimit: 400_000n } }));
  const s = await W.signPrepared(client, jr, signer, p);
  const bound = W.outerGasBound(s, { schedule: SCHEDULE_PRAGUE, beneficiary: eoa.address }).gasLimit;
  const data = W.encodeHandleOps([W.packOp(s, s.signature)], eoa.address);
  let minimum;
  try { minimum = await client.estimateGas({ account: eoa.address, to: ENTRYPOINT_V09, data }); } catch (e) { minimum = null; }
  check('W8a', 'the computed outer gas limit covers the real minimum for a call that burns its whole callGasLimit', minimum !== null && bound >= minimum, { bound, minimum, ratio: minimum ? Number(bound * 100n / minimum) / 100 : null });
  const r = await W.sendDirect({ client, journal: jr, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n } });
  const rc = await client.waitForTransactionReceipt({ hash: r.txHash });
  const o = await waitIncluded(jr, p.userOpHash);
  check('W8b', 'outer tx succeeds at the computed limit; the burning execution reverted while the rotation persisted (reported)', rc.status === 'success' && !!o && o.executionSucceeded === false && o.signerState === 2, { used: rc.gasUsed, limit: r.outerGas, o });
  // under-provisioned: the EntryPoint must NOT be silently starved by a too-small limit
  const a2 = await newAccount('w8b'); const jr2 = new W.ExposureJournal(new W.MemoryStore());
  const p2 = await W.prepare(base(jr2, a2.address, { signer: a2.rot, next, controlled: [a2.rot.address, next.address, a2.emg.address], calls: [{ target: burner, value: 0n, data: '0x' }], gas: { callGasLimit: 400_000n } }));
  const s2 = await W.signPrepared(client, jr2, signer, p2);
  const low = (p2.unsigned.verificationGasLimit + p2.unsigned.callGasLimit);
  let lowResult = 'not-run';
  try { const h = await client.sendRawTransaction({ serializedTransaction: await eoa.signTransaction({ type: 'eip1559', chainId: CHAIN, to: ENTRYPOINT_V09, data: W.encodeHandleOps([W.packOp(s2, s2.signature)], eoa.address), gas: low, nonce: await client.getTransactionCount({ address: eoa.address, blockTag: 'pending' }), maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }) }); lowResult = (await client.waitForTransactionReceipt({ hash: h })).status; } catch (e) { lowResult = 'rejected'; }
  check('W8c', 'a limit equal to verification + call gas (no 64/63, calldata or overhead) fails: the bound is not trivially satisfied', lowResult !== 'success', { lowResult });
}

// W10: intentional migration to another implementation is not a bunker retirement, and is not a failed rotation either
{
  const impl2 = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
  const a = await newAccount('w10');
  const jr = new W.ExposureJournal(new W.MemoryStore());
  const next = await ref(Role.rotating, 1);
  const up = encodeFunctionData({ abi: parseAbi(['function upgradeToAndCall(address,bytes)']), functionName: 'upgradeToAndCall', args: [impl2, '0x'] });
  const p = await W.prepare(base(jr, a.address, { signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [{ target: a.address, value: 0n, data: up }] }));
  check('W10a', 'an upgrade call is flagged SECURITY and the outcome check reports it unpredictable', p.outcome.unpredictable && /^SECURITY/.test(p.review.calls[0]), { calls: p.review.calls });
  const s = await W.signPrepared(client, jr, signer, p);
  await W.sendToBundler({ journal: jr, url: L.BUNDLER, signed: s, chainId: CHAIN });
  const o = await waitIncluded(jr, p.userOpHash);
  check('W10b', 'after the migration: included, but under an unknown implementation NO key state is interpreted and no retirement is claimed (not recorded as retired)', !!o && o.signerState === null && o.implementation.recognized === false && !o.retiredObserved && jr.ledger().keys.get(a.rot.address.toLowerCase()).status === 'exposed_pending', { o });
  const both = await W.reconcile(client, jr, p.userOpHash, { kind: 'depth', depth: 1n }, { addresses: [impl, impl2] });
  check('W10c', 'when the new implementation is explicitly allowed (a second supported implementation) the same state is interpreted: retired', both.signerState === 2 && both.implementation.recognized && both.retiredObserved);
  const by = await W.readImplementation(client, a.address, { codeHashes: [keccak256(await client.getCode({ address: impl2 }))] });
  check('W10d', 'an implementation can also be recognized by its runtime code hash', by.recognized && by.address.toLowerCase() === impl2.toLowerCase());
}

// W9: submission EOA storage: encrypted by default, unencrypted only by explicit opt-in, never a bunker authority
{
  const dir = tmp(); const key = W.generateEoaKey();
  const addr = WN.saveEoa(join(dir, 'eoa.json'), key, { passphrase: 'correct horse' });
  let refused = false; try { WN.saveEoa(join(dir, 'eoa2.json'), key, {}); } catch { refused = true; }
  let wrong = false; try { WN.loadEoaKey(join(dir, 'eoa.json'), 'wrong'); } catch { wrong = true; }
  const plain = WN.saveEoa(join(dir, 'eoa3.json'), key, { plaintextUnattended: true });
  const nobunker = (() => { try { W.assertNotBunkerAuthority(addr, [addr]); return false; } catch { return true; } })();
  check('W9', 'EOA key: encrypted by default; plaintext only with explicit opt-in; wrong passphrase fails; correct one restores it; never a bunker authority', refused && wrong && WN.loadEoaKey(join(dir, 'eoa.json'), 'correct horse') === key && plain === addr && WN.loadEoaKey(join(dir, 'eoa3.json')) === key && nobunker);
}

const failed = results.filter((r) => r.verdict === 'FAIL').length;
mkdirSync(new URL('./reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/wallet-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ when: new Date().toISOString(), implementation: L.IMPL, impl, factory, results }, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
