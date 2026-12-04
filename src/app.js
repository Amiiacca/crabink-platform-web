/**
 * CrabInk API application bootstrap.
 *
 * Constitution Rule 5: explicit CORS allowlist (never `*`, never reflected),
 * helmet security headers, Origin enforcement on state-changing requests,
 * rate limiting, then the contract routes, then 404 + centralized errors.
 */

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import dotenv from 'dotenv';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

import { closePostgres, pingPostgres } from './config/postgres.js';
import { closeMongo, connectMongo, pingMongo, rejectMongoOperators } from './config/mongodb.js';
import { SESSION_COOKIE_NAME, assertAuthConfig, verifySessionToken } from './middleware/auth.js';
import { forbidActorFields } from './middleware/bola.js';
import { errorHandler, forbidden, notFoundHandler } from './middleware/errorHandler.js';
import apiRouter from './routes/index.js';

dotenv.config({ quiet: true });

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Allowlist source: CORS_ORIGIN, or CLIENT_ORIGIN when CORS_ORIGIN is unset/blank.
 * (A fallback, not a union — one variable is always the single source of truth.)
 */
export function originAllowlistSource(env = process.env) {
  const primary = typeof env.CORS_ORIGIN === 'string' ? env.CORS_ORIGIN.trim() : '';
  return primary || env.CLIENT_ORIGIN;
}

/**
 * Parse the comma-separated allowlist into a strict set of origins.
 * Throws on `*`, `null`, paths, or anything that is not a bare scheme://host[:port].
 */
export function parseAllowedOrigins(raw = originAllowlistSource()) {
  if (!raw || !raw.trim()) {
    throw new Error('CORS_ORIGIN (or CLIENT_ORIGIN) must list at least one explicit origin');
  }
  const origins = raw.split(',').map((o) => o.trim()).filter(Boolean);
  for (const origin of origins) {
    if (origin === '*' || origin.includes('*') || origin === 'null') {
      throw new Error(`CORS_ORIGIN must not contain wildcards or "null" (got "${origin}")`);
    }
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`CORS_ORIGIN entry is not a valid origin: "${origin}"`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(`CORS_ORIGIN entry must be a bare origin like https://app.example.com (got "${origin}")`);
    }
    if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
      throw new Error(`CORS_ORIGIN must use https in production (got "${origin}")`);
    }
  }
  return new Set(origins);
}

function rateLimitHandler(req, res, _next, options) {
  res.status(options.statusCode).json({
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please try again later.',
      ...(req.id ? { requestId: req.id } : {}),
    },
  });
}

const RATE_WINDOW_MS = 15 * 60 * 1000;

function positiveIntFromEnv(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Per-15-minute quotas (tunable via env without code changes). */
export const RATE_LIMITS = Object.freeze({
  user: positiveIntFromEnv('RATE_LIMIT_USER_MAX', 1000), // per authenticated session user
  anon: positiveIntFromEnv('RATE_LIMIT_ANON_MAX', 300),  // per IP, no valid session
  ip: positiveIntFromEnv('RATE_LIMIT_IP_MAX', 3000),     // hard per-IP ceiling for all traffic
});

const RL_SUBJECT = Symbol('rateLimitSubject');

/**
 * User id from a cryptographically valid, unexpired session cookie, else null.
 * Forged or tampered cookies fall back to IP keying, so clients cannot mint
 * fresh buckets; the per-IP ceiling bounds multi-account quota multiplication.
 */
function rateLimitSubject(req) {
  if (!(RL_SUBJECT in req)) {
    req[RL_SUBJECT] = verifySessionToken(req.cookies?.[SESSION_COOKIE_NAME])?.sub ?? null;
  }
  return req[RL_SUBJECT];
}

/** General API throttle: keyed per session user when authenticated, per IP otherwise. */
export const apiLimiter = rateLimit({
  windowMs: RATE_WINDOW_MS,
  limit: (req) => (rateLimitSubject(req) ? RATE_LIMITS.user : RATE_LIMITS.anon),
  keyGenerator: (req) => {
    const subject = rateLimitSubject(req);
    return subject ? `user:${subject}` : `ip:${ipKeyGenerator(req.ip, 56)}`;
  },
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: rateLimitHandler,
});

/** Abuse ceiling per IP across all identities (no headers, to keep apiLimiter's quota readable). */
export const ipCeilingLimiter = rateLimit({
  windowMs: RATE_WINDOW_MS,
  limit: RATE_LIMITS.ip,
  standardHeaders: false,
  legacyHeaders: false,
  ipv6Subnet: 56,
  handler: rateLimitHandler,
});

/** Strict throttle for credential endpoints (brute-force / credential stuffing). */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  ipv6Subnet: 56,
  skipSuccessfulRequests: true,
  handler: rateLimitHandler,
});

/**
 * Readiness check for both datastores.
 *
 * NOTE: not exposed as an HTTP route — `GET /health` is not defined in
 * docs/openapi.json, and Constitution Rule 1 forbids undeclared endpoints.
 * Add it to the contract first, then mount:
 *   app.get('/health', async (_req, res) => {
 *     const h = await checkHealth();
 *     res.status(h.status === 'ok' ? 200 : 503).json(h);
 *   });
 */
