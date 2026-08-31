# SieSika V1.1 — Sprint 04
## Zero-Fee Internal Transfers & Vercel Serverless Crons

### Objective
Implement atomic Personal Susu → Group Syndicate transfers and automated maturity payouts through Vercel Cron.

### Internal Transfer Rule
Transfers between a user's Personal Susu and Group Syndicate must:
- Execute entirely inside PostgreSQL.
- Be atomic.
- Bypass MoMo gateway fees.
- Create corresponding ledger transaction records.
- Never create an external MoMo payment for the internal movement.

### API
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| POST | `/api/v1/transfers/internal` | Move Personal balance to Group Pool | Authenticated |
| GET | `/api/v1/cron/vault-payouts` | Find maturing vaults and initiate bulk payouts | Vercel Cron Secret |

### Maturity Payout
The cron process should:
1. Authenticate using `Authorization: Bearer ${CRON_SECRET}`.
2. Find maturing vaults.
3. Determine eligible balances.
4. Deduct GH₵1.00 per beneficiary payout.
5. Create payout/ledger records.
6. Trigger Paystack Bulk Transfer.
7. Reconcile transfer states.
8. Prevent duplicate payout processing.

### Vercel Configuration
```json
{
  "crons": [
    {
      "path": "/api/v1/cron/vault-payouts",
      "schedule": "0 0 * * *"
    }
  ]
}
```

### Acceptance Criteria
- Internal transfer is atomic.
- Failed internal transfer rolls back completely.
- No MoMo gateway call occurs for internal transfers.
- Cron rejects requests without the correct secret.
- Maturing vaults are detected.
- GH₵1.00 payout fee is applied per beneficiary.
- Bulk transfer is initiated only once per eligible payout.
- Transaction state can be reconciled after gateway response.

### Operational Safety
- Use idempotency controls for payout processing.
- Never mark a payout complete solely because the cron ran.
- Preserve failed/unconfirmed states for reconciliation.

### Out of Scope
Recurring daily pull debits and credit/lending functionality.
