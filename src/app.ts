import express from 'express';
import { requireAuth, type VerifyToken } from './auth/jwt';
import type { Db } from './db/database';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { accountRouter } from './modules/accounts/account.routes';
import { transferRouter } from './modules/transfers/transfer.routes';
import { requestLogger, requestMetrics } from './observability/http';
import { registerDbGauges, registry } from './observability/metrics';

export function createApp(db: Db, verifyToken: VerifyToken): express.Express {
  registerDbGauges(db);

  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger);
  app.use(requestMetrics);
  app.use(express.json({ limit: '10kb' }));

  app.get('/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  });
  // Scraped by Prometheus on the internal network; nginx does not expose it publicly.
  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', registry.contentType).send(await registry.metrics());
  });
  // Everything below needs a valid JWT; /health and /metrics above stay open.
  app.use(requireAuth(verifyToken));
  app.use('/accounts', accountRouter(db));
  app.use('/transfers', transferRouter(db));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
