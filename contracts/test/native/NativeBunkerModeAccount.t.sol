// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseAccount} from "account-abstraction/core/BaseAccount.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {SimpleFixture} from "../helpers/SimpleFixture.sol";
import {SimpleBunkerModeAccountTest} from "../SimpleBunkerModeAccount.t.sol";
import {SimpleBunkerModeAccountFuzzTest} from "../SimpleBunkerModeAccountFuzz.t.sol";
import {SimpleBunkerModeAccountGasTest} from "../SimpleBunkerModeAccountGas.t.sol";
import {SimpleBunkerModeAccount} from "../../src/SimpleBunkerModeAccount.sol";
import {NativeBunkerModeAccount} from "../../src/native/NativeBunkerModeAccount.sol";

/// The ENTIRE ERC-4337 suite of the minimal account, re-run unchanged against the combined implementation
/// (same tests, `_newImpl` overridden): the native extension must not change any ERC-4337 behaviour.
contract NativeBunkerModeAccountErc4337Test is SimpleBunkerModeAccountTest {
    function _newImpl() internal override returns (SimpleBunkerModeAccount) {
        return new NativeBunkerModeAccount(IEntryPoint(address(ep)));
    }
}

contract NativeBunkerModeAccountErc4337FuzzTest is SimpleBunkerModeAccountFuzzTest {
    function _newImpl() internal override returns (SimpleBunkerModeAccount) {
        return new NativeBunkerModeAccount(IEntryPoint(address(ep)));
    }
}

/// ERC-4337 gas of the COMBINED implementation (informational; same path as the minimal one, larger code)
contract NativeBunkerModeAccountGasTest is SimpleBunkerModeAccountGasTest {
    function _newImpl() internal override returns (SimpleBunkerModeAccount) {
        return new NativeBunkerModeAccount(IEntryPoint(address(ep)));
    }
}

