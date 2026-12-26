import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, getAddress } from 'viem';
import { createFakeTrezor } from '@bunker/signer-trezor/testing';
import { TrezorError } from '@bunker/signer-trezor';
import { bunkerPath, bunkerPathString, enumerateRange, formatPath, parseBunkerPath, parsePathString, rangeSize } from '../src/authority.ts';
import type { DerivationRange } from '../src/authority.ts';
import { fromKeystore, fromPrivateKeyText, MnemonicAccess, SingleKeyAccess } from '../src/local.ts';
import { LedgerAccess, TrezorAccess } from '../src/hardware.ts';
import { connect, currentAccounts, discoverProviders, Eip1193Access, verifyActiveAuthority, watch } from '../src/eip1193.ts';
import type { Eip1193Provider } from '../src/eip1193.ts';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { SELECTORS } from '../src/abi.ts';
import { addr, coreVector, FakeChain, fixture } from './helpers.ts';

const MNEMONIC = 'test test test test test test test test test test test junk';
const D = coreVector('derivation.json');
const range = (o: Partial<DerivationRange> = {}): DerivationRange => ({ family: { from: 0, to: 0 }, chainId: { from: 1, to: 1 }, index: { from: 0, to: 0 }, role: [0, 1], key: { from: 0, to: 1 }, ...o });

