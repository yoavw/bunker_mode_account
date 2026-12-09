// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {SimpleBunkerModeAccount} from "../src/SimpleBunkerModeAccount.sol";
import {BunkerAccountFactory} from "../src/BunkerAccountFactory.sol";

/// @notice Deterministic deployment of the Bunker Mode account implementation and factory.
///
///         Both contracts are deployed with CREATE2 through the canonical deterministic deployment proxy
///         (0x4e59b44847b379578588920cA78FbF26c0B4956C, which forge scripts use for `new C{salt: s}()`), with a fixed
///         salt, so the same bytecode yields the SAME addresses on every chain. The implementation embeds the EntryPoint
///         address as an immutable, so it is deployed ONLY against the canonical EntryPoint v0.9.0, whose presence and code
///         hash this script checks first. Nothing here is privileged: no owner, no admin, no upgrade authority.
///
///         Usage (dry run, no key needed):  forge script script/Deploy.s.sol
///         Broadcast:                        forge script script/Deploy.s.sol --rpc-url <url> --broadcast --private-key <deployer>
///         NOT audited. Do not use with funds before an independent review.
contract Deploy is Script {
    address internal constant ENTRY_POINT_V09 = 0x433709009B8330FDa32311DF1C2AFA402eD8D009;
    /// @dev keccak256 of the canonical EntryPoint v0.9.0 runtime code deployed at ENTRY_POINT_V09 (identical on every chain
    ///      because its immutables only contain its own address and its SenderCreator's address). Observed on Ethereum mainnet.
    bytes32 internal constant ENTRY_POINT_V09_CODEHASH =
        0x14ee3fe0191de027aecf20ffd7dbd985f5023b898fa429485d2dfe2286b42750;
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    /// @dev fixed, public salts: changing them changes the addresses. Versioned so a future implementation gets fresh addresses.
    bytes32 internal constant IMPLEMENTATION_SALT = keccak256("bunker-mode/SimpleBunkerModeAccount/v1");
    bytes32 internal constant FACTORY_SALT = keccak256("bunker-mode/BunkerAccountFactory/v1");

    function predictImplementation() public pure returns (address) {
        return _create2(
            IMPLEMENTATION_SALT,
            keccak256(
                abi.encodePacked(type(SimpleBunkerModeAccount).creationCode, abi.encode(IEntryPoint(ENTRY_POINT_V09)))
            )
        );
    }

    function predictFactory() public pure returns (address) {
        return _create2(
            FACTORY_SALT,
            keccak256(abi.encodePacked(type(BunkerAccountFactory).creationCode, abi.encode(predictImplementation())))
        );
    }

    function _create2(bytes32 salt, bytes32 initCodeHash) private pure returns (address) {
        return
            address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, salt, initCodeHash)))));
    }

    function run() external returns (address implementation, address factory) {
        require(ENTRY_POINT_V09.code.length != 0, "EntryPoint v0.9.0 is not deployed on this chain");
        require(
            ENTRY_POINT_V09.codehash == ENTRY_POINT_V09_CODEHASH,
            "code at the canonical EntryPoint address is not EntryPoint v0.9.0"
        );
        require(CREATE2_DEPLOYER.code.length != 0, "deterministic deployment proxy missing on this chain");

        implementation = predictImplementation();
        factory = predictFactory();
        vm.startBroadcast();
        if (implementation.code.length == 0) {
            address d = address(new SimpleBunkerModeAccount{salt: IMPLEMENTATION_SALT}(IEntryPoint(ENTRY_POINT_V09)));
            require(d == implementation, "implementation address mismatch");
        }
        if (factory.code.length == 0) {
            address f = address(new BunkerAccountFactory{salt: FACTORY_SALT}(implementation));
            require(f == factory, "factory address mismatch");
        }
        vm.stopBroadcast();
        console2.log("implementation", implementation);
        console2.log("factory       ", factory);
        console2.logBytes32(implementation.codehash);
        console2.logBytes32(factory.codehash);
    }
}
