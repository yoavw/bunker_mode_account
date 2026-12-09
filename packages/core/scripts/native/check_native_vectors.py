#!/usr/bin/env python3
"""Independent check of test/vectors/native/native-frames.json (EIP-8141 native extension, docs/native/EIP8141_DESIGN.md): its own EIP-712 encoder for the
FrameTransaction digest (standard hashing spec, no custom bunker digest), its own layout rules, keccak via eth-hash (pycryptodome), recovery via eth-keys. Shares no code with the
TypeScript or Solidity implementations. Needs: pip install eth-keys eth-hash[pycryptodome]."""
import json, sys, pathlib
from eth_hash.auto import keccak
from eth_keys import keys


def w(n: int) -> bytes: return n.to_bytes(32, "big")
def addr(a: str) -> bytes: return bytes.fromhex(a[2:]).rjust(32, b"\0")

FRAME_TH = keccak(b"Frame(uint8 mode,uint8 flags,address target,uint64 execGasLimit,uint64 stateGasLimit,uint256 value,uint256 dataLength,bytes32 dataHash)")
TX_TH = keccak(b"FrameTransaction(uint256 nonce,uint256 maxFee,uint256 maxPriorityFee,Frame[] frames)Frame(uint8 mode,uint8 flags,address target,uint64 execGasLimit,uint64 stateGasLimit,uint256 value,uint256 dataLength,bytes32 dataHash)")
DOMAIN_TH = keccak(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")

def frames_digest(tx: dict) -> bytes:
    """Standard EIP-712 hashStruct (array of structs = keccak of the concatenated struct hashes), domain {BunkerModeFrameTransaction, 1, chainId, sender}."""
    hs = b""
    for i, f in enumerate(tx["frames"]):
        data = bytes.fromhex(f["data"][2:])
        hs += keccak(FRAME_TH + w(f["mode"]) + w(f["flags"]) + addr(f["target"]) + w(int(f["execGasLimit"])) + w(int(f["stateGasLimit"])) + w(int(f["value"])) + w(len(data)) + keccak(data[:4] if i == 0 else data))
    sh = keccak(TX_TH + w(int(tx["nonce"])) + w(int(tx["maxFee"])) + w(int(tx["maxPriorityFee"])) + keccak(hs))
    ds = keccak(DOMAIN_TH + keccak(b"BunkerModeFrameTransaction") + keccak(b"1") + w(int(tx["chainId"])) + addr(tx["sender"]))
    return keccak(b"\x19\x01" + ds + sh)

def personal(h: bytes) -> bytes:
    return keccak(b"\x19Ethereum Signed Message:\n32" + h)

VERIFY_SEL = keccak(b"verifyNativeV1(bytes)")[:4]
ROTATE_SEL = keccak(b"rotateNativeV1(address,address)")[:4]
def layout(tx: dict, account: str, limits) -> int:
    f = tx["frames"]; eq = lambda a, b: a.lower() == b.lower()
    d = lambda x: bytes.fromhex(x["data"][2:])
    if not eq(tx["sender"], account): return 1
    if len(f) < 2: return 2
    if len(f) > 2 + limits["maxAppFrames"]: return 3
    v, r = f[0], f[1]
    if v["mode"] != 1: return 4
    if v["flags"] != 3: return 5
    if not eq(v["target"], account): return 6
    if int(v["value"]) != 0: return 7
    if int(v["stateGasLimit"]) != 0: return 20
    if len(d(v)) < 4 or d(v)[:4] != VERIFY_SEL: return 8
    if r["mode"] != 2: return 9
    if r["flags"] != 0: return 10
    if not eq(r["target"], account): return 11
    if int(r["value"]) != 0: return 12
    L = len(d(r))
    if L != 4 + 64 or d(r)[:4] != ROTATE_SEL: return 13
    if int(r["execGasLimit"]) < limits["rotateExecBound"]: return 15
    if int(r["stateGasLimit"]) < int(limits["slotStateGas"]): return 16
    app = 0
    for x in f[2:]:
        if x["mode"] not in (0, 2): return 17
        if x["flags"] & ~4: return 18
        app += len(d(x))
    if app > limits["maxAppDataBytes"]: return 19
    return 0

def main():
    p = pathlib.Path(__file__).resolve().parent.parent.parent / "test" / "vectors" / "native" / "native-frames.json"
    v = json.loads(p.read_text()); lim = v["limits"]
    assert VERIFY_SEL.hex() == v["selectors"]["verifyNativeV1"][2:] and ROTATE_SEL.hex() == v["selectors"]["rotateNativeV1"][2:]
    for c in v["cases"]:
        d = frames_digest(c["tx"]); assert "0x" + d.hex() == c["framesDigest"], "digest: " + c["name"]
        assert "0x" + personal(d).hex() == c["personalDigest"], "personal digest: " + c["name"]
        for field, dig, lo in (("signatureTyped", d, 27), ("signaturePersonal", personal(d), 31)):
            sig = bytes.fromhex(c[field][2:]); assert sig[64] in (lo, lo + 1), field
            vv = sig[64] - 27 - (4 if lo == 31 else 0)
            rec = keys.Signature(vrs=(vv, int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:64], "big"))).recover_public_key_from_msg_hash(dig).to_checksum_address()
            assert rec.lower() == v["testKey"]["address"].lower(), field + ": " + c["name"]
        assert layout(c["tx"], v["account"], lim) == 0 == c["layout"], "layout: " + c["name"]
    # domain separation: the native domain separator differs from the ERC-4337 one for the same chain
    ds = v["domainSeparation"]
    ds4337 = keccak(DOMAIN_TH + keccak(b"ERC4337") + keccak(b"1") + w(int(ds["chainId"])) + addr(ds["erc4337"]["verifyingContract"]))
    assert "0x" + ds4337.hex() == ds["erc4337DomainSeparator"]
    dsnative = keccak(DOMAIN_TH + keccak(b"BunkerModeFrameTransaction") + keccak(b"1") + w(int(ds["chainId"])) + addr(ds["native"]["verifyingContract"]))
    assert dsnative != ds4337
    base = v["baseFramesDigest"]
    for t in v["tamper"]:
        d = "0x" + frames_digest(t["tx"]).hex(); assert d == t["framesDigest"] and d != base, "tamper: " + t["name"]
    for r in v["layoutRejections"]:
        assert layout(r["tx"], v["account"], lim) == r["code"], "layout rejection: " + r["name"]
    print(f"python: native vectors OK: {len(v['cases'])} cases (EIP-712 digest, both signature kinds, layout), {len(v['tamper'])} tamper cases, {len(v['layoutRejections'])} layout rejections")

if __name__ == "__main__":
    main()
