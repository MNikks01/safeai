import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';
import { logger } from './logger';
import { httpRequestDuration, httpRequestsInFlight } from './metrics';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
const QUIET_PATHS = new Set(['/health', '/metrics']); // polled constantly; not worth a log line

/** Access log with a request ID (reused from nginx's X-Request-ID when well formed). */
export const requestLogger = pinoHttp({
  logger,
  quietReqLogger: true, // req.log lines carry only reqId; the full request is in the access log
  genReqId(req, res) {
    const incoming = req.headers['x-request-id'];
    const id =
      typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-ID', id);
    return id;
  },
  autoLogging: { ignore: (req) => QUIET_PATHS.has(req.url ?? '') },
  customLogLevel: (_req, res, err) =>
    err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
});

/** Latency histogram labelled by route template (e.g. /accounts/:accountId/balance), never raw URL. */
export const requestMetrics: RequestHandler = (req, res, next) => {
  const stop = httpRequestDuration.startTimer();
  httpRequestsInFlight.inc();
  // 'close' fires for both completed and aborted responses; 'finish' only for completed.
  res.once('close', () => httpRequestsInFlight.dec());
  res.on('finish', () => {
    const route = req.route ? `${req.baseUrl}${String(req.route.path)}` : 'unmatched';
    stop({ method: req.method, route, status: String(res.statusCode) });
  });
  next();
};
