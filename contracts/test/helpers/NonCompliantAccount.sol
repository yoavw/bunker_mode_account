// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseAccount} from "account-abstraction/core/BaseAccount.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

/// @dev NEGATIVE CONTROL for the bundler tests ONLY: an account whose validation reads TIMESTAMP, which ERC-7562 bans.
///      A bundler in normal mode MUST reject its UserOperations; if it accepted them, the bundler test environment would
///      not be enforcing the rules and every "accepted" result of the real account would be meaningless.
contract NonCompliantAccount is BaseAccount {
    IEntryPoint private immutable EP;

    constructor(IEntryPoint ep) {
        EP = ep;
    }

    function entryPoint() public view override returns (IEntryPoint) {
        return EP;
    }

    function _validateSignature(PackedUserOperation calldata, bytes32) internal view override returns (uint256) {
        return block.timestamp > 0 ? 0 : 1; // banned opcode in the validation phase
    }

    receive() external payable {}
}
