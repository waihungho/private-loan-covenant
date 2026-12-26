// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Private loan-covenant checks
/// @notice A lender funds a loan and sets an encrypted minimum-cash floor. At a check, the borrower lets this
/// contract read their encrypted token balance. The contract compares it with the floor and releases the next
/// tranche only on a pass. The lender learns pass or fail, and the balance only on a fail.
///
/// Once accepted, undrawn money is committed. It goes back to the lender only after a failed check, a missed
/// deadline or the loan end, or if the borrower gives it up.
///
/// @dev What this proves: one wallet held at least the floor at one moment. It does NOT prove solvency.
/// Unaudited hackathon code for testnet only.
///
/// Rules the code relies on:
/// - The balance handle is always read from the token, never accepted as an argument.
/// - Only the borrower can submit a check, because the ACL grant on a balance handle is permanent.
/// - Pass and fail run the same operations and emit the same events, so the public cannot tell them apart.
///   That is why a failed check returns undrawn money inside `submitCheck`: a separate withdrawal would reveal it.
/// - Each facility tracks its own encrypted `remaining`, because all facilities share one token balance.
contract CovenantFacility is ZamaBscConfig, ReentrancyGuard {
    enum Status {
        None,
        Proposed, // funded by the lender, waiting for the borrower
        Active, // accepted, no check open
        CheckOpen, // waiting for the borrower's answer
        Frozen, // the borrower missed a deadline; undrawn money went back to the lender
        Closed // cancelled, given up by the borrower, or past the loan end; undrawn money went back to the lender
    }

    /// @dev Public terms, in seconds.
    struct Terms {
        uint32 responseWindow; // time the borrower has to answer a check the lender requested
        uint32 borrowerInterval; // time a borrower must wait after the last answered check before requesting one
        uint32 duration; // loan length, counted from acceptance
    }

    struct Facility {
        address lender;
        address borrower;
        Status status;
        Terms terms;
        uint64 endsAt; // loan end, set on acceptance
        uint64 deadline; // answer deadline of the open check
        uint64 lastAnsweredAt; // time of the last answered check
        uint32 checkCount; // id of the latest check; ids start at 1
        euint64 floor;
        euint64 tranche;
        euint64 remaining; // undrawn money actually held for this facility
    }

    struct CheckResult {
        uint64 submittedAt; // 0 while open or if missed
        ebool passed;
        euint64 disclosedBalance; // the borrower's balance on a fail, an encrypted zero on a pass
    }

    /// @dev Gives an honest borrower time to answer, and to retry if a stray transfer changes their balance handle.
    uint32 public constant MIN_RESPONSE_WINDOW = 5 minutes;
    uint32 public constant MAX_RESPONSE_WINDOW = 30 days;
    /// @dev Stops a borrower drawing several tranches in a row on cash borrowed for a few minutes.
    uint32 public constant MIN_BORROWER_INTERVAL = 1 days;
    uint32 public constant MIN_DURATION = 1 days;
    uint32 public constant MAX_DURATION = 5 * 365 days;

    IERC7984 public immutable token;
    uint256 public facilityCount;

    mapping(uint256 facilityId => Facility) private _facilities;
    mapping(uint256 facilityId => mapping(uint32 checkId => CheckResult)) private _results;

    event FacilityProposed(uint256 indexed facilityId, address indexed lender, address indexed borrower);
    event FacilityAccepted(uint256 indexed facilityId, uint64 endsAt);
    event CheckRequested(uint256 indexed facilityId, uint32 indexed checkId, address indexed by, uint64 deadline);
    event CheckSubmitted(uint256 indexed facilityId, uint32 indexed checkId);
    event CheckMissed(uint256 indexed facilityId, uint32 indexed checkId);
    event FacilityClosed(uint256 indexed facilityId, address indexed by);

    error InvalidToken();
    error InvalidBorrower();
    error InvalidTerms();
    error OnlyLender();
    error OnlyBorrower();
    error OnlyParty();
    error WrongStatus(Status current);
    error WrongCheck(uint32 current);
    error DeadlinePassed();
    error DeadlineNotPassed();
    error LoanEnded();
    error MoneyCommitted(uint64 until);
    error TooSoon(uint64 availableAt);
    /// @notice The borrower must first call `ACL.allow(handle, thisContract)` for their current balance handle.
    error BalanceAccessNotGranted(euint64 handle);

    constructor(IERC7984 token_) {
        if (address(token_).code.length == 0) revert InvalidToken();
        token = token_;
    }

    // ---------------------------------------------------------------- lender

    /// @notice Propose and fund a facility. The lender must first make this contract a token operator.
    /// @dev All three inputs share one proof, encrypted for this contract and `msg.sender`.
    /// If the lender holds less than `total`, the token moves an encrypted zero instead of reverting. Only the money
    /// that arrived is recorded in `remaining`, which the borrower can decrypt before accepting.
    function propose(
        address borrower,
        Terms calldata terms,
        externalEuint64 encryptedTotal,
        externalEuint64 encryptedTranche,
        externalEuint64 encryptedFloor,
        bytes calldata inputProof
    ) external nonReentrant returns (uint256 facilityId) {
        if (borrower == address(0) || borrower == msg.sender || borrower == address(this)) revert InvalidBorrower();
        if (
            terms.responseWindow < MIN_RESPONSE_WINDOW ||
            terms.responseWindow > MAX_RESPONSE_WINDOW ||
            terms.borrowerInterval < MIN_BORROWER_INTERVAL ||
            terms.duration < MIN_DURATION ||
            terms.duration > MAX_DURATION ||
            // Otherwise the borrower could be promised requests that can never follow a check.
            terms.borrowerInterval > terms.duration
        ) revert InvalidTerms();

        euint64 total = FHE.fromExternal(encryptedTotal, inputProof);
        euint64 tranche = FHE.fromExternal(encryptedTranche, inputProof);
        euint64 floor = FHE.fromExternal(encryptedFloor, inputProof);

        facilityId = ++facilityCount;
        Facility storage f = _facilities[facilityId];
        f.lender = msg.sender;
        f.borrower = borrower;
        f.status = Status.Proposed;
        f.terms = terms;
        f.tranche = tranche;
        f.floor = floor;
        _allowParties(f, tranche);
        _allowParties(f, floor);

        FHE.allowTransient(total, address(token));
        euint64 received = token.confidentialTransferFrom(msg.sender, address(this), total);
        f.remaining = received;
        _allowParties(f, received);

        emit FacilityProposed(facilityId, msg.sender, borrower);
    }

    /// @notice Ask the borrower to prove their balance. Starts the response window.
    /// @dev Not possible after the loan end. A check opened before it can still be answered until its deadline.
    function requestCheck(uint256 facilityId) external returns (uint32 checkId) {
        Facility storage f = _facilities[facilityId];
        if (msg.sender != f.lender) revert OnlyLender();
        if (f.status != Status.Active) revert WrongStatus(f.status);

        if (block.timestamp >= f.endsAt) revert LoanEnded();

        checkId = ++f.checkCount;
        f.status = Status.CheckOpen;
        f.deadline = uint64(block.timestamp) + f.terms.responseWindow;
        emit CheckRequested(facilityId, checkId, msg.sender, f.deadline);
    }

    /// @notice Freeze the facility after a missed deadline and take back the undrawn money.
    function freeze(uint256 facilityId) external nonReentrant {
        Facility storage f = _facilities[facilityId];
        if (msg.sender != f.lender) revert OnlyLender();
        if (f.status != Status.CheckOpen) revert WrongStatus(f.status);
        if (block.timestamp <= f.deadline) revert DeadlineNotPassed();

        f.status = Status.Frozen;
        emit CheckMissed(facilityId, f.checkCount);
        _refundLender(f);
    }

    // -------------------------------------------------------------- borrower

    /// @notice Accept the terms. They can never change afterwards, so the lender cannot probe by moving the floor.
    function accept(uint256 facilityId) external {
        Facility storage f = _facilities[facilityId];
        if (msg.sender != f.borrower) revert OnlyBorrower();
        if (f.status != Status.Proposed) revert WrongStatus(f.status);
        f.status = Status.Active;
        f.endsAt = uint64(block.timestamp) + f.terms.duration;
        emit FacilityAccepted(facilityId, f.endsAt);
    }

    /// @notice Answer the check the lender opened, using the borrower's current balance.
    /// @dev First call `ACL.allow(token.confidentialBalanceOf(borrower), address(this))` from the borrower's wallet.
    /// Any transfer to or from the borrower creates a new handle and voids that grant, so grant again and retry.
    /// @param checkId Must match the open check, so a delayed transaction cannot answer a later one.
    function submitCheck(uint256 facilityId, uint32 checkId) external nonReentrant {
        Facility storage f = _facilities[facilityId];
        if (msg.sender != f.borrower) revert OnlyBorrower();
        if (f.status != Status.CheckOpen) revert WrongStatus(f.status);
        if (checkId != f.checkCount) revert WrongCheck(f.checkCount);
        if (block.timestamp > f.deadline) revert DeadlinePassed();

        f.status = Status.Active;
        _check(facilityId, f, checkId);
    }

    /// @notice Request and answer a check in one step, so a lender cannot hold tranches back by never asking.
    /// @dev Needs the same balance grant as `submitCheck`. Because nothing stays open, a borrower cannot use this to
    /// lock up the facility. Pace is limited by `borrowerInterval`, counted from the last answered check of any kind.
    /// A fail has the same effect as failing a check the lender requested.
    function requestAndSubmitCheck(uint256 facilityId) external nonReentrant returns (uint32 checkId) {
        Facility storage f = _facilities[facilityId];
        if (msg.sender != f.borrower) revert OnlyBorrower();
        if (f.status != Status.Active) revert WrongStatus(f.status);
        if (block.timestamp >= f.endsAt) revert LoanEnded();
        if (f.lastAnsweredAt != 0) {
            uint64 availableAt = f.lastAnsweredAt + f.terms.borrowerInterval;
            if (block.timestamp < availableAt) revert TooSoon(availableAt);
        }

        checkId = ++f.checkCount;
        emit CheckRequested(facilityId, checkId, msg.sender, uint64(block.timestamp));
        _check(facilityId, f, checkId);
    }

    // ---------------------------------------------------------- either party

    /// @notice End the facility and return undrawn money to the lender. Not possible while a check is open.
    /// @dev Before acceptance the lender can cancel and the borrower can decline. After it, the borrower can give up
    /// the remaining money at any time, but the lender must wait for the loan end.
    function close(uint256 facilityId) external nonReentrant {
        Facility storage f = _facilities[facilityId];
        if (msg.sender != f.lender && msg.sender != f.borrower) revert OnlyParty();
        if (f.status != Status.Proposed && f.status != Status.Active) revert WrongStatus(f.status);
        if (f.status == Status.Active && msg.sender == f.lender && block.timestamp < f.endsAt) {
            revert MoneyCommitted(f.endsAt);
        }

        f.status = Status.Closed;
        emit FacilityClosed(facilityId, msg.sender);
        _refundLender(f);
    }

    // ----------------------------------------------------------------- views

    /// @notice Encrypted fields are handles: only the lender and borrower can decrypt them.
    function getFacility(uint256 facilityId) external view returns (Facility memory) {
        return _facilities[facilityId];
    }

    function getCheckResult(uint256 facilityId, uint32 checkId) external view returns (CheckResult memory) {
        return _results[facilityId][checkId];
    }

    // -------------------------------------------------------------- internal

    /// @dev Compares the caller's balance with the floor. On a pass the next tranche goes to the borrower. On a fail
    /// all undrawn money goes back to the lender. Both transfers always happen; the wrong one moves an encrypted zero.
    function _check(uint256 facilityId, Facility storage f, uint32 checkId) private {
        euint64 balance = token.confidentialBalanceOf(msg.sender);
        if (!FHE.isInitialized(balance)) {
            // A wallet that never held the token has no handle, which is already public.
            balance = FHE.asEuint64(0);
        } else if (!FHE.isAllowed(balance, address(this))) {
            revert BalanceAccessNotGranted(balance);
        }
        f.lastAnsweredAt = uint64(block.timestamp);

        ebool passed = FHE.ge(balance, f.floor);
        euint64 zero = FHE.asEuint64(0);
        euint64 disclosed = FHE.select(passed, zero, balance);
        euint64 release = FHE.select(passed, FHE.min(f.tranche, f.remaining), zero);

        _results[facilityId][checkId] = CheckResult(uint64(block.timestamp), passed, disclosed);
        FHE.allowThis(passed);
        FHE.allow(passed, f.lender);
        FHE.allow(passed, f.borrower);
        _allowParties(f, disclosed);

        euint64 left = FHE.sub(f.remaining, _send(f.borrower, release));
        euint64 refund = FHE.select(passed, zero, left);
        f.remaining = FHE.sub(left, _send(f.lender, refund));
        _allowParties(f, f.remaining);

        emit CheckSubmitted(facilityId, checkId);
    }

    function _send(address to, euint64 amount) private returns (euint64 moved) {
        FHE.allowTransient(amount, address(token));
        moved = token.confidentialTransfer(to, amount);
    }

    function _refundLender(Facility storage f) private {
        f.remaining = FHE.sub(f.remaining, _send(f.lender, f.remaining));
        _allowParties(f, f.remaining);
    }

    function _allowParties(Facility storage f, euint64 value) private {
        FHE.allowThis(value);
        FHE.allow(value, f.lender);
        FHE.allow(value, f.borrower);
    }
}
