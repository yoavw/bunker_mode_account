// MOCK transports. These model what we READ in firmware/SDK source about path
// policy, using a well-known public test mnemonic. They exist to test the
// runner/report logic in CI. Results from them are NOT evidence about any
// physical device and the report is stamped accordingly.
import { mnemonicToAccount } from 'viem/accounts';
import { formatPath, H } from '../paths.mjs';
import { bytesToHex } from 'viem';

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';

function schemaMatch(path, schema) {
  if (path.length !== schema.length) return false;
  return schema.every((c, i) => (typeof c === 'number' ? path[i] === c : path[i] >= c[0] && path[i] <= c[1]));
}
const trezorSchemas = [
  [44 + H, 60 + H, 0 + H, 0, [0, 100]],
  [44 + H, 60 + H, [H, H + 100], [0, 1], [0, 1_000_000]],
  [44 + H, 60 + H, [H, H + 100]],
  [44 + H, 60 + H, 0 + H, [0, 100]],
];

export function makeMockAdapter({ family, policy, blindSigning = true, failSigningWith = null, fullTypedSupported = true }) {
  const accountFor = (path) => mnemonicToAccount(TEST_MNEMONIC, { path: formatPath(path) });
  const prompts = [];
  const check = (path) => {
    if (family === 'ledger') {
      if (!(path[0] === 44 + H && path[1] === 60 + H)) throw Object.assign(new Error('mock: outside OS path prefix'), { statusCode: 0x6982 });
      if (path.length > 10) throw Object.assign(new Error('mock: path too long'), { statusCode: 0x6a80 });
      return [];
    }
    const inSchema = trezorSchemas.some((s) => schemaMatch(path, s));
    if (inSchema) return [];
    if (policy === 'strict') throw Object.assign(new Error('Forbidden key path'), { code: 'Failure_DataError' });
    return ['ButtonRequest_UnknownDerivationPath'];
  };
  const rs = async (account, kind, arg) => {
    let sig;
    if (kind === 'personal') sig = await account.signMessage({ message: { raw: arg } });
    else if (kind === 'typed') sig = await account.signTypedData(arg);
    else sig = await account.sign({ hash: arg });
    return { r: sig.slice(0, 66), s: '0x' + sig.slice(66, 130), v: parseInt(sig.slice(130, 132), 16) };
  };
  return {
    isMock: true, family, transportName: `mock-${policy ?? 'default'}`, environment: 'mock', promptSource: family === 'trezor' ? 'protocol' : 'not_exposed',
    conditions: () => (family === 'ledger' ? { blindSigning: blindSigning ? 'on' : 'off' } : { safetyChecks: policy === 'strict' ? 'Strict' : 'PromptTemporarily' }),
    async open() {},
    async probe() {},
    async info() { return { model: `mock-${family}`, firmware: 'mock', appVersion: 'mock', safetyChecks: family !== 'trezor' ? undefined : policy === 'strict' ? 'Strict' : 'PromptTemporarily', blindSigningEnabled: blindSigning }; },
    async getAddress(path) { const p = check(path); return { address: accountFor(path).address, prompts: p }; },
    async signPersonal(path, bytes) { const p = check(path); return { ...(await rs(accountFor(path), 'personal', bytes)), prompts: p }; },
    async signTyped(path, data) {
      const p = check(path);
      if (!fullTypedSupported) throw Object.assign(new Error('mock: INS not supported'), { statusCode: 0x6d00 });
      if (failSigningWith) throw Object.assign(new Error('mock failure'), failSigningWith);
      const { EIP712Domain, ...types } = data.types;
      return { ...(await rs(accountFor(path), 'typed', { domain: data.domain, types, primaryType: data.primaryType, message: data.message })), prompts: p };
    },
    async signTypedHashed(path, _d, ds, mh) {
      if (!blindSigning) throw Object.assign(new Error('mock: blind signing disabled'), { statusCode: 0x6a80 });
      const p = check(path);
      const { keccak256, concat } = await import('viem');
      return { ...(await rs(accountFor(path), 'hash', keccak256(concat(['0x1901', ds, mh])))), prompts: p };
    },
    async close() {},
  };
}
