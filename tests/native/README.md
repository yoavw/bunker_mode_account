# EIP-8141 native-client tests (optional native extension)

Everything under `tests/native/` belongs to the OPTIONAL native extension: removing this directory (with `contracts/src/native`, `contracts/test/native`, `contracts/script/native`, `packages/core/{src,test,scripts}/native` and `docs/native`) leaves a complete ERC-4337-only project (`scripts/check-native-removal.sh` demonstrates it).

Pinned: EIP-8141 revision `f1bcca1b`, client `ethpandaops/reth:bogota-devnet-2` (reth 2.11.0-dev, commit `9886f25`); results and the derivation of the limits are in [`docs/native/NATIVE_FEASIBILITY.md`](../../docs/native/NATIVE_FEASIBILITY.md). All of N1–N12, N3b, S1, D1, M1, U1, R1 and L1 pass on this one client and one revision; the native rotation frame is `rotateNativeV1(address signer, address next)` (no retire list); additional retirement is an ordinary application frame calling `retireKeys` (N5, N12). These tests cover the native **account** contract and library only (no wallet, CLI, extension, verifier or recovery component builds a frame transaction). Software dev keys only. Nothing here is hardware-tested, formally verified or audited.

```bash
cd contracts && forge build && cd ../tests/native      # artifacts in contracts/out (or BUNKER_OUT=<forge --out dir> to use another build)
../../contracts/src/native/yul/build.sh   # compiles the Yul opcode helper (production source, contracts/src/native/yul) with solc 0.8.28 -> FrameHelper.bin
npm run env:up                 # reth --dev, Bogota from genesis, http://127.0.0.1:8545 (stop other chains on 8545 first)
npm run feasibility            # F0..F8: opcodes, APPROVE through proxy/impl/delegatecall/helper, mempool policy, failure semantics, state gas
npm run account                # N1..N12, N3b, S1, D1, M1, U1, R1, L1 on the REAL accounts: native-capable (combined) implementation, minimal implementation, upgrades
npm run measure:gas            # ERC-4337 minimum verificationGasLimit on the EIP-8037 schedule, both implementations, deployed and counterfactual
npm run env:down
bash env/up-prefork.sh && node test/prefork.mjs   # the same contracts on a chain WITHOUT EIP-8141 (fail closed before activation)
```

## Measurements behind the limits (need a MEASUREMENT BUILD)

`measure:verify` and `measure:units` must run against a build whose limits are raised, otherwise the shipped limits refuse the points above them:

```bash
cp -r contracts/src contracts/foundry.toml $TMP/m/ && ln -s $PWD/contracts/lib $TMP/m/lib && mkdir $TMP/m/test && cp contracts/test/native/NativeProbe.sol $TMP/m/test/
# in $TMP/m: set MAX_APP_FRAMES = 12 and MAX_APP_DATA_BYTES = 65536 in src/native/NativeFrames.sol (NativeProbe.sol already has the loopOps micro-benchmark)
(cd $TMP/m && forge build --out $TMP/out_measure)
BUNKER_OUT=$TMP/out_measure npm run measure:units && BUNKER_OUT=$TMP/out_measure npm run measure:verify
node test/fit-verify-limits.mjs   # checks the model against the latest report and prints the limits the formula admits
node test/sighash-experiment.mjs  # is TXPARAM 0x08 independent of the VERIFY frame's data? (needs the probe build)
```

`contracts/src/native/yul/FrameHelper.yul` contains no logic (one opcode per call). `contracts/test/native/NativeProbe.sol` is a probe, not the account.
