# SieSika V1.1 — Sprint 03
## Goal-Based Syndicates & Group Admin Gates

### Objective
Implement goal-based syndicate groups, membership requests, approval controls, individual member targets, and group dashboard calculations.

### Business Rules
- A group has a name and target maturity date.
- A joining member starts with `pending` status.
- Pending members cannot make group deposits until approved.
- Group administrators can approve or reject membership.
- Each member has an individual target amount.
- Total group target is dynamically calculated from active members.
- Collective pool balance is dynamically calculated from active member contributions.

### API
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| POST | `/api/v1/vaults/group` | Create syndicate group | Authenticated |
| GET | `/api/v1/vaults/group` | List groups the user belongs to | Authenticated |
| GET | `/api/v1/vaults/group/:id` | Group dashboard metrics and active members | Group Member |
| POST | `/api/v1/vaults/group/:id/join` | Request membership with individual target | Authenticated |
| GET | `/api/v1/vaults/group/:id/members/pending` | List pending membership requests | Group Admin |
| PATCH | `/api/v1/vaults/group/:id/members/:userId/status` | Approve/reject member | Group Admin |

### Suggested Membership States
- `pending`
- `active`
- `rejected`

### Group Dashboard
Display:
- Group name
- Maturity date
- Dynamic total target
- Collective pool balance
- Member count
- Active members
- Individual member targets
- Individual progress

### Acceptance Criteria
- Authenticated user can create a group.
- User can request to join a group.
- New membership is pending by default.
- Admin can approve/reject a request.
- Approved members become active.
- Group totals include active members appropriately.
- Group members can view group metrics.
- Unauthorized users cannot administer another group's members.

### Out of Scope
Rotational Susu turn-taking and automated recurring MoMo pull debits.

### Implementation Notes
- **Schema:** no new tables or columns — `vaults` (`v_type = 'group'`), `vault_members` (`member_role`, `member_status` enums), and their unique `(vault_id, user_id)` constraint already existed from Sprint 01's foundational migration. A duplicate join request is rejected via that existing constraint (Postgres error `23505` → 409), not new application logic.
- **Group creation:** `title` and `maturity_date` are both required (per the business rule "a group has a name and target maturity date" — unlike the optional `maturity_date` on Sprint 02's personal vault). `maturity_date` must be strictly in the future (`utils/validators.js` `isFutureDate`). The creator becomes an `owner` with `status = 'active'` immediately — no self-approval needed. Unlike the personal vault, there is no one-group-per-user limit; a user can create or join many groups.
- **"Group Member" / "Group Admin" auth are resource-scoped, not flat roles:** `sys_role` (`user`/`super_admin`/`support_staff`) has nothing to do with group permissions. A new `middleware/group.js` adds `loadGroupVault` (404s if `:id` isn't a group vault), `requireGroupMember` (any `pending` or `active` `vault_members` row for that specific vault), and `requireGroupAdmin` (`member_role IN ('owner','admin')` AND `status = 'active'` for that specific vault). Live-tested: an owner of one group gets a 403 trying to view another group's pending list — group admin rights don't carry across groups.
- **Pending members can view the dashboard, not just active ones:** the spec's "Pending members cannot make group deposits until approved" only restricts deposits (out of scope this sprint anyway — Sprint 04 territory), so `requireGroupMember` intentionally allows `pending` alongside `active`. A pending member sees the same dashboard as everyone else, plus their own `your_membership.status: "pending"` so the client can show an awaiting-approval state.
- **Dynamic totals are computed at read time, never stored:** `getGroupDashboard` aggregates `SUM(target_amount) FILTER (WHERE status = 'active')` and `SUM(contributed_amount) FILTER (WHERE status = 'active')` directly from `vault_members` on every request — a pending member's target amount is correctly excluded until approved. Live-verified: total target went from 1000 → 1200 (and active member count 1 → 2) the instant a pending join was approved, with no separate update step.
- **Approve/reject only consumes a `pending` row:** `updateMemberStatus`'s `UPDATE ... WHERE status = 'pending'` means a second approval attempt on an already-active member returns 404 ("no pending membership request found"), not a silent no-op or a duplicate-active state — live-tested. `status` in the request body is restricted to `active`/`rejected` (not the full `member_status` enum) — an admin can't use this endpoint to set `locked`, which is reserved for a future admin sprint.
- **Route mounting:** `routes/groupRoutes.js` is mounted at `/api/v1/vaults/group`, registered after `/api/v1/vaults` (which only handles `/personal*`) — no path collision since Express falls through unmatched routers to the next mount.
