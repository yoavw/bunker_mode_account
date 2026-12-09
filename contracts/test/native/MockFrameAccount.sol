// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {NativeBunkerModeAccount} from "../../src/native/NativeBunkerModeAccount.sol";

/// @dev TEST ONLY. Replaces the Yul helper by a SIMULATED frame transaction so the Solidity logic of the native entry points can be tested on a stock EVM.
///      Mocked introspection is NOT evidence of native-client compatibility (tests/native on a real client is). The simulation is kept in ordinary storage of the
///      proxy, outside the account's ERC-7201 namespace.
contract MockFrameAccount is NativeBunkerModeAccount {
    struct SF {
        uint8 mode;
        uint8 flags;
        address target;
        uint64 execLimit;
        uint64 stateLimit;
        uint256 value;
        bytes data;
        uint256 status;
    }

    bool public sim; // false = "not a frame transaction": every helper read halts (as the opcodes do)
    SF[] internal f;
    uint256 public cur;
    address public txSender;
    uint256 public txNonce;
    uint256 public txMaxFee;
    uint256 public txMaxPrio;
    uint256 public blobs;
    uint256 public txType; // set by simSet (an initializer would live in the implementation, not the proxy)
    uint256 public approvedScope;
    uint256 public approveCalls;

    constructor(IEntryPoint ep) NativeBunkerModeAccount(ep) {}

    function simSet(
        address sender,
        uint256 nonce,
        uint256 maxFee,
        uint256 maxPrio,
        uint256 blobCount,
        SF[] calldata frames
    ) external {
        sim = true;
        txType = 6;
        txSender = sender;
        txNonce = nonce;
        txMaxFee = maxFee;
        txMaxPrio = maxPrio;
        blobs = blobCount;
        delete f;
        for (uint256 i; i < frames.length; ++i) f.push(frames[i]);
    }

    function simCurrent(uint256 i) external {
        cur = i;
    }

    function simType(uint256 t) external {
        txType = t;
    }

    function simOff() external {
        sim = false;
    }

    function simStatus(uint256 i, uint256 st) external {
        f[i].status = st;
    }

    function _helper(uint8 op, uint256 a, uint256 b, uint256 c, uint256 d)
        internal
        view
        override
        returns (bytes memory)
    {
        if (!sim) revert NotInFrameContext();
        if (op == 1) {
            if (a == 0) return abi.encode(txType);
            if (a == 1) return abi.encode(txNonce);
            if (a == 2) return abi.encode(uint256(uint160(txSender)));
            if (a == 3) return abi.encode(txMaxPrio);
            if (a == 4) return abi.encode(txMaxFee);
            if (a == 7) return abi.encode(blobs);
            if (a == 9) return abi.encode(f.length);
            if (a == 0x0A) return abi.encode(cur);
            revert("sim: undefined TXPARAM");
        }
        if (op == 2) {
            if (b >= f.length) revert("sim: frame index out of range");
            SF storage x = f[b];
            if (a == 0) return abi.encode(uint256(uint160(x.target)));
            if (a == 1) return abi.encode(uint256(x.execLimit));
            if (a == 2) return abi.encode(uint256(x.mode));
            if (a == 3) return abi.encode(uint256(x.flags));
            if (a == 4) return abi.encode(x.data.length);
            if (a == 5) {
                if (b >= cur) revert("sim: status of current/future frame");
                return abi.encode(x.status);
            }
            if (a == 8) return abi.encode(x.value);
            if (a == 9) return abi.encode(uint256(x.stateLimit));
            revert("sim: undefined FRAMEPARAM");
        }
        if (op == 3) {
            if (b >= f.length) revert("sim: frame index out of range");
            bytes memory dd = f[b].data;
            bytes32 w;
            assembly {
                w := mload(add(add(dd, 0x20), a))
            }
            return abi.encode(w);
        }
        if (op == 4) {
            if (d >= f.length) revert("sim: frame index out of range");
            bytes memory dd = f[d].data;
            bytes memory out = new bytes(c);
            for (uint256 i; i < c; ++i) out[i] = (b + i < dd.length) ? dd[b + i] : bytes1(0);
            return out;
        }
        revert("sim: unknown op");
    }

    function _approve(uint256 scope) internal override {
        if (!sim) revert NotInFrameContext();
        approvedScope = scope;
        ++approveCalls;
    }
}
