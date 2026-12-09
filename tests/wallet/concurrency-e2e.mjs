#!/usr/bin/env node
// Two journal "contexts" (two IndexedDB-backed mirrors over ONE database, fake-indexeddb) against the real dev chain + Rundler, software signer. Shows the shared wallet core's
// concurrency rules: compare-and-append, fresh views before security decisions, durability and persistence failures, submission serialisation. Software/fake-IDB evidence only;
// real Chromium behaviour is tests/extension.
import { mkdirSync, writeFileSync } from 'node:fs';
import { keccak256, toHex, parseEther, encodeFunctionData } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { IDBFactory } from 'fake-indexeddb';
import * as L from '../bundler/e2e/lib.mjs';
import { Role, SCHEDULE_PRAGUE, ENTRYPOINT_V09 } from '@bunker/core';
import * as W from '@bunker/wallet';

const results = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra) console.log(typeof extra === 'string' ? extra : JSON.stringify(extra, (k, v) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 1500)); };
const signer = new W.SoftwareSeedSigner('test test test test test test test test test test test junk');
const CHAIN = L.CHAIN_ID; const client = L.pub;
const kid = (role, key) => ({ family: 0, chainId: CHAIN, index: 0, role, key });
const ref = async (role, key) => ({ id: kid(role, key), address: await signer.getAddress(kid(role, key)) });
const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
const SINK = '0x000000000000000000000000000000000000cafe';
const POL = { addresses: [impl] };
async function newAccount(label) {
  const emg = await ref(Role.emergency, 0), rot = await ref(Role.rotating, 0); const keys = [rot.address, emg.address];
  const salt = keccak256(toHex(`concurrency-e2e/${label}/${Date.now()}`));
  const address = await client.readContract({ address: factory, abi: L.factoryAbi, functionName: 'getAddress', args: [keys, salt] });
  await client.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: factory, abi: L.factoryAbi, functionName: 'createAccount', args: [keys, salt] }) });
  await client.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'depositTo', args: [address], value: 10n ** 18n }) });
  await client.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: address, value: 10n ** 16n }) });
  return { address, emg, rot };
}
const prep = (journal, a, next, extra = {}) => W.prepare({ client, journal, account: a.address, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, fees: { maxPriorityFeePerGas: 1_000_000_000n }, signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [{ target: SINK, value: 1n, data: '0x' }], ...extra });
const contexts = async (name, opts = {}) => { const f = new IDBFactory(); const sa = await W.IdbStore.open(f, name); const sb = await W.IdbStore.open(f, name); return { A: new W.ExposureJournal(sa, opts), B: new W.ExposureJournal(sb, opts), sa, sb }; };
const countingSigner = () => { let calls = 0; return { calls: () => calls, kind: 'software', getAddress: (id) => signer.getAddress(id), personalSignDigest: (id, h) => { calls++; return signer.personalSignDigest(id, h); } }; };

// K1: two contexts prepare an operation naming the SAME replacement at once: exactly one reservation holder
{
  const a = await newAccount('k1'); const { A, B } = await contexts('k1'); const next = await ref(Role.rotating, 1);
  const r = await Promise.allSettled([prep(A, a, next), prep(B, a, next, { calls: [{ target: SINK, value: 2n, data: '0x' }] })]);
  await A.sync(); await B.sync();
  const led = A.ledger(); const holders = [...led.ops.values()].filter((o) => o.next.toLowerCase() === next.address.toLowerCase());
  check('K1', 'two contexts preparing at once with the same replacement: at most one operation is recorded for it, the other fails (conflict or reservation), both journals agree', r.filter((x) => x.status === 'fulfilled').length === 1 && holders.length === 1 && A.length() === B.length() && led.reservations.size === 1 && r.some((x) => x.status === 'rejected' && (x.reason instanceof W.JournalConflict || x.reason instanceof W.PrepareError)), { r: r.map((x) => x.status), reasons: r.map((x) => x.reason?.message) });
}

// K2: a stale view never authorises a signature: another context writes between the fresh read and the intent
{
  const a = await newAccount('k2'); const { A, B } = await contexts('k2'); const next = await ref(Role.rotating, 1);
  const p = await prep(A, a, next); const dev = countingSigner();
  const real = A.store.append.bind(A.store); let injected = false;
  A.store.append = async (type, data, opts) => { if (type === 'sign.intent' && !injected) { injected = true; await B.append('note.other-context', { x: 1 }); } return real(type, data, opts); };
  let err; try { await W.signPrepared(client, A, dev, p); } catch (e) { err = e; }
  check('K2', 'another context appended after the fresh read: the signing intent is refused (compare-and-append), the device is never asked, nothing signed', err instanceof W.JournalConflict && dev.calls() === 0 && !A.ledger().ops.get(p.userOpHash).signature && !A.ledger().keys.size, { err: err?.message });
  A.store.append = real;
  const s = await W.signPrepared(client, A, dev, p);
  check('K2b', 'retrying after the conflict re-reads the journal and signs once', dev.calls() === 1 && s.signature.length === 132);
  const again = await W.signPrepared(client, A, dev, p).catch((e) => e);
  check('K2c', 'an operation that already has a signature is not signed again (fresh view)', again instanceof W.PreflightError && /already has a signature/.test(again.message) && dev.calls() === 1, { again: again?.message });
}

