// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {SimpleFixture} from "../helpers/SimpleFixture.sol";
import {MockFrameAccount} from "./MockFrameAccount.sol";
import {BunkerAccountFactory} from "../../src/BunkerAccountFactory.sol";
import {NativeBunkerModeAccount} from "../../src/native/NativeBunkerModeAccount.sol";
import {NativeFrames} from "../../src/native/NativeFrames.sol";
import {SimpleBunkerModeAccount} from "../../src/SimpleBunkerModeAccount.sol";

/// Logic tests of the EIP-8141 native entry points with a SIMULATED frame transaction (MockFrameAccount). **This is not native-client evidence**: it checks the
/// Solidity logic (authentication, layout, rotation preconditions, tamper detection, unauthorised invocation, alternation with ERC-4337) on a stock EVM.
/// Real-client tests of the real account belong to tests/native (docs/CHECKLIST.md).
contract NativeAccountTest is SimpleFixture {
    MockFrameAccount acct;
    address next1 = address(0x1001);
    address next2 = address(0x1002);
    address app = address(0xCAFE);

    function setUp() public override {
        super.setUp();
        MockFrameAccount mockImpl = new MockFrameAccount(IEntryPoint(address(ep)));
        BunkerAccountFactory f = new BunkerAccountFactory(address(mockImpl));
        acct = MockFrameAccount(payable(f.createAccount(_initKeys(), bytes32(uint256(31)))));
        ep.depositTo{value: 10 ether}(address(acct));
        vm.deal(address(acct), 1 ether);
    }

    // ---------------------------------------------------------------- building a simulated frame transaction
    function _frames(address signer, address next, bytes memory sig)
        internal
        view
        returns (MockFrameAccount.SF[] memory fr)
    {
        fr = new MockFrameAccount.SF[](3);
        fr[0] = MockFrameAccount.SF(
            1, 3, address(acct), 100_000, 0, 0, abi.encodeWithSelector(NativeFrames.VERIFY_NATIVE_SELECTOR, sig), 0
        );
        fr[1] = MockFrameAccount.SF(
            2,
            0,
            address(acct),
            uint64(NativeFrames.ROTATE_EXEC_BOUND),
            uint64(NativeFrames.ROTATE_STATE_BOUND),
            0,
            abi.encodeWithSelector(NativeFrames.ROTATE_NATIVE_SELECTOR, signer, next),
            0
        );
        fr[2] = MockFrameAccount.SF(2, 0, app, 60_000, 0, 1, "", 0);
    }

    function _committed(MockFrameAccount.SF[] memory fr) internal pure returns (NativeFrames.Frame[] memory c) {
        c = new NativeFrames.Frame[](fr.length);
        for (uint256 i; i < fr.length; ++i) {
            bytes memory d = fr[i].data;
            c[i] = NativeFrames.Frame(
                fr[i].mode,
                fr[i].flags,
                fr[i].target,
                fr[i].execLimit,
                fr[i].stateLimit,
                fr[i].value,
                d.length,
                i == 0 ? keccak256(abi.encodePacked(bytes4(d))) : keccak256(d)
            );
        }
    }

    uint256 constant NONCE = 7;
    uint256 constant MAXFEE = 2_000_000_000_000_000;
    uint256 constant PRIO = 1_000_000_000;

    /// EIP-712 digest of the simulated transaction, built here with plain abi.encode and string type definitions (independent of NativeFrames/OpenZeppelin)
    function _nativeDigest(MockFrameAccount.SF[] memory fr, uint256 nonce, uint256 maxFee, uint256 prio)
        internal
        view
        returns (bytes32)
    {
        bytes32 frameType = keccak256(
            "Frame(uint8 mode,uint8 flags,address target,uint64 execGasLimit,uint64 stateGasLimit,uint256 value,uint256 dataLength,bytes32 dataHash)"
        );
        bytes32 txType = keccak256(
            "FrameTransaction(uint256 nonce,uint256 maxFee,uint256 maxPriorityFee,Frame[] frames)Frame(uint8 mode,uint8 flags,address target,uint64 execGasLimit,uint64 stateGasLimit,uint256 value,uint256 dataLength,bytes32 dataHash)"
        );
        bytes memory all;
        for (uint256 i; i < fr.length; ++i) {
            bytes memory d = fr[i].data;
            bytes32 dh = i == 0 ? keccak256(abi.encodePacked(bytes4(d))) : keccak256(d);
            all = bytes.concat(
                all,
                keccak256(
                    abi.encode(
                        frameType,
                        fr[i].mode,
                        fr[i].flags,
                        fr[i].target,
                        fr[i].execLimit,
                        fr[i].stateLimit,
                        fr[i].value,
                        d.length,
                        dh
                    )
                )
            );
        }
        bytes32 structHash = keccak256(abi.encode(txType, nonce, maxFee, prio, keccak256(all)));
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("BunkerModeFrameTransaction"),
                keccak256("1"),
                block.chainid,
                address(acct)
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    /// builds, signs (with `pk`, signature type `kind`) and installs a frame transaction; returns the signature bytes
    function _installKind(uint256 pk, address next, uint8 kind)
        internal
        returns (bytes memory sig, MockFrameAccount.SF[] memory fr)
    {
        address signer = vm.addr(pk);
        fr = _frames(signer, next, new bytes(65));
        sig = _sigOver(pk, _nativeDigest(fr, NONCE, MAXFEE, PRIO), kind);
        fr = _frames(signer, next, sig); // same lengths: the digest is unchanged by the signature bytes
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, fr);
        acct.simCurrent(0);
    }

    function _install(uint256 pk, address next) internal returns (bytes memory sig, MockFrameAccount.SF[] memory fr) {
        return _installKind(pk, next, TYPED);
    }

    function _verify(bytes memory sig) internal {
        acct.simCurrent(0);
        vm.prank(address(0xaa));
        acct.verifyNativeV1(sig);
    }

    function _nrotate(address signer, address next) internal {
        acct.simStatus(0, 1);
        acct.simCurrent(1);
        vm.prank(address(acct), address(acct));
        acct.rotateNativeV1(signer, next);
    }

    // ---------------------------------------------------------------- happy paths
    function test_native_rotation_endToEnd() public {
        (bytes memory sig,) = _install(ROT_PK, next1);
        _verify(sig);
        assertEq(acct.approvedScope(), 3, "approved execution and payment");
        assertEq(acct.keys(rot), 1, "VERIFY wrote nothing");
        assertEq(acct.keys(next1), 0);
        _nrotate(rot, next1);
        assertEq(acct.keys(rot), 2);
        assertEq(acct.keys(next1), 1);
        assertEq(acct.keys(emg), 1);
    }

    /// Additional retirement is ordinary application execution: a self-call of `retireKeys` from a SENDER frame (msg.sender == the account).
    function test_native_additionalRetirementIsAnOrdinaryApplicationCall() public {
        (bytes memory s1,) = _install(EMG_PK, next1);
        _verify(s1);
        _nrotate(emg, next1);
        address[] memory r = new address[](3);
        r[0] = address(0x2001); // never used 0 -> 2
        r[1] = rot; // active 1 -> 2
        r[2] = emg; // the authenticating signer, already retired by the rotation frame: 2 -> 2
        vm.prank(address(acct), address(acct));
        acct.retireKeys(r);
        assertEq(acct.keys(address(0x2001)), 2);
        assertEq(acct.keys(rot), 2);
        assertEq(acct.keys(emg), 2);
        assertEq(acct.keys(next1), 1, "the replacement is untouched");
        // not callable from the frame entry point, a key or anybody else
        address[3] memory callers = [address(0xaa), next1, address(this)];
        for (uint256 i; i < 3; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(SimpleBunkerModeAccount.NotSelf.selector, callers[i]));
            acct.retireKeys(r);
        }
    }

    // ---------------------------------------------------------------- fail closed / dormant
    function test_native_failsClosedOutsideFrameTransactions() public {
        (bytes memory sig,) = _install(ROT_PK, next1);
        acct.simOff(); // every introspection read halts: ordinary transaction / pre-activation
        vm.prank(address(0xaa));
        vm.expectRevert(NativeBunkerModeAccount.NotInFrameContext.selector);
        acct.verifyNativeV1(sig);
        vm.prank(address(acct), address(acct));
        vm.expectRevert(NativeBunkerModeAccount.NotInFrameContext.selector);
        acct.rotateNativeV1(rot, next1);
        assertEq(acct.keys(rot), 1);
        assertEq(acct.keys(next1), 0);
    }

    function test_native_verify_onlyFromTheFrameEntryPoint() public {
        (bytes memory sig,) = _install(ROT_PK, next1);
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.NotFrameEntryPoint.selector, address(this)));
        acct.verifyNativeV1(sig);
        vm.prank(address(ep));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.NotFrameEntryPoint.selector, address(ep)));
        acct.verifyNativeV1(sig);
    }

    // ---------------------------------------------------------------- tamper: every committed aspect invalidates authentication
    function _expectVerifyFails(bytes memory sig) internal {
        uint256 before = acct.approveCalls();
        acct.simCurrent(0);
        vm.prank(address(0xaa));
        vm.expectRevert();
        acct.verifyNativeV1(sig);
        assertEq(acct.approveCalls(), before, "approval must not be reachable");
    }

    function test_native_tamper_afterSigning_everyField() public {
        (bytes memory sig, MockFrameAccount.SF[] memory fr) = _install(ROT_PK, next1);
        // each case mutates ONE aspect of the installed transaction and must fail
        for (uint256 k; k < 14; ++k) {
            MockFrameAccount.SF[] memory t = new MockFrameAccount.SF[](fr.length);
            for (uint256 i; i < fr.length; ++i) t[i] = fr[i];
            uint256 nonce = NONCE;
            uint256 maxFee = MAXFEE;
            uint256 prio = PRIO;
            if (k == 0) nonce += 1;
            if (k == 1) maxFee += 1;
            if (k == 2) prio += 1;
            if (k == 3) t[2].flags = 4;
            if (k == 4) t[2].target = address(0xBAD);
            if (k == 5) t[2].value = 2;
            if (k == 6) t[2].data = hex"01";
            if (k == 7) t[2].execLimit += 1;
            if (k == 8) t[2].stateLimit = 1;
            if (k == 9) t[2].mode = 0;
            if (k == 10) t[1].execLimit += 1;
            if (k == 11) t[1].stateLimit += 1;
            if (k == 12) {
                t[1].data = abi.encodeWithSelector(NativeFrames.ROTATE_NATIVE_SELECTOR, rot, address(0x1003));
            }
            if (k == 13) t[0].execLimit += 1;
            acct.simSet(address(acct), nonce, maxFee, prio, 0, t);
            _expectVerifyFails(sig);
        }
        // frame order / count
        MockFrameAccount.SF[] memory sw = new MockFrameAccount.SF[](3);
        sw[0] = fr[0];
        sw[1] = fr[2];
        sw[2] = fr[1];
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, sw);
        _expectVerifyFails(sig);
        MockFrameAccount.SF[] memory more = new MockFrameAccount.SF[](4);
        for (uint256 i; i < 3; ++i) more[i] = fr[i];
        more[3] = fr[2];
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, more);
        _expectVerifyFails(sig);
        // another chain id
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, fr);
        vm.chainId(block.chainid + 1);
        _expectVerifyFails(sig);
    }

    // ---------------------------------------------------------------- signatures and key states
    function test_native_signature_andKeyStateRules() public {
        (bytes memory sig,) = _install(ROT_PK, next1);
        // wrong signer key (not the one named in frame 1)
        (bytes memory other,) = _install(_pkOf(5), next1);
        // _install named vm.addr(_pkOf(5)) as signer in frame 1 but that key is not active
        _expectVerifyFails(other);
        (sig,) = _install(ROT_PK, next1);
        // high-s, bad v, bad length
        bytes memory hs = bytes.concat(sig);
        bytes32 s_ = bytes32(uint256(0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0) + 1);
        for (uint256 i; i < 32; ++i) hs[32 + i] = s_[i];
        _expectVerifyFails(hs);
        for (uint256 x; x < 256; ++x) {
            if (x == 27 || x == 28 || x == 31 || x == 32) continue;
            bytes memory bv = bytes.concat(sig);
            bv[64] = bytes1(uint8(x));
            _expectVerifyFails(bv);
        }
        _expectVerifyFails(abi.encodePacked(sig, hex"00"));
        _expectVerifyFails(new bytes(64));
        // replacement signer already active / signer == replacement / zero replacement
        (bytes memory a1,) = _install(ROT_PK, emg);
        _expectVerifyFails(a1);
        (bytes memory a2,) = _install(ROT_PK, rot);
        _expectVerifyFails(a2);
        assertEq(acct.keys(rot), 1);
    }

    function test_native_replay_afterRotationFails() public {
        (bytes memory sig,) = _install(ROT_PK, next1);
        _verify(sig);
        _nrotate(rot, next1);
        _expectVerifyFails(sig); // signer is retired now
        acct.simStatus(0, 1);
        acct.simCurrent(1);
        vm.prank(address(acct), address(acct));
        vm.expectRevert(NativeBunkerModeAccount.NativeAuthenticationFailed.selector);
        acct.rotateNativeV1(rot, next1);
    }

    // ---------------------------------------------------------------- layout restrictions reach the account
    function test_native_layoutRestrictions() public {
        (bytes memory sig, MockFrameAccount.SF[] memory fr) = _install(ROT_PK, next1);
        MockFrameAccount.SF[] memory t = new MockFrameAccount.SF[](4);
        // a deploy frame before VERIFY
        t[0] = MockFrameAccount.SF(0, 0, address(0x4e59), 100_000, 0, 0, "", 0);
        for (uint256 i; i < 3; ++i) t[i + 1] = fr[i];
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, t);
        acct.simCurrent(1);
        vm.prank(address(0xaa));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.LayoutRejected.selector, uint8(4)));
        acct.verifyNativeV1(sig); // VERIFY is not frame 0: index check (current frame 1) trips first or layout code 4
    }

    function test_native_blobsAndWrongTxTypeRejected() public {
        (bytes memory sig, MockFrameAccount.SF[] memory fr) = _install(ROT_PK, next1);
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 1, fr);
        _expectVerifyFails(sig);
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, fr);
        acct.simType(2);
        _expectVerifyFails(sig);
    }

    // ---------------------------------------------------------------- rotation entry point: context checks
    function test_native_rotate_contextRejections() public {
        (bytes memory sig,) = _install(ROT_PK, next1);
        _verify(sig);
        acct.simStatus(0, 1);
        acct.simCurrent(1);
        // msg.sender not the account
        vm.prank(address(0xBEEF), address(acct));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.RotationContextRejected.selector, uint8(1)));
        acct.rotateNativeV1(rot, next1);
        // tx.origin not the account (this is what an ERC-4337 execute self-call looks like)
        vm.prank(address(acct), address(0xB00D1E));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.RotationContextRejected.selector, uint8(2)));
        acct.rotateNativeV1(rot, next1);
        // wrong frame index
        acct.simCurrent(2);
        vm.prank(address(acct), address(acct));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.RotationContextRejected.selector, uint8(4)));
        acct.rotateNativeV1(rot, next1);
        acct.simCurrent(0);
        vm.prank(address(acct), address(acct));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.RotationContextRejected.selector, uint8(4)));
        acct.rotateNativeV1(rot, next1);
        // frame 0 did not succeed / is not our verifyNativeV1
        acct.simCurrent(1);
        acct.simStatus(0, 0);
        vm.prank(address(acct), address(acct));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.RotationContextRejected.selector, uint8(6)));
        acct.rotateNativeV1(rot, next1);
        assertEq(acct.keys(rot), 1);
        assertEq(acct.keys(next1), 0);
    }

    function test_native_rotate_argumentsMustBeExactlyTheCommittedFrameBytes() public {
        (bytes memory sig,) = _install(ROT_PK, next1);
        _verify(sig);
        acct.simStatus(0, 1);
        acct.simCurrent(1);
        // same context, DIFFERENT arguments than frame 1 carries (the call being executed is not the committed frame)
        // a frame 1 whose data is longer than the call (here: the withdrawn retire-list encoding appended) is not the call being executed
        MockFrameAccount.SF[] memory longer = _frames(rot, next1, sig);
        longer[1].data = bytes.concat(longer[1].data, bytes32(0));
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, longer);
        acct.simStatus(0, 1);
        acct.simCurrent(1);
        vm.prank(address(acct), address(acct));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.RotationContextRejected.selector, uint8(7)));
        acct.rotateNativeV1(rot, next1);
        (sig,) = _install(ROT_PK, next1);
        acct.simStatus(0, 1);
        acct.simCurrent(1);
        vm.prank(address(acct), address(acct));
        vm.expectRevert(abi.encodeWithSelector(NativeBunkerModeAccount.RotationContextRejected.selector, uint8(8)));
        acct.rotateNativeV1(rot, address(0x1003)); // same length, different bytes
        assertEq(acct.keys(next1), 0);
    }

    // ---------------------------------------------------------------- ERC-4337 interplay
    function test_erc4337_cannotInvokeTheNativeRotation_andIsUnaffectedByDormantNativeCode() public {
        acct.simOff(); // dormant native code: no simulated frame transaction
        // an authorised ERC-4337 operation tries to rotate through the native entry point from inside its execution
        PackedUserOperation memory op = _signed(
            _op(
                address(acct),
                _cd(
                    next1,
                    address(acct),
                    0,
                    abi.encodeWithSelector(NativeFrames.ROTATE_NATIVE_SELECTOR, rot, address(0x1003))
                )
            ),
            ROT_PK
        );
        vm.recordLogs();
        _handle(op);
        (bool ok,) = _lastSuccess();
        assertFalse(ok, "the inner native rotation reverted");
        assertEq(acct.keys(address(0x1003)), 0, "no native rotation happened");
        assertEq(acct.keys(rot), 2, "the 4337 rotation itself persisted (validation-time)");
        assertEq(acct.keys(next1), 1);
    }

    function test_alternating_4337_and_native_sameAccountSameStorage() public {
        address k1 = vm.addr(_pkOf(11));
        _handle(_signed(_op(address(acct), _cd(k1, app, 1, "")), ROT_PK));
        assertEq(acct.keys(k1), 1);
        // native rotation signed by k1 (personal_sign type this time): k1 -> k2
        address k2 = vm.addr(_pkOf(12));
        (bytes memory sig,) = _installKind(_pkOf(11), k2, PERSONAL);
        _verify(sig);
        _nrotate(k1, k2);
        assertEq(acct.keys(k1), 2);
        assertEq(acct.keys(k2), 1);
        // 4337 again, signed by k2
        address k3 = vm.addr(_pkOf(13));
        acct.simOff();
        _handle(_signed(_op(address(acct), _cd(k3, app, 1, "")), _pkOf(12)));
        assertEq(acct.keys(k2), 2);
        assertEq(acct.keys(k3), 1);
        assertEq(acct.keys(emg), 1, "emergency key untouched throughout");
        assertEq(acct.keys(rot), 2);
    }

    function test_native_bothSignatureTypesAuthenticateTheSameTransaction() public {
        for (uint8 kind = 0; kind < 2; ++kind) {
            (bytes memory sig,) = _installKind(ROT_PK, next1, kind);
            _verify(sig);
            assertEq(acct.approvedScope(), 3);
        }
        // the typed signature does not validate when relabelled personal and vice versa
        (bytes memory typed,) = _installKind(ROT_PK, next1, TYPED);
        typed[64] = bytes1(uint8(typed[64]) + 4);
        _expectVerifyFails(typed);
    }

    function test_native_domainSeparatedFromErc4337() public {
        // a signature over an ERC-4337 userOpHash of this account must not authenticate a frame transaction, and vice versa
        (, MockFrameAccount.SF[] memory fr) = _install(ROT_PK, next1);
        PackedUserOperation memory op = _op(address(acct), _cd(next1, app, 1, ""));
        bytes memory sig4337 = _sigOver(ROT_PK, ep.getUserOpHash(op), TYPED);
        fr = _frames(rot, next1, sig4337);
        acct.simSet(address(acct), NONCE, MAXFEE, PRIO, 0, fr);
        _expectVerifyFails(sig4337);
        // and a native signature does not validate an ERC-4337 operation
        (bytes memory nsig,) = _install(ROT_PK, next1);
        op.signature = nsig;
        acct.simOff();
        bytes32 oh = ep.getUserOpHash(op);
        vm.prank(address(ep));
        assertEq(acct.validateUserOp(op, oh, 0), 1);
    }
}
