# SieSika V1.1 — Sprint 02
## Personal Susu, Payments & Double-Entry Ledger

### Objective
Implement the Personal Susu vault, MoMo deposits through Paystack/Hubtel, cryptographically verified webhooks, ledger settlement, withdrawals, and transaction history.

### Core Financial Rules
#### MoMo Deposit
- User absorbs the gateway fee.
- Calculate the 1.95% MoMo gateway fee dynamically.
- Add the fee to the checkout amount.
- The net requested savings amount is credited to the vault after successful settlement.

#### MoMo Withdrawal / Payout
- Deduct a flat GH₵1.00 gateway transfer fee from the beneficiary balance before initiating the transfer.

#### Ledger
- Financial state changes must be represented through database transactions.
- Webhook settlement must credit the vault atomically.
- Maintain transaction history for deposits, payouts, and internal transfers.

### API
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| POST | `/api/v1/vaults/personal` | Create Personal Susu vault with optional target and maturity date | Authenticated |
| GET | `/api/v1/vaults/personal` | Fetch active personal vault balance and running totals | Authenticated |
| POST | `/api/v1/payments/deposit/initialize` | Generate MoMo pay-in prompt with 1.95% processing fee | Authenticated |
| POST | `/api/v1/webhooks/paystack` | Verify gateway signature and settle ledger | Gateway Signature |
| POST | `/api/v1/vaults/personal/withdraw` | Validate balance/threshold, deduct GH₵1 and trigger Transfer API | Authenticated |
| GET | `/api/v1/transactions` | Retrieve deposits, payouts and internal transfers | Authenticated |

### Payment Flow
1. User selects deposit amount.
2. Server calculates the 1.95% gateway fee.
3. Paystack/Hubtel payment is initialized.
4. Gateway processes the MoMo payment.
5. Gateway webhook reaches the API.
6. Signature is verified.
7. Ledger transaction is committed atomically.
8. Personal vault balance is updated.
9. Transaction is recorded.

### Withdrawal Flow
1. User requests withdrawal.
2. Verify authentication and account status.
3. Validate available balance and minimum threshold.
4. Deduct GH₵1.00 transfer fee.
5. Record pending payout.
6. Trigger gateway transfer.
7. Reconcile success/failure through the transaction state.

### Acceptance Criteria
- Personal vault can be created.
- Deposits include the configured gateway fee.
- Invalid webhook signatures are rejected.
- Valid webhook settlement updates the ledger exactly once.
- Withdrawal cannot exceed available balance.
- GH₵1.00 fee is deducted before transfer.
- User can view transaction history.

### Out of Scope
Group syndicates, internal personal-to-group transfers, scheduled maturity payouts, admin controls, and credit scoring.
