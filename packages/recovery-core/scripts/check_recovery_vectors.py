#!/usr/bin/env python3
"""Independent Python cross-check for packages/recovery-core (shares no code with TypeScript or Solidity).
Re-derives from first principles and compares with the checked-in vectors / fixtures:
  1. EntryPoint v0.9 userOpHash (EIP-712) for every case of packages/core/test/vectors/userop-hash.json (paymaster signature and EIP-7702 initCode handling),
  2. signature recovery (v 27/28/31/32, strict low-s rules) for packages/core/test/vectors/signature-types.json,
  3. calldata encodings: rotateAndExecute(address,(address,uint256,bytes)[]), retireKeys(address[]), addKeys(address[]) against the vectors' calldata and own encoders,
  4. keystore v3 decryption (hashlib.scrypt / pbkdf2_hmac, AES-128-CTR via pycryptodome, keccak MAC) of the checked-in THROW-AWAY keystores in test/fixtures/,
  5. the CREATE2 counterfactual account address of test/fixtures/descriptor-counterfactual.json (offline recomputation, embedded ERC1967Proxy creation code), and
  6. src/known-implementations.json: the masked runtime code hashes of the account, factory and proxy and the proxy creation code are recomputed from contracts/out
     (immutable regions zeroed) and the canonical EntryPoint hash from tests/bundler/env/genesis.json (skipped with a notice when contracts/out is absent).
  7. (R2a) the `bunker-recovery-operation/1` format: for the Python-GENERATED vector test/fixtures/operation-signed-py.json AND the TypeScript-written test/fixtures/operation-signed-ts.json it recomputes
     the rotateAndExecute/addKeys/retireKeys calldata from the plan lists, the userOpHash, the canonical plan JSON and plan hash (keccak256 of the canonical text, FORMATS.md section 6) and recovers the signature
     to plan.authenticator; and it decrypts the TypeScript-written keystore export test/fixtures/keystore-export-n17.json (scrypt N=2^17, r=8, p=1: the writer parameters).
Needs: eth-keys, eth-hash[pycryptodome]; PYTHONPATH=/tmp/pydeps in the development sandbox. `--generate-fixtures` rewrites the throw-away keystores (deterministic)."""
import hashlib, json, pathlib, sys
from eth_hash.auto import keccak
from eth_keys import keys
from Crypto.Cipher import AES
from Crypto.Util import Counter

ROOT = pathlib.Path(__file__).resolve().parent.parent
VEC = ROOT.parent / "core" / "test" / "vectors"
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
w = lambda n: n.to_bytes(32, "big")
addr = lambda a: bytes.fromhex(a[2:]).rjust(32, b"\0")
hx = lambda s: bytes.fromhex(s[2:])

TYPEHASH = keccak(b"PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)")
DOMAIN_TH = keccak(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
MAGIC = bytes.fromhex("22e325a297439656")

def pm_signed(pmd):
    if len(pmd) < 62 or pmd[-8:] != MAGIC: return pmd
    sl = int.from_bytes(pmd[-10:-8], "big")
    assert sl <= len(pmd) - 62, "invalid paymaster signature length"
    if sl == 0: return pmd
    return pmd[: len(pmd) - (sl + 10)] + MAGIC

def init_hash(ic, delegate):
    first20 = (ic + b"\0" * 20)[:20] if len(ic) < 20 else ic[:20]
    if len(ic) >= 2 and first20 == bytes.fromhex("7702") + b"\0" * 18:
        return keccak(bytes.fromhex(delegate[2:]) + (ic[20:] if len(ic) > 20 else b""))
    return keccak(ic)

def user_op_hash(op, chain, ep, delegate="0x" + "00" * 20):
    sh = keccak(TYPEHASH + addr(op["sender"]) + w(int(op["nonce"])) + init_hash(hx(op["initCode"]), delegate) + keccak(hx(op["callData"])) + hx(op["accountGasLimits"]) + w(int(op["preVerificationGas"])) + hx(op["gasFees"]) + keccak(pm_signed(hx(op["paymasterAndData"]))))
    ds = keccak(DOMAIN_TH + keccak(b"ERC4337") + keccak(b"1") + w(chain) + addr(ep))
    return keccak(b"\x19\x01" + ds + sh)

def recover(h, sig):
    if len(sig) != 65: return None
    r, s, v = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:64], "big"), sig[64]
    if v not in (27, 28, 31, 32) or r == 0 or s == 0 or r >= N or s > N // 2: return None
    d = h
    if v > 30: d = keccak(b"\x19Ethereum Signed Message:\n32" + h); v -= 4
    try: return keys.Signature(vrs=(v - 27, r, s)).recover_public_key_from_msg_hash(d).to_address().lower()
    except Exception: return None

