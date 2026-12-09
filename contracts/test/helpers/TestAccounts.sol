// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {SimpleBunkerModeAccount} from "../../src/SimpleBunkerModeAccount.sol";

/// @dev Upgrade target (a different implementation of the same account family) that adds its own namespaced storage (ERC-7201) and a marker function.
contract TestAccountV2 is SimpleBunkerModeAccount {
    /// @custom:storage-location erc7201:bunker.test.V2
    struct V2Storage {
        uint256 counter;
    }

    // keccak256(abi.encode(uint256(keccak256("bunker.test.V2")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant V2_LOCATION = 0x101dd6c482ab4a405595645f66c895ac107d28eb1f14ee999a0670dc3d5dab00;

    constructor(IEntryPoint ep) SimpleBunkerModeAccount(ep) {}

    function version() external pure returns (uint256) {
        return 2;
    }

    function bump() external returns (uint256 c) {
        require(msg.sender == address(this), "self");
        V2Storage storage s = _v2();
        c = ++s.counter;
    }

    function counter() external view returns (uint256) {
        return _v2().counter;
    }

    function _v2() private pure returns (V2Storage storage s) {
        bytes32 slot = V2_LOCATION;
        assembly {
            s.slot := slot
        }
    }
}

contract NotAnAccount {
    function hello() external pure returns (uint256) {
        return 1;
    }
}

contract Reverter {
    error Boom();

    function boom() external pure {
        revert Boom();
    }
}

contract TestToken is ERC20 {
    constructor() ERC20("Test", "TST") {
        _mint(msg.sender, 1_000_000 ether);
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev dev-chain test assets for the wallet's submission-EOA sweep (never deployed by the production scripts)
contract TestNft is ERC721 {
    constructor() ERC721("TestNft", "TNFT") {}

    function mint(address to, uint256 id) external {
        _mint(to, id);
    }
}

contract TestMulti is ERC1155 {
    constructor() ERC1155("") {}

    function mint(address to, uint256 id, uint256 amount) external {
        _mint(to, id, amount, "");
    }
}
