# CrabInk

A contract-first commission marketplace for artists. Clients browse artists and their commission tiers, place orders, review an initial sketch, pay a deposit and a final balance, and receive the finished artwork. Disputes go to an admin ("Crab Court") for review.

---

## 1. Project Overview

| Layer | Location | Technology | Responsibility |
| --- | --- | --- | --- |
| API | [src/](src/) | Node.js, Express 5 (ES modules) | Every route in [docs/openapi.json](docs/openapi.json) under `/api` |
| Web app | [frontend/](frontend/) | React 19 (Create React App) | Browsing, ordering, checkout, order threads, funds, disputes |
| Relational data | [db/migrations/](db/migrations/) | PostgreSQL 13+ via `pg` | Users, tiers, orders, payments, deliverables, disputes: the source of truth |
| Flexible data | [src/models/mongoose/ArtistShowcase.js](src/models/mongoose/ArtistShowcase.js) | MongoDB via Mongoose | Artist portfolio and showcase content only |

The split is strict. PostgreSQL holds everything authoritative: identities, prices, order status, payment flags, wallet balances and the ledger. MongoDB holds only creator-defined showcase content that has no fixed shape. It never stores order states or payment flags. `artist_profiles.portfolio_doc_id` links a profile to its showcase document, and the document points back through `postgresUserId`.

The frontend talks to the API only through [frontend/src/api/client.js](frontend/src/api/client.js). That client sends requests with `credentials: 'include'`, so the browser carries the HttpOnly session cookie and JavaScript never handles a token.

### Repository layout

```
docs/openapi.json            API contract (OpenAPI 3.0.3), the single source of truth for routes
docs/rfcs/                   [DEPENDENCY RFC] notes (Constitution Rule 6)
db/migrations/               001–007 PostgreSQL migrations, each wrapped in BEGIN … COMMIT
src/app.js                   App bootstrap: headers, CORS, Origin check, rate limits, body limits, guards
src/config/                  postgres.js (parameterized queries, transactions), mongodb.js (operator guard)
src/middleware/              auth.js (sessions, roles), bola.js (row-level authz), errorHandler.js
src/routes/ → controllers/ → services/   Route wiring → input validation → SQL / business logic
src/models/mongoose/         ArtistShowcase model
scripts/seed-mock-disputes.mjs  Optional local demo data (five disputed orders)
frontend/                    React web app
tests/red-team/              Security audit suite (no live databases needed)
tests/integration/           Live edge-case suite (runs against a running server)
CLAUDE.md / GEMINI.md        System constitution (identical copies, one per AI assistant)
```

---

## 2. Contract-First & Security Architecture

[CLAUDE.md](CLAUDE.md) (mirrored in [GEMINI.md](GEMINI.md)) is the project constitution. Each control below corresponds to one of its rules.

### Contract-first workflow (Rule 1)

[docs/openapi.json](docs/openapi.json) defines 38 operations. No route, method, schema or status code exists in code unless it is declared there first. To add an endpoint, change the contract, then implement it. The red-team suite checks that the mounted routers match the contract one to one, and that undeclared paths such as `/health` return `404`. For that reason `checkHealth()` in [src/app.js](src/app.js) runs only as a startup readiness check and is not exposed as a route.

| Area | Endpoints |
| --- | --- |
| Auth | `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET`/`PATCH /api/auth/me`, `PATCH /api/auth/password` |
| Artists | `GET`/`POST /api/artists`, `GET`/`PATCH /api/artists/{id}`, `GET /api/artists/{id}/tiers` |
| Tiers | `GET`/`POST /api/tiers`, `PATCH /api/tiers/{id}` |
| Orders | `GET`/`POST /api/orders`, `GET`/`PATCH`/`DELETE /api/orders/{id}`, `PUT`/`DELETE /api/orders/{id}/archive` |
| Payments | `POST /api/orders/{id}/pay-deposit`, `POST /api/orders/{id}/pay-final` |
| Updates | `GET`/`POST /api/orders/{id}/updates` |
| Deliverables | `GET`/`POST /api/orders/{id}/deliverable`, `GET /api/orders/{id}/deliverable/file` |
| Disputes | `GET`/`POST`/`PATCH /api/orders/{id}/dispute`, `GET /api/admin/disputes` |
| Saved cards | `GET`/`POST /api/payment-methods`, `DELETE /api/payment-methods/{id}` |
| Funds | `GET /api/wallet`, `GET /api/wallet/transactions`, `POST /api/wallet/top-ups` |