# ---- ABI encoders written from the Solidity ABI spec ---------------------------------------------------------------------------------
def enc_bytes(b): return w(len(b)) + b + b"\0" * (-len(b) % 32)
def enc_addr_array(a): return w(len(a)) + b"".join(addr(x) for x in a)
def enc_calls(calls):
    # dynamic array of dynamic tuples (address,uint256,bytes)
    elems = [addr(c[0]) + w(c[1]) + w(96) + enc_bytes(c[2]) for c in calls]
    head, off = b"", 32 * len(elems)
    for e in elems: head += w(off); off += len(e)
    return w(len(calls)) + head + b"".join(elems)
SEL_ROT = keccak(b"rotateAndExecute(address,(address,uint256,bytes)[])")[:4]
SEL_RET = keccak(b"retireKeys(address[])")[:4]
SEL_ADD = keccak(b"addKeys(address[])")[:4]
def enc_rotate(nxt, calls): return SEL_ROT + addr(nxt) + w(64) + enc_calls(calls)
def enc_retire(a): return SEL_RET + w(32) + enc_addr_array(a)
def enc_add(a): return SEL_ADD + w(32) + enc_addr_array(a)

# ---- keystore v3 --------------------------------------------------------------------------------------------------------------------
def ks_derive(ks, password):
    c = ks["crypto"]; p = c["kdfparams"]; salt = bytes.fromhex(p["salt"])
    if c["kdf"] == "scrypt": return hashlib.scrypt(password.encode(), salt=salt, n=p["n"], r=p["r"], p=p["p"], dklen=p["dklen"], maxmem=2**31 - 1)
    assert c["kdf"] == "pbkdf2" and p["prf"] == "hmac-sha256"
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt, p["c"], p["dklen"])
def ks_decrypt(ks, password):
    c = ks["crypto"]; dk = ks_derive(ks, password); ct = bytes.fromhex(c["ciphertext"])
    if keccak(dk[16:32] + ct) != bytes.fromhex(c["mac"]): raise ValueError("MAC mismatch")
    ctr = Counter.new(128, initial_value=int(c["cipherparams"]["iv"], 16))
    return AES.new(dk[:16], AES.MODE_CTR, counter=ctr).decrypt(ct)
def ks_make(pk, password, kdf, salt, iv, uuid, **kp):
    ks = {"version": 3, "id": uuid, "address": keys.PrivateKey(pk).public_key.to_address()[2:].lower(), "crypto": {"cipher": "aes-128-ctr", "ciphertext": "", "cipherparams": {"iv": iv.hex()}, "kdf": kdf, "kdfparams": {**kp, "dklen": 32, "salt": salt.hex()}, "mac": ""}}
    if kdf == "pbkdf2": ks["crypto"]["kdfparams"]["prf"] = "hmac-sha256"
    dk = ks_derive(ks, password)
    ctr = Counter.new(128, initial_value=int.from_bytes(iv, "big"))
    ct = AES.new(dk[:16], AES.MODE_CTR, counter=ctr).encrypt(pk)
    ks["crypto"]["ciphertext"] = ct.hex(); ks["crypto"]["mac"] = keccak(dk[16:32] + ct).hex()
    return ks
