// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev FEASIBILITY PROBE ONLY (tests/native). Not part of the account. Establishes, on a real EIP-8141 client, how the helper opcodes and
///      APPROVE behave through the intended structure: VERIFY frame -> proxy -> implementation (this contract) -> DELEGATECALL -> Yul helper.
contract NativeProbe {
    address private immutable HELPER;
    address private constant ENTRY_POINT_8141 = address(0xaa);
    mapping(uint256 => uint256) public rec;
    uint256 public counter;

    receive() external payable {}

    constructor(address helper) {
        HELPER = helper;
    }

    function _op(uint8 op, uint256 a, uint256 b, uint256 c, uint256 d) private returns (uint256 r) {
        (bool ok, bytes memory out) = HELPER.delegatecall(abi.encodePacked(op, a, b, c, d));
        require(ok, "helper failed");
        r = abi.decode(out, (uint256));
    }

    // ---------------------------------------------------------------- VERIFY-frame entry points
    function verifyProbe(uint256 scope) external {
        require(msg.sender == ENTRY_POINT_8141, "not the frame entry point");
        (bool ok,) = HELPER.delegatecall(abi.encodePacked(uint8(5), uint256(0), uint256(0), scope));
        require(ok, "approve failed");
        // control returns here only if APPROVE exited just the helper's call frame; nothing else may be assumed
        revert("reached code after APPROVE");
    }

    /// approve and then return normally, to observe what the enclosing frames do
    function verifyProbeReturns(uint256 scope) external {
        require(msg.sender == ENTRY_POINT_8141, "not the frame entry point");
        (bool ok,) = HELPER.delegatecall(abi.encodePacked(uint8(5), uint256(0), uint256(0), scope));
        require(ok, "approve failed");
    }

    /// NEGATIVE: APPROVE through a plain CALL (ADDRESS is the helper, not the sender): must not approve
    function verifyProbeViaCall(uint256 scope) external {
        require(msg.sender == ENTRY_POINT_8141, "not the frame entry point");
        (bool ok,) = HELPER.call(abi.encodePacked(uint8(5), uint256(0), uint256(0), scope));
        require(ok, "approve via call failed");
    }

    // ---------------------------------------------------------------- SENDER-frame entry points
    /// Records a compact snapshot of the frame context. Every NEW storage slot costs 97,920 state gas on the pinned client (measured), so only 6 slots are written.
    function record() external {
        require(msg.sender == address(this), "only self");
        rec[0] = _op(1, 2, 0, 0, 0); // TXPARAM sender
        rec[1] = _op(1, 1, 0, 0, 0); // TXPARAM nonce
        rec[2] =
            _op(1, 9, 0, 0, 0) | (_op(1, 0x0A, 0, 0, 0) << 8) | (_op(1, 7, 0, 0, 0) << 16) | (_op(1, 0, 0, 0, 0) << 24); // frame count | current index | blob count | tx type
        rec[3] = _op(2, 3, 0, 0, 0) | (_op(2, 3, 1, 0, 0) << 8) | (_op(2, 2, 0, 0, 0) << 16)
            | (_op(2, 2, 1, 0, 0) << 24) | (_op(2, 5, 0, 0, 0) << 32); // flags0 | flags1 | mode0 | mode1 | status0
        rec[4] = _op(2, 1, 0, 0, 0); // execution gas limit, frame 0
        rec[5] = _op(2, 9, 1, 0, 0); // state gas limit, frame 1
        ++counter;
    }

    function recordAndRevert() external {
        require(msg.sender == address(this), "only self");
        ++counter;
        revert("application revert");
    }

    function burnGas() external {
        require(msg.sender == address(this), "only self");
        ++counter;
        for (uint256 i;; ++i) {
            rec[100 + (i % 3)] = i;
        }
    }

    /// diagnostic: run one helper operation with a bounded gas stipend and store `value` or MAX on failure (a halt must not eat the whole frame)
    function probeSafe(uint256 slot, uint8 op, uint256 a, uint256 b) external {
        require(msg.sender == address(this), "only self");
        (bool ok, bytes memory out) =
            HELPER.delegatecall{gas: 30_000}(abi.encodePacked(op, a, b, uint256(0), uint256(0)));
        rec[slot] = ok && out.length == 32 ? abi.decode(out, (uint256)) : type(uint256).max;
    }

    /// MICRO-BENCHMARK (tests/native/test/measure-unit-costs.mjs): `count` helper operations of one kind; the frame receipt gives the cost per operation.
    function loopOps(uint8 op, uint256 a, uint256 b, uint256 c, uint256 d, uint256 count) external {
        require(msg.sender == address(this), "only self");
        for (uint256 i; i < count; ++i) {
            (bool ok, bytes memory out) = HELPER.delegatecall(abi.encodePacked(op, a, b, c, d));
            require(ok && out.length != 0 || op == 4, "helper failed");
        }
    }

    function bump() external {
        require(msg.sender == address(this), "only self");
        ++counter;
    }

    // ---------------------------------------------------------------- outside a frame transaction (must fail closed)
    function probeTx(uint256 p) external returns (uint256) {
        return _op(1, p, 0, 0, 0);
    }

    function probeFrame(uint256 p, uint256 i) external returns (uint256) {
        return _op(2, p, i, 0, 0);
    }

    function probeApprove(uint256 scope) external {
        (bool ok,) = HELPER.delegatecall(abi.encodePacked(uint8(5), uint256(0), uint256(0), scope));
        require(ok, "approve halted");
    }
}