All errors use the contract's `ErrorResponse` shape, `{ "error": { "code", "message", "details?", "requestId?" } }`. [src/middleware/errorHandler.js](src/middleware/errorHandler.js) maps PostgreSQL SQLSTATEs and Mongoose errors to `409`/`422` without echoing SQL, constraint names or stack traces. Each response carries a server-generated `X-Request-Id`.

### Row-level authorization: BOLA / IDOR (Rule 2)

[src/middleware/bola.js](src/middleware/bola.js) runs before any business query:

- `requireOrderParticipant({ as })` loads the order and compares `client_id` / `artist_id` with `req.user.id`. A malformed id returns `422`, a missing row `404`, and a non-participant `403`. Read-only routes may pass `allowAdmin: true`. Mutation routes never do, so admins cannot write to orders.
- `requireTierOwner`, `requireSelf` and `loadOwnedPaymentMethod` (ownership is part of the `WHERE` clause) cover tiers, artist profiles and saved cards.
- `loadOrderForParticipant(tx, …, { forUpdate: true })` checks ownership again inside the transaction with a `FOR UPDATE` lock. This closes the gap between the middleware check and the write (TOCTOU).
- `forbidActorFields` rejects any request body that contains `client_id`, `artistId`, `user_id`, `owner_id` or similar fields with `422`. The acting user always comes from the session.
- An order a user has deleted from their account (`order_user_states.state = 'DELETED'`) returns `404` for that user only.

`requireAuth` reloads the user from PostgreSQL on every request, so a deactivated account loses access immediately.

### Final-asset gating

Clients see only the watermarked preview until the order is **`COMPLETED` and `final_paid = true`**. The gate is enforced in two places:

- **Database:** the view `v_client_order_deliverables` returns `NULL` for `final_asset_key`, `final_file_sha256`, `final_asset_url` and file metadata until both conditions hold. Migration 007 tightened the gate from `final_paid` alone to `final_paid AND status = 'COMPLETED'`, so a `DISPUTED` or `CANCELLED` order keeps the asset hidden.
- **API:** `GET /api/orders/{id}/deliverable/file` returns `403` to the client before revealing anything about the file. The uploading artist can always view their own file, and `ADMIN` is refused. File responses are sent with `Cache-Control: no-store` and `nosniff`.

### SQL: parameterized queries and explicit transactions (Rule 3)

[src/config/postgres.js](src/config/postgres.js) is the only database entry point:

- `query(text, params)` refuses anything without a parameter array. The `sql` tagged template turns every interpolated value into a `$n` bind parameter.
- `withTransaction(work, { isolationLevel, readOnly, maxRetries })` pins one client and wraps the work in `BEGIN … COMMIT`. It rolls back on any error, including `CHECK` and foreign-key violations, and can retry on `40001`/`40P01`. `BEGIN` statements come from a fixed map, so no SQL is assembled at runtime.
- Order state, payments, wallet balances, ledger rows and dispute refunds all change inside a single transaction with the affected rows locked `FOR UPDATE`.
- Pool-level `statement_timeout` (10 s) and `idle_in_transaction_session_timeout` (15 s) stop runaway queries and abandoned transactions.

### MongoDB operator sanitization (Rule 3)

- `rejectMongoOperators` in [src/config/mongodb.js](src/config/mongodb.js) runs on every request. It rejects bodies, query strings or params that contain `$`-prefixed keys, bracket smuggling (`a[$ne]`), dotted keys, `__proto__` / `constructor` / `prototype`, or nesting deeper than 32 levels, and returns `422`. It rejects such input rather than stripping it, and it never mutates `req.query`, which is read-only in Express 5.
- Mongoose runs globally with `strictQuery` and `sanitizeFilter`. The `ArtistShowcase` schema is `strict` and also calls `assertNoMongoOperators`.

### Passwords (Rule 4)

[src/services/authService.js](src/services/authService.js):

- **Pre-hashing:** bcrypt ignores input past 72 bytes. The password is therefore NFKC-normalized, hashed with SHA-256 and base64-encoded into a fixed 44-byte string, which is then bcrypt-hashed. Base64 avoids the NUL-byte truncation that raw digests cause in bcrypt.
- **Cost ≥ 12**, configurable from 12 to 15 through `BCRYPT_COST`. The `chk_users_password_bcrypt_cost12` constraint enforces the same rule in the database.
- A login for an unknown email still runs bcrypt against a dummy hash, so response timing does not reveal which emails exist.
- Public registration can only create `CLIENT` accounts. Creating an artist profile upgrades the account to `BOTH`, or to `ARTIST` when the user chooses seller-only. `ADMIN` can only be granted directly in the database.

