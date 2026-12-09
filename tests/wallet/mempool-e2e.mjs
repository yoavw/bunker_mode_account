#!/usr/bin/env node
// Bundler MEMPOOL behaviour of replacement and parallel operations against Rundler (normal, safe mode). Observations are recorded; the invariants are asserted.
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


const obs = []; // what the BUNDLER did (policy), kept apart from what the ACCOUNT allows
const note = (s) => { obs.push(s); console.log(`  observed: ${s}`); };
const fin = { kind: 'depth', depth: 1n };
const bump = (v, pct) => (v * BigInt(100 + pct)) / 100n;
async function pair(label, pct) {
  const a = await newAccount(label); const jr = new W.ExposureJournal(new W.MemoryStore());
  const next = await ref(Role.rotating, 1);
  const input = base(jr, a.address, { signer: a.rot, next, controlled: [a.rot.address, next.address, a.emg.address], calls: [{ target: SINK, value: 1n, data: '0x' }] });
  const p1 = await W.prepare(input);
  const p2 = await W.prepare({ ...input, replaces: { userOpHash: p1.userOpHash, nonce: p1.unsigned.nonce, fees: { maxFeePerGas: bump(p1.unsigned.maxFeePerGas, pct), maxPriorityFeePerGas: bump(p1.unsigned.maxPriorityFeePerGas, pct) } } });
  const s1 = await W.signPrepared(client, jr, signer, p1), s2 = await W.signPrepared(client, jr, signer, p2);
  // the REPLACEMENT variant went through the same write-ahead path: prepared (variantOf the original) -> sign.intent -> op.signed, all before any submission
  const seq = jr.store.readAll().filter((e) => e.data?.userOpHash === p2.userOpHash).map((e) => e.type);
  check(`${label}-wa`, 'replacement path: prepared (variantOf) -> sign.intent -> op.signed, persisted before any submission', seq.join() === 'op.prepared,sign.intent,op.signed' && jr.ledger().ops.get(p2.userOpHash).variantOf === p1.userOpHash, seq);
  return { a, jr, p1, p2, s1, s2 };
}
const settle = async (jr, hashes, ms = 30_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { for (const h of hashes) { const o = await W.reconcile(client, jr, h, fin, POL); if (o.included) return { winner: h, o }; } await new Promise((r) => setTimeout(r, 700)); } return null; };

// M1: replacement of an operation ALREADY ACCEPTED by the bundler (both variants signed first, then submitted back to back so the first is still pending)
{
  let replaced = false; let last;
  for (let attempt = 0; attempt < 4 && !replaced; attempt++) {
    const t = await pair(`m1-${attempt}`, 25); last = t;
    const r1 = await W.sendToBundler({ journal: t.jr, url: L.BUNDLER, signed: t.s1, chainId: CHAIN });
    const r2 = await W.sendToBundler({ journal: t.jr, url: L.BUNDLER, signed: t.s2, chainId: CHAIN });
    note(`attempt ${attempt}: variant 1 ${r1.ok ? 'accepted' : `rejected (${r1.error})`}; replacement (+25% fees) ${r2.ok ? 'ACCEPTED (the original had been accepted just before)' : `refused by the bundler (${r2.kind}: ${r2.error})`}`);
    const w = await settle(t.jr, [t.p1.userOpHash, t.p2.userOpHash]);
    const l = t.jr.ledger(); const included = [...l.ops.values()].filter((o) => o.inclusion);
    check(`M1.${attempt}a`, 'at most one variant is ever included (they share a nonce)', included.length <= 1 && !!w, { included: included.length });
    check(`M1.${attempt}b`, 'the exposed key is retired afterwards and no variant is treated as safely dead before retirement is final', (await W.readKeyState(client, t.a.address, t.a.rot.address)) === 2 && ['retired_observed', 'retired_final'].includes(l.keys.get(t.a.rot.address.toLowerCase()).status));
    check(`M1.${attempt}c`, 'every signed variant stays attached to the key', l.keys.get(t.a.rot.address.toLowerCase()).operations.length === 2);
    if (r1.ok && r2.ok) { replaced = true; note(`the included variant was ${w.winner === t.p2.userOpHash ? 'the REPLACEMENT' : 'the ORIGINAL (the bundler had already bundled it)'}`); }
  }
  check('M1', 'the bundler ACCEPTED a +25% fee replacement for the same sender and nonce after accepting the original (whether it displaced the original in the pool is not established by this test: see the observed line for which variant was included)', replaced, { obs });
  void last;
}

