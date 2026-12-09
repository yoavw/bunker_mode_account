// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {NativeFrames} from "../../src/native/NativeFrames.sol";
import {NativeBunkerModeAccount} from "../../src/native/NativeBunkerModeAccount.sol";

/// @dev exposes the account's EIP-712 digest construction (OpenZeppelin EIP712 domain + NativeFrames.structHash) exactly as verifyNativeV1 uses it
contract DigestHarness is NativeBunkerModeAccount {
    constructor(IEntryPoint ep) NativeBunkerModeAccount(ep) {}

    function digest(uint256 nonce, uint256 maxFee, uint256 maxPriorityFee, NativeFrames.Frame[] memory f)
        external
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(NativeFrames.structHash(nonce, maxFee, maxPriorityFee, f));
    }

    function recover(bytes32 h, bytes calldata sig) external pure returns (address) {
        return _recover(h, sig);
    }
}

/// Cross-implementation checks of the native EIP-712 FrameTransaction digest, both signature kinds and the layout rules against the TypeScript-generated vectors
/// (packages/core/test/vectors/native/native-frames.json, re-checked by Python). Pure logic: this proves agreement, NOT native-client compatibility.
contract NativeFramesVectors is Test {
    string json;
    // the harness lives at the vector account address so that `verifyingContract` and address(this) agree
    DigestHarness harness;
    address constant VECTOR_ACCOUNT = 0x00000000000000000000000000000000000A11cE;

    function setUp() public {
        DigestHarness tmp = new DigestHarness(IEntryPoint(address(0xE9)));
        vm.etch(VECTOR_ACCOUNT, address(tmp).code);
        harness = DigestHarness(payable(VECTOR_ACCOUNT));
        json = vm.readFile("../packages/core/test/vectors/native/native-frames.json");
    }

    function _p(string memory arr, uint256 i, string memory f) private pure returns (string memory) {
        return string.concat(".", arr, "[", vm.toString(i), "].", f);
    }

    function _fp(string memory arr, uint256 i, uint256 j, string memory f) private pure returns (string memory) {
        return string.concat(".", arr, "[", vm.toString(i), "].tx.frames[", vm.toString(j), "].", f);
    }

    /// builds the committed frames of vector `arr[i]` the way an on-chain reader would: dataLength, and keccak of data (frame 0: of the selector only)
    function _frames(string memory arr, uint256 i)
        private
        view
        returns (NativeFrames.Frame[] memory f, bytes4 sel0, bytes4 sel1)
    {
        uint256 n;
        while (vm.keyExistsJson(json, _fp(arr, i, n, "mode"))) ++n;
        f = new NativeFrames.Frame[](n);
        for (uint256 j; j < n; ++j) {
            bytes memory data = vm.parseJsonBytes(json, _fp(arr, i, j, "data"));
            bytes4 sel = data.length >= 4 ? bytes4(data) : bytes4(0);
            if (j == 0) sel0 = sel;
            if (j == 1) sel1 = sel;
            f[j] = NativeFrames.Frame({
                mode: uint8(vm.parseJsonUint(json, _fp(arr, i, j, "mode"))),
                flags: uint8(vm.parseJsonUint(json, _fp(arr, i, j, "flags"))),
                target: vm.parseJsonAddress(json, _fp(arr, i, j, "target")),
                execGasLimit: uint64(vm.parseJsonUint(json, _fp(arr, i, j, "execGasLimit"))),
                stateGasLimit: uint64(vm.parseJsonUint(json, _fp(arr, i, j, "stateGasLimit"))),
                value: vm.parseJsonUint(json, _fp(arr, i, j, "value")),
                dataLength: data.length,
                dataHash: j == 0 ? keccak256(abi.encodePacked(sel)) : keccak256(data)
            });
        }
    }

    function _digestOf(string memory arr, uint256 i)
        private
        returns (bytes32 d, NativeFrames.Frame[] memory f, bytes4 sel0, bytes4 sel1, address sender)
    {
        (f, sel0, sel1) = _frames(arr, i);
        sender = vm.parseJsonAddress(json, string.concat(".", arr, "[", vm.toString(i), "].tx.sender"));
        vm.chainId(vm.parseJsonUint(json, string.concat(".", arr, "[", vm.toString(i), "].tx.chainId")));
        d = harness.digest(
            vm.parseJsonUint(json, string.concat(".", arr, "[", vm.toString(i), "].tx.nonce")),
            vm.parseJsonUint(json, string.concat(".", arr, "[", vm.toString(i), "].tx.maxFee")),
            vm.parseJsonUint(json, string.concat(".", arr, "[", vm.toString(i), "].tx.maxPriorityFee")),
            f
        );
    }

    function test_casesMatchTypeScript() public {
        address account = vm.parseJsonAddress(json, ".account");
        address signer = vm.parseJsonAddress(json, ".testKey.address");
        uint256 n;
        while (vm.keyExistsJson(json, _p("cases", n, "name"))) {
            string memory name = vm.parseJsonString(json, _p("cases", n, "name"));
            (bytes32 d, NativeFrames.Frame[] memory f, bytes4 s0, bytes4 s1, address sender) = _digestOf("cases", n);
            assertEq(d, vm.parseJsonBytes32(json, _p("cases", n, "framesDigest")), name);
            assertEq(uint256(NativeFrames.checkLayout(account, sender, f, s0, s1)), 0, name);
            bytes32 personal = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", d));
            assertEq(personal, vm.parseJsonBytes32(json, _p("cases", n, "personalDigest")), name);
            // both signature kinds recover the test key through the account's shared recovery
            assertEq(harness.recover(d, vm.parseJsonBytes(json, _p("cases", n, "signatureTyped"))), signer, name);
            assertEq(harness.recover(d, vm.parseJsonBytes(json, _p("cases", n, "signaturePersonal"))), signer, name);
            // a typed signature never validates as personal, and vice versa
            bytes memory st = vm.parseJsonBytes(json, _p("cases", n, "signatureTyped"));
            st[64] = bytes1(uint8(st[64]) + 4);
            assertTrue(harness.recover(d, st) != signer, name);
            ++n;
        }
        assertEq(n, 4);
    }

    function test_tamperChangesTheDigest() public {
        bytes32 base = vm.parseJsonBytes32(json, ".baseFramesDigest");
        uint256 n;
        while (vm.keyExistsJson(json, _p("tamper", n, "name"))) {
            string memory name = vm.parseJsonString(json, _p("tamper", n, "name"));
            (bytes32 d, NativeFrames.Frame[] memory f, bytes4 s0, bytes4 s1, address sender) = _digestOf("tamper", n);
            if (sender != VECTOR_ACCOUNT) {
                // the account's EIP-712 domain always uses address(this) as verifyingContract; a different transaction sender is refused by the
                // layout check before any digest is used (TypeScript commits to it as the verifyingContract: the two agree on every accepted transaction)
                assertEq(uint256(NativeFrames.checkLayout(VECTOR_ACCOUNT, sender, f, s0, s1)), 1, name);
            } else {
                assertEq(d, vm.parseJsonBytes32(json, _p("tamper", n, "framesDigest")), name);
            }
            assertTrue(d != base || sender != VECTOR_ACCOUNT, name);
            ++n;
        }
        assertEq(n, 27);
    }

    function test_layoutRejectionsReturnTheDocumentedCodes() public {
        address account = vm.parseJsonAddress(json, ".account");
        uint256 n;
        while (vm.keyExistsJson(json, _p("layoutRejections", n, "name"))) {
            (, NativeFrames.Frame[] memory f, bytes4 s0, bytes4 s1, address sender) = _digestOf("layoutRejections", n);
            assertEq(
                uint256(NativeFrames.checkLayout(account, sender, f, s0, s1)),
                vm.parseJsonUint(json, _p("layoutRejections", n, "code")),
                vm.parseJsonString(json, _p("layoutRejections", n, "name"))
            );
            ++n;
        }
        assertEq(n, 21);
    }

    function test_domainIsNotTheErc4337Domain() public view {
        string memory ds = ".domainSeparation";
        bytes32 native = harness.digest(0, 0, 0, new NativeFrames.Frame[](0));
        (, string memory name, string memory version, uint256 chainId, address vc,,) = harness.eip712Domain();
        assertEq(name, "BunkerModeFrameTransaction");
        assertEq(version, "1");
        assertEq(vc, VECTOR_ACCOUNT);
        assertEq(chainId, block.chainid);
        assertTrue(
            vc != 0x433709009B8330FDa32311DF1C2AFA402eD8D009, "verifying contract is the account, not the EntryPoint"
        );
        assertTrue(native != bytes32(0));
        assertEq(vm.parseJsonString(json, string.concat(ds, ".erc4337.name")), "ERC4337");
    }

    function test_digestBindsChainAndVerifyingContract() public {
        (bytes32 d,,,,) = _digestOf("cases", 0);
        (NativeFrames.Frame[] memory f,,) = _frames("cases", 0);
        uint256 nonce = vm.parseJsonUint(json, ".cases[0].tx.nonce");
        uint256 mf = vm.parseJsonUint(json, ".cases[0].tx.maxFee");
        uint256 mp = vm.parseJsonUint(json, ".cases[0].tx.maxPriorityFee");
        vm.chainId(block.chainid + 1);
        assertTrue(harness.digest(nonce, mf, mp, f) != d, "chain id");
        vm.chainId(block.chainid - 1);
        DigestHarness other = new DigestHarness(IEntryPoint(address(0xE9)));
        assertTrue(other.digest(nonce, mf, mp, f) != d, "verifying contract");
    }

    function test_bounds() public pure {
        assertEq(NativeFrames.ROTATE_STATE_BOUND, 97_920, "one new slot (keys[next])");
        assertEq(NativeFrames.ROTATION_DATA_LENGTH, 68);
    }
}
