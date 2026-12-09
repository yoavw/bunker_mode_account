// Synthetic messages. No real UserOp, account, or funds are involved.
import { keccak256, toHex, hashTypedData, hashDomain, hashStruct, hashMessage, recoverAddress, bytesToHex, hexToBytes, concat } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { readableMessage } from './historical-readable.mjs'; // historical D2 candidate, diagnostics only

const FAKE_ACCOUNT = '0x000000000000000000000000000000000000dead';
const FAKE_NEXT = '0x0000000000000000000000000000000000b0b0b0';

export const SYNTH = {
  text: 'Bunker Mode hardware diagnostics. Synthetic message, no funds. Do NOT approve if you did not start this test.',
  userOpHash: keccak256(toHex('bunker-hw-diagnostics/synthetic-userOpHash/v1')),
  nextSigner: FAKE_NEXT,
};

// Digest-style message: what a personal_sign-based bunker signature would sign.
export function digestMessage() {
  return { kind: 'personal', label: '32-byte digest as raw bytes', bytes: hexToBytes(SYNTH.userOpHash) };
}
// nextSigner(20) || userOpHash(32): 52 raw bytes
export function rotationBytesMessage() {
  return { kind: 'personal', label: '52 raw bytes: nextSigner||userOpHash', bytes: hexToBytes(concat([SYNTH.nextSigner, SYNTH.userOpHash])) };
}
export function textMessage() {
  return { kind: 'personal', label: 'ASCII text', bytes: new TextEncoder().encode(SYNTH.text) };
}

const DOMAIN = { name: 'BunkerModeAccount', version: '1', chainId: 1, verifyingContract: FAKE_ACCOUNT };
const DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

export function typedRotationSmall() {
  return {
    kind: 'typed', label: 'EIP-712 BunkerRotation{userOpHash,nextSigner}',
    data: {
      types: { EIP712Domain: DOMAIN_TYPE, BunkerRotation: [{ name: 'userOpHash', type: 'bytes32' }, { name: 'nextSigner', type: 'address' }] },
      primaryType: 'BunkerRotation', domain: DOMAIN,
      message: { userOpHash: SYNTH.userOpHash, nextSigner: SYNTH.nextSigner },
    },
  };
}

// UserOp-shaped struct: lets us see whether a device can display (or even accept)
// the real operation fields, and where size limits bite.
export function typedUserOp(callDataBytes) {
  const callData = bytesToHex(new Uint8Array(callDataBytes).map((_, i) => (i * 7 + 3) & 0xff));
  return {
    kind: 'typed', label: `EIP-712 BunkerUserOp, callData=${callDataBytes}B`,
    data: {
      types: {
        EIP712Domain: DOMAIN_TYPE,
        BunkerUserOp: [
          { name: 'sender', type: 'address' }, { name: 'nonce', type: 'uint256' },
          { name: 'initCode', type: 'bytes' }, { name: 'callData', type: 'bytes' },
          { name: 'accountGasLimits', type: 'bytes32' }, { name: 'preVerificationGas', type: 'uint256' },
          { name: 'gasFees', type: 'bytes32' }, { name: 'paymasterAndData', type: 'bytes' },
          { name: 'entryPoint', type: 'address' }, { name: 'nextSigner', type: 'address' },
        ],
      },
      primaryType: 'BunkerUserOp', domain: DOMAIN,
      message: {
        sender: FAKE_ACCOUNT, nonce: '7', initCode: '0x', callData,
        accountGasLimits: keccak256('0x01'), preVerificationGas: '50000', gasFees: keccak256('0x02'),
        paymasterAndData: '0x', entryPoint: '0x433709009b8330fda32311df1c2afa402ed8d009', nextSigner: SYNTH.nextSigner,
      },
    },
  };
}

export function typedHashes(typed) {
  const d = typed.data;
  const digest = hashTypedData(d);
  // domainSeparator / messageHash as the hashed-signing APIs want them
  const domainSeparator = hashDomain({ domain: d.domain, types: { EIP712Domain: d.types.EIP712Domain } });
  const { EIP712Domain: _omit, ...structTypes } = d.types;
  const messageHash = hashStruct({ data: d.message, primaryType: d.primaryType, types: structTypes });
  return { digest, domainSeparator, messageHash };
}

