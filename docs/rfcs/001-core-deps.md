# [DEPENDENCY RFC] 001 — Core Backend Dependencies

| Field        | Value                                                        |
| ------------ | ------------------------------------------------------------ |
| Status       | Proposed                                                     |
| Date         | 2026-11-24                                                   |
| Constitution | Rule 6 (Dependency Governance); supports Rules 2–5           |
| Scope        | `express`, `pg`, `mongoose`, `bcrypt`, `helmet`, `cors`, `express-rate-limit`, `cookie-parser`, `dotenv` |
| Runtime      | Node.js v24.21.0, npm 11.19.0                                |

## 1. Summary

CrabInk's backend foundation needs nine runtime packages. This RFC records the
`npm audit` result, the version and release-age state of each package, and why
each one is justified over custom code. It also lists the controls that apply to
every future dependency change.

## 2. `npm audit` findings

Command: `npm audit --json`, run against the committed `package-lock.json` on 2026-11-24.

```json
{
  "auditReportVersion": 2,
  "vulnerabilities": {},
  "metadata": {
    "vulnerabilities": { "info": 0, "low": 0, "moderate": 0, "high": 0, "critical": 0, "total": 0 },
    "dependencies": { "prod": 108, "dev": 0, "optional": 1, "peer": 0, "total": 108 }
  }
}
```

**Result: 0 known vulnerabilities (0 critical / 0 high / 0 moderate / 0 low)
across 108 production packages, including transitive ones.** No known CVEs or
GHSA advisories affect the resolved versions.

> A clean audit only means no advisory has been *published*. It cannot detect a
> malicious or compromised release that is still too new to have been reported.
> See §4.

## 3. Package inventory and justification

| Package | Locked version | Published | Direct deps | License | Constitution role |
| --- | --- | --- | --- | --- | --- |
| express | 5.3.0 | 2026-10-09 | 28 | MIT | HTTP framework; Express 5 forwards async errors to the error handler natively |
| pg | 8.23.1 | 2026-09-30 | 5 | MIT | Rule 3: parameterized queries (`$1…$n`) and dedicated transaction clients |
| mongoose | 9.13.1 | **2026-11-24** | 7 | MIT | Rule 3: `strict` / `strictQuery` / `sanitizeFilter` schemas for `ArtistShowcase` |
| bcrypt | 6.0.0 | 2025-05-11 | 2 | MIT | Rule 4: bcrypt hashing at cost ≥ 12; native, with prebuilt binaries (win32-x64, linux-x64, darwin) |
| helmet | 8.3.0 | 2026-07-12 | 0 | MIT | Rule 5: security headers (CSP, HSTS, frame, referrer, CORP/COOP) |
| cors | 2.8.6 | 2026-01-22 | 2 | MIT | Rule 5: explicit-allowlist CORS with credentials |
| express-rate-limit | 8.7.5 | **2026-11-18** | 2 | MIT | Brute-force and abuse throttling on `/api` and the auth endpoints |
| cookie-parser | 1.4.7 | 2024-10-08 | 2 | MIT | Rule 4: reads the `crabink_session` HttpOnly cookie |
| dotenv | 18.0.10 | **2026-11-09** | 0 | BSD-2-Clause | Loads `.env` (git-ignored) secrets and config |

### 3.1 Why existing or custom code is not enough

- **express.** Hand-rolling routing, body parsing, and error propagation on
  `node:http` would recreate a large amount of security-relevant code (body-size
  limits, content-type checks, header handling) with no audit history. Express 5
  is the most-reviewed option in this space and handles async errors natively.
- **pg.** Node has no built-in PostgreSQL wire-protocol client. Writing one means
  implementing SCRAM-SHA-256 auth, TLS negotiation, and extended-query parameter
  binding. Server-side parameter binding is the core control behind Rule 3, and
  it must not be home-grown.
- **mongoose.** The official `mongodb` driver alone has no schema layer. Without
  mongoose, the `strict` schemas, validators, and `sanitizeFilter` operator
  neutralization would all have to be rebuilt. It is already used by
  `src/models/mongoose/ArtistShowcase.js`.
