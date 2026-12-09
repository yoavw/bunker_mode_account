// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Creation code of the stateless EIP-8141 opcode helper (contracts/src/native/yul/FrameHelper.yul, compiled with solc 0.8.28 `--strict-assembly --optimize`).
///         The account implementation deploys it in its constructor and reaches it ONLY by DELEGATECALL. It has no storage, no calls and no value handling.
///         `test/FrameHelperCode.t.sol` asserts this constant equals the Yul build output byte for byte.
library FrameHelperCode {
    bytes internal constant CREATION =
        hex"606b80600a5f395ff3fe600135602135604135915f3560f81c806001146062578060021460585780600314604f57806004146037576005146034575f80fd5baa005b5090620100008311604b57826061359183b2f35b5f80fd5b50b15f5260205ff35b5090b35f5260205ff35b50b05f5260205ff3";
}
