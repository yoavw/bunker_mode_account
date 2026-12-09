// HISTORICAL, DIAGNOSTICS ONLY. The readable ASCII message that was the first D2 candidate (withdrawn 2026-12-07: the account now authenticates the
// standard ERC-4337 userOpHash, see docs/SIGNATURE_FORMAT.md). It is kept here, outside every production package, only so that the Phase 0 hardware
// diagnostics can reproduce the recorded findings about long readable messages. Nothing in the account, the shared library or the recovery tool uses it.
export function readableMessage({ account, chainId, nextSigner, userOpHash, retire = [] }) {
  const lines = [
    retire.length ? 'Bunker Mode v1: approve UserOperation and RETIRE signers' : 'Bunker Mode v1: approve UserOperation',
    `Account: ${account.toLowerCase()}`,
    `Chain: ${BigInt(chainId).toString(10)}`,
    `Next signer: ${nextSigner.toLowerCase()}`,
    ...retire.map((r) => `Retire: ${r.toLowerCase()}`),
    `UserOp hash: ${userOpHash.toLowerCase()}`,
  ];
  return lines.join('\n');
}