// K2d: an UNRELATED write between the fresh read and the intent (another context's chain observation) fails the first round, nothing written; with conflictRetries the next round re-reads and signs. A write that changes the DECISION is still refused by the preflight.
{
  const a = await newAccount('k2d'); const { A, B } = await contexts('k2d'); const next = await ref(Role.rotating, 1);
  const p = await prep(A, a, next); const dev = countingSigner();
  const real = A.store.append.bind(A.store); let n = 0;
  A.store.append = async (type, data, opts) => { if (type === 'sign.intent' && n++ === 0) await B.append('chain.observation.note', { x: 1 }); return real(type, data, opts); };
  const s = await W.signPrepared(client, A, dev, p, { conflictRetries: 2 });
  check('K2d', 'an unrelated write by another context between the fresh read and the intent: the first round fails with nothing written (device not asked), the retry re-reads and signs exactly once', s.signature.length === 132 && dev.calls() === 1 && n === 2, { n, calls: dev.calls() });
  const b = await newAccount('k2e'); const { A: A2, B: B2 } = await contexts('k2e'); const p2 = await prep(A2, b, next); const dev2 = countingSigner(); const real2 = A2.store.append.bind(A2.store); let m = 0;
  A2.store.append = async (type, data, opts) => { if (type === 'sign.intent' && m++ === 0) { await B2.sync(); await B2.append('op.signed', { userOpHash: p2.userOpHash, signer: b.rot.address, signature: '0x' + '11'.repeat(65), fields: W.fieldsOf(p2.unsigned) }); } return real2(type, data, opts); };
  const err = await W.signPrepared(client, A2, dev2, p2, { conflictRetries: 2 }).catch((e) => e);
  check('K2e', 'a conflicting write that changes the decision (a signature for this operation was stored by another context) is NOT retried into a second signature: the retry\'s preflight refuses it and the device is never asked', err instanceof W.PreflightError && /already has a signature/.test(err.message) && dev2.calls() === 0, { err: err?.message, calls: dev2.calls() });
}

// K3: durability requirement
{
  const a = await newAccount('k3'); const { A } = await contexts('k3', { require: 'strict' }); const next = await ref(Role.rotating, 1);
  const p = await prep(A, a, next); const dev = countingSigner();
  const err = await W.signPrepared(client, A, dev, p).catch((e) => e);
  check('K3', 'a journal backend that does not confirm strict durability gets no device request and no intent', err instanceof W.JournalNotDurable && dev.calls() === 0 && !A.ledger().keys.size, { err: err?.message });
}

// K4: the device signs, the signature cannot be committed
{
  const a = await newAccount('k4'); const { A, B } = await contexts('k4'); const next = await ref(Role.rotating, 1);
  const p = await prep(A, a, next); const dev = countingSigner();
  const real = A.store.append.bind(A.store); A.store.append = async (type, data, opts) => { if (type === 'op.signed') throw new W.JournalWriteError('storage is full', 'quota'); return real(type, data, opts); };
  const err = await W.signPrepared(client, A, dev, p).catch((e) => e);
  A.store.append = real; await B.sync();
  const led = B.ledger();
  check('K4', 'the device answered but op.signed cannot be saved: SignaturePersistError carries the signature for an emergency copy only, the device was asked ONCE, nothing is disclosed, the key stays possibly exposed and the operation unresolved', err instanceof W.SignaturePersistError && /^0x[0-9a-f]{130}$/.test(err.signature) && dev.calls() === 1 && !led.ops.get(p.userOpHash).signature && led.keys.get(a.rot.address.toLowerCase())?.status === 'possibly_exposed' && led.ops.get(p.userOpHash).status === 'signing_unresolved', { err: err?.message });
  const retry = await W.signPrepared(client, A, dev, p).catch((e) => e);
  await B.sync(); const at = B.ledger().ops.get(p.userOpHash).signingAttempts.map((x) => x.outcome);
  check('K4b', 'only an explicit new signing call asks the device again, and the history keeps the first attempt as an unresolved one (no silent retry happened in between)', dev.calls() === 2 && !(retry instanceof Error) && at.length === 2 && at[0] === 'pending' && at[1] === 'signed', { at, retry: retry?.message });
}

