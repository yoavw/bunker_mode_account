// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice EIP-8141 native extension: the EIP-712 `FrameTransaction` struct hash, the layout rules and the analytic gas bounds (docs/native/EIP8141_DESIGN.md).
///         Pure functions only (no opcodes of the new transaction type): testable on any EVM against the cross-language vectors
///         (packages/core/test/vectors/native/native-frames.json). Must agree with packages/core/src/native/ byte for byte.
library NativeFrames {
    uint8 internal constant MODE_DEFAULT = 0;
    uint8 internal constant MODE_VERIFY = 1;
    uint8 internal constant MODE_SENDER = 2;
    uint8 internal constant FLAGS_APPROVE_EXECUTION_AND_PAYMENT = 3;
    uint8 internal constant FLAG_ATOMIC_BATCH = 4;

    // DERIVED in docs/native/NATIVE_FEASIBILITY.md ("Derivation of the limits"): re-derived after the rotation frame lost its retire list.
    uint256 internal constant MAX_APP_FRAMES = 4;
    uint256 internal constant MAX_APP_DATA_BYTES = 4096;
    /// @dev rotateNativeV1(address signer, address next): selector + two words
    uint256 internal constant ROTATION_DATA_LENGTH = 4 + 64;

    /// @dev PROTOCOL-DERIVED requirement (EIP-8037 draft constants: 64 state bytes per new slot x cost-per-state-byte 1,530 = 97,920), NOT an observed
    ///      value: the unconditional-rotation guarantee rests on this derivation and on the frame being given at least this much. One client observed the same
    ///      figure (tests/native F8); that observation is corroboration, not the basis. A different constant in a later protocol revision requires re-derivation.
    uint256 internal constant SLOT_STATE_GAS = 97_920;

    string internal constant EIP712_NAME = "BunkerModeFrameTransaction";
    string internal constant EIP712_VERSION = "1";
    bytes32 internal constant FRAME_TYPEHASH = keccak256(
        "Frame(uint8 mode,uint8 flags,address target,uint64 execGasLimit,uint64 stateGasLimit,uint256 value,uint256 dataLength,bytes32 dataHash)"
    );
    bytes32 internal constant FRAME_TX_TYPEHASH = keccak256(
        "FrameTransaction(uint256 nonce,uint256 maxFee,uint256 maxPriorityFee,Frame[] frames)Frame(uint8 mode,uint8 flags,address target,uint64 execGasLimit,uint64 stateGasLimit,uint256 value,uint256 dataLength,bytes32 dataHash)"
    );
    bytes4 internal constant VERIFY_NATIVE_SELECTOR = bytes4(keccak256("verifyNativeV1(bytes)"));
    bytes4 internal constant ROTATE_NATIVE_SELECTOR = bytes4(keccak256("rotateNativeV1(address,address)"));

    /// @dev committed form of a frame. `target` is the RESOLVED target. For frame 0 `dataHash` is keccak256 of the 4-byte selector only.
    struct Frame {
        uint8 mode;
        uint8 flags;
        address target;
        uint64 execGasLimit;
        uint64 stateGasLimit;
        uint256 value;
        uint256 dataLength;
        bytes32 dataHash;
    }

    /// @dev state gas the rotation frame must be able to spend: one new slot (`keys[next]` 0 -> 1); `keys[signer]` 1 -> 2 is an overwrite
    uint256 internal constant ROTATE_STATE_BOUND = SLOT_STATE_GAS;
    /// @dev execution gas the rotation frame must be given: analytic worst case 55,900 (docs/native/EIP8141_DESIGN.md §6.2, legacy 20,000 SSTORE price, all accesses cold) x ~1.8
    uint256 internal constant ROTATE_EXEC_BOUND = 100_000;

    /// @dev EIP-712 `hashStruct(FrameTransaction)`. The chain id and the sender (= the account) are in the EIP-712 domain
    ///      (`chainId`, `verifyingContract`); the frame count is the array length. The final digest is
    ///      `keccak256(0x1901 || domainSeparator || structHash)`, built by the account (OpenZeppelin `EIP712`).
    function structHash(uint256 nonce, uint256 maxFee, uint256 maxPriorityFee, Frame[] memory frames)
        internal
        pure
        returns (bytes32)
    {
        bytes32[] memory hashes = new bytes32[](frames.length);
        for (uint256 i; i < frames.length; ++i) {
            Frame memory f = frames[i];
            hashes[i] = keccak256(
                abi.encode(
                    FRAME_TYPEHASH,
                    f.mode,
                    f.flags,
                    f.target,
                    f.execGasLimit,
                    f.stateGasLimit,
                    f.value,
                    f.dataLength,
                    f.dataHash
                )
            );
        }
        return
            keccak256(abi.encode(FRAME_TX_TYPEHASH, nonce, maxFee, maxPriorityFee, keccak256(abi.encodePacked(hashes))));
    }

    /// @dev Layout rules of the account (design §2). Returns 0 if acceptable, otherwise the error code shared with packages/core `LAYOUT_ERRORS`.
    ///      `sel0`/`sel1` are the first four data bytes of frames 0 and 1.
    function checkLayout(address account, address sender, Frame[] memory f, bytes4 sel0, bytes4 sel1)
        internal
        pure
        returns (uint8)
    {
        if (sender != account) return 1;
        if (f.length < 2) return 2;
        if (f.length > 2 + MAX_APP_FRAMES) return 3;
        Frame memory v = f[0];
        Frame memory r = f[1];
        if (v.mode != MODE_VERIFY) return 4;
        if (v.flags != FLAGS_APPROVE_EXECUTION_AND_PAYMENT) return 5;
        if (v.target != account) return 6;
        if (v.value != 0) return 7;
        if (v.stateGasLimit != 0) return 20;
        if (v.dataLength < 4 || sel0 != VERIFY_NATIVE_SELECTOR) return 8;
        if (r.mode != MODE_SENDER) return 9;
        if (r.flags != 0) return 10;
        if (r.target != account) return 11;
        if (r.value != 0) return 12;
        if (r.dataLength != ROTATION_DATA_LENGTH || sel1 != ROTATE_NATIVE_SELECTOR) return 13;
        if (r.execGasLimit < ROTATE_EXEC_BOUND) return 15;
        if (r.stateGasLimit < ROTATE_STATE_BOUND) return 16;
        uint256 appBytes;
        for (uint256 i = 2; i < f.length; ++i) {
            Frame memory a = f[i];
            if (a.mode != MODE_SENDER && a.mode != MODE_DEFAULT) return 17;
            if ((a.flags & ~FLAG_ATOMIC_BATCH) != 0) return 18;
            appBytes += a.dataLength;
        }
        if (appBytes > MAX_APP_DATA_BYTES) return 19;
        return 0;
    }
}