FIXTURES = [  # throw-away keys and passwords: public, used ONLY by tests
    ("keystore-scrypt-r8p1.json", bytes.fromhex("7a" * 32), "test-password-1", "scrypt", dict(n=16384, r=8, p=1)),
    ("keystore-scrypt-r1p4.json", bytes.fromhex("7b" * 32), "test-password-2", "scrypt", dict(n=16384, r=1, p=4)),
    ("keystore-scrypt-n17-r8p1.json", bytes.fromhex("7d" * 32), "test-password-4", "scrypt", dict(n=131072, r=8, p=1)),   # the parameters writers use (FORMATS.md section 1)
    ("keystore-pbkdf2.json", bytes.fromhex("7c" * 32), "test-password-3", "pbkdf2", dict(c=100000)),
]
CF_FACTORY = "0x" + "fa" * 20; CF_IMPL = "0x" + "1b" * 20
CF_KEYS = ["0x" + "11" * 20, "0x" + "22" * 20]; CF_SALT = "0x" + keccak(b"bunker-mode/account/v1/family=0/index=0").hex()
def counterfactual_address(factory, impl, keys_, salt):
    k = json.loads((ROOT / "src" / "known-implementations.json").read_text())
    init = keccak(b"initialize(address[])")[:4] + w(32) + enc_addr_array(keys_)
    ctor = addr(impl) + w(64) + enc_bytes(init)
    return "0x" + keccak(b"\xff" + hx(factory) + hx(salt) + keccak(hx(k["proxy"]["creationCode"]) + ctor))[12:].hex()
def descriptor_fixture():
    acct = counterfactual_address(CF_FACTORY, CF_IMPL, CF_KEYS, CF_SALT)
    return {"format": "bunker-recovery-descriptor/1", "createdAt": "2026-12-10T12:00:00Z", "origin": {"tool": "python-fixture", "version": "1"},
            "chain": {"chainId": 1337}, "factory": CF_FACTORY, "account": acct, "implementation": {"address": CF_IMPL},
            "counterfactual": {"salt": CF_SALT, "initialKeys": CF_KEYS}, "derivation": {"spec": 2, "family": 0, "index": 0},
            "authorities": [{"address": CF_KEYS[0], "kind": "derived", "role": "rotating", "path": "m/44'/60'/0'/9999'/1337'/0'/1'/0'"}, {"address": CF_KEYS[1], "kind": "external", "label": "cold storage"}],
            "hints": {"highWater": {"rotating": 0}, "observedAtBlock": 1, "complete": False}, "extensions": {"anything": [1, 2, {"x": "y"}]}}

# ---- R2a: operation artifact (docs/recovery/FORMATS.md section 6) -----------------------------------------------------------------------------------------
def checksum(a):
    h = a.lower().replace("0x", ""); d = keccak(h.encode()).hex()
    return "0x" + "".join(c.upper() if c.isalpha() and int(d[i], 16) >= 8 else c for i, c in enumerate(h))
def canonical(v):
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, int):
        assert v >= 0; return str(v)
    if isinstance(v, str): return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list): return "[" + ",".join(canonical(x) for x in v) + "]"
    if isinstance(v, dict): return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canonical(v[k]) for k in sorted(v)) + "}"
    raise TypeError(type(v))
q = lambda s: hex(int(s, 16))
def plan_body(a):
    b, o, p = a["binding"], a["operation"], a["plan"]
    return {"format": "bunker-recovery-plan/1",
            "binding": {"chainId": b["chainId"], "genesisHash": b["genesisHash"].lower(), "entryPoint": b["entryPoint"].lower(), "account": b["account"].lower(), **({"factory": b["factory"].lower()} if "factory" in b else {})},
            "operation": {"sender": o["sender"].lower(), "nonce": q(o["nonce"]), "callData": o["callData"].lower(), "callGasLimit": q(o["callGasLimit"]), "verificationGasLimit": q(o["verificationGasLimit"]),
                          "preVerificationGas": q(o["preVerificationGas"]), "maxFeePerGas": q(o["maxFeePerGas"]), "maxPriorityFeePerGas": q(o["maxPriorityFeePerGas"]), "initCode": "0x", "paymasterAndData": "0x"},
            "userOpHash": a["userOpHash"].lower(),
            "plan": {"authenticator": p["authenticator"].lower(), "replacements": [{"address": r["address"].lower(), "method": r["method"], **({"path": r["path"]} if "path" in r else {})} for r in p["replacements"]],
                     "additions": [x.lower() for x in p["additions"]], "retirements": [x.lower() for x in p["retirements"]], "pinnedBlock": q(p["pinnedBlock"]), "pinnedBlockHash": p["pinnedBlockHash"].lower()}}
