# Security policy

**This is experimental research code. It is not audited, not formally verified and not production-ready. Do not use it with real funds.** Because of that, the most valuable reports are about *design* flaws (exposure tracking, signature format, key-state logic, recovery) as much as implementation bugs.

## Reporting a vulnerability

Please **do not open a public issue** for a vulnerability that could affect users of this code or of deployments derived from it.

Use GitHub's **private vulnerability reporting** for this repository (the repository's *Security* tab → *Report a vulnerability*) once the maintainers have enabled it. If that option is not available when you read this, open a public issue that says only *"I have a security report; please enable a private channel"*, without details, and a maintainer will respond with one.

Please include: the affected commit, what you observed, how to reproduce it (a failing test is ideal), and what you believe the impact is. We have no bug bounty.

## What is in scope

* The Solidity contracts (`contracts/src`), their storage layout, factory and upgrade path.
* The signature format and the derivation scheme (`docs/SIGNATURE_FORMAT.md`, `docs/KEY_DERIVATION.md`).
* The wallet's exposure journal, signing lifecycle, submission/retransmission/replacement logic and recovery tooling (`packages/wallet`, `packages/cli`, `packages/recovery`).
* The browser extension harness (`packages/extension`): vault, signing window, permission handling.
* The independent verifier (`packages/verifier`): a verifier that approves what it should refuse is a security bug.

## What is out of scope, by design

* Real-time quantum attackers and any attack that breaks a key *inside* its exposure window (see `docs/THREAT_MODEL.md`).
* Local malware on a host running a *software* signer (software signers are for development chains only).
* The optional EIP-8141 implementation beyond the single draft revision and client it was tested on.
* Vulnerabilities in third-party dependencies that are already public (please report them upstream), unless this project uses them in a way that makes them exploitable.

## Handling of secrets in this repository

The repository must never contain real seeds, private keys, journals or wallet state. The only key material in it is **deterministic public test fixtures** (for example the public Hardhat/Foundry mnemonic and the vectors under `packages/core/test/vectors/`), which are: the `privateKey` fields in `packages/core/test/vectors/*.json` (deterministic test vectors), the public Hardhat/Foundry test mnemonic and BIP-39 test vector used in tests and examples, and the well-known public Hardhat account keys in the local dev-chain scripts (`tests/wallet/*.sh`, `tests/bundler/env/up.sh`). Addresses in `docs/evidence/` come from local development chains. If you find anything that looks like real secret material, please report it privately as above.