// K5: submission serialisation across contexts and one outer transaction per operation
{
  const a = await newAccount('k5'); const { A, B } = await contexts('k5'); const next = await ref(Role.rotating, 1);
  const p = await prep(A, a, next); const s = await W.signPrepared(client, A, signer, p);
  const eoa = privateKeyToAccount(generatePrivateKey()); await client.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa.address, value: parseEther('0.5') }) });
  const locks = W.memoryLocks(); await B.sync();
  const run = (J) => W.sendDirect({ client, journal: J, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n }, fees: { maxPriorityFeePerGas: 1_000_000_000n }, locks });
  const [r1, r2] = await Promise.allSettled([run(A), run(B)]);
  await A.sync(); await B.sync();
  const outers = (J) => (J.ledger().ops.get(p.userOpHash).attempts.filter((x) => x.channel === 'direct' && x.outer));
  check('K5', 'two contexts submitting directly at once: one outer transaction is sent, the other is refused (LockBusy); both journals show exactly one', [r1, r2].filter((x) => x.status === 'fulfilled' && x.value.sent).length === 1 && [r1, r2].some((x) => x.status === 'rejected' && x.reason instanceof W.LockBusy) && outers(A).length === 1 && outers(B).length === 1, { r: [r1, r2].map((x) => x.status === 'fulfilled' ? x.value : x.reason?.message) });
  const third = await W.sendDirect({ client, journal: B, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, fees: { maxPriorityFeePerGas: 1_000_000_000n }, locks });
  await new Promise((r) => setTimeout(r, 0));
  check('K5b', 'a later retransmission does not create a second outer transaction (already included, or the existing one is reported); the nonce is not consumed twice', !third.sent && outers(B).length >= 1 && (await B.sync(), outers(B).length === 1), { third });
}


// ---------- C4/C5: direct submission restartable from the exact serialized transaction; EOA nonce policy ----------
const fundedEoa = async () => { const e = privateKeyToAccount(generatePrivateKey()); await client.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: e.address, value: parseEther('0.5') }) }); return e; };
const direct = (J, eoa, s, extra = {}) => W.sendDirect({ client, journal: J, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n }, fees: { maxPriorityFeePerGas: 1_000_000_000n }, ...extra });
const re = (J, s, extra = {}) => W.retransmitDirect({ client, journal: J, signed: s, chainId: CHAIN, implementations: POL, finality: { kind: 'depth', depth: 1n }, ...extra });
const signedFor = async (label, J, nk = 1) => { const a = await newAccount(label); const next = await ref(Role.rotating, nk); const p = await prep(J, a, next); const s = await W.signPrepared(client, J, signer, p); return { a, p, s }; };
const outersOf = (J, p) => J.ledger().ops.get(p.userOpHash).attempts.filter((x) => x.channel === 'direct' && x.outer);
const withSend = (fn) => ({ ...client, sendRawTransaction: fn });
const dieAfter = (J, type) => { const real = J.store.append.bind(J.store); let dead = false; J.store.append = async (t, d, o) => { if (dead) throw new Error('process died'); const r = await real(t, d, o); if (t === type) dead = true; return r; }; };

