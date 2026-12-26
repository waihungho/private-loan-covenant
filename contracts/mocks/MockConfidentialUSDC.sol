// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @notice Local-test stand-in for Zama's cUSDCMock. Anyone can mint. Never deploy it.
contract MockConfidentialUSDC is ERC7984, ZamaBscConfig {
    constructor() ERC7984("Mock Confidential USDC", "mcUSDC", "") {}

    function mint(address to, uint64 amount) external {
        _mint(to, FHE.asEuint64(amount));
    }
}
