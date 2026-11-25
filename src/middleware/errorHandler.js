/**
 * CrabInk centralized error handling.
 *
 * All errors leave the API in the contract's `ErrorResponse` shape:
 *   { "error": { "code": string, "message": string, "details"?: ErrorDetail[], "requestId"?: string } }
 *
 * Internal details (stack traces, SQL, constraint names, driver messages) are
 * logged server-side only — never sent to clients.
 */

export class HttpError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} code
   * @param {string} message
   * @param {{field: string, issue: string}[]} [details]
   */
  constructor(statusCode, code, message, details) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    if (details?.length) this.details = details;
    this.expose = true;
  }
}

// Messages mirror the examples in docs/openapi.json components.responses.
export const unauthorized = (message = 'Authentication is required to access this resource.') =>
  new HttpError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You do not have permission to access or modify this resource.') =>
  new HttpError(403, 'FORBIDDEN', message);
export const notFound = (message = 'The requested resource was not found.') =>
  new HttpError(404, 'NOT_FOUND', message);
export const conflict = (message = 'The requested action conflicts with the current state of the resource.') =>
  new HttpError(409, 'CONFLICT', message);
export const validationError = (details, message = 'One or more fields failed validation.') =>
  new HttpError(422, 'VALIDATION_ERROR', message, details);

const DEFAULT_CODES = {
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
};

/**
 * Translate known library/driver errors into safe HttpErrors.
 * Returns null for anything unrecognized (→ 500).
 */
function translate(err) {
  if (err instanceof HttpError) return err;

  // body-parser (express.json) — checked before the generic statusCode branch
  if (err.type === 'entity.parse.failed') {
    return validationError([{ field: 'body', issue: 'Malformed JSON' }]);
  }
  if (err.type === 'entity.too.large') {
    return new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.');
  }
  if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
    return validationError([{ field: 'body', issue: 'Unsupported encoding' }]);
  }

  // Errors deliberately tagged by our own code (e.g. rejectMongoOperators,
  // ArtistShowcase.assertNoMongoOperators): uppercase code + known 4xx status.
  if (
    DEFAULT_CODES[err.statusCode]
    && typeof err.code === 'string'
    && /^[A-Z_]+$/.test(err.code)
  ) {
    return new HttpError(err.statusCode, err.code, err.message, err.details);
  }

  // PostgreSQL (SQLSTATE codes) — constraint names are NOT echoed back.
  if (typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) && err.severity) {
    switch (err.code) {
      case '23505': // unique_violation
        return conflict('A resource with these unique values already exists.');
      case '23503': // foreign_key_violation
        return conflict('A referenced resource does not exist or is still in use.');
      case '23514': // check_violation
      case '23502': // not_null_violation
      case '22001': // string_data_right_truncation
      case '22003': // numeric_value_out_of_range
      case '22P02': // invalid_text_representation (e.g. bad uuid)
      case '22007': // invalid_datetime_format
        return validationError(undefined, 'One or more fields violate data constraints.');
      case '40001': // serialization_failure
      case '40P01': // deadlock_detected
      case '55P03': // lock_not_available
        return conflict('The resource was modified concurrently. Please retry.');
      default:
        return null;
    }
  }

  // Mongoose
  if (err.name === 'ValidationError' && err.errors) {
    const details = Object.entries(err.errors).map(([field, e]) => ({
      field,
      // ValidatorError messages are authored in our schemas; CastError messages
      // embed raw input, so they are replaced with a generic issue.
      issue: e.name === 'ValidatorError' ? e.message : 'Invalid value',
    }));
    return validationError(details);
  }
  if (err.name === 'CastError') {
    return validationError([{ field: String(err.path ?? 'value'), issue: 'Invalid value' }]);
  }
  if (err.name === 'StrictModeError') {
    return validationError([{ field: String(err.path ?? 'payload'), issue: 'Unknown field' }]);
  }
  if ((err.name === 'MongoServerError' || err.name === 'MongoError') && err.code === 11000) {
    return conflict('A resource with these unique values already exists.');
  }

  return null;
}

/** 404 for any request that matched no route. Mount after all routers. */
export function notFoundHandler(_req, _res, next) {
  next(notFound());
}

/** Final Express error handler (4-arity is required for Express to treat it as such). */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  const requestId = req.id;
  const httpErr = translate(err);

  if (!httpErr) {
    console.error(`[error] requestId=${requestId}`, err);
  }

  const status = httpErr?.statusCode ?? 500;
  const body = {
    error: {
      code: httpErr?.code ?? 'INTERNAL_ERROR',
      message: httpErr?.message ?? 'An unexpected error occurred.',
      ...(httpErr?.details ? { details: httpErr.details } : {}),
      ...(requestId ? { requestId } : {}),
    },
  };

  if (res.headersSent) {
    // Can't send a clean JSON error mid-stream; let Express close the socket.
    return res.end();
  }
  return res.status(status).json(body);
}
