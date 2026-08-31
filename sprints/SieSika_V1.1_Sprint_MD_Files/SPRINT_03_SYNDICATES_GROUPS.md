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