// Expected digest for a signing request (what the device must have signed).
export function expectedDigest(msg) {
  if (msg.kind === 'personal') return hashMessage({ raw: msg.bytes });
  if (msg.kind === 'typed') return hashTypedData(msg.data);
  throw new Error('unknown message kind');
}

// Local verification: recover signer from (digest, r,s,v) and compare. The raw
// signature is never stored in the report: only the boolean.
export async function signerMatches(digest, sig, expectedAddress) {
  const v = typeof sig.v === 'string' ? parseInt(sig.v, 16) : Number(sig.v);
  const rec = await recoverAddress({
    hash: digest,
    signature: { r: ensure0x(sig.r), s: ensure0x(sig.s), v: BigInt(v < 27 ? v + 27 : v) },
  });
  return rec.toLowerCase() === expectedAddress.toLowerCase();
}
const ensure0x = (h) => (h.startsWith('0x') ? h : '0x' + h);

// hashed typed-data digest check for the Ledger/Trezor hash-only APIs
export function hashedTypedDigest(domainSeparator, messageHash) {
  return keccak256(concat(['0x1901', domainSeparator, messageHash]));
}

// ---------------------------------------------------------------------------------------------
// HISTORICAL D2 candidate: the canonical readable message (withdrawn 2026-12-07; the account now authenticates the standard userOpHash). Kept to reproduce Phase 0 findings. One encoding only (LF).
// Synthetic account/signer/hash: nothing here is a real account.
const CANON_INPUT = { account: FAKE_ACCOUNT, chainId: 11155111, nextSigner: FAKE_NEXT, userOpHash: SYNTH.userOpHash };
const CANON_RETIRE = ['0x000000000000000000000000000000000000dead', '0x00000000000000000000000000000000c0ffee00'];
export function canonicalMessage(variant) {
  const spec = {
    lf: { label: 'canonical readable message v1 (normal op)', input: CANON_INPUT },
    recovery: { label: 'canonical readable message v1, recovery with 2 retired signers', input: { ...CANON_INPUT, retire: CANON_RETIRE } },
  }[variant];
  if (!spec) throw new Error(`unknown canonical variant ${variant}`);
  const text = readableMessage(spec.input);
  return { kind: 'personal', label: spec.label, text, bytes: new TextEncoder().encode(text) };
}

// Host-side verification self-test, run BEFORE any device interaction: signs digests locally with a public
// throw-away key and pushes them through the very code path used to verify device signatures. If this
// fails (missing/old dependency), we must not ask anyone to confirm anything on a device.
export async function verificationSelfTest() {
  const pk = keccak256(toHex('bunker-hw-diagnostics/selftest-key/v1'));
  const acct = privateKeyToAccount(pk);
  const split = (sig) => ({ r: sig.slice(0, 66), s: '0x' + sig.slice(66, 130), v: parseInt(sig.slice(130, 132), 16) });
  const checks = [];
  const personal = textMessage();
  checks.push(['personal_sign digest', expectedDigest(personal), split(await acct.signMessage({ message: { raw: personal.bytes } }))]);
  const typed = typedRotationSmall();
  checks.push(['EIP-712 digest', expectedDigest(typed), split(await acct.signTypedData({ domain: typed.data.domain, types: (({ EIP712Domain, ...t }) => t)(typed.data.types), primaryType: typed.data.primaryType, message: typed.data.message }))]);
  const h = typedHashes(typed);
  checks.push(['hashed EIP-712 digest', hashedTypedDigest(h.domainSeparator, h.messageHash), split(await acct.sign({ hash: hashedTypedDigest(h.domainSeparator, h.messageHash) }))]);
  const canon = canonicalMessage('lf');
  checks.push(['canonical readable digest', expectedDigest(canon), split(await acct.signMessage({ message: { raw: canon.bytes } }))]);
  for (const [name, digest, sig] of checks) {
    if (!(await signerMatches(digest, sig, acct.address))) throw new Error(`local signature verification self-test failed for ${name}`);
    if (await signerMatches(keccak256('0x00'), sig, acct.address)) throw new Error(`local verification accepted a wrong digest (${name})`);
  }
  return checks.length;
}
