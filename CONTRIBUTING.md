# Contributing

Thank you for looking at this. The project is **experimental research code** and welcomes careful, security-minded contributions.

## Ground rules

* **Correctness and security first**, then minimal trusted code, ease of formal verification, gas, features, in that order (the design priorities of this project). A change that adds on-chain code needs a reason that survives that ordering.
* **Do not change the frozen formats casually**: the contract ABI/storage of deployed instances, the derivation path (`m/44'/60'/family'/9999'/chain'/index'/role'/key'`, spec v2) and the signature format. A change to any of them is a new, versioned format with a migration story, not an edit.
* **Distinguish evidence levels** in documentation and PR descriptions: *implemented*, *automated test*, *physical hardware test*, *formal verification*, *independent audit*. Never describe a simulated or mocked result as a physical one, and never claim quantum-proof security, audit, formal verification or broad compatibility.
* **No secrets**. Never commit mnemonics, private keys, journals, wallet state, browser profiles or device identifiers. Test fixtures that are keys must be deterministic and public, and labelled as such. `.bunker-dev/` is git-ignored for local state.
* **Keep the minimal ERC-4337 path independent of the optional native (EIP-8141) code**: `scripts/check-native-removal.sh` must keep passing.

## Setup and tests

See the README ("Build and test from a fresh clone"). Before opening a PR run `npm ci --include=dev && npm run build && npm test` and `(cd contracts && forge test)`. Dev-chain and Chromium suites (docker) are described in `docs/DEV_ENVIRONMENT.md`; run them when you touch wallet, submission, journal or extension code, **one suite at a time** (they share a chain).

## Good places to help

1. The **independent static browser recovery app** is the maintainers' highest-priority milestone and we intend to deliver it ourselves (it must not depend on the wallet, its database or its extension). Design review and test vectors are welcome; wallet UI and integrations (items 3 below) are the best places to work in parallel.
2. **Counterfactual onboarding** in the wallet (derive keys, show the counterfactual address, first UserOperation with `initCode`, no submission EOA). The contract side is tested (`docs/ROADMAP.md`).
3. A **user-intent wallet UI** (create/restore, receive, send, connect, security) to replace the engineering harness.
4. More **hardware models and firmware** (physical evidence only counts when someone ran it; use `tests/hardware/`), and the Ledger Device Management Kit.
5. **Formal verification** of the minimal account (`docs/FORMAL_VERIFICATION_PLAN.md`).
6. A **second bundler** and a **second native client / later EIP-8141 revision**.
7. Review: the exposure journal, replacement rules and the independent verifier.

## Pull requests

Small, focused changes with tests. Explain which threat, invariant or bug the change addresses. Documentation must stay accurate: update the status line of any document whose claim your change affects.

By contributing you agree that your contribution is licensed under the repository's MIT licence.
