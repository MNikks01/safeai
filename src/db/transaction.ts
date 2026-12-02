import { performance } from 'node:perf_hooks';
import { SqliteError } from 'better-sqlite3';
import {
  dbBusyTotal,
  dbLockWait,
  dbTransactionDuration,
  dbTransactionsTotal,
} from '../observability/metrics';
import type { Db } from './database';

/**
 * Runs `fn` in a BEGIN IMMEDIATE transaction and records lock wait, lock hold time and the
 * commit/rollback outcome. Any throw rolls back. When already inside a transaction, `fn`
 * joins it: the outer transaction owns commit/rollback and the metrics.
 */
export function runTransaction<T>(db: Db, operation: string, fn: () => T): T {
  if (db.inTransaction) return fn();

  const waitStart = performance.now();
  try {
    db.exec('BEGIN IMMEDIATE'); // blocks up to busy_timeout for the write lock
  } catch (err) {
    if (err instanceof SqliteError && err.code.startsWith('SQLITE_BUSY'))
      dbBusyTotal.inc({ operation });
    throw err;
  }
  dbLockWait.observe({ operation }, (performance.now() - waitStart) / 1000);

  const held = dbTransactionDuration.startTimer({ operation });
  try {
    const result = fn();
    db.exec('COMMIT');
    held({ outcome: 'commit' });
    dbTransactionsTotal.inc({ operation, outcome: 'commit' });
    return result;
  } catch (err) {
    if (db.inTransaction) db.exec('ROLLBACK');
    held({ outcome: 'rollback' });
    dbTransactionsTotal.inc({ operation, outcome: 'rollback' });
    throw err;
  }
}
