// Wiring tests for the REAL adapters using fake SDK objects. These check that
// we call the SDKs with the arguments we intend (no on-screen display, no
// settings changes, no public keys retained). They are NOT hardware tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLedgerAdapter } from '../src/adapters/ledger.mjs';
import { parsePath } from '../src/paths.mjs';

test('ledger adapter: display=false, path string, publicKey discarded, hashed args without 0x', async () => {
  const calls = [];
  class FakeEth {
    constructor(_t, _s, cfg) { calls.push(['cfg', cfg]); }
    async getAddress(p, display, chaincode) { calls.push(['getAddress', p, display, chaincode]); return { address: '0xabc', publicKey: '04' + 'ff'.repeat(64) }; }
    async signEIP712HashedMessage(p, d, m) { calls.push(['hashed', p, d, m]); return { r: 'aa', s: 'bb', v: 27 }; }
    async getAppConfiguration() { return { arbitraryDataEnabled: 1, version: '1.2.3' }; }
  }
  const a = makeLedgerAdapter({ Eth: FakeEth, transportName: 't', environment: 'e', openTransport: async () => ({ deviceModel: { id: 'nanoX' }, send: async () => Buffer.from([1, 8, ...Buffer.from('Ethereum'), 6, ...Buffer.from('1.24.0'), 1, 0, 0x90, 0]), close: async () => {} }) });
  await a.open();
  const info = await a.info();
  assert.equal(info.appName, 'Ethereum'); assert.equal(info.appVersion, '1.24.0'); assert.equal(info.blindSigningEnabled, true);
  const r = await a.getAddress(parsePath("m/44'/60'/9999'/1'/0'/0'"));
  assert.deepEqual(Object.keys(r).sort(), ['address', 'prompts']);
  assert.deepEqual(calls.find((c) => c[0] === 'getAddress'), ['getAddress', "44'/60'/9999'/1'/0'/0'", false, false]);
  assert.equal(calls[0][1].calServiceURL, null, 'must not contact Ledger CAL');
  await a.signTypedHashed(parsePath("m/44'/60'/8888'/1'/0'/0'"), {}, '0x' + '11'.repeat(32), '0x' + '22'.repeat(32));
  assert.equal(calls.find((c) => c[0] === 'hashed')[2], '11'.repeat(32));
});