def op_fields(a):
    o = a["operation"]
    return {"sender": o["sender"], "nonce": int(o["nonce"], 16), "initCode": "0x", "callData": o["callData"],
            "accountGasLimits": "0x" + ((int(o["verificationGasLimit"], 16) << 128) | int(o["callGasLimit"], 16)).to_bytes(32, "big").hex(), "preVerificationGas": int(o["preVerificationGas"], 16),
            "gasFees": "0x" + ((int(o["maxPriorityFeePerGas"], 16) << 128) | int(o["maxFeePerGas"], 16)).to_bytes(32, "big").hex(), "paymasterAndData": "0x"}
def verify_operation_artifact(a, name):
    b, o, p = a["binding"], a["operation"], a["plan"]; assert a["format"] == "bunker-recovery-operation/1", name
    calls = ([(o["sender"], 0, enc_add(p["additions"]))] if p["additions"] else []) + ([(o["sender"], 0, enc_retire(p["retirements"]))] if p["retirements"] else [])
    assert o["sender"].lower() == b["account"].lower(), name + ": sender"
    assert enc_rotate(p["replacements"][0]["address"], calls) == hx(o["callData"]), name + ": callData re-encoding"
    assert [r["address"].lower() for r in p["replacements"][1:]] == [x.lower() for x in p["additions"]], name + ": replacements[1:] are the additions"
    h = user_op_hash(op_fields(a), b["chainId"], b["entryPoint"]); assert "0x" + h.hex() == a["userOpHash"].lower(), name + ": userOpHash"
    body = canonical(plan_body(a)); assert "0x" + keccak(body.encode()).hex() == p["planHash"].lower(), name + ": planHash over the canonical body"
    if "signature" in o:
        sig = hx(o["signature"]); assert len(sig) == 65 and sig[64] in (31, 32), name + ": account-format signature"
        assert recover(h, sig) == p["authenticator"].lower(), name + ": signature recovers to the authenticator"
PY_VECTOR = dict(chain=1337, genesis="0x" + "0a" * 32, ep="0x433709009B8330FDa32311DF1C2AFA402eD8D009", account="0x" + "00" * 17 + "acc001", factory="0x" + "00" * 17 + "fac001", authKey=bytes.fromhex("5a" * 32),
                 replKey=bytes.fromhex("5b" * 32), addKey=bytes.fromhex("5c" * 32), retKey=bytes.fromhex("5d" * 32), nonce=3, call=0x30d40, ver=0x1d4c0, pre=0xea60, maxFee=3_500_000_000, tip=1_500_000_000, block=0x3e8)
def py_operation_vector():
    v = PY_VECTOR; A = lambda k: checksum(keys.PrivateKey(k).public_key.to_address()); account = checksum(v["account"])
    auth, repl, add, ret = A(v["authKey"]), A(v["replKey"]), A(v["addKey"]), A(v["retKey"])
    calls = [(account, 0, enc_add([add])), (account, 0, enc_retire([ret]))]
    op = {"sender": account, "nonce": v["nonce"], "initCode": "0x", "callData": "0x" + enc_rotate(repl, calls).hex(), "accountGasLimits": "0x" + ((v["ver"] << 128) | v["call"]).to_bytes(32, "big").hex(),
          "preVerificationGas": v["pre"], "gasFees": "0x" + ((v["tip"] << 128) | v["maxFee"]).to_bytes(32, "big").hex(), "paymasterAndData": "0x"}
    h = user_op_hash(op, v["chain"], v["ep"]); digest = keccak(b"\x19Ethereum Signed Message:\n32" + h)
    s = keys.PrivateKey(v["authKey"]).sign_msg_hash(digest); sig = s.r.to_bytes(32, "big") + s.s.to_bytes(32, "big") + bytes([31 + s.v])
    hx_ = lambda n: hex(n)
    art = {"format": "bunker-recovery-operation/1", "createdAt": "2026-12-10T00:00:00Z", "origin": {"tool": "python-fixture", "version": "1"},
           "binding": {"chainId": v["chain"], "genesisHash": v["genesis"], "entryPoint": v["ep"], "account": account, "factory": checksum(v["factory"])},
           "operation": {"sender": account, "nonce": hx_(v["nonce"]), "callData": op["callData"], "callGasLimit": hx_(v["call"]), "verificationGasLimit": hx_(v["ver"]), "preVerificationGas": hx_(v["pre"]), "maxFeePerGas": hx_(v["maxFee"]),
                         "maxPriorityFeePerGas": hx_(v["tip"]), "initCode": "0x", "paymasterAndData": "0x", "signature": "0x" + sig.hex()},
           "userOpHash": "0x" + h.hex(),
           "plan": {"planHash": "", "authenticator": auth, "replacements": [{"address": repl, "method": "pasted"}, {"address": add, "method": "hardware", "path": "m/44'/60'/0'/9999'/1337'/0'/1'/0'"}], "additions": [add], "retirements": [ret], "pinnedBlock": hx_(v["block"]), "pinnedBlockHash": "0x" + "22" * 32},
           "extensions": {}}
    art["plan"]["planHash"] = "0x" + keccak(canonical(plan_body(art)).encode()).hex()
    return art