### Sessions and cookies (Rule 4)

- The session lives in the `crabink_session` cookie, set with `HttpOnly; Secure; SameSite=Strict; Path=/`. Browsers treat `http://localhost` as a secure context, so this works in local development.
- The token format is `v1.<payload>.<HMAC-SHA256>`, signed with `SESSION_SECRET` (at least 32 bytes, checked at startup) and compared in constant time. No JWT library is used.

### CORS, CSRF and security headers (Rule 5)

- The allowlist comes from `CORS_ORIGIN`, or from `CLIENT_ORIGIN` when `CORS_ORIGIN` is blank. `parseAllowedOrigins` refuses to start if the list contains `*`, `null`, a path or a malformed origin, and in production it requires `https`. An origin that is not on the list is never reflected.
- State-changing requests whose `Origin` is not on the allowlist get `403`. Together with `SameSite=Strict`, this is the CSRF defense, so `csurf` is not used.
- `helmet` sets a `default-src 'none'` CSP, `frame-ancestors 'none'`, `no-referrer` and `same-site` CORP, plus HSTS in production. Every response carries `Cache-Control: no-store`, and `x-powered-by` is disabled.
- Body limits are 100 KB by default. Signed-in callers get 4 MB for `POST`/`PATCH /api/artists` (portfolio images), 2 MB for order updates and 12 MB for final deliverables. Anything larger returns `413`.
- Raw card numbers and security codes are rejected anywhere in a request body: a Luhn-based check returns `422`. Only card metadata (brand, last 4 digits, expiry) is stored.

### Rate limiting

[src/app.js](src/app.js) defines three `express-rate-limit` layers, each with a 15-minute window:

| Limiter | Scope | Default |
| --- | --- | --- |
| `ipCeilingLimiter` | All `/api` traffic per IP (IPv6 /56) | 3000 (`RATE_LIMIT_IP_MAX`) |
| `apiLimiter` | Per session user when the cookie is valid, otherwise per IP | 1000 user (`RATE_LIMIT_USER_MAX`) / 300 anonymous (`RATE_LIMIT_ANON_MAX`) |
| `authLimiter` | `/api/auth/login`, `/register`, `/password`, successful requests not counted | 10 |

A forged session cookie falls back to per-IP keying. `X-Forwarded-For` is trusted only when `TRUST_PROXY` is set.

### Dependency governance (Rule 6)

Before any backend npm package is added, it needs a `[DEPENDENCY RFC]` in [docs/rfcs/](docs/rfcs/) that records `npm audit` results, CVEs, and why existing or custom code is not enough. [docs/rfcs/001-core-deps.md](docs/rfcs/001-core-deps.md) covers the nine runtime packages (`express`, `pg`, `mongoose`, `bcrypt`, `helmet`, `cors`, `express-rate-limit`, `cookie-parser`, `dotenv`). It also lists packages that were deliberately left out (`jsonwebtoken`, `express-mongo-sanitize`, `csurf`) and the mitigations required before production: pinning or a cooldown period for very new releases, and `npm ci` in CI and deploys.

---

## 3. Database Schema & Order Lifecycle

### PostgreSQL migrations (3NF)

Each file runs as one transaction. Every table has explicit foreign keys and `CHECK` constraints, and all money is stored as integer cents.

| Migration | Adds |
| --- | --- |
| [001_crabink_3nf.sql](db/migrations/001_crabink_3nf.sql) | `users`, `artist_profiles`, `commission_tiers`, `commission_orders`, `order_updates`, `order_deliverables`, `disputes`, the `set_updated_at()` triggers, GIN full-text indexes and `v_client_order_deliverables`. Orders snapshot their tier terms (price, turnaround, revisions) at booking time. |
| [002_saved_payment_methods.sql](db/migrations/002_saved_payment_methods.sql) | `saved_payment_methods`, which stores card metadata only. `CHECK` constraints make it impossible to store more than four card digits. |
| [003_sketch_first_reference_images.sql](db/migrations/003_sketch_first_reference_images.sql) | `order_update_images` (up to 5 reference pictures per update) and uploaded sketch previews. Every tier must offer at least one revision. |
| [004_final_piece_uploads.sql](db/migrations/004_final_piece_uploads.sql) | `order_deliverable_files` (uploaded finals: PNG/JPEG/WebP/GIF, at most 8 MiB), `final_asset_url` as a link fallback, and the asset gate in the client view. |
| [005_account_funds_and_order_archive.sql](db/migrations/005_account_funds_and_order_archive.sql) | `user_wallets` (balance ≥ 0), the `wallet_transactions` ledger (`TOP_UP`, `PAYMENT`, `PAYOUT`) and `order_user_states` (per-user `ARCHIVED` / `DELETED`). |
| [006_artist_commission_cap.sql](db/migrations/006_artist_commission_cap.sql) | `artist_profiles.commission_cap` (1–100 or `NULL`). Whether an artist is open is computed on read, not stored. |
| [007_dispute_refunds_and_asset_gate.sql](db/migrations/007_dispute_refunds_and_asset_gate.sql) | `REFUND` ledger entries for dispute outcomes, and the change that unlocks final assets only when the order is `COMPLETED` and `final_paid`. |

