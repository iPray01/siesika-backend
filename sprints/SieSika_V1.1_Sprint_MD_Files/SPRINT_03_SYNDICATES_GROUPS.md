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
| GET | `/api/v1/vaults/group/discover?search=` | Find joinable groups by title, to get an id to join with | Authenticated |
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

### Bug fix: a malformed `:id`/`:userId` path param 500'd instead of 404ing
Found live (real production report, 2026-09-02): a user, not knowing a group's id, tried joining by typing the group's *name* into the `:id` slot (`POST /vaults/group/Rent Susu 2027/join`) and got a raw 500 instead of a clean error. Root cause: `loadGroupVault` passed `:id` straight into `WHERE id = $1` against a Postgres `uuid` column with no format check — anything that isn't a well-formed UUID throws `invalid input syntax for type uuid`, an error the generic `catch` block turns into an unhelpful 500 rather than a 404. Since `loadGroupVault` gates every route under `/vaults/group/:id`, this affected `getGroupDashboard`, `joinGroup`, and `listPendingMembers` too, not just the one reported. `updateMemberStatus`'s second, independent `:userId` param had the identical gap.

Fixed with a new shared `isValidUuid` validator (`utils/validators.js`), applied in `loadGroupVault` (covers every route behind it in one place) and in `updateMemberStatus` for `:userId`. A malformed id is treated the same as "not found" (404), not a distinct 400 — there's no meaningful difference to the caller between a well-formed id that doesn't exist and one that was never valid, and not distinguishing them avoids leaking any signal about id format to a prober. The same exact pattern existed in `adminController.js`'s `approveUser`/`rejectUser`/`suspendUser` (`:id` used raw against `users`) — fixed alongside since it's the identical bug, not new scope. Live-tested: the literal reported case (joining `/vaults/group/Rent%20Susu%202027/join`) now returns a clean 404 instead of a 500, along with the group-dashboard and admin-approve equivalents.

**Follow-up, now fixed (2026-09-02):** the "related, not fixed here" note below was resolved after the user reported the underlying problem directly — they knew a group by name only ("Rent Susu 2027") and had no way to get its id to join with. Added `GET /vaults/group/discover?search=<title>` (`discoverGroups` in `groupController.js`, mounted in `groupRoutes.js` *before* `/:id` so Express doesn't swallow the literal path `discover` as an `:id` value): a case-insensitive `ILIKE` search against `vaults.title`, scoped to `v_type = 'group'`, capped at 20 results, and excluding any group the caller already has a `vault_members` row in (`pending`, `active`, or `rejected`) so a group disappears from search the moment you've already requested to join it — avoiding duplicate-request confusion rather than relying on the existing unique-constraint 409. `search` is required (400 without it) to avoid effectively exposing a full group directory to anyone who queries with an empty string. Returns `id`, `title`, `maturity_date`, `created_at`, and a live `active_member_count`, enough for a client to show a picker and then call the existing `POST /vaults/group/:id/join` with the real id. Live-tested end-to-end: created "Rent Susu 2027 Discover Test" as one user, searched as a second user with `search=rent susu` (case-insensitive, partial), got the real UUID back, joined with it, and confirmed the group correctly dropped out of a repeat search once already-pending.

**Original gap (now superseded by the above):** there was previously no way to discover a group's id except being told it directly by whoever created it (`GET /vaults/group` only lists groups the *caller* already belongs to). This is still invite-by-name rather than a fully public directory — `discover` only matches on title, so a user still needs to know (or be told) roughly what the group is called; there's no "browse everything" endpoint, which is deliberate (avoids exposing every group's existence to every user by default).

### Editing a group (2026-09-02)
Requested alongside the personal-vault equivalent in `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`: allow a group's title/maturity_date to be edited after creation. Creation required both up front with no way to fix a typo or push a date out afterward.

- **`PATCH /api/v1/vaults/group/:id` (new)** — Group **Owner** only, not the wider Group Admin set. `requireGroupAdmin` (used by `listPendingMembers`/`updateMemberStatus`) allows `member_role IN ('owner', 'admin')`; editing the group itself is scoped tighter than that, so a new `requireGroupOwner` middleware (`middleware/group.js`) was added instead — identical shape to `requireGroupAdmin` but checks `member_role = 'owner'` specifically. An `admin` member can still approve/reject joins via the existing endpoints, just not rename or reschedule the group. Accepts any subset of `title`/`maturity_date`, at least one required. Same validation as `createGroup` (`isValidTitle`, `isFutureDate`). Individual members' own `target_amount` (set at `joinGroup` time) is untouched — that's a per-member value, not a property of the group vault itself, so there's no bulk "change everyone's target" operation here.
- **Live-tested:** created a group, `PATCH`'d `title` + `maturity_date` as the owner and confirmed both changed; a member with `member_role` manually set to `'admin'` correctly 403'd ("Only the group owner can do this.") trying the same call; a malformed `:id` correctly 404'd via the existing `isValidUuid` gate in `loadGroupVault` rather than ever reaching this handler.