test('path builder: fully hardened 8 components, validation, formatting and parsing', () => {
  assert.equal(bunkerPathString({ family: 0, chainId: 1, index: 0, role: 1, key: 1 }), "m/44'/60'/0'/9999'/1'/0'/1'/1'");
  assert.deepEqual(bunkerPath({ family: 3, chainId: 5, index: 2, role: 0, key: 7 }), [44, 60, 3, 9999, 5, 2, 0, 7].map((n) => 0x80000000 + n));
  for (const bad of [{ family: -1 }, { chainId: 0 }, { chainId: 2 ** 31 }, { index: 1.5 }, { key: 2 ** 31 }, { role: 2 as never }]) assert.throws(() => bunkerPath({ family: 0, chainId: 1, index: 0, role: 1, key: 0, ...bad }));
  assert.deepEqual(parseBunkerPath("m/44'/60'/1'/9999'/2'/3'/0'/4'"), { family: 1, chainId: 2, index: 3, role: 0, key: 4 }); assert.equal(parseBunkerPath("m/44'/60'/0/0/0"), null);
  assert.deepEqual(parsePathString("m/44'/60'/0'/0/5"), [0x8000002c, 0x8000003c, 0x80000000, 0, 5]); assert.deepEqual(parsePathString("m/44h/60h"), [0x8000002c, 0x8000003c]); assert.equal(formatPath(parsePathString("m/44'/60'/0'/0/5")), "m/44'/60'/0'/0/5");
  for (const bad of ['', 'm', '44/60', "m/44'/x", "m/99999999999", "m/1/2/3/4/5/6/7/8/9/10/11", "m//1", `m/${'1/'.repeat(100)}1`]) assert.throws(() => parsePathString(bad), /path|component/);
});
test('range enumeration is ordered, bounded and refuses oversize ranges', () => {
  const ids = [...enumerateRange(range({ index: { from: 0, to: 1 }, key: { from: 0, to: 1 } }))];
  assert.equal(ids.length, 8); assert.deepEqual(ids[0], { family: 0, chainId: 1, index: 0, role: 0, key: 0 }); assert.deepEqual(ids[7], { family: 0, chainId: 1, index: 1, role: 1, key: 1 });
  assert.equal(rangeSize(range()), 4);
  assert.throws(() => [...enumerateRange(range({ key: { from: 0, to: 300 } }))], /more than the limit/); assert.equal([...enumerateRange(range({ key: { from: 0, to: 300 } }), 1000)].length, 602);
  assert.throws(() => [...enumerateRange(range(), 5000)], /cannot exceed/); assert.throws(() => rangeSize(range({ key: { from: 5, to: 1 } })), /invalid/); assert.throws(() => [...enumerateRange(range({ chainId: { from: 0, to: 0 } }))], /chainId/);
});
test('mnemonic: Bunker-path addresses equal the independent vectors (cast/coins-bip32); passphrase, validation, disposal', async () => {
  const m = new MnemonicAccess(MNEMONIC);
  for (const v of D.vectors) assert.equal(m.addressAt({ family: v.family, chainId: v.chainId, index: v.index, role: v.role, key: v.key }), v.address, v.path);
  const listed: string[] = []; for await (const d of m.listAddresses({ family: { from: 0, to: 0 }, chainId: { from: 1, to: 1 }, index: { from: 0, to: 0 }, role: [0, 1], key: { from: 0, to: 1 } })) { listed.push(d.path); assert.equal(d.address, m.addressAt(d.id)); }
  assert.equal(listed.length, 4); assert.equal(listed[0], "m/44'/60'/0'/9999'/1'/0'/0'/0'");
  assert.equal(await m.holds(D.vectors[0].address), true); assert.equal(await m.holds(addr(1)), false);
  assert.equal(m.addressAtPath("m/44'/60'/0'/0/0"), '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');   // the well-known first dev account of this mnemonic: arbitrary user path
  const pass = new MnemonicAccess(MNEMONIC, { passphrase: 'extra' }); assert.notEqual(pass.addressAt({ family: 0, chainId: 1, index: 0, role: 0, key: 0 }), D.vectors[0].address);
  assert.throws(() => new MnemonicAccess('test test test'), /BIP-39/); assert.throws(() => new MnemonicAccess(MNEMONIC.replace('junk', 'test')), /BIP-39/);
  assert.equal(new MnemonicAccess(`  ${MNEMONIC.toUpperCase().toLowerCase()}  `).addressAt({ family: 0, chainId: 1, index: 0, role: 0, key: 0 }), D.vectors[0].address);
  m.dispose(); assert.throws(() => m.addressAt({ family: 0, chainId: 1, index: 0, role: 0, key: 0 }), /disposed/); assert.equal(await m.holds(D.vectors[0].address), false);
  assert.ok(!('privateKey' in m) && !('seed' in m) && !('mnemonic' in m) && !('sign' in m));
});
test('private key, keystore: addresses and holds only; dispose wipes', async () => {
  const k = fromPrivateKeyText(`0x${'7a'.repeat(32)}`); assert.equal(k.kind, 'private-key'); assert.equal(await k.holds(k.address), true); assert.equal(await k.holds(addr(2)), false); assert.equal(k.describe().includes('7a7a'), false);
  k.dispose(); assert.equal(k.disposed, true); assert.equal(await k.holds(k.address), false);
  const ks = await fromKeystore(fixture('keystore-pbkdf2.json'), 'test-password-3'); assert.equal(ks.kind, 'keystore'); assert.equal(ks.address, k.address === ks.address ? '' : ks.address);
  assert.ok(!('sign' in ks)); assert.throws(() => fromPrivateKeyText('nope'));
  const raw = new Uint8Array(32).fill(0x7c); const s = new SingleKeyAccess('private-key', raw); s.dispose(); assert.ok(raw.every((b) => b === 0));
});
test('Ledger: getAddress(path without m/, display=false, chainCode=false) over an injected app; no signing method is reachable', async () => {
  const calls: unknown[][] = []; const eth = { getAddress: async (...a: unknown[]) => { calls.push(a); return { address: '0x0000000000000000000000000000000000000a11' }; } };
  const l = new LedgerAccess(eth);
  assert.equal(await l.addressAt({ family: 0, chainId: 1, index: 0, role: 1, key: 3 }), getAddress('0x0000000000000000000000000000000000000a11'));
  assert.deepEqual(calls[0], ["44'/60'/0'/9999'/1'/0'/1'/3'", false, false]);
  await l.addressAtPath("m/44'/60'/0'/0/0"); assert.deepEqual(calls[1], ["44'/60'/0'/0/0", false, false]);
  assert.equal(await l.holds('0x0000000000000000000000000000000000000a11'), true); assert.equal(await l.holds(addr(9)), false);
  const got: string[] = []; for await (const d of l.listAddresses(range())) got.push(d.path); assert.equal(got.length, 4); assert.equal(calls.length, 6);
  assert.ok(calls.every((c) => c[1] === false && c[2] === false)); assert.ok(!('sign' in l) && !('signPersonalMessage' in l));
  const ac = new AbortController(); ac.abort(); const none: string[] = []; for await (const d of l.listAddresses(range(), { signal: ac.signal })) none.push(d.path); assert.equal(none.length, 0);
});

