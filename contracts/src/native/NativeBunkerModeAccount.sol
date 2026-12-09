// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SimpleBunkerModeAccount} from "../SimpleBunkerModeAccount.sol";
import {NativeFrames} from "./NativeFrames.sol";
import {FrameHelperCode} from "./FrameHelperCode.sol";

/// @title NativeBunkerModeAccount
/// @notice SimpleBunkerModeAccount plus EIP-8141 (frame transaction) authentication and rotation entry points. Optional extension: the ERC-4337-only
///         implementation never imports this directory. Adds NO storage (same layout as the base), so an account can be upgraded to and from the base.
///         Design: docs/native/EIP8141_DESIGN.md. Pinned protocol revision: f1bcca1b.
///
///         Evidence level: tested on ONE native client and revision (docs/native/NATIVE_FEASIBILITY.md); not formally verified, not audited.
///         The digest signed is the EIP-712 hash of a `FrameTransaction` (domain: this account, this chain), with the same signature types as ERC-4337.
///
///         Layout accepted (and nothing else): frame 0 = VERIFY (this account, flags 3, `verifyNativeV1(bytes)`), frame 1 = SENDER
///         (this account, flags 0, `rotateNativeV1(address,address)`), then application frames.
///         All EIP-8141 opcodes are executed by a stateless Yul helper reached by DELEGATECALL (Solidity inline assembly cannot emit them). All rules live here.
///
///         Fail closed: before activation and in any non-frame transaction the helper's opcodes halt, so neither entry point can change state there.
contract NativeBunkerModeAccount is SimpleBunkerModeAccount, EIP712 {
    // ------------------------------------------------------------------ protocol constants (revision f1bcca1b, shared subset with 7188434)
    address internal constant FRAME_ENTRY_POINT = address(0xaa);
    uint256 internal constant TXP_TYPE = 0x00;
    uint256 internal constant TXP_NONCE = 0x01;
    uint256 internal constant TXP_SENDER = 0x02;
    uint256 internal constant TXP_MAX_PRIORITY_FEE = 0x03;
    uint256 internal constant TXP_MAX_FEE = 0x04;
    uint256 internal constant TXP_BLOB_COUNT = 0x07;
    uint256 internal constant TXP_FRAME_COUNT = 0x09;
    uint256 internal constant TXP_CURRENT_FRAME = 0x0A;
    uint256 internal constant FP_TARGET = 0x00;
    uint256 internal constant FP_EXEC_LIMIT = 0x01;
    uint256 internal constant FP_MODE = 0x02;
    uint256 internal constant FP_FLAGS = 0x03;
    uint256 internal constant FP_DATA_LENGTH = 0x04;
    uint256 internal constant FP_STATUS = 0x05;
    uint256 internal constant FP_VALUE = 0x08;
    uint256 internal constant FP_STATE_LIMIT = 0x09;
    uint256 internal constant FRAME_TX_TYPE = 6;

    /// @dev stateless EIP-8141 opcode helper, deployed by this implementation's constructor (address derived from the implementation's address)
    address internal immutable FRAME_HELPER;

    error NotFrameEntryPoint(address caller);
    error NotInFrameContext();
    error LayoutRejected(uint8 code);
    error NativeAuthenticationFailed();
    error RotationContextRejected(uint8 which);

    constructor(IEntryPoint entryPoint_)
        SimpleBunkerModeAccount(entryPoint_)
        EIP712(NativeFrames.EIP712_NAME, NativeFrames.EIP712_VERSION)
    {
        bytes memory code = FrameHelperCode.CREATION;
        address h;
        assembly ("memory-safe") {
            h := create(0, add(code, 0x20), mload(code))
        }
        require(h != address(0), "helper deployment failed");
        FRAME_HELPER = h;
    }

    // ------------------------------------------------------------------ introspection layer (virtual so Solidity tests can simulate frames; the real one is the helper)
    function _helper(uint8 op, uint256 a, uint256 b, uint256 c, uint256 d) internal virtual returns (bytes memory out) {
        bool ok;
        (ok, out) = FRAME_HELPER.delegatecall(abi.encodePacked(op, a, b, c, d));
        if (!ok) revert NotInFrameContext(); // the opcode halted: not a frame transaction (or not EIP-8141)
    }

    function _txParam(uint256 p) internal virtual returns (uint256) {
        return abi.decode(_helper(1, p, 0, 0, 0), (uint256));
    }

    function _frameParam(uint256 p, uint256 frame) internal virtual returns (uint256) {
        return abi.decode(_helper(2, p, frame, 0, 0), (uint256));
    }

    function _frameWord(uint256 frame, uint256 offset) internal virtual returns (uint256) {
        return abi.decode(_helper(3, offset, frame, 0, 0), (uint256));
    }

    function _frameData(uint256 frame, uint256 offset, uint256 length) internal virtual returns (bytes memory) {
        if (length == 0) return "";
        return _helper(4, 0, offset, length, frame);
    }

    function _approve(uint256 scope) internal virtual {
        // APPROVE exits only the delegatecall sub-frame; control returns here (tests/native F2). Nothing may revert after this call.
        (bool ok,) = FRAME_HELPER.delegatecall(abi.encodePacked(uint8(5), uint256(0), uint256(0), scope));
        if (!ok) revert NotInFrameContext();
    }

    // ------------------------------------------------------------------ VERIFY frame
    /// @notice Authenticates the whole frame transaction and approves execution and payment. Frame 0 only. All checks precede `APPROVE`; it never reverts after it.
    function verifyNativeV1(bytes calldata signature) external {
        if (msg.sender != FRAME_ENTRY_POINT) revert NotFrameEntryPoint(msg.sender);
        if (_txParam(TXP_TYPE) != FRAME_TX_TYPE) revert NotInFrameContext();
        if (_txParam(TXP_CURRENT_FRAME) != 0) revert LayoutRejected(4); // the VERIFY frame must be frame 0: nothing may precede it
        if (_txParam(TXP_BLOB_COUNT) != 0) revert LayoutRejected(100); // blob_count must be 0
        address sender = address(uint160(_txParam(TXP_SENDER)));

        // -------- read the frames (bounded: lengths first, no data copy before the bounds are known to hold)
        uint256 count = _txParam(TXP_FRAME_COUNT);
        if (count < 2 || count > 2 + NativeFrames.MAX_APP_FRAMES) revert LayoutRejected(count < 2 ? 2 : 3);
        NativeFrames.Frame[] memory frames = new NativeFrames.Frame[](count);
        uint256 appBytes;
        for (uint256 i; i < count; ++i) {
            uint256 dl = _frameParam(FP_DATA_LENGTH, i);
            if (i >= 2) {
                appBytes += dl;
                if (appBytes > NativeFrames.MAX_APP_DATA_BYTES) revert LayoutRejected(19);
            } else if (dl > 4 + 32 * 8) {
                // frame 0 carries a 65-byte signature ABI-encoded (<= 164 bytes); frame 1 is exactly 68 bytes (checked by checkLayout): both far below this
                revert LayoutRejected(i == 0 ? 8 : 13);
            }
            frames[i].mode = uint8(_frameParam(FP_MODE, i));
            frames[i].flags = uint8(_frameParam(FP_FLAGS, i));
            frames[i].target = address(uint160(_frameParam(FP_TARGET, i)));
            frames[i].execGasLimit = uint64(_frameParam(FP_EXEC_LIMIT, i));
            frames[i].stateGasLimit = uint64(_frameParam(FP_STATE_LIMIT, i));
            frames[i].value = _frameParam(FP_VALUE, i);
            frames[i].dataLength = dl;
        }
        bytes4 sel0 = bytes4(bytes32(_frameWord(0, 0)));
        bytes4 sel1 = bytes4(bytes32(_frameWord(1, 0)));
        uint8 code = NativeFrames.checkLayout(address(this), sender, frames, sel0, sel1);
        if (code != 0) revert LayoutRejected(code);

        // -------- commit to every frame's data (frame 0: selector only)
        frames[0].dataHash = keccak256(abi.encodePacked(sel0));
        bytes memory rotationData = _frameData(1, 0, frames[1].dataLength);
        frames[1].dataHash = keccak256(rotationData);
        for (uint256 i = 2; i < count; ++i) {
            frames[i].dataHash = keccak256(_frameData(i, 0, frames[i].dataLength));
        }

        // -------- rotation arguments from frame 1: exactly two address words (the ABI decoder rejects dirty address bits)
        (address signer, address next) = abi.decode(_frameData(1, 4, 64), (address, address));

        // -------- the signature: same types as ERC-4337 (EIP-712 digest, or its personal_sign wrapping), over this account's FrameTransaction digest
        bytes32 digest = _hashTypedDataV4(
            NativeFrames.structHash(_txParam(TXP_NONCE), _txParam(TXP_MAX_FEE), _txParam(TXP_MAX_PRIORITY_FEE), frames)
        );
        if (_recover(digest, signature) != signer || !_rotationValid(signer, next)) {
            revert NativeAuthenticationFailed();
        }

        // -------- everything holds: approve (LAST statement; nothing below may revert)
        _approve(NativeFrames.FLAGS_APPROVE_EXECUTION_AND_PAYMENT);
    }

    // ------------------------------------------------------------------ rotation frame
    /// @notice Rotation, frame 1 only: retires the authenticating signer and authorises its replacement, nothing else (further retirements
    ///         are an ordinary application call to `retireKeys`). Authenticates the ACTUAL invocation and its arguments (design §5).
    function rotateNativeV1(address signer, address next) external {
        if (msg.sender != address(this)) revert RotationContextRejected(1);
        if (tx.origin != address(this)) revert RotationContextRejected(2); // a SENDER frame's ORIGIN is the sender at every depth; ERC-4337's is the bundler
        // frame-context checks (these opcodes halt outside frame transactions)
        if (address(uint160(_txParam(TXP_SENDER))) != address(this)) revert RotationContextRejected(3);
        if (_txParam(TXP_CURRENT_FRAME) != 1) revert RotationContextRejected(4);
        if (
            _frameParam(FP_MODE, 1) != NativeFrames.MODE_SENDER
                || address(uint160(_frameParam(FP_TARGET, 1))) != address(this) || _frameParam(FP_FLAGS, 1) != 0
                || _frameParam(FP_VALUE, 1) != 0
        ) revert RotationContextRejected(5);
        if (
            _frameParam(FP_MODE, 0) != NativeFrames.MODE_VERIFY
                || address(uint160(_frameParam(FP_TARGET, 0))) != address(this)
                || _frameParam(FP_FLAGS, 0) != NativeFrames.FLAGS_APPROVE_EXECUTION_AND_PAYMENT
                || _frameParam(FP_STATUS, 0) != 1
                || bytes4(bytes32(_frameWord(0, 0))) != NativeFrames.VERIFY_NATIVE_SELECTOR
        ) revert RotationContextRejected(6);
        // the invocation IS frame 1 byte for byte: its arguments are exactly the bytes the VERIFY frame hashed into the frames digest
        uint256 len = _frameParam(FP_DATA_LENGTH, 1);
        if (len != msg.data.length || len != NativeFrames.ROTATION_DATA_LENGTH) revert RotationContextRejected(7);
        if (keccak256(_frameData(1, 0, len)) != keccak256(msg.data)) revert RotationContextRejected(8);

        if (!_rotationValid(signer, next)) revert NativeAuthenticationFailed();
        _rotate(signer, next);
    }
}