### MongoDB

The `artist_showcases` collection is modeled by `ArtistShowcase`. One document per artist holds `postgresUserId`, `mediums`, `tags`, `styleNotes`, `portfolioSamples` (http(s) or bounded raster `data:image` URLs), `customIntakeFields` and `socialLinks`, with timestamps.

### Commission order states

`commission_orders.status`, with the paid/approved flags pinned per status by `chk_commission_orders_status_invariants`:

```
PENDING_DEPOSIT ──(artist posts SKETCH; client pays 50% deposit)──▶ IN_PROGRESS
IN_PROGRESS ──(artist submits deliverable)──▶ AWAITING_FINAL_PAYMENT
AWAITING_FINAL_PAYMENT ──(client pays final balance)──▶ COMPLETED   (final asset unlocks)

PENDING_DEPOSIT ──(PATCH action=CANCEL, before any deposit)──▶ CANCELLED
IN_PROGRESS / AWAITING_FINAL_PAYMENT / SKETCH_REVIEW ──(dispute opened)──▶ DISPUTED
```

- **Sketch-first:** the deposit can only be paid after the artist has posted a `SKETCH` update. Paying the deposit also approves the sketch and starts the turnaround and update-interval clocks.
- **`SKETCH_REVIEW`** exists only for orders whose deposit was paid before the sketch-first workflow was introduced. Those orders move to `IN_PROGRESS` through `PATCH /api/orders/{id}` with `action: "APPROVE_SKETCH"`.
- Once a deposit is paid, the order cannot be cancelled. The parties have to open a dispute instead.
- Order update types: `SKETCH`, `WIP_PROGRESS`, `BONUS_WIP`, `REVISION_NOTE`.
- Payments take `paymentSource` `CARD` or `ACCOUNT_FUNDS`. With account funds, the client's balance is debited (`409 INSUFFICIENT_FUNDS` if it is too low). The artist is always credited, and both sides get ledger entries in the same transaction.
- Archive and delete are allowed only on closed orders and affect only the caller's own view. A `DISPUTED` order can be archived but not deleted.

### Dispute states

Reason codes: `MISSED_UPDATE_DEADLINE`, `MISSED_COMPLETION_DEADLINE`, `QUALITY_MISMATCH`, `UNRESPONSIVE_PARTY`, `SCOPE_CREEP`, `UNAUTHORIZED_USE`, `PAYMENT_ISSUE`, `OTHER`.

Either participant can open a dispute on an order that is not `PENDING_DEPOSIT`, `COMPLETED`, `CANCELLED` or already `DISPUTED`. Opening it moves the order to `DISPUTED`. An `ADMIN` who is not a party to the order then resolves it through `PATCH /api/orders/{id}/dispute`:

| `resolution_status` | Effect |
| --- | --- |
| `OPEN` → `UNDER_REVIEW` | The admin is reviewing it; the order stays `DISPUTED` |
| `RESOLVED_REFUND` | Full refund; the order becomes `CANCELLED` |
| `RESOLVED_PARTIAL_REFUND` | Half refunded; the order becomes `CANCELLED` |
| `RESOLVED_RELEASE_TO_ARTIST` / `DISMISSED` | No money moves; the order returns to the status its flags imply (`COMPLETED`, `AWAITING_FINAL_PAYMENT`, `IN_PROGRESS` or `SKETCH_REVIEW`) |

Refunds of account-funds payments return to the buyer's balance. Card payments are refunded to the card, so the buyer's balance does not change. In both cases the amount is taken back from the artist's balance. If the artist's balance no longer covers it, the request returns `409 INSUFFICIENT_FUNDS` and nothing changes. The admin queue is at `GET /api/admin/disputes`.