async function trezor(opts: { initialSafety?: 'Strict' | 'PromptAlways' | 'PromptTemporarily' } = {}, access: { safetyUi?: any } = {}) {
  const fake = createFakeTrezor(opts); const prompts: string[] = [];
  const t = await TrezorAccess.open(fake.usbInterface as never, { ...(access.safetyUi ? { safetyUi: access.safetyUi } : {}), ui: { onButtonRequest: (c) => prompts.push(c) } });
  return { fake, t, prompts };
}
test('Trezor Strict refuses the Bunker path when no relaxation consent callback is supplied (address only, nothing sent for signing)', async () => {
  const { fake, t } = await trezor();
  await assert.rejects(() => t.addressAt({ family: 0, chainId: 1, index: 0, role: 0, key: 0 }), (e: TrezorError) => e.kind === 'forbidden_key_path');
  assert.match(await t.addressAtPath("m/44'/60'/0'/0/0"), /^0x[0-9a-fA-F]{40}$/);   // a standard path works on a Strict device
  assert.ok(fake.log.received.every((m) => ['Initialize', 'GetFeatures', 'EthereumGetAddress'].includes(m)), fake.log.received.join()); await t.close();
});
test('Trezor Bunker-path derivation: consent -> temporary Prompt once for the whole range -> addresses equal the mnemonic derivation -> Strict restored and read back', async () => {
  const consents: unknown[] = []; const events: string[] = [];
  const { fake, t } = await trezor({}, { safetyUi: { requestConsent: async (i: unknown) => { consents.push(i); return true; }, notify: (e: { kind: string }) => events.push(e.kind) } });
  const m = new MnemonicAccess(MNEMONIC); const got: string[] = [];
  for await (const d of t.listAddresses(range({ key: { from: 0, to: 2 } }))) { assert.equal(d.address, m.addressAt(d.id)); got.push(d.address); }
  assert.equal(got.length, 6); assert.equal(consents.length, 1);
  assert.deepEqual(events, ['requesting_temporary_prompt', 'temporary_prompt_active', 'restoring_strict', 'restored']);
  assert.equal(t.lastSafety!.changed, true); assert.equal(t.lastSafety!.restored, true); assert.equal(t.lastSafety!.finalLevel, 'Strict'); assert.equal(fake.device.effective(), 'Strict');
  assert.equal(fake.log.applySettings.length, 2);
  assert.ok(fake.log.received.every((x) => ['Initialize', 'GetFeatures', 'ApplySettings', 'EthereumGetAddress'].includes(x)) && !fake.log.received.some((x) => /Sign/.test(x)), fake.log.received.join());
  assert.equal(await t.holds(got[0] as never), true); assert.equal(await t.holds(addr(3)), false); await t.close();
});
test('Trezor: restoration also happens when the consumer stops early; declined consent changes nothing; already-relaxed devices are left alone', async () => {
  const ui = (ok: boolean) => ({ requestConsent: async () => ok });
  const a = await trezor({}, { safetyUi: ui(true) });
  for await (const _d of a.t.listAddresses(range())) break;                       // early stop
  assert.equal(a.t.lastSafety!.restored, true); assert.equal(a.fake.device.effective(), 'Strict'); await a.t.close();
  const b = await trezor({}, { safetyUi: ui(false) });
  await assert.rejects(async () => { for await (const _d of b.t.listAddresses(range())) { /* none */ } }, (e: TrezorError) => e.kind === 'safety_declined');
  assert.equal(b.fake.device.effective(), 'Strict'); assert.deepEqual(b.fake.log.applySettings, []); await b.t.close();
  const c = await trezor({ initialSafety: 'PromptAlways' }, { safetyUi: ui(true) });
  const n: string[] = []; for await (const d of c.t.listAddresses(range())) n.push(d.address); assert.equal(n.length, 4); assert.equal(c.t.lastSafety!.changed, false); assert.deepEqual(c.fake.log.applySettings, []); await c.t.close();
  const d = await trezor({}, { safetyUi: ui(true) });
  d.fake.device.opts.rejectApplySettings = ['PromptTemporarily'];
  await assert.rejects(async () => { for await (const _x of d.t.listAddresses(range())) { /* none */ } }, (e: TrezorError) => e.kind === 'safety_change_rejected'); assert.equal(d.fake.device.effective(), 'Strict'); await d.t.close();
});