export async function checkHealth() {
  const probe = async (fn) => {
    try {
      await fn();
      return 'up';
    } catch {
      return 'down';
    }
  };
  const [postgres, mongodb] = await Promise.all([probe(pingPostgres), probe(pingMongo)]);
  return {
    status: postgres === 'up' && mongodb === 'up' ? 'ok' : 'degraded',
    checks: { postgres, mongodb },
    timestamp: new Date().toISOString(),
  };
}

export function createApp({ allowedOrigins = parseAllowedOrigins() } = {}) {
  assertAuthConfig();

  const app = express();
  app.disable('x-powered-by');

  // Only trust X-Forwarded-For when explicitly configured (rate-limit keys depend on it).
  const trustProxy = Number.parseInt(process.env.TRUST_PROXY ?? '', 10);
  app.set('trust proxy', Number.isInteger(trustProxy) && trustProxy > 0 ? trustProxy : false);

  // Server-generated request id (client-supplied ids are never trusted).
  app.use((req, res, next) => {
    req.id = randomUUID();
    res.setHeader('X-Request-Id', req.id);
    next();
  });

  // JSON API — lock CSP down completely; nothing here renders HTML.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
        },
      },
      strictTransportSecurity: process.env.NODE_ENV === 'production'
        ? { maxAge: 63072000, includeSubDomains: true, preload: true }
        : false,
      referrerPolicy: { policy: 'no-referrer' },
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );

  // Authenticated responses must not be cached by browsers or intermediaries.
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(
    cors({
      // Allowlist lookup — never `*`, never echo an unlisted Origin.
      origin(origin, callback) {
        callback(null, Boolean(origin) && allowedOrigins.has(origin));
      },
      credentials: true,
      // PUT / DELETE: archiving and deleting orders, removing saved payment methods (docs/openapi.json).
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type'],
      exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy'],
      maxAge: 600,
    }),
  );

  // CSRF defense in depth (alongside SameSite=Strict): state-changing requests
  // carrying an Origin must come from the allowlist.
  app.use((req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = req.get('Origin');
    if (origin && !allowedOrigins.has(origin)) return next(forbidden('Origin not allowed.'));
    return next();
  });

  // Cookies are parsed before rate limiting so authenticated traffic is keyed per user.
  app.use(cookieParser());
  app.use('/api', ipCeilingLimiter);
  app.use('/api', apiLimiter);
  // Wrong current passwords count too, so a hijacked session can't guess the password.
  app.use(['/api/auth/login', '/api/auth/register', '/api/auth/password'], authLimiter);

  // Artist profile writes carry whole portfolios, which may include uploaded images
  // (data:image URLs, docs/openapi.json PortfolioSample), so signed-in callers get 4 MB
  // there. Everything else, and every unauthenticated request, keeps 100 KB. The
  // general parser below skips bodies that were already parsed here.
  const artistBodyParser = express.json({ limit: '4mb', strict: true, type: 'application/json' });
  const generalBodyParser = express.json({ limit: '100kb', strict: true, type: 'application/json' });
  const BODY_READ = Symbol('bodyRead');
  app.use('/api/artists', (req, res, next) => {
    if ((req.method !== 'POST' && req.method !== 'PATCH') || !rateLimitSubject(req)) return next();
    req[BODY_READ] = true; // the stream is consumed here; never read it twice
    return artistBodyParser(req, res, next);
  });
  // Order updates carry an uploaded sketch preview or up to 5 reference pictures
  // (docs/openapi.json createOrderUpdate): 2 MB for signed-in callers.
  const updateBodyParser = express.json({ limit: '2mb', strict: true, type: 'application/json' });
  // Final pieces carry the full-resolution artwork (up to 8 MiB decoded, docs/openapi.json
  // submitOrderDeliverable): 12 MB for signed-in callers.
  const deliverableBodyParser = express.json({ limit: '12mb', strict: true, type: 'application/json' });
  app.use('/api/orders', (req, res, next) => {
    if (req.method !== 'POST' || !rateLimitSubject(req)) return next();
    let parser = null;
    if (/^\/[^/]+\/updates\/?$/.test(req.path)) parser = updateBodyParser;
    else if (/^\/[^/]+\/deliverable\/?$/.test(req.path)) parser = deliverableBodyParser;
    if (!parser) return next();
    req[BODY_READ] = true;
    return parser(req, res, next);
  });
  app.use((req, res, next) => (req[BODY_READ] ? next() : generalBodyParser(req, res, next)));

  // Input guards — run before every router
  app.use(rejectMongoOperators);
  app.use(forbidActorFields);

  // Contract routes (docs/openapi.json). Every request reaching here has
  // already passed helmet, CORS, the Origin check, rate limits, and the guards.
  app.use('/api', apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

async function start() {
  const port = Number.parseInt(process.env.PORT ?? '3000', 10);
  const app = createApp();

  await connectMongo();
  const health = await checkHealth();
  if (health.status !== 'ok') {
    throw new Error(`Startup readiness check failed: ${JSON.stringify(health.checks)}`);
  }

  const server = app.listen(port, () => {
    console.log(`[crabink] API listening on port ${port}`);
  });

  const shutdown = (signal) => {
    console.log(`[crabink] ${signal} received, shutting down`);
    server.close(async () => {
      await Promise.allSettled([closePostgres(), closeMongo()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const isEntrypoint = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  start().catch((err) => {
    console.error('[crabink] failed to start:', err.message);
    process.exit(1);
  });
}