def generate():
    d = ROOT / "test" / "fixtures"; d.mkdir(parents=True, exist_ok=True)
    (d / "operation-signed-py.json").write_text(json.dumps(py_operation_vector(), indent=2) + "\n"); print("wrote operation-signed-py.json")
    for i, (name, pk, pw, kdf, kp) in enumerate(FIXTURES):
        ks = ks_make(pk, pw, kdf, hashlib.sha256(name.encode()).digest(), hashlib.sha256(b"iv" + name.encode()).digest()[:16], "00000000-0000-4000-8000-00000000000%d" % i, **kp)
        (d / name).write_text(json.dumps(ks, indent=1) + "\n"); print("wrote", name, ks["address"])
    (d / "descriptor-counterfactual.json").write_text(json.dumps(descriptor_fixture(), indent=1) + "\n"); print("wrote descriptor-counterfactual.json")

def known_implementations():
    out = ROOT.parent.parent / "contracts" / "out"
    if not out.exists(): print("python: contracts/out absent: known-implementations check skipped"); return 0
    k = json.loads((ROOT / "src" / "known-implementations.json").read_text())
    def masked(art, name):
        a = json.loads((out / art).read_text()); code = bytearray(bytes.fromhex(a["deployedBytecode"]["object"][2:]))
        for refs in (a["deployedBytecode"].get("immutableReferences") or {}).values():
            for r in refs: code[r["start"]:r["start"] + r["length"]] = b"\0" * r["length"]
        return "0x" + keccak(bytes(code)).hex(), len(code), a
    for key, art in (("account", "SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json"), ("factory", "BunkerAccountFactory.sol/BunkerAccountFactory.json"), ("proxy", "ERC1967Proxy.sol/ERC1967Proxy.json")):
        h, n, a = masked(art, key)
        assert h == k[key]["codeHashMasked"] and n == k[key]["codeLength"], "known-implementations " + key
        if key == "proxy": assert a["bytecode"]["object"] == k["proxy"]["creationCode"], "proxy creation code"
    g = json.loads((ROOT.parent.parent / "tests" / "bundler" / "env" / "genesis.json").read_text())
    ep = [v for kk, v in g["alloc"].items() if kk.lower() == "433709009b8330fda32311df1c2afa402ed8d009"][0]["code"]
    assert "0x" + keccak(bytes.fromhex(ep[2:] if ep.startswith("0x") else ep)).hex() == k["entryPointCanonical"]["codeHash"], "canonical EntryPoint hash"
    return 4

