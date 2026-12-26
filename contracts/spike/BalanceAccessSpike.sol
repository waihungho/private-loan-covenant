// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.27;

import {FHE, ebool, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

/// @notice Smallest possible proof of the riskiest assumption: once a holder's own wallet calls
/// `ACL.allow(balanceHandle, thisContract)`, a contract that is not the token can compare that balance.
/// Not part of the product.
contract BalanceAccessSpike is ZamaBscConfig {
    IERC7984 public immutable token;
    ebool public lastResult;

    constructor(IERC7984 token_) {
        token = token_;
    }

    function checkAtLeast(uint64 floor) external {
        euint64 balance = token.confidentialBalanceOf(msg.sender);
        // Deliberately no friendly pre-check: without the grant, the FHE executor itself must refuse.
        lastResult = FHE.ge(balance, floor);
        FHE.allowThis(lastResult);
        FHE.allow(lastResult, msg.sender);
    }
}
