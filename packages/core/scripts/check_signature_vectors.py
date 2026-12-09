#!/usr/bin/env python3
"""Independent check of test/vectors/signature-types.json (ERC-4337 signature types, Safe convention, and rotation calldata).
Own keccak (eth-hash), own ABI/EIP-712 encoding of the EntryPoint v0.9 userOpHash, own strict signature parser, own calldata rules,
recovery via eth-keys. Re-derives EVERY expected outcome from the account's specification and compares. Shares no code with TypeScript or Solidity.
Needs: eth-keys, eth-hash[pycryptodome]."""
import json, pathlib
from eth_hash.auto import keccak
from eth_keys import keys

N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
def w(n): return n.to_bytes(32, "big")
def addr(a): return bytes.fromhex(a[2:]).rjust(32, b"\0")
def hx(s): return bytes.fromhex(s[2:])

TYPEHASH = keccak(b"PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)")
DOMAIN_TH = keccak(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
def user_op_hash(op, chain, ep):
    pmd = hx(op["paymasterAndData"]); assert len(pmd) == 0, "vectors use no paymaster"
    sh = keccak(TYPEHASH + addr(op["sender"]) + w(int(op["nonce"])) + keccak(hx(op["initCode"])) + keccak(hx(op["callData"])) + hx(op["accountGasLimits"]) + w(int(op["preVerificationGas"])) + hx(op["gasFees"]) + keccak(pmd))
    ds = keccak(DOMAIN_TH + keccak(b"ERC4337") + keccak(b"1") + w(chain) + addr(ep))
    return keccak(b"\x19\x01" + ds + sh)

def parse_sig(sig):
    if len(sig) != 65: return None
    r, s, v = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:64], "big"), sig[64]
    if v not in (27, 28, 31, 32): return None
    if r == 0 or s == 0 or r >= N or s > N // 2: return None
    return r, s, v

def recover(h, sig):
    p = parse_sig(sig)
    if p is None: return None
    r, s, v = p
    d = h
    if v > 30:
        d = keccak(b"\x19Ethereum Signed Message:\n32" + h); v -= 4
    try:
        return keys.Signature(vrs=(v - 27, r, s)).recover_public_key_from_msg_hash(d).to_address().lower()
    except Exception:
        return None

SEL = keccak(b"rotateAndExecute(address,(address,uint256,bytes)[])")[:4]
def outcome(cd, signer, active):
    """What the account does with this calldata and recovered signer: 'valid', 'failed' (SIG_VALIDATION_FAILED) or 'revert' (MalformedOperation or the ABI decoder's plain revert).
    Order as on chain: the structure is checked first (revert), then the signature and the key states (failed)."""
    if len(cd) < 4 + 0x40 or cd[:4] != SEL: return "revert"
    word0 = int.from_bytes(cd[4:36], "big")
    if word0 >> 160: return "revert"                                  # dirty address bits
    if signer is None or signer not in active: return "failed"
    nxt = "0x%040x" % word0
    if nxt == "0x" + "00" * 20 or nxt in active: return "failed"      # next must be non-zero and never used (none of the initial keys is)
    return "valid"

def main():
    v = json.loads((pathlib.Path(__file__).resolve().parent.parent / "test" / "vectors" / "signature-types.json").read_text())
    assert hx(v["rotateAndExecuteSelector"]) == SEL
    active = {v["keys"][k]["address"].lower() for k in v["initialActiveKeys"]}
    for k in ("rot", "emg"):
        assert keys.PrivateKey(hx(v["keys"][k]["privateKey"])).public_key.to_address().lower() == v["keys"][k]["address"].lower()
    chain, ep = v["chainId"], v["entryPoint"]
    for o in v["ops"]:
        h = user_op_hash(o["userOp"], chain, ep); assert "0x" + h.hex() == o["userOpHash"], "userOpHash: " + o["name"]
        for kind, f, lo in (("typed", "signatureTyped", 27), ("personal", "signaturePersonal", 31)):
            sig = hx(o[f]); assert sig[64] in (lo, lo + 1), kind
            assert recover(h, sig) == v["keys"][o["signer"]]["address"].lower(), f"{kind}: " + o["name"]
            assert outcome(hx(o["userOp"]["callData"]), recover(h, sig), active) == "valid", "outcome: " + o["name"]
    for c in v["signatureCases"]:
        h = user_op_hash(c["userOp"], chain, ep); assert "0x" + h.hex() == c["userOpHash"], c["name"]
        got = outcome(hx(c["userOp"]["callData"]), recover(h, hx(c["userOp"]["signature"])), active)
        assert got == c["expect"], f"signature case {c['name']}: {got}"
    for c in v["callDataCases"]:
        h = user_op_hash(c["userOp"], chain, ep); assert "0x" + h.hex() == c["userOpHash"], c["name"]
        got = outcome(hx(c["userOp"]["callData"]), recover(h, hx(c["userOp"]["signature"])), active)
        assert got == c["expect"], f"callData case {c['name']}: {got} != {c['expect']}"
    print(f"python: signature vectors OK: {len(v['ops'])} ops x 2 signature kinds, {len(v['signatureCases'])} signature cases, {len(v['callDataCases'])} callData cases (hash, recovery and outcome re-derived)")

if __name__ == "__main__":
    main()