// K6a: interrupted BEFORE the outer transaction is persisted: nothing was sent, no bytes exist anywhere
{
  const { A } = await contexts('k6a'); const { p, s } = await signedFor('k6a', A); const eoa = await fundedEoa();
  const real = A.store.append.bind(A.store); A.store.append = async (t, d, o) => { if (t === 'submit.attempt') throw new W.JournalWriteError('storage is full', 'quota'); return real(t, d, o); };
  let sent = 0; const c = withSend(async (a) => { sent++; return client.sendRawTransaction(a); });
  const err = await W.sendDirect({ client: c, journal: A, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n }, fees: { maxPriorityFeePerGas: 1_000_000_000n } }).catch((e) => e);
  A.store.append = real; await A.sync();
  check('K6a', 'the outer transaction cannot be persisted: it is NOT sent, the journal holds no outer transaction, and a later attempt creates exactly one', err instanceof W.JournalWriteError && sent === 0 && outersOf(A, p).length === 0 && (await direct(A, eoa, s)).sent && outersOf(A, p).length === 1, { err: err?.message });
}
// K6b: persisted, process dies BEFORE sendRawTransaction: a restart retransmits the IDENTICAL bytes with no unlock and no device
{
  const { A, B } = await contexts('k6b'); const { p, s } = await signedFor('k6b', A); const eoa = await fundedEoa();
  dieAfter(A, 'submit.attempt'); let sent = 0; const c = withSend(async () => { sent++; throw new TypeError('process died before the request'); });
  const r = await W.sendDirect({ client: c, journal: A, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n }, fees: { maxPriorityFeePerGas: 1_000_000_000n } }).catch((e) => e);
  await B.sync(); const o = outersOf(B, p);
  const nonceBefore = await client.getTransactionCount({ address: eoa.address, blockTag: 'pending' });
  const blocked = await direct(B, eoa, s);
  const rr = await re(B, s, { locks: W.memoryLocks(), expectedEoa: eoa.address }); // NO eoa object passed: no unlock
  await B.sync(); const after = outersOf(B, p);
  const rc = await client.waitForTransactionReceipt({ hash: o[0].outer.txHash });
  const onchain = await client.getTransaction({ hash: o[0].outer.txHash });
  check('K6b', 'crash after persisting, before sending: the journal holds the exact raw bytes; a new sendDirect creates NOTHING new; retransmitDirect (no EOA key, no device) sends the identical transaction and it is mined with the recorded hash', r instanceof Error && sent === 1 && o.length === 1 && /^0x02/.test(o[0].outer.raw) && nonceBefore === o[0].outer.nonce && !blocked.sent && /already exists/.test(blocked.skipped) && rr.sent && rr.txHash === o[0].outer.txHash && new Set(after.map((x) => x.outer.txHash)).size === 1 && rc.status === 'success' && onchain.hash === o[0].outer.txHash, { r: r?.message, rr, blocked });
}
// K6c: the RPC receives and accepts it but the response is lost, and the process dies: restart → identical bytes; no second outer transaction; the nonce is consumed once
{
  const { A, B } = await contexts('k6c'); const { p, s } = await signedFor('k6c', A); const eoa = await fundedEoa();
  dieAfter(A, 'submit.attempt'); const c = withSend(async (a) => { await client.sendRawTransaction(a); throw new TypeError('fetch failed (response lost)'); });
  await W.sendDirect({ client: c, journal: A, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n }, fees: { maxPriorityFeePerGas: 1_000_000_000n } }).catch(() => undefined);
  await B.sync(); const o = outersOf(B, p)[0].outer;
  await client.waitForTransactionReceipt({ hash: o.txHash });
  const rr = await re(B, s, { expectedEoa: eoa.address }); await B.sync();
  const txCount = await client.getTransactionCount({ address: eoa.address, blockTag: 'latest' });
  check('K6c', 'the RPC accepted it but the answer was lost: restart finds the recorded bytes, does not create another transaction (it is mined or reported), nonce consumed once', !rr.sent && outersOf(B, p).length >= 1 && new Set(outersOf(B, p).map((x) => x.outer.txHash)).size === 1 && txCount === o.nonce + 1, { rr, txCount, nonce: o.nonce });
}
// K6d: accepted, and the process dies BEFORE the result is recorded (the entry exists without a result)
{
  const { A, B } = await contexts('k6d'); const { p, s } = await signedFor('k6d', A); const eoa = await fundedEoa();
  const real = A.store.append.bind(A.store); A.store.append = async (t, d, o) => { if (t === 'submit.result') throw new Error('process died before recording the result'); return real(t, d, o); };
  await direct(A, eoa, s, {}).catch(() => undefined); await B.sync();
  const att = outersOf(B, p);
  const rc = await client.waitForTransactionReceipt({ hash: att[0].outer.txHash });
  const rr = await re(B, s); await B.sync();
  check('K6d', 'accepted but the result was never recorded: the attempt has bytes and no result; after a restart nothing new is created and the identical transaction is what exists on chain', att.length === 1 && att[0].ok === undefined && !!att[0].outer.raw && rc.status === 'success' && !rr.sent && new Set(outersOf(B, p).map((x) => x.outer.txHash)).size === 1, { rr });
}
// K7: a transport error is NOT proof of non-delivery: no different outer transaction is created; the identical one can be retransmitted
{
  const { A } = await contexts('k7'); const { p, s } = await signedFor('k7', A); const eoa = await fundedEoa();
  const c = withSend(async () => { throw new TypeError('fetch failed'); });
  const e1 = await W.sendDirect({ client: c, journal: A, eoa, signed: s, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n }, fees: { maxPriorityFeePerGas: 1_000_000_000n } }).catch((e) => e);
  await A.sync(); const a1 = outersOf(A, p)[0];
  const again = await direct(A, eoa, s);
  const rr = await re(A, s);
  await A.sync();
  check('K7', 'transport failure = UNKNOWN outcome: recorded as such; a second sendDirect does not build a different transaction; retransmitting the identical bytes then works', e1 instanceof Error && e1.outcome === 'unknown' && a1.ok === false && a1.kind === 'unknown' && !again.sent && /UNKNOWN outcome/.test(again.skipped) && rr.sent && rr.txHash === a1.outer.txHash && new Set(outersOf(A, p).map((x) => x.outer.txHash)).size === 1, { e1: e1?.message, again, rr });
}
// K8: an explicit RPC refusal (a gas limit above the block gas limit) is classified 'rejected' (still no automatic different transaction); the explicit same-nonce replacement works
{
  const { A } = await contexts('k8'); const { p, s } = await signedFor('k8', A); const eoa = await fundedEoa();
  const e1 = await direct(A, eoa, s, { feeOverride: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }, explicitOuterGas: 2_000_000_000n }).catch((e) => e);
  await A.sync(); const a1 = outersOf(A, p)[0];
  const again = await direct(A, eoa, s);
  const rep = await direct(A, eoa, s, { replaceOuter: { nonce: a1.outer.nonce, maxFeePerGas: a1.outer.maxFeePerGas, maxPriorityFeePerGas: a1.outer.maxPriorityFeePerGas } }); await A.sync();
  check('K8', 'a gas limit above the block gas limit is REFUSED by the RPC (kind rejected): no automatic new transaction; explicit same-nonce replacement is the way forward and reuses the nonce', e1 instanceof Error && e1.outcome === 'rejected' && a1.kind === 'rejected' && !again.sent && rep.sent && rep.outerNonce === a1.outer.nonce, { e1: e1?.message, a1: a1?.kind, again, rep });
}
// K9: a recorded outer transaction the configured RPC does not show is never forgotten: another operation's transaction is not created over it
{
  const { A } = await contexts('k9'); const one = await signedFor('k9a', A); const two = await signedFor('k9b', A, 2); const eoa = await fundedEoa();
  const pending = await client.getTransactionCount({ address: eoa.address, blockTag: 'pending' });
  await A.append('submit.attempt', { userOpHash: one.p.userOpHash, channel: 'direct', txHash: `0x${'ee'.repeat(32)}`, outerNonce: pending, gas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, from: eoa.address, to: ENTRYPOINT_V09, chainId: CHAIN });
  const err = await direct(A, eoa, two.s).catch((e) => e);
  const dep = await W.sendEoaTx({ client, journal: A, eoa, chainId: CHAIN, purpose: 'deposit', to: L.ENTRY_POINT, data: '0x', value: 1n }).catch((e) => e);
  check('K9', 'an in-flight outer transaction recorded in the journal but invisible to the RPC blocks BOTH a handleOps for another operation and a deposit (EoaNonceBlocked); nothing is sent over it', err instanceof W.EoaNonceBlocked && dep instanceof W.EoaNonceBlocked && /not forgotten/.test(err.message) && (await client.getTransactionCount({ address: eoa.address, blockTag: 'pending' })) === pending, { err: err?.message, dep: dep?.message });
  const legacy = await re(A, one.s);
  check('K9b', 'an older-format attempt (hash and fees but no serialized bytes) cannot be retransmitted and says so; reconcile or replacement is offered', !legacy.sent && /WITHOUT its serialized bytes/.test(legacy.skipped), { legacy });
}
// K10: every transaction of the submission EOA shares one lock and one nonce policy
{
  const { A, B } = await contexts('k10'); const eoa = await fundedEoa(); const locks = W.memoryLocks();
  const dep = (J) => W.sendEoaTx({ client, journal: J, eoa, chainId: CHAIN, purpose: 'deposit', to: L.ENTRY_POINT, data: '0xb760faf9' + '0'.repeat(24) + eoa.address.slice(2).toLowerCase(), value: 1n, locks });
  const [r1, r2] = await Promise.allSettled([dep(A), dep(B)]);
  check('K10', 'two contexts depositing with the same EOA at once: one proceeds, the other is refused by the shared lock (LockBusy)', [r1, r2].filter((x) => x.status === 'fulfilled').length === 1 && [r1, r2].some((x) => x.status === 'rejected' && x.reason instanceof W.LockBusy), { r: [r1, r2].map((x) => x.status === 'fulfilled' ? x.value : x.reason?.message) });
  const ok = [r1, r2].find((x) => x.status === 'fulfilled').value; await client.waitForTransactionReceipt({ hash: ok.txHash }); await A.sync();
  const t = A.ledger().eoaTxs.get(ok.txHash);
  const second = await dep(A); await client.waitForTransactionReceipt({ hash: second.txHash });
  check('K10b', 'the transaction bytes are journalled before sending; a later transaction takes the next nonce; both are in the journal', !!t?.raw && t.ok === true && second.nonce === ok.nonce + 1);
  const re1 = await W.retransmitEoaTx({ client, journal: A, txHash: ok.txHash, chainId: CHAIN, locks, expect: { purpose: 'deposit', to: L.ENTRY_POINT, value: 1n } });
  check('K10c', 'retransmitting a mined EOA transaction from its stored bytes is a no-op (validated against the journal: hash, sender, chain, nonce, destination)', re1.kind === 'known' && /mined/.test(re1.detail), { re1 });
  const bad = A.ledger().eoaTxs.get(ok.txHash);
  const tampered = await W.validateStoredRaw(bad.raw, { txHash: bad.txHash, from: bad.from, to: '0x000000000000000000000000000000000000dead', chainId: CHAIN, nonce: bad.nonce }).catch((e) => e);
  const wrongChain = await W.validateStoredRaw(bad.raw, { txHash: bad.txHash, from: bad.from, to: bad.to, chainId: 1, nonce: bad.nonce }).catch((e) => e);
  const wrongFrom = await W.validateStoredRaw(bad.raw, { txHash: bad.txHash, from: '0x000000000000000000000000000000000000dead', to: bad.to, chainId: CHAIN, nonce: bad.nonce }).catch((e) => e);
  check('K10d', 'stored bytes that do not match the recorded destination, chain or sender are refused (the journal is not an arbitrary broadcast mechanism)', [tampered, wrongChain, wrongFrom].every((x) => x instanceof Error), { tampered: tampered?.message, wrongChain: wrongChain?.message, wrongFrom: wrongFrom?.message });
}