def main():
    if "--generate-fixtures" in sys.argv: generate(); return
    uh = json.loads((VEC / "userop-hash.json").read_text())
    for c in uh["cases"]:
        got = "0x" + user_op_hash(c["userOp"], c["chainId"], uh["entryPoint"], c["eip7702Delegate"]).hex()
        assert got == c["userOpHash"], "userOpHash: " + c["name"]
    sv = json.loads((VEC / "signature-types.json").read_text())
    active = {sv["keys"][k]["address"].lower() for k in sv["initialActiveKeys"]}
    assert hx(sv["rotateAndExecuteSelector"]) == SEL_ROT
    for o in sv["ops"]:
        h = user_op_hash(o["userOp"], sv["chainId"], sv["entryPoint"]); assert "0x" + h.hex() == o["userOpHash"], o["name"]
        for f in ("signatureTyped", "signaturePersonal"): assert recover(h, hx(o[f])) == sv["keys"][o["signer"]]["address"].lower(), f + o["name"]
        # re-encode the operation's calldata from its parameters and compare with the vector
        calls = [(c["target"], int(c["value"]), hx(c["data"])) for c in o["calls"]]
        assert enc_rotate(o["next"], calls) == hx(o["userOp"]["callData"]), "rotateAndExecute encoding: " + o["name"]
    for c in sv["signatureCases"]:
        h = user_op_hash(c["userOp"], sv["chainId"], sv["entryPoint"]); assert "0x" + h.hex() == c["userOpHash"], c["name"]
        r = recover(h, hx(c["userOp"]["signature"])); ok = r is not None and r in active
        assert (c["expect"] == "valid") == ok, "signature case " + c["name"]
    # retire/add encodings: self-consistency against known-good ABI layout of two lists
    a1, a2 = "0x" + "11" * 20, "0x" + "22" * 20
    assert enc_retire([a1, a2]).hex() == SEL_RET.hex() + (w(32) + w(2) + addr(a1) + addr(a2)).hex()
    assert enc_add([a1]).hex() == SEL_ADD.hex() + (w(32) + w(1) + addr(a1)).hex()
    nki = known_implementations()
    nks = 0
    for name, pk, pw, kdf, kp in FIXTURES:
        ks = json.loads((ROOT / "test" / "fixtures" / name).read_text())
        got = ks_decrypt(ks, pw); assert got == pk, "keystore " + name
        assert keys.PrivateKey(got).public_key.to_address()[2:].lower() == ks["address"], "address " + name
        try: ks_decrypt(ks, pw + "x"); raise SystemExit("wrong password accepted: " + name)
        except ValueError: pass
        nks += 1
    # R2a: operation artifact: the Python-generated vector (must equal what Python generates now) and the TypeScript-written one, both verified from first principles
    fxd = ROOT / "test" / "fixtures"
    py_art = json.loads((fxd / "operation-signed-py.json").read_text()); assert py_art == py_operation_vector(), "operation-signed-py.json is stale: run --generate-fixtures"
    verify_operation_artifact(py_art, "operation-signed-py.json"); verify_operation_artifact(json.loads((fxd / "operation-signed-ts.json").read_text()), "operation-signed-ts.json")
    kx = json.loads((fxd / "keystore-export-n17.json").read_text()); kp = kx["crypto"]["kdfparams"]
    assert kx["crypto"]["kdf"] == "scrypt" and (kp["n"], kp["r"], kp["p"], kp["dklen"]) == (131072, 8, 1, 32) and len(kp["salt"]) == 32 and len(kx["crypto"]["cipherparams"]["iv"]) == 32, "keystore export writer parameters"
    kk = ks_decrypt(kx, "r2a-fixture-password"); assert kk == bytes.fromhex("7e" * 32) and keys.PrivateKey(kk).public_key.to_address()[2:].lower() == kx["address"], "keystore export decrypts to the fixture key"
    try: ks_decrypt(kx, "wrong"); raise SystemExit("wrong password accepted: keystore export")
    except ValueError: pass
    fx = json.loads((ROOT / "test" / "fixtures" / "descriptor-counterfactual.json").read_text())
    assert fx == descriptor_fixture(), "descriptor fixture: counterfactual account must equal the independent CREATE2 computation"
    print(f"python: recovery vectors OK: {len(uh['cases'])} userOpHash cases, {len(sv['ops'])} ops x 2 signature kinds + calldata re-encoding, {len(sv['signatureCases'])} signature cases, retire/add encodings, {nks} keys + operation artifacts + keystore exporttores decrypted (wrong password refused), {nki} known-implementation hashes recomputed from the artifacts, counterfactual CREATE2 account of the descriptor fixture re-derived")
if __name__ == "__main__": main()