---

## 4. Setup & Running Locally

### Prerequisites

- **Node.js 24** and npm 11 (the versions audited in RFC 001). The test suites use the built-in `node --test` runner.
- **PostgreSQL 13+**, which provides `gen_random_uuid()` natively. On older versions, enable `pgcrypto`.
- **MongoDB** (local server or Atlas).
- A platform with prebuilt `bcrypt` binaries (win32-x64, linux-x64, darwin). Other platforms, such as Alpine/musl, need a build toolchain.

### Install

```bash
git clone https://github.com/Amiiacca/crabink-platform-web.git
cd crabink-platform-web
npm ci                       # backend
cd frontend && npm ci && cd ..
```

### Configuration

The backend loads environment variables from a git-ignored `.env` file in the repository root via `dotenv`, or from the process environment. The values below are placeholders. Replace them with your own and never commit real secrets.

```ini
# --- Backend (.env in the repository root) ---
NODE_ENV=development
PORT=3000

# PostgreSQL connection string (sslmode etc. may go in the URL)
DATABASE_URL=postgresql://crabink_user:change-me@localhost:5432/crabink
PG_POOL_MAX=10

# MongoDB connection string
MONGODB_URI=mongodb://localhost:27017/crabink

# HMAC key for session tokens: at least 32 bytes
SESSION_SECRET=replace-with-a-random-string-of-at-least-32-bytes
SESSION_TTL_SECONDS=28800

# Explicit comma-separated origin allowlist: no wildcards, https required in production
CORS_ORIGIN=http://localhost:3001

# Optional tuning
BCRYPT_COST=12                # 12–15
TRUST_PROXY=0                 # number of trusted proxy hops; 0 = ignore X-Forwarded-For
RATE_LIMIT_USER_MAX=1000
RATE_LIMIT_ANON_MAX=300
RATE_LIMIT_IP_MAX=3000
```

The frontend reads its variables at build time from `frontend/.env`, which is also git-ignored:

```ini
# --- Frontend (frontend/.env) ---
PORT=3001                                  # keeps the dev server off the API's port
REACT_APP_API_BASE_URL=http://localhost:3000
```

`REACT_APP_API_BASE_URL` must be a bare origin. If it is missing or invalid, the client falls back to `http://localhost:3000`. The frontend's origin must appear in `CORS_ORIGIN`.

### Run the migrations

Create the database, then apply the migrations in order. Each file is its own transaction:

```bash
createdb crabink
for f in db/migrations/00*.sql; do
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f" || break
done
```

MongoDB needs no migration. Outside production, Mongoose builds the `artist_showcases` indexes on startup.

To create an admin account, register through the app, then promote that user directly in the database. There is deliberately no API route for this:

```sql
UPDATE users SET role = 'ADMIN' WHERE username = 'your_username';
```

To load optional demo data (five disputed orders between `demo_*` accounts):

```bash
node --env-file=.env scripts/seed-mock-disputes.mjs
```

### Start the backend and frontend

```bash
npm run dev            # API with file watching on http://localhost:3000  (or: npm start)
cd frontend && npm start   # web app on http://localhost:3001
```

On startup the API connects to MongoDB and pings both databases. It exits if either is unreachable, if `SESSION_SECRET` is too short, or if `CORS_ORIGIN` is invalid.

### Run the tests

```bash
# Red-team security audit: mocks pg and Mongoose, no databases or running server needed
node --test tests/red-team/security-audit.test.js

# Live integration and edge cases: needs a running API, migrated databases and a .env
node --test tests/integration/live-edge-cases.test.js   # BASE_URL defaults to http://localhost:3000

# Frontend unit tests
cd frontend && npm test
```

The red-team suite ([tests/red-team/security-audit.test.js](tests/red-team/security-audit.test.js)) covers:

- contract parity for all 38 operations
- `401` responses for unauthenticated requests and BOLA `403`s for non-participants
- spoofed actor fields
- final-asset gating
- the ban on SQL string interpolation across `src/**/*.js`
- NoSQL operator and prototype-pollution rejection
- CORS and security headers, plus cookie flags
- card-data rejection
- wallet and ledger rules, dispute refunds, and password-change throttling

The live suite checks every response against the status codes and schemas declared in `docs/openapi.json`. It promotes one `ADMIN` user and removes its own data when it finishes.