// ---------- round 3: replacement checked under the lock; durability before disclosure; witness health; aux retransmission; deliberate signer-retirement race ----------
const injectOuter = async (J, one, eoa, nonce, extra = {}) => { // a REAL signed handleOps of this operation (its recovered signer is what ownership is established from), recorded as a prior attempt without being sent
  const fees = { maxFeePerGas: 100n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, ...extra };
  const raw = await eoa.signTransaction({ type: 'eip1559', chainId: CHAIN, to: ENTRYPOINT_V09, data: W.encodeHandleOps([W.packOp(one.s, one.s.signature)], eoa.address), gas: 1_000_000n, nonce, ...fees, value: 0n });
  return J.append('submit.attempt', { userOpHash: one.p.userOpHash, channel: 'direct', txHash: keccak256(raw), outerNonce: nonce, gas: 1_000_000n, ...fees, raw, from: eoa.address, to: ENTRYPOINT_V09, chainId: CHAIN });
};
// K11: replacement parameters are validated under the lock against the journal
{
  const { A, B } = await contexts('k11'); const one = await signedFor('k11', A); const eoa = await fundedEoa(); const nonce = await client.getTransactionCount({ address: eoa.address, blockTag: 'pending' });
  await injectOuter(A, one, eoa, nonce); await injectOuter(A, one, eoa, nonce, { maxFeePerGas: 200n * 10n ** 9n, maxPriorityFeePerGas: 2n * 10n ** 9n }); // an original and a later replacement, both recorded
  const wrongNonce = await direct(A, eoa, one.s, { replaceOuter: { nonce: nonce + 5 } });
  const other = privateKeyToAccount(generatePrivateKey());
  const wrongSender = await direct(A, other, one.s, { replaceOuter: { nonce } }).catch((e) => ({ err: e.message }));
  check('K11a', 'a replacement for a nonce that is not a recorded outer transaction of this operation is refused (nothing sent)', !wrongNonce.sent && /does not belong to a recorded outer transaction/.test(wrongNonce.skipped), wrongNonce);
  check('K11b', 'a replacement by an EOA other than the recorded sender is refused (nothing sent)', !wrongSender.sent && /not by this submission EOA|sent by/.test(wrongSender.skipped ?? wrongSender.err ?? ''), wrongSender);
  const rep = await direct(A, eoa, one.s, { replaceOuter: { nonce, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } }); await A.sync();
  const last = outersOf(A, one.p).at(-1).outer;
  check('K11c', 'STALE caller fee parameters are ignored: the bump is computed from the HIGHEST fee recorded at that nonce (the later replacement, 200 gwei → ≥ 225 gwei), not from the caller\'s numbers or from the original', rep.sent && last.maxFeePerGas >= 225n * 10n ** 9n && last.maxPriorityFeePerGas >= 2250000000n, { rep, fee: last?.maxFeePerGas });
  // an unrelated recorded transaction holds the same nonce
  const { A: A2 } = await contexts('k11d'); const two = await signedFor('k11d', A2); const eoa2 = await fundedEoa(); const n2 = await client.getTransactionCount({ address: eoa2.address, blockTag: 'pending' });
  await injectOuter(A2, two, eoa2, n2); await A2.append('eoa.tx.attempt', { txHash: `0x${'cd'.repeat(32)}`, from: eoa2.address, nonce: n2, chainId: CHAIN, purpose: 'deposit', to: L.ENTRY_POINT, raw: '0x02' });
  const foreign = await direct(A2, eoa2, two.s, { replaceOuter: { nonce: n2 } });
  check('K11d', 'a nonce that another recorded transaction of the same EOA also holds is NOT replaced', !foreign.sent && /also held by another recorded transaction/.test(foreign.skipped), foreign);
  // concurrent replacement: one proceeds, the other is refused by the lock (or finds the nonce consumed): never two replacements
  const { A: A3, B: B3 } = await contexts('k11e'); const three = await signedFor('k11e', A3); const eoa3 = await fundedEoa(); const n3 = await client.getTransactionCount({ address: eoa3.address, blockTag: 'pending' });
  await injectOuter(A3, three, eoa3, n3); await B3.sync(); const lk = W.memoryLocks();
  const rs = await Promise.allSettled([direct(A3, eoa3, three.s, { replaceOuter: { nonce: n3 }, locks: lk }), direct(B3, eoa3, three.s, { replaceOuter: { nonce: n3 }, locks: lk })]);
  await A3.sync(); const reps = outersOf(A3, three.p).filter((x) => x.outer.raw);
  check('K11e', 'two contexts replacing the same outer transaction at once: exactly one replacement is created (the other is LockBusy or sees the nonce consumed)', rs.filter((x) => x.status === 'fulfilled' && x.value.sent).length === 1 && reps.length === 2 /* the injected original (it carries real signed bytes now) + exactly one replacement */ && rs.every((x) => x.status === 'rejected' ? x.reason instanceof W.LockBusy : true), { rs: rs.map((x) => x.status === 'fulfilled' ? x.value : x.reason?.message), reps: reps.length });
}
// K11f: ownership of a recorded outer transaction is ESTABLISHED from its stored bytes, never inferred from missing or claimed metadata
{
  const { A } = await contexts('k11f'); const one = await signedFor('k11f', A); const eoa = await fundedEoa(); const base = await client.getTransactionCount({ address: eoa.address, blockTag: 'pending' });
  const legacy = (n, extra) => A.append('submit.attempt', { userOpHash: one.p.userOpHash, channel: 'direct', txHash: `0x${n.toString(16).padStart(64, 'a')}`, outerNonce: n, gas: 1n, maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 10n ** 9n, ...extra });
  await legacy(base); // an older record: neither `from` nor `raw`
  await legacy(base + 1, { from: eoa.address }); // claims a sender, has no bytes
  const stranger = privateKeyToAccount(generatePrivateKey());
  const strangerRaw = await stranger.signTransaction({ type: 'eip1559', chainId: CHAIN, to: ENTRYPOINT_V09, data: W.encodeHandleOps([W.packOp(one.s, one.s.signature)], stranger.address), gas: 1_000_000n, nonce: base + 2, maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 10n ** 9n, value: 0n });
  await A.append('submit.attempt', { userOpHash: one.p.userOpHash, channel: 'direct', txHash: keccak256(strangerRaw), outerNonce: base + 2, gas: 1_000_000n, maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 10n ** 9n, raw: strangerRaw, from: eoa.address, to: ENTRYPOINT_V09, chainId: CHAIN }); // claims to be this EOA's; the bytes say otherwise
  const r0 = await direct(A, eoa, one.s, { replaceOuter: { nonce: base } });
  const r1 = await direct(A, eoa, one.s, { replaceOuter: { nonce: base + 1 } });
  const r2 = await direct(A, eoa, one.s, { replaceOuter: { nonce: base + 2 } });
  const sentAny = [r0, r1, r2].some((r) => r.sent);
  check('K11f', 'a legacy record (no `from`, no bytes), a record with a claimed sender but no bytes, and a record whose claimed sender differs from the signer of its bytes are all REFUSED for replacement: ownership is not inferred from metadata', !sentAny && /no stored bytes/.test(r0.skipped) && /no stored bytes/.test(r1.skipped) && /could not be shown/.test(r2.skipped), { r0: r0.skipped, r1: r1.skipped, r2: r2.skipped });
}
// K12: durability of the write itself is required before disclosure
const weakStore = (inner, weakAfter) => { let mode = 'strict'; const per = new WeakMap(); return { get durability() { return mode; }, readAll: () => inner.readAll(), refresh: () => inner.refresh(), close: () => inner.close(), appendEntries: (...a) => inner.appendEntries(...a), append: async (t, d, o) => { const r = await inner.append(t, d, o); mode = weakAfter.has(t) ? 'default' : 'strict'; per.set(r, mode); return r; }, durabilityOf: (e) => per.get(e), restore: () => { weakAfter.clear(); mode = 'strict'; } }; };
{
  const f = new IDBFactory(); const inner = await W.IdbStore.open(f, 'k12a'); const weak = new Set(['op.signed']); const st = weakStore(inner, weak); const J = new W.ExposureJournal(st, { require: 'strict' });
  const a = await newAccount('k12a'); const p = await prep(J, a, await ref(Role.rotating, 1)); const dev = countingSigner();
  const err = await W.signPrepared(client, J, dev, p).catch((e) => e);
  check('K12a', 'the signature was committed by a write that did NOT meet the strict durability contract: it is not released (SignaturePersistError carrying JournalNotDurable), the device was asked once and is not asked again', err instanceof W.SignaturePersistError && err.cause instanceof W.JournalNotDurable && dev.calls() === 1, { err: err?.message });
  const f2 = new IDBFactory(); const inner2 = await W.IdbStore.open(f2, 'k12b'); const weak2 = new Set(); const st2 = weakStore(inner2, weak2); const J2 = new W.ExposureJournal(st2, { require: 'strict' });
  const b = await newAccount('k12b'); const p2 = await prep(J2, b, await ref(Role.rotating, 1)); const s2 = await W.signPrepared(client, J2, signer, p2); const eoa = await fundedEoa();
  weak2.add('submit.attempt'); let sent = 0; const c = { ...client, sendRawTransaction: async (x) => { sent++; return client.sendRawTransaction(x); } };
  const e2 = await W.sendDirect({ client: c, journal: J2, eoa, signed: s2, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, implementations: POL, finality: { kind: 'depth', depth: 1n }, fees: { maxPriorityFeePerGas: 1_000_000_000n } }).catch((e) => e);
  const stored = [...J2.ledger().ops.get(p2.userOpHash).attempts].find((x) => x.outer)?.outer;
  st2.restore(); await J2.append('note.k12', {});
  const rr = await W.retransmitDirect({ client, journal: J2, signed: s2, chainId: CHAIN, implementations: POL, finality: { kind: 'depth', depth: 1n } });
  check('K12b', 'the outer transaction was committed under weaker durability: NOTHING is sent (JournalNotDurable); the stored bytes exist; once durability is restored the IDENTICAL transaction is retransmitted (no second transaction, no second signature)', e2 instanceof W.JournalNotDurable && sent === 0 && !!stored?.raw && rr.sent && rr.txHash === stored.txHash, { e2: e2?.message, sent, rr });
}
// K13: the head witness: degraded is reported, repaired, and blocks further signing meanwhile
{
  const f = new IDBFactory(); let v; let failAdvance = false; const witness = { load: async () => v, advance: async (h) => { if (failAdvance) throw new Error('witness storage unavailable'); if (!v || h.length > v.length) v = h; } };
  const store = await W.IdbStore.open(f, 'k13', { witness }); const J = new W.ExposureJournal(store, { requireWitness: true });
  const a = await newAccount('k13'); failAdvance = true; const p = await prep(J, a, await ref(Role.rotating, 1)); const dev = countingSigner();
  const err = await W.signPrepared(client, J, dev, p).catch((e) => e);
  check('K13a', 'the witness cannot follow the journal: the committed entries stand, rollback protection is reported DEGRADED, and signing is refused (device not asked, no intent)', store.witnessHealth().state === 'degraded' && err instanceof W.WitnessDegraded && dev.calls() === 0 && !J.ledger().keys.size, { err: err?.message });
  failAdvance = false; const s = await W.signPrepared(client, J, dev, p);
  check('K13b', 'once the witness works again it is repaired (verified against the journal first) and signing proceeds', s.signature.length === 132 && store.witnessHealth().state === 'ok' && v.length === J.length(), { len: [v?.length, J.length()] });
}
// K14: interrupted deployment/deposit transaction: the stored bytes are retransmitted (validated, no unlock) and complete
{
  const { A, B } = await contexts('k14'); const eoa = await fundedEoa(); const target = (await newAccount('k14')).address;
  const data = encodeFunctionData({ abi: L.epAbi, functionName: 'depositTo', args: [target] });
  dieAfter(A, 'eoa.tx.attempt'); const c = withSend(async () => { throw new TypeError('process died before the request'); });
  await W.sendEoaTx({ client: c, journal: A, eoa, chainId: CHAIN, purpose: 'deposit', to: L.ENTRY_POINT, data, value: 7n }).catch(() => undefined);
  await B.sync(); const t = [...B.ledger().eoaTxs.values()].find((x) => x.nonce >= 0 && x.purpose === 'deposit' && x.from === eoa.address);
  const blocked = await W.sendEoaTx({ client, journal: B, eoa, chainId: CHAIN, purpose: 'deposit', to: L.ENTRY_POINT, data, value: 7n }).catch((e) => e);
  const wrongPurpose = await W.retransmitEoaTx({ client, journal: B, txHash: t.txHash, chainId: CHAIN, expect: { purpose: 'deploy', to: L.ENTRY_POINT } }).catch((e) => e);
  const wrongData = await W.retransmitEoaTx({ client, journal: B, txHash: t.txHash, chainId: CHAIN, expect: { purpose: 'deposit', to: L.ENTRY_POINT, data: '0x1234', value: 7n } }).catch((e) => e);
  const wrongValue = await W.retransmitEoaTx({ client, journal: B, txHash: t.txHash, chainId: CHAIN, expect: { purpose: 'deposit', to: L.ENTRY_POINT, data, value: 8n } }).catch((e) => e);
  const before = await L.pub.readContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'balanceOf', args: [target] });
  const out = await W.retransmitEoaTx({ client, journal: B, txHash: t.txHash, chainId: CHAIN, locks: W.memoryLocks(), expect: { purpose: 'deposit', to: L.ENTRY_POINT, data, value: 7n, from: eoa.address } });
  await client.waitForTransactionReceipt({ hash: t.txHash }); await B.sync(); const after = await L.pub.readContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'balanceOf', args: [target] });
  const next = await W.sendEoaTx({ client, journal: B, eoa, chainId: CHAIN, purpose: 'deposit', to: L.ENTRY_POINT, data, value: 1n });
  check('K14', 'a deposit whose context died after persisting and before sending: the allocator blocks (nothing is forgotten) and says how to recover; mismatching purpose/calldata/value are refused; the stored bytes retransmit with NO unlock and complete; then the EOA is usable again at the next nonce', blocked instanceof W.EoaNonceBlocked && wrongPurpose instanceof Error && wrongData instanceof Error && wrongValue instanceof Error && out.kind === 'known' && after - before === 7n && next.nonce === t.nonce + 1 && B.ledger().eoaTxs.get(t.txHash).attempts === 2, { blocked: blocked?.message, out, delta: after - before });
}
// K15: DELIBERATE race: an operation prepared for a signer that an earlier operation then retires is refused BEFORE the device is asked
{
  const { A } = await contexts('k15'); const a = await newAccount('k15'); const p1 = await prep(A, a, await ref(Role.rotating, 1));
  const p2 = await prep(A, a, await ref(Role.rotating, 2), { calls: [{ target: SINK, value: 2n, data: '0x' }] }).catch((e) => e);
  if (p2 instanceof Error) { check('K15', 'setup: a second operation could not be prepared (' + p2.message.split('\n')[0] + ')', false); } else {
    const s2 = await W.signPrepared(client, A, signer, p2); const eoa = await fundedEoa(); await direct(A, eoa, s2);
    for (let i = 0; i < 20; i++) { const st = await W.readKeyState(client, a.address, a.rot.address); if (st === 2) break; await new Promise((r) => setTimeout(r, 1000)); }
    const dev = countingSigner(); const err = await W.signPrepared(client, A, dev, p1).catch((e) => e);
    check('K15', 'DELIBERATE race: operation P1 was prepared for signer S; another operation P2 signed by S is included and retires S; signing P1 is refused by the preflight (signer no longer active / nonce changed) and the device is never asked', err instanceof W.PreflightError && /no longer active|nonce is/.test(err.message) && dev.calls() === 0, { err: err?.message, calls: dev.calls() });
  }
}

const failed = results.filter((x) => x.verdict === 'FAIL').length;
mkdirSync(new URL('./reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/concurrency-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ when: new Date().toISOString(), impl, factory, results }, null, 2));
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