- **bcrypt.** Rule 4 requires bcrypt specifically. `node:crypto` provides
  `scrypt` and `pbkdf2` but not bcrypt, and a pure-JS bcrypt is slower, so it
  either forces a lower cost or makes the server easier to DoS. The schema's
  `chk_users_password_bcrypt_cost12` constraint requires the `$2[aby]$12+$`
  format that this package produces.
- **helmet.** A custom header middleware is feasible, but helmet keeps up with
  browser changes (for example, dropping `X-XSS-Protection`, or COOP/CORP
  defaults) and has no dependencies. Maintaining that ourselves would cost more
  than the zero-dependency package.
- **cors.** Preflight handling (`Vary: Origin`, `Access-Control-Allow-Credentials`,
  method and header echoing, `maxAge`) is easy to get subtly wrong, and mistakes
  here lead straight to the origin-reflection bug that Rule 5 forbids. We pass
  `cors` an allowlist function and reject `*` at startup.
- **express-rate-limit.** A custom in-memory limiter is possible, but this
  package's handling of IPv6 subnets (`ipv6Subnet`), `trust proxy` validation,
  and standard `RateLimit` headers prevents common bypasses. It also supports
  pluggable stores (for example Redis) for multi-instance deploys.
- **cookie-parser.** It is small (2 deps, from the expressjs org). Session
  *signing and verification* is **not** delegated to it. That is custom
  HMAC-SHA256 code in `src/middleware/auth.js`, using `node:crypto` with
  `timingSafeEqual`, so no JWT library is needed.
- **dotenv.** Node 24 has `--env-file`, but it fails hard when `.env` is missing
  (for example in CI or containers that inject env vars). `dotenv` with
  `quiet: true` degrades gracefully and has zero dependencies. **This package is
  the easiest to drop:** if we standardize on `node --env-file-if-exists=.env`,
  it can be removed.

### 3.2 Deliberately *not* added

- `jsonwebtoken` / `jose`: replaced by the minimal HMAC session token in `auth.js`.
- `express-mongo-sanitize`: replaced by the custom `rejectMongoOperators`
  middleware in `src/config/mongodb.js`, which rejects input instead of silently
  stripping it. The package also mutates `req.query`, which is read-only in Express 5.
- `morgan` / `winston`: not needed yet; `console` is enough until we have a log pipeline.
- `csurf` (deprecated): CSRF is covered by `SameSite=Strict` plus the
  `Origin`-allowlist check on unsafe methods in `src/app.js`.

## 4. Risks and required mitigations

1. **Very recent releases (supply-chain risk).** `mongoose@9.13.1` was published
   the same day as this audit, `express-rate-limit@8.7.5` six days before, and
   `dotenv@18.0.10` fifteen days before. Compromised packages are usually found
   within days, so a release this new has had no time to be scrutinized.
   **Before production:** pin exact versions (drop `^`), or roll back to the
   previous minor/patch of each package that is ≥ 14 days old. Re-run `npm audit`
   after the cooldown.
2. **Caret ranges.** `package.json` uses `^` ranges. The lockfile pins versions
   today, but `npm install` (not `npm ci`) can float them. CI and deploys must
   use `npm ci`.
3. **Native addon (`bcrypt`).** Prebuilt binaries cover win32-x64, linux-x64, and
   darwin. Exotic platforms (for example Alpine/musl) may need a build toolchain.
   Verify in the target container image.
4. **Install scripts.** Consider `npm ci --ignore-scripts` with an explicit
   rebuild of `bcrypt`, so other packages' lifecycle scripts never run.

## 5. Ongoing governance

- Run `npm audit --omit=dev` in CI and fail on `high` or above.
- Any new backend package needs its own `[DEPENDENCY RFC]` in `docs/rfcs/`
  before it is installed (Constitution Rule 6).
- Review this RFC at each major-version bump of a listed package.

## 6. Decision

Approve all nine packages at the locked versions for development. Production
promotion is conditional on mitigation §4.1 (pin or cool down the three
freshly-published versions).