function provider(initial: string[], log: { method: string }[] = []): Eip1193Provider & { emit(e: string, ...a: unknown[]): void; accounts: unknown } {
  const l = new Map<string, ((...a: unknown[]) => void)[]>(); const p = { accounts: initial as unknown,
    request: async (a: { method: string }) => { log.push(a); if (a.method === 'eth_requestAccounts' || a.method === 'eth_accounts') return p.accounts; throw new Error(`unexpected ${a.method}`); },
    on: (e: string, f: (...a: unknown[]) => void) => { l.set(e, [...(l.get(e) ?? []), f]); }, removeListener: (e: string, f: (...a: unknown[]) => void) => { l.set(e, (l.get(e) ?? []).filter((x) => x !== f)); },
    emit: (e: string, ...a: unknown[]) => (l.get(e) ?? []).forEach((f) => f(...a)) };
  return p;
}
test('EIP-1193: connect only calls eth_requestAccounts; nothing else is ever requested; malformed lists are refused', async () => {
  const log: { method: string }[] = []; const p = provider([addr(0xa1), addr(0xa2)], log);
  const r = await connect(p); assert.equal(r.selected, '0x00000000000000000000000000000000000000A1'); assert.equal(r.accounts.length, 2);
  assert.deepEqual(log.map((x) => x.method), ['eth_requestAccounts']);
  const acc = new Eip1193Access(p); assert.equal(await acc.holds(addr(0xa2)), true); assert.equal(await acc.holds(addr(0xa3)), false); assert.deepEqual(log.map((x) => x.method), ['eth_requestAccounts', 'eth_accounts', 'eth_accounts']);
  assert.equal(acc.kind, 'eip1193'); assert.ok(!('sign' in acc) && !('listAddresses' in acc));
  for (const bad of [[], 'x', [5], ['0x12'], Array(65).fill(addr(1)), null]) { p.accounts = bad; await assert.rejects(() => connect(p), /invalid account list|no account/); }
  assert.equal((await currentAccounts(provider([addr(7)]))).length, 1);
});
test('EIP-1193: watch accountsChanged / disconnect and unsubscribe', () => {
  const p = provider([]); const seen: unknown[] = [];
  const off = watch(p, { onAccountsChanged: (a) => seen.push(a), onDisconnect: () => seen.push('disc') });
  p.emit('accountsChanged', [addr(5)]); p.emit('accountsChanged', 'garbage'); p.emit('disconnect', { code: 4900 });
  assert.deepEqual(seen, [['0x0000000000000000000000000000000000000005'], [], 'disc']); off(); p.emit('disconnect'); assert.equal(seen.length, 3);
});
test('EIP-6963 discovery collects announcements for the window and ignores malformed ones', async () => {
  const handlers: ((e: { detail?: unknown }) => void)[] = []; const sent: string[] = [];
  const target = { addEventListener: (_t: string, l: never) => handlers.push(l), removeEventListener: (_t: string, l: unknown) => handlers.splice(handlers.indexOf(l as never), 1), dispatchEvent: (e: { type: string }) => { sent.push(e.type); const pr = provider([]);
    handlers.forEach((h) => { h({ detail: { info: { uuid: 'u1', name: 'Wallet', icon: 'data:image/svg+xml;base64,AA==', rdns: 'io.example' }, provider: pr } }); h({ detail: { info: { uuid: 5 }, provider: pr } }); h({ detail: { info: { uuid: 'u2', name: 'X', rdns: 'y' }, provider: {} } }); h({}); }); } };
  const found = await discoverProviders(target, (type) => ({ type }), 5);
  assert.deepEqual(sent, ['eip6963:requestProvider']); assert.equal(found.length, 1); assert.equal(found[0]!.info.name, 'Wallet'); assert.equal(handlers.length, 0);
});
test('verifyActiveAuthority reads keys() at the pinned block through OUR reader (never the provider) and warns about contract accounts; a 7702 delegate is accepted', async () => {
  const c = new FakeChain(); const A = addr(0xacc), K1 = addr(0x1001), K2 = addr(0x1002); c.keys.set(K1, 1); c.keys.set(K2, 2);
  const reader = new ChainReader(new RpcClient({ endpoint: 'http://x.test', fetch: c.fetch, retries: 0 })); const blocks: string[] = [];
  c.override = (m, p) => { if (m === 'eth_call') { assert.ok(p[0].data.startsWith(SELECTORS.keys)); blocks.push(p[1]); } return undefined; };
  const ok = await verifyActiveAuthority(reader, A, K1, 50n); assert.deepEqual([ok.state, ok.active, ok.warnings], [1, true, []]); assert.deepEqual(blocks, ['0x32']);
  assert.equal((await verifyActiveAuthority(reader, A, K2, 50n)).active, false); assert.equal((await verifyActiveAuthority(reader, A, addr(0x1003), 50n)).state, 0);
  c.code.set(K1, '0x6001600055'); const w = await verifyActiveAuthority(reader, A, K1, 50n); assert.equal(w.active, true); assert.match(w.warnings.join(), /contract account.*ERC-1271/);
  c.code.set(K1, `0xef0100${'55'.repeat(20)}`); const d = await verifyActiveAuthority(reader, A, K1, 50n); assert.equal(d.active, true); assert.match(d.warnings.join(), /EIP-7702 delegated/);
  void bytesToHex; void bunkerPathString;
});