// M2: an under-priced replacement: BUNDLER policy refuses it, but the ACCOUNT would accept it (submitted directly it is a valid operation)
{
  let seenPolicy = false;
  for (let attempt = 0; attempt < 4 && !seenPolicy; attempt++) {
    const t = await pair(`m2-${attempt}`, 1); // +1%: below any bundler's replacement threshold
    const r1 = await W.sendToBundler({ journal: t.jr, url: L.BUNDLER, signed: t.s1, chainId: CHAIN });
    const r2 = await W.sendToBundler({ journal: t.jr, url: L.BUNDLER, signed: t.s2, chainId: CHAIN });
    note(`attempt ${attempt}: variant 1 ${r1.ok ? 'accepted' : 'rejected'}; +1% replacement ${r2.ok ? 'accepted' : `refused (${r2.kind}: ${r2.error})`}`);
    if (r1.ok && !r2.ok && r2.kind === 'rejected' && /underpriced|replacement|fee/i.test(r2.error ?? '')) {
      seenPolicy = true;
      check('M2a', 'the under-priced replacement was refused as an explicit REJECTION by bundler policy (not a transport failure)', r2.kind === 'rejected');
      const rec = t.jr.ledger().ops.get(t.p2.userOpHash);
      check('M2b', 'the refusal is recorded as rejected; the signature is still treated as disclosed (exposed)', rec.attempts[0].kind === 'rejected' && t.jr.ledger().keys.get(t.a.rot.address.toLowerCase()).status === 'exposed_pending');
    }
    await settle(t.jr, [t.p1.userOpHash, t.p2.userOpHash], 15_000);
  }
  check('M2', 'observed a bundler-policy refusal of an under-priced replacement', seenPolicy, { obs });
  // ACCOUNT side: the same under-priced variant is perfectly valid when nothing else holds the nonce (it is sent directly, no bundler)
  const t = await pair('m2-direct', 1);
  const eoa = L.funder;
  const r = await W.sendDirect({ client, journal: t.jr, eoa, signed: t.s2, chainId: CHAIN, schedule: SCHEDULE_PRAGUE, fees: { maxPriorityFeePerGas: 1_000_000_000n }, finality: fin, implementations: POL });
  const o = await settle(t.jr, [t.p2.userOpHash], 20_000);
  check('M2c', 'the account has NO such limitation: the same +1% variant submitted directly is included', r.sent && !!o && o.o.executionSucceeded, { r, o });
}

// M3: simultaneous acceptance of operations of ONE account with distinct signing authorities and distinct nonce lanes
{
  const extra = await ref(Role.rotating, 5);
  const a = await newAccount('m3', [extra.address]); const jr = new W.ExposureJournal(new W.MemoryStore());
  const n1 = await ref(Role.rotating, 1), n2 = await ref(Role.rotating, 6);
  const ctl = [a.rot.address, extra.address, n1.address, n2.address, a.emg.address];
  const p1 = await W.prepare(base(jr, a.address, { signer: a.rot, next: n1, controlled: ctl, lane: 0n, calls: [{ target: SINK, value: 1n, data: '0x' }] }));
  const p2 = await W.prepare(base(jr, a.address, { signer: extra, next: n2, controlled: ctl, lane: 7n, calls: [{ target: SINK, value: 1n, data: '0x' }] }));
  const s1 = await W.signPrepared(client, jr, signer, p1), s2 = await W.signPrepared(client, jr, signer, p2);
  const r1 = await W.sendToBundler({ journal: jr, url: L.BUNDLER, signed: s1, chainId: CHAIN }); const r2 = await W.sendToBundler({ journal: jr, url: L.BUNDLER, signed: s2, chainId: CHAIN });
  note(`two operations of the same sender (lane 0 / lane 7, keys ${a.rot.address.slice(0, 8)}… and ${extra.address.slice(0, 8)}…): ${r1.ok ? 'accepted' : `rejected (${r1.error})`} / ${r2.ok ? 'accepted' : `rejected (${r2.error})`}`);
  const o1 = await settle(jr, [p1.userOpHash], 30_000); const o2 = await settle(jr, [p2.userOpHash], 30_000);
  check('M3', 'both operations (distinct authorities and lanes) were accepted by the bundler and included; both signers retired', r1.ok && r2.ok && !!o1 && !!o2 && (await W.readKeyState(client, a.address, a.rot.address)) === 2 && (await W.readKeyState(client, a.address, extra.address)) === 2, { r1, r2 });
}

const failed = results.filter((r) => r.verdict === 'FAIL').length;
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
mkdirSync(new URL('./reports/', import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/mempool-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ results, bundlerObservations: obs }, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
process.exit(failed ? 1 : 0);
