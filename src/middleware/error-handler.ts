import type { ErrorRequestHandler, RequestHandler } from 'express';
import { SqliteError } from 'better-sqlite3';
import { requestErrorsTotal } from '../observability/metrics';
import { AppError } from '../utils/errors';

export const notFoundHandler: RequestHandler = (req, res) => {
  res
    .status(404)
    .json({ error: { code: 'ROUTE_NOT_FOUND', message: `Cannot ${req.method} ${req.path}` } });
};

function isBodyParserError(err: unknown): err is { status: number; type: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    'status' in err &&
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status < 500
  );
}

// Clients get a stable code and safe message; SQL errors and stacks are only logged.
export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  if (err instanceof AppError) {
    requestErrorsTotal.inc({ code: err.code });
    req.log.warn({ code: err.code, details: err.details }, err.message);
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    });
    return;
  }

  if (isBodyParserError(err)) {
    const message =
      err.type === 'entity.parse.failed' ? 'Malformed JSON body' : 'Invalid request body';
    res.status(err.status).json({ error: { code: 'BAD_REQUEST', message } });
    return;
  }

  if (err instanceof SqliteError && err.code === 'SQLITE_CONSTRAINT_CHECK') {
    requestErrorsTotal.inc({ code: 'CONSTRAINT_VIOLATION' });
    req.log.warn({ err }, 'constraint violation');
    // Last line of defence, e.g. a balance that would exceed the maximum.
    res.status(409).json({
      error: { code: 'CONSTRAINT_VIOLATION', message: 'Operation violates a balance constraint' },
    });
    return;
  }

  if (err instanceof SqliteError && err.code.startsWith('SQLITE_BUSY')) {
    requestErrorsTotal.inc({ code: 'BUSY' });
    req.log.error({ err }, 'database busy');
    res
      .status(503)
      .json({ error: { code: 'BUSY', message: 'Database is busy, retry the request' } });
    return;
  }

  requestErrorsTotal.inc({ code: 'INTERNAL_ERROR' });
  req.log.error({ err }, 'unexpected error');
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
};
