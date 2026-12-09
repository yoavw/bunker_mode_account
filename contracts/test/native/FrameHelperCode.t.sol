// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FrameHelperCode} from "../../src/native/FrameHelperCode.sol";

/// The helper's creation code embedded in the account must be exactly the build output of contracts/src/native/yul/FrameHelper.yul
/// (solc 0.8.28 --strict-assembly --optimize). Review the Yul source; this test ties the review to the deployed bytes.
contract FrameHelperCodeTest is Test {
    function test_embeddedCodeEqualsYulBuildOutput() public view {
        string memory built = vm.readFile("src/native/yul/FrameHelper.bin");
        assertEq(vm.toString(FrameHelperCode.CREATION), string.concat("0x", vm.trim(built)));
    }

    function test_helperHasNoStorageNoCallsNoValueOpcodesInItsRuntime() public {
        bytes memory code = FrameHelperCode.CREATION;
        address h;
        assembly {
            h := create(0, add(code, 0x20), mload(code))
        }
        bytes memory rt = h.code;
        assertGt(rt.length, 0);
        // static scan of the runtime: skip PUSH data; none of SSTORE, SLOAD, CALL, CALLCODE, DELEGATECALL, STATICCALL, CREATE, CREATE2, SELFDESTRUCT, LOG*, TSTORE, TLOAD may occur
        for (uint256 i; i < rt.length;) {
            uint8 op = uint8(rt[i]);
            assertTrue(
                op != 0x55 && op != 0x54 && op != 0xf1 && op != 0xf2 && op != 0xf4 && op != 0xfa && op != 0xf0
                    && op != 0xf5 && op != 0xff && (op < 0xa0 || op > 0xa4) && op != 0x5d && op != 0x5c,
                "helper contains a state, call, create or log opcode"
            );
            i += (op >= 0x60 && op <= 0x7f) ? 2 + (op - 0x60) : 1;
        }
    }

    function test_helperRevertsOnUnknownOperationsAndOutsideFrameTransactions() public {
        bytes memory code = FrameHelperCode.CREATION;
        address h;
        assembly {
            h := create(0, add(code, 0x20), mload(code))
        }
        (bool ok,) = h.call{gas: 100_000}(hex"09");
        assertFalse(ok, "unknown op reverts");
        (ok,) = h.call{gas: 100_000}(abi.encodePacked(uint8(1), uint256(2)));
        assertFalse(ok, "TXPARAM halts outside a frame transaction (invalid opcode on this EVM)");
        (ok,) = h.call{gas: 100_000}(abi.encodePacked(uint8(5), uint256(0), uint256(0), uint256(3)));
        assertFalse(ok, "APPROVE halts outside a frame transaction");
        (ok,) = h.call{gas: 100_000}(abi.encodePacked(uint8(4), uint256(0), uint256(0), uint256(0x20000), uint256(0)));
        assertFalse(ok, "oversized copy rejected before any opcode");
    }
}
