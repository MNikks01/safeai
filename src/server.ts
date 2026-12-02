import { createApp } from './app';
import { createVerifier } from './auth/jwt';
import { config } from './config';
import { openDatabase } from './db/database';
import { logger } from './observability/logger';

async function main(): Promise<void> {
  const verifyToken = createVerifier(config.jwt); // throws before the DB is touched
  const db = await openDatabase({ connectionString: config.databaseUrl, max: config.dbPoolMax });
  const server = createApp(db, verifyToken).listen(config.port, () => {
    logger.info({ port: config.port, dbPoolMax: config.dbPoolMax }, 'wallet API listening');
  });

  let shuttingDown = false;

  function shutdown(signal: string): void {
    // A second signal must not close the server and database twice.
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    server.close((err) => {
      // In-flight requests have finished, so no transaction is using the pool.
      void db.end().finally(() => {
        if (err) {
          logger.error({ err }, 'error while closing server');
          process.exit(1);
        }
        process.exit(0);
      });
    });
    // Force exit if open connections keep the server alive.
    setTimeout(() => {
      logger.error('forced shutdown after timeout');
      process.exit(1);
    }, 10_000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
