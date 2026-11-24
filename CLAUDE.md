# CrabInk Full-Stack System Constitution (CLAUDE.md / GEMINI.md)

1. **CONTRACT COMPLIANCE:** Never create, alter, or implement an API endpoint unless its path, HTTP method, request/response schema, and status codes already exist in `docs/openapi.json`.
2. **BOLA / ROW-LEVEL ACCESS PREVENTION:** Every route reading or modifying user-owned or order-scoped data (`users`, `commission_tiers`, `commission_orders`, `order_updates`, `order_deliverables`, `disputes`) MUST enforce authentication and row-level authorization (`client_id = req.user.id` or `artist_id = req.user.id`, or explicit owner check) before querying or mutating records. Never trust `client_id` or `artist_id` from request bodies when deriving the acting user.
3. **DATABASE RULES (POSTGRESQL & MONGODB):**
   - PostgreSQL MUST use parameterized queries or bound ORM parameters exclusively—never concatenate or interpolate strings into SQL.
   - Financial/order state changes MUST run inside database transactions with explicit `CHECK` and foreign-key constraints respected.
   - MongoDB queries MUST reject operator-injection payloads (`$` keys in user input) and never store authoritative order states or payment flags.
4. **AUTH & COOKIE SECURITY:** Passwords MUST be hashed with `bcrypt` (cost >= 12). Auth/session cookies MUST be set with `HttpOnly; Secure; SameSite=Strict`.
5. **CORS & SECURITY HEADERS:** Never use wildcard `*` CORS origins or reflect arbitrary `Origin` headers with credentials enabled. Enforce explicit allowlisted origins and security headers.
6. **DEPENDENCY GOVERNANCE (RFC PROTOCOL):** Before adding any backend npm package, create a `[DEPENDENCY RFC]` note in `docs/rfcs/` documenting `npm audit` status, CVEs, and why existing/custom code is insufficient.