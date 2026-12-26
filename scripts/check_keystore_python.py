#!/usr/bin/env python3
"""Independent check of Web3 Secret Storage v3 keystores written by the TypeScript code (docs/recovery/FORMATS.md section 1).

Uses only hashlib.scrypt / hashlib.pbkdf2_hmac + pycryptodome (AES-CTR) + eth_hash (keccak) + eth_keys (address): nothing from the TypeScript implementation.
  python3 scripts/check_keystore_python.py FILE PASSWORD EXPECTED_ADDRESS     one keystore
  python3 scripts/check_keystore_python.py --manifest tests/recovery-portability/fixtures/manifest.json
  python3 scripts/check_keystore_python.py --gen-vector scrypt|pbkdf2 KEYHEX PASSWORD [N]   print a deterministic known-answer keystore (fixed salt/IV)
Environment: PYTHONPATH must provide eth_hash, eth_keys, Crypto (e.g. PYTHONPATH=/tmp/pydeps). Exit status 1 on any failure.
"""
import hashlib, json, os, sys
from pathlib import Path

for p in os.environ.get('PYTHONPATH', '').split(os.pathsep):
    if p and p not in sys.path: sys.path.insert(0, p)
from Crypto.Cipher import AES
from Crypto.Util import Counter
from eth_hash.auto import keccak
from eth_keys import keys

def kdf_key(c, password: bytes) -> bytes:
    p = c['kdfparams']; salt = bytes.fromhex(p['salt'])
    if c['kdf'] == 'scrypt':
        assert p['dklen'] == 32
        return hashlib.scrypt(password, salt=salt, n=p['n'], r=p['r'], p=p['p'], dklen=p['dklen'], maxmem=2**31 - 1)
    if c['kdf'] == 'pbkdf2':
        assert p['prf'] == 'hmac-sha256'
        return hashlib.pbkdf2_hmac('sha256', password, salt, p['c'], p['dklen'])
    raise ValueError('unsupported kdf')

def decrypt(ks: dict, password: str) -> bytes:
    c = ks['crypto']; assert ks['version'] == 3 and c['cipher'] == 'aes-128-ctr'
    dk = kdf_key(c, password.encode('utf-8')); ct = bytes.fromhex(c['ciphertext'])
    if keccak(dk[16:32] + ct).hex() != c['mac']: raise ValueError('MAC mismatch (wrong password or corrupt file)')
    ctr = Counter.new(128, initial_value=int(c['cipherparams']['iv'], 16))
    return AES.new(dk[:16], AES.MODE_CTR, counter=ctr).decrypt(ct)

def address_of(key: bytes) -> str: return keys.PrivateKey(key).public_key.to_checksum_address()

def check_file(path, password, expected, expect_params=None) -> list:
    errs = []; ks = json.loads(Path(path).read_text())
    if expect_params:
        kp = ks['crypto']['kdfparams']
        if ks['crypto']['kdf'] != 'scrypt' or any(kp.get(k) != v for k, v in expect_params.items()): errs.append(f'{path}: writer parameters differ from {expect_params}: {kp}')
        if len(kp['salt']) != 32 or len(ks['crypto']['cipherparams']['iv']) != 32: errs.append(f'{path}: salt/iv are not 16 bytes')
    try:
        key = decrypt(ks, password)
    except Exception as e:
        return errs + [f'{path}: {e}']
    a = address_of(key)
    if a.lower() != expected.lower(): errs.append(f'{path}: derived {a}, expected {expected}')
    if 'address' in ks and ks['address'].lower().replace('0x', '') != a.lower()[2:]: errs.append(f'{path}: file address field {ks["address"]} differs from the derived address')
    try: decrypt(ks, password + 'x'); errs.append(f'{path}: a WRONG password was accepted')
    except ValueError: pass
    return errs

def gen_vector(kind, keyhex, password, n):
    key = bytes.fromhex(keyhex.replace('0x', '')); salt = bytes(range(16)); iv = bytes(range(16, 32))
    kdfparams = {'dklen': 32, 'n': n, 'r': 8, 'p': 1, 'salt': salt.hex()} if kind == 'scrypt' else {'c': n, 'dklen': 32, 'prf': 'hmac-sha256', 'salt': salt.hex()}
    c = {'kdf': kind, 'kdfparams': kdfparams}
    dk = kdf_key(c, password.encode())
    ct = AES.new(dk[:16], AES.MODE_CTR, counter=Counter.new(128, initial_value=int.from_bytes(iv, 'big'))).encrypt(key)
    return {'version': 3, 'id': '00000000-0000-4000-8000-000000000000', 'address': address_of(key).lower()[2:], 'crypto': {'cipher': 'aes-128-ctr', 'ciphertext': ct.hex(), 'cipherparams': {'iv': iv.hex()}, 'kdf': kind, 'kdfparams': kdfparams, 'mac': keccak(dk[16:32] + ct).hex()}}

def main(argv):
    if argv[:1] == ['--gen-vector']:
        print(json.dumps(gen_vector(argv[1], argv[2], argv[3], int(argv[4]) if len(argv) > 4 else (131072 if argv[1] == 'scrypt' else 262144)))); return 0
    errs = []; n = 0
    if argv[:1] == ['--manifest']:
        mp = Path(argv[1]); m = json.loads(mp.read_text()); base = mp.parent
        for e in m['keystores']:
            n += 1; errs += check_file(base / e['file'], e['password'], e['address'], e.get('expectScrypt'))
        for e in m.get('rawKeys', []):
            n += 1; raw = (base / e['file']).read_text().strip(); k = bytes.fromhex(raw[2:] if raw.startswith('0x') else raw)
            if len(k) != 32 or address_of(k).lower() != e['address'].lower(): errs.append(f'{e["file"]}: raw key does not derive {e["address"]}')
    else:
        n = 1; errs += check_file(argv[0], argv[1], argv[2], {'n': 131072, 'r': 8, 'p': 1, 'dklen': 32})
    for e in errs: print('FAIL', e)
    print(f'{"FAIL" if errs else "PASS"}: {n} file(s) checked with hashlib.scrypt/pbkdf2 + pycryptodome AES-CTR + keccak')
    return 1 if errs else 0
sys.exit(main(sys.argv[1:]))
