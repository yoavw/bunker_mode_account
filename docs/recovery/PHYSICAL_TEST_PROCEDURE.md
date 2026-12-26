# Manual physical test procedure: Ledger Nano S+, Trezor Model T and MetaMask (EIP-1193) with the recovery application

Status of this document: rewritten after the R3 review (the maintainer's R4 review (a working note, not part of the repository) section 3). It replaces the R3b version. It has **not yet been run by a human with the devices**; every statement about what a device or wallet shows is either taken from a recorded physical observation (named below) or marked **unknown**.

Purpose: the automated evidence for the recovery application (`R3_STATUS.md`) is headless Chromium with mocks, plus a development chain with the real EntryPoint v0.9 and a real Rundler bundler. **No physical device, no real wallet and no public network were involved in it.** This procedure is what a person holding the devices runs before anyone relies on the tool with a hardware wallet. Hardware compatibility is claimed only for the two models named in the title and only for what a recorded row of the results table (section 9) shows. Nothing here says anything about other Ledger or Trezor models, other firmware or Ethereum app versions, or hardware-backed MetaMask accounts.

## How to read this document while testing

Read **sequentially**. Every instruction about what to inspect, when to approve, when to reject and when to unplug a device is written **before** the action that starts the request it applies to, in a box headed **BEFORE YOU CLICK**. Read the whole box first, then perform the action under it. Nothing you need in order to decide at the device appears after the click that makes the device ask you. If a box and your device disagree, the device screen you are looking at is the fact: reject or stop, and record it.

Two kinds of click carry such a box: **Authorize / Read addresses** (the first contact with a device; no signature) and **Sign** (step 10 of the page; a signature request).

## 1. The three values (definitions used everywhere below)

For the operation under test, three values are distinguished. They are different things even where two of them are the same number.

| # | Name | Exact definition | Who produces it |
|---|---|---|---|
| (1) | **Canonical UserOperation hash** (`userOpHash`) | The EntryPoint v0.9 `getUserOpHash`: `keccak256(0x1901 \|\| domainSeparator \|\| structHash)`, with EIP-712 domain `("ERC4337", "1", chainId, entryPoint)` and `structHash` over the `PackedUserOperation` (without its signature). 32 bytes. It is what a bundler returns and what the page labels "userOpHash". | The page (step 9, "Advanced") and, independently, the snippet in section 2. |
| (2) | **The 32 raw bytes supplied to `personal_sign`** | The 32 bytes of (1), unchanged, handed to the signer **as a message** (not as a digest): Ledger `signPersonalMessage(path, hex)`, Trezor `ethereumSignMessage(path, bytes)`, EIP-1193 `personal_sign` with `params[0]` = the `0x` hex of those 32 bytes. Numerically equal to (1); the difference is the role: the device or wallet treats them as message content and may **render** them in any way (hex, ASCII, escaped bytes, paged over several screens). They are not text. | The page, in the call to the signer (`recovery-core/src/sign/hardware.ts`, `eip1193.ts`). |
| (3) | **EIP-191 digest** | `keccak256("\x19Ethereum Signed Message:\n32" \|\| bytes)`, where the prefix is the byte `0x19`, the text `Ethereum Signed Message:`, the byte `0x0a`, and the two characters `32`, and `bytes` are the 32 bytes of (2). This 32-byte value is what ECDSA actually signs; the account format marks it with `v = 31/32` (`27/28` + 4). | The device or wallet computes it internally from (2). The page shows it as "EIP-191 digest actually signed" (step 9, "Advanced"). |

Consequences you must hold on to:

* (1) and (2) are the same 32 bytes, so "the device shows the hash" can only mean the device's **rendering** of (2). A device is **not** assumed to show (1) in hexadecimal, nor in full on one screen, nor with `0x`.
* (3) is the value that is signed. A device that displays (3) rather than (2) would be unusual; nothing in this repository shows one doing so. If a device displays something equal to (3), record it: it is a finding about the display, not a problem with the signature.
* What none of the three tells you is **what the operation does** (the authorities added or retired, the fee, the calldata). That is shown only by the page's review (step 9) and by an independent verifier. The device cannot show it, and a matching hash on the device only proves the device received the bytes the page showed you.

## 2. Compute the three values independently (offline, before signing)

The page shows (1) and (3). Compute them again with a program that shares no code with the page. Only standard `python3` (3.8 or newer) is needed: no packages, no network. (Python's `hashlib.sha3_256` is **not** Keccak-256 and cannot be used; the snippet carries its own Keccak and checks itself against two known values on every run.) Save this as `hashes.py` **outside** the repository checkout, and run it with `python3 -I`:

```python
#!/usr/bin/env python3
# Offline: prints the three values for one UserOperation. Standard library only (own Keccak-256; hashlib.sha3_256 is NOT Keccak-256).
# usage: python3 hashes.py OPERATION.json [--chain-id N] [--entry-point 0x..]
import json, sys

def keccak256(data: bytes) -> bytes:
    RC = [0x1,0x8082,0x800000000000808a,0x8000000080008000,0x808b,0x80000001,0x8000000080008081,0x8000000000008009,0x8a,0x88,0x80008009,0x8000000a,0x8000808b,
          0x800000000000008b,0x8000000000008089,0x8000000000008003,0x8000000000008002,0x8000000000000080,0x800a,0x800000008000000a,0x8000000080008081,0x8000000000008080,0x80000001,0x8000000080008008]
    ROT = [[0,36,3,41,18],[1,44,10,45,2],[62,6,43,15,61],[28,55,25,21,56],[27,20,39,8,14]]
    M = (1 << 64) - 1; rol = lambda x, n: ((x << n) | (x >> (64 - n))) & M if n else x
    A = [[0]*5 for _ in range(5)]; rate = 136
    p = bytearray(data) + b"\x01"; p += b"\0" * (-len(p) % rate); p[-1] |= 0x80
    for off in range(0, len(p), rate):
        for i in range(rate // 8): A[i % 5][i // 5] ^= int.from_bytes(p[off+8*i:off+8*i+8], "little")
        for rc in RC:
            C = [A[x][0]^A[x][1]^A[x][2]^A[x][3]^A[x][4] for x in range(5)]
            D = [C[(x-1) % 5] ^ rol(C[(x+1) % 5], 1) for x in range(5)]
            A = [[A[x][y] ^ D[x] for y in range(5)] for x in range(5)]
            B = [[0]*5 for _ in range(5)]
            for x in range(5):
                for y in range(5): B[y][(2*x+3*y) % 5] = rol(A[x][y], ROT[x][y])
            A = [[B[x][y] ^ (~B[(x+1) % 5][y] & B[(x+2) % 5][y]) for y in range(5)] for x in range(5)]
            A[0][0] ^= rc
    return b"".join(A[i % 5][i // 5].to_bytes(8, "little") for i in range(4))

assert keccak256(b"").hex() == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470" and keccak256(b"abc").hex() == "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45", "Keccak self-test failed"
w = lambda n: int(n).to_bytes(32, "big")
addr = lambda a: bytes.fromhex(a[2:]).rjust(32, b"\0")
hx = lambda s: bytes.fromhex(s[2:])
num = lambda v: int(v, 16) if isinstance(v, str) and v.startswith("0x") else int(v)
MAGIC = bytes.fromhex("22e325a297439656")

def user_op_hash(op, chain, ep):
    if "accountGasLimits" not in op:   # unpacked form -> packed
        op = dict(op, accountGasLimits="0x" + ((num(op["verificationGasLimit"]) << 128) | num(op["callGasLimit"])).to_bytes(32, "big").hex(),
                  gasFees="0x" + ((num(op["maxPriorityFeePerGas"]) << 128) | num(op["maxFeePerGas"])).to_bytes(32, "big").hex())
    ic, pm = hx(op.get("initCode", "0x")), hx(op.get("paymasterAndData", "0x"))
    if len(ic) >= 2 and (ic + b"\0" * 20)[:20] == bytes.fromhex("7702") + b"\0" * 18: sys.exit("EIP-7702 initCode: not handled by this snippet; use the repository verifier")
    if len(pm) >= 62 and pm[-8:] == MAGIC:   # the user does not sign the trailing paymaster signature
        sl = int.from_bytes(pm[-10:-8], "big"); pm = pm[:len(pm) - (sl + 10)] + MAGIC if sl else pm
    T = keccak256(b"PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)")
    sh = keccak256(T + addr(op["sender"]) + w(num(op["nonce"])) + keccak256(ic) + keccak256(hx(op["callData"])) + hx(op["accountGasLimits"]) + w(num(op["preVerificationGas"])) + hx(op["gasFees"]) + keccak256(pm))
    D = keccak256(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
    ds = keccak256(D + keccak256(b"ERC4337") + keccak256(b"1") + w(chain) + addr(ep))
    return keccak256(b"\x19\x01" + ds + sh)

if __name__ == "__main__":
    a = sys.argv[1:]; flag = lambda k: a[a.index(k) + 1] if k in a else None
    j = json.load(open(a[0]))
    op = j.get("operation", j.get("userOp", j)); b = j.get("binding", {})
    chain = int(flag("--chain-id") or j.get("chainId") or b.get("chainId") or sys.exit("need --chain-id"))
    ep = flag("--entry-point") or j.get("entryPoint") or b.get("entryPoint") or "0x433709009B8330FDa32311DF1C2AFA402eD8D009"
    h = user_op_hash(op, chain, ep)
    print("chain id                                  ", chain); print("entry point                               ", ep)
    print("(1) canonical userOpHash (EIP-712)        0x" + h.hex())
    print("(2) 32 raw bytes given to personal_sign   0x" + h.hex() + "   (the same 32 bytes as (1))")
    print("(3) EIP-191 digest actually signed        0x" + keccak256(b"\x19Ethereum Signed Message:\n32" + h).hex())
```

Run it on the operation under test, **before** the signing click of the run (section 5 says exactly when):

```
python3 -I hashes.py op.json --chain-id 1337
```

`op.json` is the text of the box **"The operation (unsigned)"** in step 9 under "Advanced: operation, calldata, hashes" (copy it into a file; it is the operation the page is about to have signed; copying it records nothing and exposes no key). `--chain-id` is the chain id **you** typed in step 1. The entry point defaults to the EntryPoint v0.9 address; pass `--entry-point` if your chain uses another. The snippet also accepts a saved recovery operation artifact (it then reads chain id and entry point from the artifact's `binding`) and the packed fields of a UserOperation. It refuses operations whose `initCode` is the EIP-7702 marker (use the repository verifier, `bunker-verify`, for those); the recovery application does not create such operations.

**Test vector (verified).** The snippet was run on `packages/recovery-core/test/fixtures/operation-signed-py.json` (chain 1337, the fixture written by the independent Python checker). Expected output, equal to the `userOpHash` recorded in that fixture:

```
$ python3 -I hashes.py packages/recovery-core/test/fixtures/operation-signed-py.json
chain id                                   1337
entry point                                0x433709009B8330FDa32311DF1C2AFA402eD8D009
(1) canonical userOpHash (EIP-712)        0x1e159551955c4952151c5a212ff359652afd8888c79ffe5b3902b9188d0f3f3a
(2) 32 raw bytes given to personal_sign   0x1e159551955c4952151c5a212ff359652afd8888c79ffe5b3902b9188d0f3f3a   (the same 32 bytes as (1))
(3) EIP-191 digest actually signed        0xb0d5c4993e6c855cf6a6f62ec55c125849f30a54f71801bf3e953731f12e9506
```

How this was checked: (a) (1) equals the fixture's `userOpHash`, and also the second fixture (`operation-signed-ts.json`, written by TypeScript, `0x8d3e3308...bc7e`); (b) (1) equals the expected hash in the repository's `packages/core/test/vectors/userop-hash.json` for all 9 cases that do not use an EIP-7702 delegate (those 9 vectors are documented there as confirmed against the real EntryPoint v0.9.0); (c) the fixture's own signature, which has `v = 32`, recovers, over the digest (3) computed above, to the fixture's recorded authenticator `0xa8049bB68181799124F98E467DD749e120abFA64`, using a separate pure-Python secp256k1 recovery that is **not** part of the snippet; (d) the snippet's input form was also exercised with the shape the page shows in step 9 (decimal-string numbers, no `initCode`/`paymasterAndData`), giving the same values. The fixture is a software-signed test fixture: this verifies the arithmetic, not any device.

Rule for every run: the snippet's (1) must equal the page's "userOpHash" and the snippet's (3) must equal the page's "EIP-191 digest actually signed". If either differs, **do not sign**: that is a finding. Write the three values on paper (or in the results table) now; the device display is compared against them.

Optional second tool: `bunker-verify` (package `packages/verifier`) prints the same three values for an exported unsigned operation; it imports nothing from the wallet. Using it needs an export from the page, which records the authority as possibly exposed (harmless for a throwaway authority).

## 3. What each device is expected to display: known, and unknown

Evidence used here: `docs/evidence/2026-12-09-physical-ledger-trezor/README.md`, `docs/HARDWARE_COMPATIBILITY.md`, `docs/HARDWARE_E2E.md`, `docs/evidence/2026-12-07-path8/` and the source files named. All physical observations in those were made and reported by the maintainer; none was produced by an assistant.

| Device | Known (recorded) | Unknown: record it, do not assume |
|---|---|---|
| **Ledger Nano S+** | The page hands the Ethereum app the 32 raw bytes (2) via `signPersonalMessage` (`recovery-core/src/sign/hardware.ts`). Signing worked physically with blind signing **disabled** (CLI, Node HID). Rendering depends on the Ethereum app version: with app **1.10.3** the message appeared as a mixture of literal ASCII characters and escaped bytes such as `\xf7` (not reliably comparable with the hex hash); with app **1.24.0** it appeared as a `0x` hexadecimal message. Address derivation needs no confirmation on the device. | Whether the full 32 bytes appear in the displayed hex, over how many screens, and whether the displayed hex equals (1) for a real recovery operation: **no independent comparison of the screen with the hash is recorded** (the maintainer's records say so explicitly). The firmware and app versions used for the browser extension run were not recorded. Behaviour in the recovery application's browser path (WebHID) for signing: not recorded. Whether the device ever displays (3): never observed. |
| **Trezor Model T** (firmware 2.8.1 in the recorded runs) | The page hands the device the 32 raw bytes (2) via `ethereumSignMessage` after a derived-address check. A Strict device refuses the fully hardened Bunker path; the page therefore asks (with your consent) for a temporary Prompt mode and restores Strict, reading it back. In the Node runs: a derivation at the hardened path shows an "unknown derivation path" confirmation; `personal_sign` of a 32-byte message took **3 screens**; Strict was restored and read back, also after a device rejection; a physical disconnection prevented the explicit restore and the tool warned, and Strict returned after reconnecting or power-cycling (verified with `trezorctl get-features`). | How the 32 bytes are rendered on the Model T screen (hex or otherwise), whether it is the full value, and whether it equals (1): **not recorded, no independent comparison recorded**. Exact wording and number of the on-device confirmations for the safety change and its restoration in the browser (WebUSB) path of this application. |
| **MetaMask (EIP-1193)** | The page calls only `eth_accounts` and `personal_sign` with `params = [0x<32 bytes (2)>, authorityAddress]` (`recovery-core/src/sign/eip1193.ts`). A provider decline (code 4001) is reported as "declined as reported by the wallet", never as proof that nothing was signed. | **Everything about what MetaMask displays for this request** (as text, as hex, truncated, with warnings): not recorded anywhere in this repository. The MetaMask version and whether it exposes the page on `file://` without a setting: not recorded. Hardware-backed MetaMask accounts: not tested and not claimed. |

The documents `HARDWARE_E2E.md` and the page's own text say "the device shows the 32-byte hash". That is an expectation derived from the code, **not** a recorded comparison. This procedure is the first place where the comparison is made.

R4b: the page's own step 10 wording was aligned with this section. The Ledger, Trezor and wallet notices no longer say that the device shows "the hash"; they say that it signs 32 bytes, that it may render them differently from the hash shown by the page, and that the tester must record what it shows. Step 10 also carries a collapsible panel "How to compare what your device shows (read before you sign)" that states the three values of section 1 (canonical UserOperation hash, the 32 raw bytes given to the signer, the EIP-191 digest), the values for the operation under test, and the reject rule. It appears BEFORE the signing button, like every other instruction of this procedure.

## 4. Preparation (once, before any device is touched)

1. **Artifact.** Build the standalone page with `npm ci --include=dev` then **`npm run build:recovery`** from the repository root (see the note at the end of this section) and take `packages/recovery-app/dist/recovery.html`. Compute `sha256sum recovery.html` and write the value and the repository commit (`git rev-parse HEAD`) in the results table header. For any statement about "the released file", compare with the hash published with the release instead.
2. **Deployment mode.** Note which you use: **direct file** (needs a node and bundler that send CORS headers), **loopback Node server** (`node packages/recovery-app/tools/serve.mjs --file recovery.html --rpc URL --bundler URL --submit-rpc URL --allow-submit`) or **loopback Python server** (`python3 serve.py ...`, same flags). Run each matrix case once in whichever mode you chose and record it; run Ledger L1 and Trezor T1 additionally in the other mode if time allows.
3. **Browser and computer.** A Chromium-based browser (WebHID for Ledger, WebUSB for Trezor) on a computer you trust. Close Ledger Live, Trezor Suite and any other program that might hold the USB interface.
4. **Only throwaway material.** Use a development chain you control (a private geth `--dev` chain with the EntryPoint v0.9, the Bunker factory and a real bundler such as Rundler, as in `R3_STATUS.md`) or a public testnet. **Never use production keys, a production account or a device or seed that guards value.** Prefer a spare device, or at least a passphrase/hidden wallet that holds nothing. The Bunker derivation paths are ordinary child keys and the procedure never exports seeds, but a test must not put a device that matters into an unusual state. Create a Bunker account whose active authorities are: one on the Ledger (Bunker path, written down), one on the Trezor (Bunker path, written down), one MetaMask account, and one further authority you will treat as "compromised". Create a **new account per destructive run** (a run that retires the signing authority consumes it): section 6 says which cases need a fresh account.
5. **Replacement addresses.** Prepare fresh addresses: one new MetaMask account (to be pasted, with the statement of independent access), one derived on a device (a new Bunker path, written down), and note that the page can also generate one (with a backup it makes you verify).
6. **Ledger state.** Firmware and Ethereum app updated as far as you are willing; **write down** the firmware version and the Ethereum app version shown in Ledger Live / the device. **Blind signing must be DISABLED** in the Ethereum app settings for every Ledger run (this is the setting the earlier successful runs used; the recovery application signs a 32-byte message, which does not need blind signing). Do not enable it to make a run pass: if signing fails with blind signing disabled, that is a finding. Disabling blind signing does **not** make the screen show the operation and gives no protection against a compromised host; it is a configuration the runs are recorded under.
7. **Trezor state.** Firmware version written down, PIN-unlocked, safety checks in **Strict**. Check and write down the starting level **before** anything else, using the device's own settings screen or `trezorctl get-features` (field `safety_checks`). The page relaxes it temporarily with your consent and must restore it; you will read it back after every Trezor run (section 6).
8. **Compute the values.** For every run, section 2 is done after step 9 of the page (when the plan exists) and before step 10.

**Standalone build note (stale dependencies).** Always build the page with `npm run build:recovery`. The page bundles the compiled output (`dist`) of the workspace packages it depends on; building only the app package (for example `tsc` or `build:self` inside `packages/recovery-app`) bundles whatever stale `dist` of `@bunker/recovery-core`, `@bunker/wallet` and the others is on disk, which can fail to compile or silently produce a page that does not match the source. `npm run build:recovery` rebuilds those dependencies first and then the page, and prints the SHA-256.

## 5. Common rules for every run

**BEFORE YOU START ANY RUN (read once, applies to every case in section 6).**

* **Before step 10 (Sign), after step 9 (Review):** read the review and the page's independent-verification result; if verification failed, do not sign. Open "Advanced: operation, calldata, hashes", copy "The operation (unsigned)" into `op.json`, run the section 2 snippet, and compare with the page. Write down (1) and (3). Know in advance what you will do at the device (the case box tells you).
* **At the device, the approve rule.** Approve a signing request on the device **only if** the value the device displays can be read in full and equals (1) (equivalently (2)) or (3) as you computed them (allow for a leading `0x` being absent and for the value being split over screens). If the display is not comparable (for example escaped ASCII, truncated, or no value shown) or does not equal either, **reject on the device**, record exactly what was shown, and update the app or firmware only as `HARDWARE_E2E.md` describes before trying again. A device that shows a value equal to neither (1) nor (3) is a finding, whatever the page says.
* **The reject rule.** Reject (cancel) on the device for: a value that does not match, any prompt that this document does not announce in the case box, a derivation path other than the one you wrote down, or an address on the device that differs from the authority address in the page.
* **The one exception to rejecting.** Never reject, and never leave pending, the prompt that returns a Trezor to Strict. If you cannot complete it, unplug the device (the temporary level is held in RAM and Strict returns on restart) and verify afterwards.
* **Unplugging.** Only in the case boxes that say "unplug", and only at the point they say. Never unplug otherwise.
* **After every run:** read the chain independently (your own `eth_call` of `keys(address)` or a block explorer): the authenticator is retired (state 2), the replacement active (state 1), the retired authority retired. Compare with step 12 of the page.

## 6. The focused physical matrix

Per device, only what hardware can change. The software failure scenarios (stale nonce, uncertain submission and retransmission, exposure override, second-endpoint disagreement, bundler outage, fee replacement, reload loss, execution revert) are **not** repeated per device: they do not depend on which signer produced the signature and are covered by the headless and real-service runs in `R3_STATUS.md` (label: headless / real-service). Direct submission uses a software submission key, not the device, and is outside this matrix.

| Case | Ledger Nano S+ | Trezor Model T | Fresh account? |
|---|---|---|---|
| **real signing** end to end (bundler) | L1 | T1 | yes |
| **hash display observation** (inside the real signing run) | L1 | T1 | (same run) |
| **rejection on the device**, then the identical plan again and approve | L2 | T2 | no (a rejected request submits nothing; the plan is unchanged) |
| **unplug / interrupt during signing** | L3 | T3 | no; account state unchanged (nothing is submitted) |
| **wrong app / locked device** | L4 | T4 | no |
| **interrupted after signing, resume without the device** | L5 (once) | not needed | yes |
| **safety-mode restoration read back** | n/a | in T1, T2, T3 | |

MetaMask (software wallet): M1 real signing, M2 provider decline, M3 account switch during the request, M4 locked wallet. Section 8.

Every device case ends with a row in the table of section 9.

### 6.1 Ledger Nano S+

**L1: real signing, bundler submission, hash display observation.** Fresh account. Authenticating authority = the Ledger authority; replacement = the pasted MetaMask address with the statement of independent access; submit through the bundler.

> **BEFORE YOU CLICK "Authorize" (step 3).** The browser's device chooser opens: pick the Ledger. Before you do: unlock the Ledger and open the **Ethereum** app, blind signing disabled (section 4.6). Reading addresses needs no confirmation on the Ledger; if the Ledger asks you to confirm an address, this document did not announce it: reject and record it. When the page shows the derived address, compare it with the address you wrote down for that path; if different, stop.

Do steps 1 to 9 of the page. Then:

> **BEFORE YOU CLICK "Sign" (step 10).** Have done: section 2 (the three values computed and equal to the page's) and the bundler selected for submission. When you click, the Ledger will show the message to sign; it may take several screens. Read the whole value on the device screens, in order, **before pressing the approving button**, and compare it with (1) and (3): per section 5 approve only if it is readable and equals one of them. Record, in the table, **verbatim as far as you can** what the device showed: the form (hex or escaped text, with or without `0x`), the number of screens, whether it was complete, and which of (1)/(3)/neither it equalled. If the device shows a prompt about blind signing or about an unsupported or unreadable message, **reject** and record it (blind signing stays disabled). Do not unplug during this case. The screen may show a rejection or an approval choice on the last screen: the one you press is determined by the rule above, decided now, not after you see it.

Click Sign, compare, approve or reject as decided. Then: the save prompt appears; download the signed operation. Step 11: type the bundler endpoint, Check, Send. Step 12: expect COMPLETE; record the confirmation depth (a depth is not finality: record whether the node reported a finalized block separately). Do the independent chain read of section 5.

**L2: rejection on the device.** Account of L1 not required: use any account with the Ledger authority still active (a new plan on the same or another account).

> **BEFORE YOU CLICK "Sign".** Decision made in advance: on the device, **reject** the first request. Then, after the page reports the result, click Sign again for the identical plan and **approve** only under the section 5 rule. Do not unplug. Expected page text on the first request (from `R2_STATUS.md`): "Declined on the device"; the page must not claim that no signature could exist beyond that device-reported decline. Expected on the second request: a valid signature. If the page reports anything else, record the exact wording.

**L3: unplug during signing.**

> **BEFORE YOU CLICK "Sign".** Decision made in advance: after clicking, wait until the Ledger is displaying the message, **then unplug the USB cable** without pressing anything on the device. Do not approve or reject. Expected: the page reports the outcome as **uncertain** (a signature may have been produced; the code treats every error other than the device's explicit cancel as uncertain), asks for nothing automatic, and does not retry by itself. Afterwards: re-plug, unlock, open the Ethereum app; the page offers a retry of the identical plan with one explicit click; **do not** use that click in this case unless the next instruction says so. Treat the authority as exposed. Record the page's exact wording and whether it still lets you proceed.

**L4: wrong app and locked device.** Two sub-runs, each with a decision before the click.

> **BEFORE YOU CLICK (L4a, wrong app).** Put the Ledger on its **dashboard or another app** (not Ethereum), device unlocked. Then click **Authorize/Read addresses** (step 3), and in a second sub-step reach step 10 and click **Sign**. Expected: no signature request appears on the device; the page reports a device error and says nothing was signed. Reject anything the device shows. Then open the Ethereum app and retry **without reloading the page**; record whether the page recovers.
>
> **BEFORE YOU CLICK (L4b, locked).** Lock the Ledger (PIN screen). Click **Read addresses** and, separately, **Sign**. Expected: the same: an explicit error, nothing signed. Then unlock, open the Ethereum app and retry in the same page. Record the wording and whether a retry in the same window works (the browser extension had a defect here that was fixed; this page has not been tested).

**L5: interrupted after signing; resume without the device.** Fresh account. Run L1 up to the save prompt but do **not** send.

> **BEFORE YOU CLICK "Sign".** Same as L1 (compare and approve under the rule). Decision made in advance: after the signature, **download the signed operation**, then close the tab without sending, and put the Ledger **away** (disconnect it) before reopening the page.

Reopen the page, repeat steps 1 and 2 (account check), choose the downloaded file in step 11, Check, Send. Expected: it works with no Ledger connected.

### 6.2 Trezor Model T

Before any case: the starting safety level is Strict and written down (section 4.7). After every Trezor case: read the level back from the **device** (its settings screen or `trezorctl get-features`), write it in the table, and compare with what the page reported. A case where the page says Strict was restored and the device says otherwise is a failure of the procedure's central check.

**T1: real signing, bundler submission, hash display observation, safety restoration.** Fresh account. Authenticating authority = the Trezor authority; replacement = a pasted MetaMask address or a Ledger-derived one.

> **BEFORE YOU CLICK "Authorize" (step 3).** The browser chooser opens: pick the Trezor. The device is unlocked (PIN). Authorizing and reading are not signatures. **Reading addresses on a Strict device may make the page ask, in the page, for consent to a temporary Prompt mode.** Read that consent text; accept only for this throwaway test. Expected on the device, in this order: (a) a confirmation of the safety-checks change to the temporary Prompt mode (a hold-to-confirm in the recorded runs): approve; (b) an **"unknown derivation path" warning** for each derivation at the hardened path: approve **only if the path shown equals the Bunker path you wrote down**; (c) at the end, a confirmation that returns the device to Strict: approve (never reject this one). If the device shows any prompt not in this list, reject it and record it. When the page shows the derived address, compare it with the address you wrote down.

Do steps 1 to 9. Then:

> **BEFORE YOU CLICK "Sign" (step 10).** Have done: section 2, and choose **bundler** (the Trezor holds no ETH). When you click, the page may first ask for consent to the temporary Prompt mode (if it is not already active): read it. On the device, in order: (a) safety change confirmation (approve, as in step 3 above); (b) the unknown-path warning (approve only if the path matches); (c) the **message**: it took 3 screens in the earlier Node runs but its rendering is **not recorded**; read it fully before pressing the approving button, compare with (1) and (3), approve only under the section 5 rule; (d) the confirmation that returns the device to Strict: approve. Record in the table, verbatim as far as you can: the rendering of the message (hex or other), the number of screens, whether complete, and which of (1)/(3)/neither it equalled. Do not unplug. After the signature the page must report whether "Strict was restored and read back": record its wording. Then read the level from the device yourself.

Steps 10 to 12 as for L1 (save prompt, bundler Send, COMPLETE). After the run: Strict read back from the device (table column).

**T2: rejection on the device, safety restoration after a rejection.**

> **BEFORE YOU CLICK "Sign".** Decision made in advance: **reject the message** on the device (the signature request itself), while approving the safety-mode confirmations that bracket it (reject only the message). Expected: the page reports "Declined on the device"; the page restores Strict and reads it back even after the decline (recorded as working in the Node runs). Then click Sign again for the identical plan, approve under the rule. Record the page's wording; read Strict back from the device after each request.

**T3: unplug during signing.**

> **BEFORE YOU CLICK "Sign".** Decision made in advance: approve the safety change and the path warning as in T1, and when the **message** is displayed, **unplug the cable** without pressing anything. Expected: outcome **uncertain**; the page cannot restore Strict explicitly and tells you so, and the device is **blocked in this page** until you acknowledge that you checked its safety setting. Afterwards: re-plug (or power-cycle) the Trezor; read the level from the device: it should be Strict again (the temporary level lives in RAM; verified this way in the recorded runs); only then use the page's "I replugged it and checked its safety setting" acknowledgement. If the device does **not** show Strict after re-plugging, stop and treat it as a finding to resolve before any further use: set Strict on the device itself and verify with `trezorctl get-features`.

**T4: locked or unavailable device.**

> **BEFORE YOU CLICK (T4).** Lock the Trezor (PIN screen) and click **Read addresses** and **Sign** in turn; then also try with Trezor Suite (or another program) holding the device. Expected: explicit page errors, no signature, no change of the safety setting. Reject any prompt the device does show that this document did not announce. Afterwards read the safety level from the device. Record the wording.

## 7. Common checks that are done once per browser run (not per device)

> **BEFORE YOU START the first run in a browser session.** Open the developer tools, Application tab, and note storage: local/session storage, IndexedDB, cookies and caches for the page's origin are expected to stay empty during the whole run. You will look again at the end.

At the end of the run: confirm that the page created no storage entries. A reload after signing and before saving loses the signature (documented in the user guide, section 2e); confirm once that what you observed matches that section.

## 8. MetaMask and other EIP-1193 provider flows

MetaMask here is a software wallet used as the authority's signer through the provider API. This is not hardware evidence and no hardware-backed MetaMask account is covered. Record the MetaMask version. Use a MetaMask profile that holds only throwaway accounts (import the authority's test key into it, or create the account there and make it an authority of the test account).

**M1: real signing.**

> **BEFORE YOU CLICK "Look for browser wallets / Connect" (step 3).** The wallet may ask to connect the page to an account: connect only the authority account, and expect nothing else. If the wallet is not offered to a `file://` page, record that (and use a loopback server mode instead, noting the mode); do not change unrelated wallet settings to make it pass without recording what you changed. The page must show the account as an **active authority**; if it does not, stop.
>
> **BEFORE YOU CLICK "Sign" (step 10).** Have done section 2 and compare the values. MetaMask will show a **message signature request** (the page sent `personal_sign` with the 32-byte hex (2) and the authority address). **Read the entire request before pressing anything**: record exactly what is displayed (the account, the site, and how the message appears: as hex, as text, truncated, with warnings) and compare the displayed value with (1)/(2) and (3). Approve only under the section 5 rule; if MetaMask shows something that is not a signature request for that account (a transaction, a chain switch, a permission request, typed data), **reject** and record it: the page is designed to send none of these. Do not switch account and do not close the wallet while the request is open (that is case M3).

Submit through the bundler, verify (step 12), and confirm that MetaMask was never asked to send a transaction, switch chain, or sign anything but that one message.

**M2: provider decline.**

> **BEFORE YOU CLICK "Sign".** Decision made in advance: **reject** the request in MetaMask. Expected: the page reports "Declined, as reported by the wallet ... NOT proof that no signature exists" (wording of `R2_STATUS.md`), not a plain "nothing was signed". Then click Sign again and approve under the rule.

**M3: account switch during the request.**

> **BEFORE YOU CLICK "Sign".** Decision made in advance: after clicking, while the request is open, **switch the selected MetaMask account** and then approve or reject the open request as you like (record which). Expected: the page reports **uncertain**, never signed, and does not use the returned value (the code watches `accountsChanged` and re-reads the accounts afterwards). Treat the authority as exposed. Record the exact wording.

**M4: locked wallet.**

> **BEFORE YOU CLICK "Sign".** Lock MetaMask first. Click **Sign**. Expected: either a clear "account not available" refusal before any request is sent (the code checks `eth_accounts` first and sends no request if the account is not exposed), or an unlock prompt. Do not enter a password into anything but MetaMask. Record which, and that no signature was produced without your approval.

## 9. Results table template

Fill one row per executed case. **Evidence category** (use exactly one):

* **physical**: a person with the device or wallet performed it and the device/wallet behaviour is observed.
* **mocked**: a scripted fake device, wallet mock or fault-injecting proxy (the recovery application's own tests; never a basis for a hardware claim).
* **headless**: automated headless Chromium against the page without the physical device or real wallet.
* **real-service**: a real geth, EntryPoint v0.9 and bundler in the loop (may be combined with headless or physical; say so).

Header (once): date; tester; repository commit; `recovery.html` SHA-256 (compare with `sha256sum`); deployment mode; browser and version; chain (dev chain or testnet name, chain id); bundler; Ledger firmware and Ethereum app version, blind signing disabled (yes/no); Trezor firmware and starting safety level; MetaMask version.

| Case | Device / wallet (model, versions) | Evidence category | Result (ok / finding) | Page wording (as shown) | Device displayed, verbatim as far as readable (form, screens, complete?) | Equal to (1) / (3) / neither | Computed (1), (3) | Trezor Strict read back from the device | Notes |
|---|---|---|---|---|---|---|---|---|---|
| L1 real signing + display | Ledger Nano S+ | physical + real-service | | | | | | n/a | |
| L2 reject on device | | physical | | | | | | n/a | |
| L3 unplug | | physical | | | | | | n/a | |
| L4a wrong app | | physical | | | | n/a | | n/a | |
| L4b locked | | physical | | | | n/a | | n/a | |
| L5 interrupted + resume | | physical + real-service | | | | | | n/a | |
| T1 real signing + display + safety | Trezor Model T | physical + real-service | | | | | | | |
| T2 reject on device | | physical | | | | | | | |
| T3 unplug | | physical | | | | | | | |
| T4 locked / busy | | physical | | | | n/a | | | |
| M1 real signing | MetaMask (version) | physical (software wallet) + real-service | | | | | | n/a | |
| M2 decline | | physical (software wallet) | | | | n/a | | n/a | |
| M3 account switch | | physical (software wallet) | | | | n/a | | n/a | |
| M4 locked wallet | | physical (software wallet) | | | | n/a | | n/a | |
| Storage check (once per browser run) | n/a | physical (browser) | | | n/a | n/a | n/a | n/a | |
| Software scenarios not repeated here (stale nonce, uncertain submission, exposure, second endpoint, fee replacement, revert, ...) | n/a | headless / real-service / mocked (cite `R3_STATUS.md`) | n/a | n/a | n/a | n/a | n/a | n/a | not repeated per device by design |

Sign off a row only when it was filled in by the person who held the device. Until a row exists, every statement about that behaviour on hardware or in a real wallet remains unverified. A device display that matched neither (1) nor (3), a safety setting that was not Strict after a Trezor run, or a case that could not be completed is a **finding**: report it, do not work around it. What is not tested here and stays unclaimed: other Ledger and Trezor models and versions, hardware-backed MetaMask accounts, other wallets, other browsers and operating systems, public networks, and the operation's meaning on any device screen.
