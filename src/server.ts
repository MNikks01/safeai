import { createApp } from './app';
import { config } from './config';
import { openDatabase } from './db/database';
import { logger } from './observability/logger';

const db = openDatabase(config.databasePath);
const server = createApp(db).listen(config.port, () => {
  logger.info({ port: config.port, databasePath: config.databasePath }, 'wallet API listening');
});

let shuttingDown = false;

function shutdown(signal: string): void {
  // A second signal must not close the server and database twice.
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  server.close((err) => {
    db.close();
    if (err) {
      logger.error({ err }, 'error while closing server');
      process.exit(1);
    }
    process.exit(0);
  });
  // Force exit if open connections keep the server alive.
  setTimeout(() => {
    logger.error('forced shutdown after timeout');
    db.close();
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