/// Upgrades between the minimal and the combined implementation, in both directions, through authenticated ERC-4337 operations.
contract NativeUpgradeTest is SimpleFixture {
    NativeBunkerModeAccount nativeImpl;
    SimpleBunkerModeAccount a;

    function setUp() public override {
        super.setUp();
        nativeImpl = new NativeBunkerModeAccount(IEntryPoint(address(ep)));
        a = _newAccount();
    }

    function _upgradeOp(uint256 pk, address next, address to)
        internal
        view
        returns (PackedUserOperation memory)
    {
        return _signed(
            _op(
                address(a),
                _cd(next, address(a), 0, abi.encodeWithSignature("upgradeToAndCall(address,bytes)", to, ""))
            ),
            pk
        );
    }

    function _implOf(address acct) internal view returns (address) {
        return
            address(uint160(uint256(vm.load(acct, 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc))));
    }

    function _hasNative(address addr) internal returns (bool) {
        (bool ok, bytes memory ret) = addr.call(abi.encodeWithSignature("verifyNativeV1(bytes)", bytes("")));
        assertFalse(ok);
        // combined: reverts with NotFrameEntryPoint(caller); minimal: no such function and no fallback, empty revert data
        return ret.length == 36 && bytes4(ret) == NativeBunkerModeAccount.NotFrameEntryPoint.selector;
    }

    function test_minimalToCombinedAndBack_preservesAddressStateAndHashes() public {
        address addr = address(a);
        address k1 = vm.addr(_pkOf(1));
        address k2 = vm.addr(_pkOf(2));
        address k3 = vm.addr(_pkOf(3));
        address k4 = vm.addr(_pkOf(4));
        assertFalse(_hasNative(addr));
        assertEq(_implOf(addr), address(impl));

        // state first: a registered ERC-1271 hash, a rotation, a retired never-used key (retireKeys, execution-time)
        BaseAccount.Call[] memory first = new BaseAccount.Call[](2);
        first[0] = BaseAccount.Call(addr, 0, abi.encodeCall(SimpleBunkerModeAccount.addSignedHash, (keccak256("m"))));
        first[1] = BaseAccount.Call(addr, 0, abi.encodeCall(SimpleBunkerModeAccount.retireKeys, (_list1(address(0x2001)))));
        _handle(_signed(_op(addr, _cd(k1, first)), ROT_PK));

        // 1) minimal -> combined, authorised by the emergency key (which rotates in the same operation)
        _handle(
            _signed(
                _op(
                    addr,
                    _cd(
                        k2,
                        addr,
                        0,
                        abi.encodeWithSignature("upgradeToAndCall(address,bytes)", address(nativeImpl), "")
                    )
                ),
                EMG_PK
            )
        );
        assertEq(_implOf(addr), address(nativeImpl), "now the combined implementation");
        assertEq(address(a), addr, "same address");
        assertTrue(_hasNative(addr));
        _expect(addr, 2, 2, 1, 1, 0, 2);

        // 2) ordinary ERC-4337 operation on the combined implementation, then combined -> minimal, signed by k1 (personal_sign type)
        _handle(
            _signed(
                _op(
                    addr,
                    _cd(
                        k3,
                        addr,
                        0,
                        abi.encodeWithSignature("upgradeToAndCall(address,bytes)", address(impl), "")
                    )
                ),
                _pkOf(1),
                PERSONAL
            )
        );
        assertEq(_implOf(addr), address(impl), "back to the minimal implementation");
        assertFalse(_hasNative(addr));
        _expect(addr, 2, 2, 2, 1, 1, 2);

        // 3) the account keeps working on the minimal implementation with the keys that survived both upgrades
        _handle(_signed(_op(addr, _cd(k4, address(0xCAFE), 1, "")), _pkOf(2)));
        assertEq(a.keys(k2), 2);
        assertEq(a.keys(k4), 1);
        assertEq(address(0xCAFE).balance, 1);
        // retired keys stay retired across implementations: a retired key's operation is refused on both
        assertEq(_validate(a, _signed(_op(addr, _cd(address(0x9999), address(0xCAFE), 1, "")), ROT_PK)), 1);
        assertEq(_validate(a, _signed(_op(addr, _cd(address(0x9999), address(0xCAFE), 1, "")), _pkOf(1))), 1);
    }

    function test_addedKeysSurviveUpgradesBetweenMinimalAndCombined() public {
        address addr = address(a);
        address k1 = vm.addr(_pkOf(1));
        address k2 = vm.addr(_pkOf(2));
        address k3 = vm.addr(_pkOf(3));
        address added = vm.addr(_pkOf(5));
        // add a key and move to the combined implementation in one authenticated execution
        BaseAccount.Call[] memory c = new BaseAccount.Call[](2);
        c[0] = BaseAccount.Call(addr, 0, abi.encodeCall(SimpleBunkerModeAccount.addKeys, (_list1(added))));
        c[1] = BaseAccount.Call(addr, 0, abi.encodeWithSignature("upgradeToAndCall(address,bytes)", address(nativeImpl), ""));
        _handle(_signed(_op(addr, _cd(k1, c)), ROT_PK));
        assertEq(_implOf(addr), address(nativeImpl));
        assertEq(a.keys(added), 1, "added key survived minimal -> combined");
        // on the combined implementation addKeys is the same shared function; then back to minimal with the added key authenticating
        BaseAccount.Call[] memory d = new BaseAccount.Call[](2);
        d[0] = BaseAccount.Call(addr, 0, abi.encodeCall(SimpleBunkerModeAccount.addKeys, (_list1(address(0x4001)))));
        d[1] = BaseAccount.Call(addr, 0, abi.encodeWithSignature("upgradeToAndCall(address,bytes)", address(impl), ""));
        _handle(_signed(_op(addr, _cd(k2, d)), _pkOf(5)));
        assertEq(_implOf(addr), address(impl));
        assertEq(a.keys(added), 2, "the added key authenticated once and was rotated");
        assertEq(a.keys(address(0x4001)), 1, "key added on the combined implementation survived combined -> minimal");
        assertEq(a.keys(k2), 1);
        // a retired key cannot be re-added on either implementation
        vm.prank(addr);
        vm.expectRevert(abi.encodeWithSelector(SimpleBunkerModeAccount.InvalidKey.selector, added));
        a.addKeys(_list1(added));
        k3;
    }

    /// exact expected statuses (0 never, 1 active, 2 retired) of the keys used by the upgrade test, plus the ERC-1271 hash
    function _expect(address addr, uint8 rotS, uint8 emgS, uint8 k1S, uint8 k2S, uint8 k3S, uint8 r1S) internal view {
        SimpleBunkerModeAccount x = SimpleBunkerModeAccount(payable(addr));
        assertEq(x.keys(rot), rotS, "rot");
        assertEq(x.keys(emg), emgS, "emg");
        assertEq(x.keys(vm.addr(_pkOf(1))), k1S, "k1");
        assertEq(x.keys(vm.addr(_pkOf(2))), k2S, "k2");
        assertEq(x.keys(vm.addr(_pkOf(3))), k3S, "k3");
        assertEq(x.keys(address(0x2001)), r1S, "retired never-used key");
        assertTrue(x.signed(keccak256("m")), "ERC-1271 hash preserved");
        assertEq(x.isValidSignature(keccak256("m"), ""), bytes4(0x1626ba7e));
    }

    function test_upgradeToCombinedWithoutAuthorisationFails() public {
        vm.prank(rot);
        vm.expectRevert(abi.encodeWithSelector(SimpleBunkerModeAccount.NotSelf.selector, rot));
        a.upgradeToAndCall(address(nativeImpl), "");
    }
}
