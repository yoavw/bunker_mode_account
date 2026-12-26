# R3S status: loopback server, standalone Python server, build command

Branch `recovery/r3-server`, based on `0126e68`. Scope: `packages/recovery-app/tools/`, root and app `package.json` build scripts, docs. `recovery-core/src`, the app `src/` UI and the contents of `recovery.html` are unchanged (the artifact built from a clean checkout has the same SHA-256 as before: `018554551fedac3d69025c3b3d6872b1614e5ae81ce67db42432917bfab33489`).

## 1. Servers

`tools/serve.mjs` (moved from `serve/serve.mjs`) and the new `tools/serve.py` (Python 3.8+ standard library, single file, no pip/Node/npm/repository) have identical behaviour.

| Path | Flag | Allowlist | Enabled |
|---|---|---|---|
| `/rpc` | `--rpc URL` (alias `--proxy`) | the existing read-only set | with the flag |
| `/bundler` | `--bundler URL` | `eth_sendUserOperation`, `eth_getUserOperationByHash`, `eth_getUserOperationReceipt`, `eth_supportedEntryPoints`, `eth_chainId` | only with `--allow-submit` |
| `/rpc-submit` | `--submit-rpc URL` (default: the `--rpc` upstream) | `eth_sendRawTransaction`, `eth_getTransactionCount`, `eth_getTransactionReceipt`, `eth_getTransactionByHash`, `eth_gasPrice`, `eth_maxPriorityFeePerGas`, `eth_feeHistory`, `eth_getBalance`, `eth_chainId` | only with `--allow-submit` |

Behaviour change from R1c: `--allow-submit` no longer adds submission methods to `/rpc`; `/rpc` is always read-only. `--bundler`/`--submit-rpc` without `--allow-submit`, and `--allow-submit` with no upstream, are start-up errors (exit 2).

Decisions on the allowlists:
* No estimation method on `/bundler` (`eth_estimateUserOperationGas`): R3 forbids sending a real signature for estimation or speculative simulation; the page uses dummy-signature estimates only through the read path it already has, or fixed conservative limits. Justification would be needed to add it.
* `/rpc-submit` excludes `eth_estimateGas` and `eth_call`: the outer `handleOps` calldata contains the real UserOperation signature, so estimating it is a speculative simulation carrying the signature. Use a conservative gas bound (R3 spec). `eth_getTransactionByHash` is included (read-only; needed to verify fee-replacement ownership and fee changes). `eth_blockNumber`/`eth_getLogs` are not (confirmation depth and logs go through `/rpc`).
* Known limit: `/rpc` still allows `eth_call`/`eth_estimateGas` with arbitrary data (as before). The proxy does not inspect calldata, so keeping real signatures out of estimates remains the page's duty, not the proxy's.

Common checks (both servers): loopback bind only (`--bind` accepts only `127.0.0.1`/`localhost`); `Host` must be `127.0.0.1:PORT` or `localhost:PORT` with the actual port (stricter than R1c, which accepted a missing port); `Origin`, when present, exactly `http://<Host>`; proxy POST requires it; `Content-Type` exactly `application/json`; `Content-Length` required (chunked or missing: 411) and <= 256 KiB (413 from the declared length, before reading); batch 1..20; JSON parsed strictly (BOM, NaN, invalid UTF-8 refused); any method outside the path's allowlist refuses the whole request (200 with JSON-RPC errors, nothing forwarded); POST only on proxy paths (405 + Allow); GET/HEAD only on the page (405 otherwise); upstream timeout/redirect/oversize/unreachable are 502 with fixed text; an upstream 4xx/5xx status and body pass through; only `content-type, content-length, accept, accept-encoding` go upstream and no upstream header comes back; upstream URL/path/key never in output; `--sha256`/`--sums` verify the page before serving; `--timeout-ms`, `--max-response` tune limits (testing knobs). Differences by design: none known.

## 2. Tests (no chain, mock upstreams)

* `test/serve.conformance.test.mjs`: one case list run against `node tools/serve.mjs` and `python3 -I tools/serve.py` as real processes: page bytes/headers; method restrictions on every path (every allowed method forwarded verbatim to its own upstream only; every other method incl. the other paths' methods refused); wrong/missing/foreign Origin; wrong/rebinding Host; Content-Type; oversize/chunked/missing length; batches; malformed JSON; upstream hang/redirect/huge/500/dead; header leakage both ways and secret-free output; submission paths 404 without `--allow-submit`; start-up refusals; non-loopback bind refusal and a `127.0.0.2` connection check; `--sha256`/`--sums`.
* `test/serve.test.mjs`: in-process unit tests of `createRecoveryServer` (updated).
* The existing browser tests (`test/browser`, need Docker/Chromium/geth) use `tools/serve.mjs --proxy`, still accepted as an alias; they were NOT re-run in this task (no chain available here).

## 3. Build

* `npm run build -w @bunker/recovery-app` now first runs the root script `build:recovery-deps` (core, signer-trezor, wallet, verifier, recovery-core) and then `build:self` (tsc + bundle with the deterministic double-build gate). `build:test` and `test` do the same; `test:self`/`build:self` are the dependency-free variants used by the root `build`/`test` to avoid double work.
* **One root command:** `npm run build:recovery` (after `npm ci`) produces `packages/recovery-app/dist/recovery.html`.
* Proof: stale/emptied `recovery-core/dist` files, then `npm run build -w @bunker/recovery-app`: succeeds (the pre-change script fails with TS2305 on the same state); a fresh `git clone` + `npm ci` + `npm run build:recovery`: succeeds with the identical SHA-256.

## 4. Notes for the UI work (not touched here)

`packages/recovery-app/src/errors.ts` (CORS help text) and its test in `test/logic.test.ts` still say `serve/serve.mjs --proxy`; the path is now `tools/serve.mjs --rpc` (the old flag still works). Changing it changes the artifact, so it was left for the UI change.

## 5. Results (this machine, Node 22, Python 3.14)

`npm test -w @bunker/recovery-app` (tsc, gates, unit and server tests, double-build determinism gate inside `gates.test.mjs`): 66 tests, 66 pass, 0 fail. Of these `serve.conformance.test.mjs` = 30 (11 cases x 2 implementations + 4 config cases x 2), `serve.test.mjs` = 11. Browser tests: not run.
