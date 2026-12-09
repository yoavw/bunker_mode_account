// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {BaseAccount} from "account-abstraction/core/BaseAccount.sol";
import {SimpleAccount} from "account-abstraction/accounts/SimpleAccount.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {SimpleFixture} from "./helpers/SimpleFixture.sol";
import {SimpleBunkerModeAccount} from "../src/SimpleBunkerModeAccount.sol";

/// Full-account gas measurements through the REAL EntryPoint v0.9.0 `handleOps` (informational: they only assert sanity bounds;
/// the numbers are recorded in docs/GAS_BENCHMARKS.md). RUN WITH `FOUNDRY_PROFILE=bench forge test --match-contract GasTest -vv`
/// (isolate mode: every top-level call is a separate transaction, so storage pricing is realistic; without it a whole test is ONE
/// transaction and storage writes are drastically under-priced). Baseline = the UNMODIFIED account-abstraction v0.9.0 SimpleAccount.
contract SimpleBunkerModeAccountGasTest is SimpleFixture {
    function _gasHandle(PackedUserOperation memory op) internal returns (uint256 used) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        ep.handleOps(ops, beneficiary);
        used = vm.lastCallGas().gasTotalUsed; // meaningful only with isolate = true
    }

    function _gasValidate(SimpleBunkerModeAccount a, PackedUserOperation memory op)
        internal
        returns (uint256 used, uint256 vd)
    {
        bytes32 h = ep.getUserOpHash(op);
        vm.prank(address(ep));
        vd = a.validateUserOp(op, h, 0);
        used = vm.lastCallGas().gasTotalUsed;
    }

    function _fresh(uint256 salt) internal returns (SimpleBunkerModeAccount a) {
        a = SimpleBunkerModeAccount(payable(factory.createAccount(_initKeys(), bytes32(salt))));
        ep.depositTo{value: 10 ether}(address(a));
        vm.deal(address(a), 1 ether);
    }

    function _calldataLen(PackedUserOperation memory op) internal view returns (uint256) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        return abi.encodeCall(ep.handleOps, (ops, beneficiary)).length;
    }

    function test_gas_handleOps() public {
        vm.deal(address(0xCAFE), 1 wei); // the call target and the bundler beneficiary exist before every op: no op pays the 25k
        vm.deal(beneficiary, 1 wei); // new-account surcharge, so all measurements are comparable
        // baseline: the unmodified SimpleAccount, same ETH transfer
        SimpleAccount base = SimpleAccount(
            payable(address(
                    new ERC1967Proxy(address(new SimpleAccount(ep)), abi.encodeCall(SimpleAccount.initialize, (rot)))
                ))
        );
        ep.depositTo{value: 10 ether}(address(base));
        PackedUserOperation memory bop =
            _op(address(base), abi.encodeCall(BaseAccount.execute, (address(0xCAFE), 1, "")));
        bop = _signed(bop, ROT_PK);
        uint256 cdBase = _calldataLen(bop);
        uint256 gBase = _gasHandle(bop);
        PackedUserOperation memory bop2 =
            _signed(_op(address(base), abi.encodeCall(BaseAccount.execute, (address(0xCAFE), 1, ""))), ROT_PK);
        uint256 gBase2 = _gasHandle(bop2);

        SimpleBunkerModeAccount a = _fresh(1);
        PackedUserOperation memory rop = _rotOp(a, ROT_PK, address(0x1001), address(0xCAFE), 1, "");
        uint256 cdRot = _calldataLen(rop);
        uint256 gRot = _gasHandle(rop);
        PackedUserOperation memory rop2 =
            _signed(_op(address(a), _cd(address(0x1002), address(0xCAFE), 1, "")), EMG_PK, PERSONAL);
        uint256 gRot2 = _gasHandle(rop2);
        // recovery: one dedicated operation whose execution retires k never-used addresses (execution gas, not validation gas)
        uint256[5] memory ks = [uint256(1), 2, 4, 8, 16];
        uint256[5] memory gRec;
        uint256 cdRec4;
        for (uint256 j; j < 5; ++j) {
            address[] memory rk = new address[](ks[j]);
            for (uint256 i; i < ks[j]; ++i) rk[i] = address(uint160(0x3000 + i));
            SimpleBunkerModeAccount ar = _fresh(20 + j);
            PackedUserOperation memory pr = _signed(_op(address(ar), _retireCd(address(ar), address(0x1003), rk)), EMG_PK);
            if (ks[j] == 4) cdRec4 = _calldataLen(pr);
            gRec[j] = _gasHandle(pr);
        }

        emit log_named_uint("handleOps, unmodified SimpleAccount (baseline), 1st op", gBase);
        emit log_named_uint("handleOps, unmodified SimpleAccount, 2nd op", gBase2);
        emit log_named_uint("handleOps, bunker normal rotation, typed signature (1st)", gRot);
        emit log_named_uint("handleOps, bunker normal rotation, personal_sign signature (2nd, same account)", gRot2);
        for (uint256 j; j < 5; ++j) {
            emit log_named_uint(
                string.concat("handleOps, bunker recovery (retireKeys during execution), ", vm.toString(ks[j]), " never-used keys"),
                gRec[j]
            );
        }
        emit log_named_uint("overhead of normal rotation vs SimpleAccount (1st op)", gRot - gBase);
        emit log_named_uint("overhead of normal rotation vs SimpleAccount (2nd op)", gRot2 - gBase2);
        emit log_named_uint("overhead of 4-key recovery vs SimpleAccount (1st op)", gRec[2] - gBase);
        emit log_named_uint("handleOps calldata bytes, SimpleAccount", cdBase);
        emit log_named_uint("handleOps calldata bytes, bunker rotation", cdRot);
        emit log_named_uint("handleOps calldata bytes, bunker recovery retiring 4 keys", cdRec4);
        assertGt(gRot, gBase);
        assertLt(gRec[2], 400_000);
    }

    function test_gas_validationOnly() public {
        SimpleBunkerModeAccount a = _fresh(4);
        PackedUserOperation memory op =
            _signed(_op(address(a), _cd(address(0x1001), address(0xCAFE), 1, "")), ROT_PK);
        (uint256 gOk, uint256 vd) = _gasValidate(a, op);
        assertEq(vd, 0);
        // valid but by an unauthorised key (what a bundler's gas estimation with a dummy signature sees): the failure path stops
        // before the storage writes, so such an estimate undercounts the real validation gas.
        SimpleBunkerModeAccount b = _fresh(5);
        PackedUserOperation memory bad =
            _signed(_op(address(b), _cd(address(0x1001), address(0xCAFE), 1, "")), _pkOf(9));
        (uint256 gFail, uint256 vd2) = _gasValidate(b, bad);
        assertEq(vd2, 1);
        SimpleBunkerModeAccount d = _fresh(7);
        PackedUserOperation memory pers =
            _signed(_op(address(d), _cd(address(0x1001), address(0xCAFE), 1, "")), ROT_PK, PERSONAL);
        (uint256 gPers,) = _gasValidate(d, pers);
        SimpleBunkerModeAccount e = _fresh(8);
        PackedUserOperation memory empty = _op(address(e), _cd(address(0x1001), address(0xCAFE), 1, ""));
        (uint256 gEmpty,) = _gasValidate(e, empty);
        emit log_named_uint("validateUserOp, successful rotation, typed (state writes included)", gOk);
        emit log_named_uint("validateUserOp, successful rotation, personal_sign", gPers);
        emit log_named_uint("validateUserOp, well-formed but unauthorised signature (no writes)", gFail);
        emit log_named_uint("validateUserOp, empty signature", gEmpty);
        assertGt(gOk, gFail);
    }

    function test_gas_firstOpDeploysAccount() public {
        vm.deal(address(0xCAFE), 1 wei);
        vm.deal(beneficiary, 1 wei);
        bytes32 salt = bytes32(uint256(55));
        address predicted = factory.getAddress(_initKeys(), salt);
        ep.depositTo{value: 1 ether}(predicted);
        vm.deal(predicted, 1 ether);
        PackedUserOperation memory op = _op(predicted, _cd(address(0x1001), address(0xCAFE), 1, ""));
        op.initCode = abi.encodePacked(address(factory), abi.encodeCall(factory.createAccount, (_initKeys(), salt)));
        uint256 g = _gasHandle(_signed(op, ROT_PK));
        emit log_named_uint("handleOps, first op deploys the account (initCode) + rotation", g);
    }

    /// deployment gas of the implementation and the factory (regular schedule; EIP-8037 code-deposit state gas is separate, docs/GAS_ESTIMATION.md)
    function test_gas_deployment() public {
        uint256 g0 = gasleft();
        SimpleBunkerModeAccount i = _newImpl();
        uint256 gImpl = g0 - gasleft();
        emit log_named_uint("deployment gas, account implementation (init code executed + code deposit)", gImpl);
        emit log_named_uint("runtime code bytes", address(i).code.length);
    }
}
