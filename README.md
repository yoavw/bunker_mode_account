# Bunker Mode: a quantum-aware ERC-4337 account (experimental research code)

> **Experimental. Not audited. Not formally verified. Not production-ready. Do not use with real funds.**
> This repository is a research reference implementation. It has been exercised on a local development chain and on two physical hardware wallets (see [what has been tested](#what-has-been-tested-and-by-what-evidence)), nothing more. It makes **no claim of quantum-proof security**.

## What Bunker Mode is

An ERC-4337 smart account whose ECDSA signing key is **replaced by the operation that spends its authority**. The account never keeps one long-lived key that signs repeatedly:

* Every authenticated operation must call `rotateAndExecute(next, calls)`. During ERC-4337 *validation* the authenticating key is **retired** permanently (state `2`) and exactly one replacement `next` is **authorized**; execution cannot undo this.
* **Precisely:** an operation that is authenticated by an active key **and whose bundle transaction commits** retires that key and authorizes the committed replacement, regardless of whether the application call succeeds. **Signing alone retires nothing:** a dropped, censored or bundle-reverted operation leaves the key active and its public key recoverable wherever the signature was disclosed, and a fee replacement may need another signature.
* A second, independent signing key (by convention the *emergency* key, kept offline) can recover the account and retire compromised keys.
* Signing keys are derived from the user's existing hardware-wallet seed on a dedicated hardened path, so ordinary Ledger/Trezor devices work without new firmware.

The normative specification is [`PROJECT_SPEC.md`](PROJECT_SPEC.md).

### What this does and does not protect against

The assumption (see [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md)): quantum computers may become able to recover an ECDSA private key from an **already public** key *before* they can do so within the inclusion/finalization window of a transaction. Bunker Mode is an **intermediate operating mode** for that period, not a post-quantum scheme.

* **Protected (by design, under stated assumptions):** a key that is *retired and confirmed* can no longer authorize anything, so recovering its private key from the public key it disclosed gives an attacker no authority over the account, and (with hardened derivation) does not help derive the other keys. Before its first signature a key's public key is undisclosed and only its address (a keccak-256 hash) is public: that protection **assumes** a secret seed, fully hardened derivation, preimage resistance of the address hash, and a wallet that never discloses a public key or signature outside the retiring operation. It is not unlimited quantum resistance.
* **Not protected: exposure before confirmed retirement.** From the moment a signature leaves the wallet (to a bundler, a mempool, a builder, or any copy of an export) until the retirement is included and confirmed, the signing key's public key is recoverable by anyone who sees the signature, and the signed operation can in principle be replayed or front-run by a sufficiently fast attacker. A quantum attacker who can break a key *inside* that window is out of scope (adversary A2 in the threat model).
* **Not protected: continued ECDSA use.** Every operation is still authenticated by ECDSA. The scheme narrows the time a public key is useful to an attacker; it does not make ECDSA quantum-resistant, and it does not protect other contracts that trust the account's old keys or approvals, or assets after an upgrade to a different implementation.
* **Exposure tracking is the wallet's job.** The contract cannot know that a signature was disclosed. A wallet must journal signing intents and signatures durably and treat any key that has signed as exposed until its retirement is confirmed (see [`docs/INTEGRATORS.md`](docs/INTEGRATORS.md)). A library that only produces the signature is **not** by itself a safe Bunker wallet.
* **Roles are conventions, not on-chain privileges.** "Normal" (rotating, role `1'`) and "emergency" (role `0'`) keys are *wallet-level conventions* in the derivation path and in how the wallet uses them. On-chain, **every active key has identical authority** (any active key may retire another). The emergency key is only "emergency" because the wallet keeps it offline and uses it rarely.
* **A hardware device signs a hash, not a decoded transaction.** The signed value is a 32-byte ERC-4337 `userOpHash` (`personal_sign`). The device screen shows a hash, not "rotate to key X and send Y". Disabling blind signing does not change that. The replacement address is security-critical and cannot be verified from the device screen: use the **independent verifier** (below), ideally with the replacement address obtained from a second source.

## Implementations

| | |
|---|---|
| **`SimpleBunkerModeAccount`** (primary) | Minimal ERC-4337 account (EntryPoint v0.9.0), inherits eth-infinitism `BaseAccount`. Authenticates the **standard `userOpHash`**; rotation parameters travel in `callData` (`rotateAndExecute(next, calls)`). ERC-1967/UUPS proxy created by a CREATE2 factory. ~8.3 kB runtime. Spec: [`PROJECT_SPEC.md`](PROJECT_SPEC.md), [`docs/SIGNATURE_FORMAT.md`](docs/SIGNATURE_FORMAT.md), [`docs/SIMPLEACCOUNT_DIFF.md`](docs/SIMPLEACCOUNT_DIFF.md). |
| `NativeBunkerModeAccount` (**experimental, optional**) | Adds EIP-8141 frame-transaction support on top of the minimal account. **Tied to one draft revision (`f1bcca1b`) and one client (reth `bogota-devnet-2`).** EIP-8141 is a moving draft; nothing here is a statement about any other revision or client. Delete every `native/` directory to get the ERC-4337-only project: `scripts/check-native-removal.sh` proves it still builds and passes. Developers integrating the minimal account never need the native environment. See [`docs/native/`](docs/native/EIP8141_DESIGN.md). |

## Repository map

| Path | What it is | Integrate with it? |
|---|---|---|
| `contracts/` | Solidity (Foundry): `SimpleBunkerModeAccount`, `BunkerAccountFactory`, optional `src/native/` | **Stable-ish** ABI of the minimal account and factory (research stage) |
| `packages/core` (`@bunker/core`) | Platform-free primitives: key derivation paths, `userOpHash`, signature format, `rotateAndExecute` encoding, gas bounds, key-outcome (lock-out) checks. Optional `@bunker/core/native` | **Yes**: the stable-ish layer for external wallets |
| `packages/wallet` (`@bunker/wallet`) | Shared wallet logic: exposure journal (append-only, hash-chained; Node file and IndexedDB backends), signing lifecycle, preparation, submission (bundler / direct), reconciliation, EOA transactions, vault | Experimental; read [`docs/INTEGRATORS.md`](docs/INTEGRATORS.md) first |
| `packages/signers-hw`, `packages/signer-trezor` | Ledger and Trezor adapters to the wallet's `Signer` interface; Trezor over `@trezor/transport-common` + `@trezor/protobuf` (MIT), **no** Trezor Connect/Suite/Bridge | Experimental |
| `packages/cli` (`bunker`) | Command-line wallet (software, Ledger, Trezor) | Tool, not an API |
| `packages/extension` | **Chromium MV3 extension: an engineering test harness, not a user-facing wallet** (see [limits](#browser-extension-engineering-harness)) | No |
| `packages/verifier` (`bunker-verify`) | **Independent** operation verifier (imports nothing from `@bunker/*`); also a single-file offline HTML page | Use it, do not depend on the wallet's own display |
| `packages/recovery` (`bunker-recover`) | Emergency recovery tool (CLI) | Tool |
| `packages/recovery-app`, `packages/recovery-core` | Independent static recovery application: one self-contained, stateless HTML file (`dist/recovery.html`), built with `npm run build:recovery`; guide and status in [`docs/recovery/`](docs/recovery/USER_GUIDE.md) | Tool |
| `tests/` | Bundler (Rundler), wallet/CLI/recovery e2e, real-Chromium extension tests, hardware diagnostics | Tests |
| `examples/` | A minimal external-wallet example ([`examples/external-wallet.mjs`](examples/external-wallet.mjs)) | Start here |
| `docs/` | Specifications, threat model, decisions, evidence | Read |

Compatibility and versioning: all packages are `0.0.x`, unpublished, and **may change without notice**. The *on-chain* contract ABI, the derivation path (`m/44'/60'/family'/9999'/chain'/index'/role'/key'`, spec v2) and the signature format are treated as frozen for existing deployments and any change would be a new, versioned format; the TypeScript APIs, journal format and extension are not frozen. Details: [`docs/INTEGRATORS.md`](docs/INTEGRATORS.md).

## Build and test from a fresh clone

Requirements: Node ≥ 20 (tested with 22.22), npm, [Foundry](https://getfoundry.sh) (tested with forge 1.10.1), git. Docker is needed **only** for the dev-chain/bundler and real-Chromium test suites.

```bash
git clone --recurse-submodules <this repository> bunker && cd bunker
# (or: git submodule update --init --recursive)
npm ci --include=dev
npm run build                          # TypeScript packages, in dependency order
npm test                               # unit tests of every package (no network, no docker)
(cd contracts && forge build && forge test)     # Solidity tests, real EntryPoint v0.9.0
bash scripts/check-native-removal.sh   # builds an isolated copy of the tracked files without any native/ directory (workspaces and package exports adjusted, lockfile reduced and checked against the original, clean `npm ci`, workspace resolution proven to stay inside the copy), then builds and tests it; needs network for the install and `pip install 'eth-hash[pycryptodome]==0.8.0' 'eth-keys==0.8.0'` for its last step
(cd packages/extension && node build.mjs)       # production extension -> packages/extension/dist
(cd packages/verifier && npm run build:html)    # single-file offline verifier page
npm run build:recovery                 # standalone recovery page -> packages/recovery-app/dist/recovery.html (rebuilds its workspace dependencies first; do not build inside packages/recovery-app alone: stale dependency output would be bundled)
```

Dev-chain suites (docker; geth `--dev` + Rundler v0.11.0, pinned by digest): [`docs/DEV_ENVIRONMENT.md`](docs/DEV_ENVIRONMENT.md). Toolchain used for the tests: Node 22.22, npm 10, Foundry (forge) 1.10.1, geth 1.17.11, Rundler v0.11.0.

## Quick start: first rotation on a local chain (software signer, no hardware)

This is the tested procedure of [`docs/SOFTWARE_E2E.md`](docs/SOFTWARE_E2E.md) (executed literally by `tests/wallet/rehearse-doc.mjs`), condensed. Needs docker. **Local development chain and a disposable test mnemonic only; the dev funder key is a public, well-known key: never use anything here with real funds.**

```bash
# 0. build (once)
npm ci --include=dev && npm run build && (cd contracts && forge build)

# 1. local chain: geth --dev (chain 1337) + Rundler on :8545 / :3000. WARNING: starts from an EMPTY chain, replacing a local chain of the same name; never run it against a chain you want to keep
(cd tests/bundler && npm run env:up)
bash tests/wallet/dev-setup.sh                     # deploys implementation + factory (+ test assets), verifies the bytecode, records addresses under .bunker-dev/

# 2. disposable mnemonic (git-ignored, mode 0600, never printed) and the shell environment: defines bunker, bunker-verify, bunker-recover, devtools and $RPC $BUNDLER $CHAIN_ID $FACTORY $SINK
node tests/wallet/gen-mnemonic.mjs
source tests/wallet/sw-env.sh interactive          # in every terminal you use

# 3. wallet setup
bunker init --rpc $RPC --chain-id $CHAIN_ID --schedule prague --factory $FACTORY --bundler $BUNDLER --priority-fee-gwei 1 --finality-depth 1 --signer software
bunker eoa create --unattended-plaintext           # the submission EOA: a random key that only pays outer gas (deployment, deposits, direct submission)
devtools fund "$(bunker eoa address)" 1            # 1) fund the SUBMISSION EOA (pays the deployment transaction and the deposit)
bunker deploy                                      # type yes: derives both initial keys, deploys the account via the factory, reads both keys back as ACTIVE
source tests/wallet/sw-env.sh interactive          # re-source so $ACCOUNT and $EOA are set
devtools fund $ACCOUNT 0.05                        # 2) fund the ACCOUNT's own native balance (spendable by its calls)
bunker deposit --amount 0.5                        # 3) EntryPoint deposit from the EOA (pays UserOperation gas; not spendable by calls); type yes

# 4. first rotation: sign, journal, submit through the bundler, observe inclusion and the retirement
bunker send --to $SINK --value 0.0001              # read the review, type yes
devtools keystate $ACCOUNT "$(keyaddr normal 0)"   # = 2 (RETIRED): the signing key is permanently retired
devtools keystate $ACCOUNT "$(keyaddr normal 1)"   # = 1 (ACTIVE): the replacement
bunker status && bunker ops                        # balances, keys, exposure journal
```

Independent check of an operation (the export is unsigned by default and contains no signature): `bunker export "$(lasthash)" --out op.json`, then `bunker-verify op.json --chain-id $CHAIN_ID --expected-next <replacement address from a second source>` (see [`docs/VERIFIER.md`](docs/VERIFIER.md)). Everything after step 4 (direct submission with the bundler stopped, key addition, retirement, recovery) is in `docs/SOFTWARE_E2E.md`. **Note:** the ordinary funding of a *counterfactual* account (no submission EOA, no deposit) is supported by the contract but **not yet by these tools** (see limitations).

### CLI commands
`bunker --help` lists every command. Typical separate invocations (each is its own command; none is a pipeline):

```bash
bunker keys list              # read-only: keys, states, local path/address records
bunker keys prederive --count 4   # derive public addresses in advance (needs the signer)
bunker keys add --key next    # authorize an additional normal key (an operation like any other)
bunker keys add --address 0x…  # authorise an EXTERNALLY supplied authority (public address only; typed confirmation; never asked to sign)
bunker deploy --emergency-address 0x…   # create the account with an external emergency authority instead of the derived emergency key
bunker recovery-key create --out FILE   # an INDEPENDENT recovery key: encrypted Web3 keystore backup, verified from the saved file before it may be authorised
bunker keys export --role emergency --key 0 --out FILE   # SOFTWARE test signer on a dev chain only: encrypted keystore of the derived emergency key (hardware refuses)
bunker recovery-descriptor export --out FILE   # public descriptor of the account (no secrets)
bunker send --to … --signer-address 0x… --export-unsigned FILE  # explicit external signing; then: bunker import-signature HASH --signature 0x…
bunker submit HASH --via direct   # retransmit the SAME signed operation without a bundler (needs the submission EOA)
bunker-recover --help         # emergency recovery without the original wallet database
```

**State directory (`BUNKER_HOME`) and older binaries.** Every new wallet (`bunker init`) keeps its configuration in `config.v2.json`; the CLI migrates an older `config.json` that uses the newer recovery-preparation features automatically (verified, crash-safe) and refuses ambiguous directories and `init` over an existing wallet. **Use one version per wallet directory: never open it with an older `bunker` binary and never run `bunker init` in it again** (an older binary can still `init` and `deploy` a different account there). Details and the observed behaviour of the real old binary: [`docs/recovery/JOURNAL_COMPAT.md`](docs/recovery/JOURNAL_COMPAT.md).

## Using `@bunker/core` from another project (it is an unpublished workspace package)

Nothing is published to npm. Options: (1) **inside this workspace**: add a package under `packages/` or `examples/` that depends on `"@bunker/core": "0.0.1"` and run `npm install` at the root; (2) **from a separate project**: `npm run build -w @bunker/core && (cd packages/core && npm pack)` produces `bunker-core-0.0.1.tgz`, which you install with `npm install /path/to/bunker-core-0.0.1.tgz` (its only runtime dependency is `viem` 2.58.10); (3) pin a commit of this repository as a git dependency only if you accept building it yourself. Pin an exact commit either way: the API is not stable before `0.1.0` ([`docs/INTEGRATORS.md`](docs/INTEGRATORS.md)). A runnable consumer is [`examples/external-wallet.mjs`](examples/external-wallet.mjs).

## Browser extension (engineering harness)

`packages/extension` is a Chromium (MV3) extension that proves the shared core works in a browser: IndexedDB journal with a head witness, dedicated signing window, encrypted vaults, Ledger over WebHID and Trezor over WebUSB, direct submission, retransmission. **It is a testing tool, not a wallet a normal user could operate.** It has no dapp connection, no token UI, no Firefox build, no account restoration, and its interface requires knowing the internals (factory, EntryPoint, submission EOA, derivation family).

Load it: `cd packages/extension && node build.mjs`, then Chrome → `chrome://extensions` → Developer mode → *Load unpacked* → `packages/extension/dist` (the **production** build; `node build.mjs --test` makes a test build with scripted fakes that must never be used with real devices). Follow [`docs/EXTENSION.md`](docs/EXTENSION.md) §13. Use a fresh browser profile and a local development chain. **Hardware:** use *Authorize a Trezor / Ledger* on the wallet page once per profile (browser permission only); the signing window only opens authorized devices.

## What has been tested, and by what evidence

Implementation, automated testing, physical testing, formal verification and audit are **different things**; this table keeps them apart.

| Component | Implemented | Automated tests | Physical hardware | Formal verification | Independent audit |
|---|---|---|---|---|---|
| `SimpleBunkerModeAccount` + factory | yes | Foundry (unit, fuzz, invariants, ERC-7562 trace checks); Rundler v0.11.0 e2e | n/a (contract) | **no** (plan only: [`docs/FORMAL_VERIFICATION_PLAN.md`](docs/FORMAL_VERIFICATION_PLAN.md)) | **no** |
| `NativeBunkerModeAccount` (optional) | yes (experimental) | Foundry + one native client at one draft revision | n/a | no | no |
| Wallet core, CLI, recovery, verifier | yes | unit + dev-chain e2e (software signer, fault injection, scripted fake Trezor) | CLI on Trezor Model T fw 2.8.1 and Ledger Nano S+ (user-performed) | no | no |
| Browser extension | yes (harness) | real Chromium with software signer and scripted fake Trezor | Trezor Model T and Ledger Nano S+ in the production extension (user-performed, see below) | no | no |
| Standalone recovery page (`packages/recovery-app`, **experimental**) | yes | unit tests; headless Chromium with **mock** wallets and hardware-wallet test doubles; dev-chain runs with the real EntryPoint v0.9 and Rundler | Ledger Nano S+, Trezor Model T and MetaMask, on a development chain through a loopback server, user-performed ([`docs/recovery/PHYSICAL_EVIDENCE.md`](docs/recovery/PHYSICAL_EVIDENCE.md), runs 1 to 6); **not** `file://`, no other device or wallet | no | no (and no formal novice-usability study) |

Hardware matrix, firmware/app versions and transports: [`docs/HARDWARE_COMPATIBILITY.md`](docs/HARDWARE_COMPATIBILITY.md). Models and firmware not listed there are **untested**, not "supported". Evidence index: [`docs/evidence/README.md`](docs/evidence/README.md). Physical results are **user-performed and reported**, not reproduced by the code's authors' automation.

## Documentation

Start with [`docs/README.md`](docs/README.md): it separates **current** documents from historical records. All addresses and blocks in the documents come from a **local development chain**; nothing has been deployed to any public network.

Contract specification: [`PROJECT_SPEC.md`](PROJECT_SPEC.md) · Signature format: [`docs/SIGNATURE_FORMAT.md`](docs/SIGNATURE_FORMAT.md) · Key derivation: [`docs/KEY_DERIVATION.md`](docs/KEY_DERIVATION.md) · Threat model: [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) · Decisions: [`docs/DECISIONS_PENDING.md`](docs/DECISIONS_PENDING.md) · Gas: [`docs/GAS_ESTIMATION.md`](docs/GAS_ESTIMATION.md), [`docs/GAS_BENCHMARKS.md`](docs/GAS_BENCHMARKS.md) · Deployment and reproducible bytecode: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) · Bundler validation: [`docs/BUNDLER_VALIDATION.md`](docs/BUNDLER_VALIDATION.md) · Verifier: [`docs/VERIFIER.md`](docs/VERIFIER.md) · Recovery: [`docs/RECOVERY.md`](docs/RECOVERY.md) · Off-chain architecture: [`docs/OFFCHAIN_ARCHITECTURE.md`](docs/OFFCHAIN_ARCHITECTURE.md) · Integrator guide: [`docs/INTEGRATORS.md`](docs/INTEGRATORS.md) · Extension: [`docs/EXTENSION.md`](docs/EXTENSION.md) · Hardware diagnostics (run these first with a new device): [`tests/hardware/`](tests/hardware/README.md) · Checklist: [`docs/CHECKLIST.md`](docs/CHECKLIST.md) · Roadmap: [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Known limitations

* **Contract support is ahead of the tools.** The account supports standard ERC-4337 onboarding (fund the counterfactual address with ETH, deploy in the first UserOperation, pay gas from the account's own balance with a zero EntryPoint deposit; tested through the real EntryPoint and Rundler). **The CLI and the extension do not do this yet:** they deploy through the factory with a funded *submission EOA* and make an explicit EntryPoint deposit. See [`docs/ROADMAP.md`](docs/ROADMAP.md).
* The extension is an engineering harness (above). Interactive testing covered the software signer end to end, and a physical Trezor Model T and Ledger Nano S+ through deployment and a rotation-only operation; the new WebUSB/WebHID **authorization workflow was physically verified** (revoke, reauthorize through the extension UI, then sign and execute a transaction, on both devices). **Not** interactively or physically exercised in the browser: the locked-Ledger retry, concurrency scenarios, missing-journal handling, outer-transaction retransmission, direct submission with hardware, hardware rejection/disconnection. **UX gap:** starting an operation without prior authorization does not guide the user to the separate Authorize controls (future wallet UX work). Automated coverage exists for several of these, with software signers and fakes.
* Retransmission of deployment/deposit transactions is supported; a **higher-fee replacement of those auxiliary transactions is not implemented** (a documented limitation: an underpriced auxiliary transaction holds its nonce until it is retransmitted, replaced by hand, or mined).
* No dapp integration, no ERC-20 UI, no account restoration into a new profile, no Firefox build, no OS-keychain storage. An independent static browser recovery page exists but is **experimental** (see [`docs/recovery/RELEASE.md`](docs/recovery/RELEASE.md) for its status, evidence and limitations).
* Dependency warnings: the Ledger JavaScript transport libraries are deprecated upstream in favour of the Device Management Kit and pull in some `elliptic`/`ethersproject` advisories (low); the test-only `puppeteer-core` has advisories. Nothing was upgraded or migrated solely to silence warnings. See [`docs/EXTENSION.md`](docs/EXTENSION.md) §14. For the recovery page, a per-advisory review of what is bundled and reachable is in [`docs/recovery/DEPENDENCY_REVIEW.md`](docs/recovery/DEPENDENCY_REVIEW.md); the CLI and extension dependency risks have **not** received that application-specific assessment.

## Contributing and security

See [`CONTRIBUTING.md`](CONTRIBUTING.md) (good first areas: usability work on the experimental static recovery app (`docs/recovery/UX_PLAN.md`), counterfactual onboarding in the wallet, a user-intent wallet UI, more hardware models, formal verification of the minimal account, a second bundler and a second native client). Please read [`SECURITY.md`](SECURITY.md) before reporting a vulnerability. Roadmap: [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Licence

MIT (see [`LICENSE`](LICENSE)). Third-party dependencies carry their own licences: [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md). The Trezor stack used is the MIT-licensed transport (`@trezor/transport-common`, `@trezor/protobuf` and their MIT dependencies); the source-available Trezor Connect packages are deliberately **not** used.
