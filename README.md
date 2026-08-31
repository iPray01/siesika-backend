# SieSika Backend

Node.js / Express API for SieSika by ArakNet Core — a MoMo-integrated micro-savings platform. Built as Vercel Serverless Functions on top of Neon PostgreSQL.

This project is built **sprint by sprint** against `sprints/SieSika_V1.1_Sprint_MD_Files/`. This README tracks what is actually implemented right now — check the sprint docs for the full planned scope.

## Stack
- Node.js / Express, deployed as Vercel Serverless Functions
- Neon Serverless PostgreSQL (`pg`)
- JWT authentication, bcrypt password hashing
- Arkesel v2 SMS API for OTP delivery
- API prefix: `/api/v1/*`

## Setup

```bash
npm install
cp .env.example .env   # fill in real values
node generate-secret.js  # generate JWT_SECRET / CRON_SECRET
```

Apply `db/init.sql` against your Neon database before starting the server.

```bash
npm run dev   # nodemon, local dev
npm start     # plain node
```

Server runs at `http://localhost:5000`, root docs page at `http://localhost:5000/api/v1`.

### Environment variables
See `.env.example` for the full list. Notable ones:
- `DATABASE_URL` — Neon Postgres connection string.
- `JWT_SECRET`, `JWT_EXPIRES_IN` — auth token signing.
- `ARKESEL_API_KEY`, `ARKESEL_SENDER_ID` — OTP SMS delivery.
- `SMS_SANDBOX_MODE` — defaults to `true`. While true, forgot-password OTPs are logged to the console instead of sent via Arkesel, so no SMS credits are burned in development. Set to `false` (and provide a real `ARKESEL_API_KEY`) to send live SMS.

## Implemented so far — Sprint 01 (Foundation, Auth & Password Recovery)

Full spec: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_01_FOUNDATION_AUTH.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/auth/register` | Public | Register a new user (starts `is_approved = false`) |
| POST | `/api/v1/auth/login` | Public | Validate credentials, return JWT |
| POST | `/api/v1/auth/forgot-password` | Public | Generate OTP, send via Arkesel (or sandbox log) |
| POST | `/api/v1/auth/reset-password` | Public | Validate OTP, set new password |
| POST | `/api/v1/auth/logout` | Bearer token | Stateless logout acknowledgement |
| GET | `/api/v1/users/me` | Bearer token | Fetch own profile |
| PUT | `/api/v1/users/me` | Bearer token | Update own profile |
| GET | `/api/v1/admin/users/pending` | Super Admin | List users awaiting approval |
| PATCH | `/api/v1/admin/users/:id/approve` | Super Admin | Approve a user to unlock transacting |

The last two admin endpoints are a deliberate, minimal exception pulled forward from Sprint 05 — see the note in `SPRINT_01_FOUNDATION_AUTH.md`.

### Account gates
- `is_suspended` — blocks login entirely (checked in `middleware/auth.js` and `authController.login`).
- `is_approved` — defaults to `false` on registration; does **not** block login or profile access, but must gate any future financial/transacting route via the `requireApproved` middleware exported from `middleware/auth.js`. Lifted only by a Super Admin via the approve endpoint above.

### Not yet built
Everything under Sprint 02 onward (MoMo deposits, personal vaults, syndicates, internal transfers, cron payouts, full admin operations). Do not add routes for these ahead of their sprint.

## Project structure

```
api/index.js          Express app, route mounting, root docs page
server.js             Local dev entrypoint (node/nodemon)
config/db.js          Postgres pool
db/init.sql           Schema
controllers/          Route handlers (authController, adminController)
routes/               Route definitions (authRoutes, userRoutes, adminRoutes)
middleware/auth.js    verifyToken, requireSuperAdmin, requireApproved
sprints/              Sprint specs — source of truth for scope
```

## Keeping this README current

Update this file whenever a sprint's endpoints, gates, or environment variables change — it should always reflect what's actually implemented, not the full roadmap (that lives in `sprints/`).
