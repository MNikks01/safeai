import { performance } from 'node:perf_hooks';
import pg from 'pg';
import {
  dbBusyTotal,
  dbPoolAcquire,
  dbTransactionDuration,
  dbTransactionsTotal,
} from '../observability/metrics';
import { isBusyError, type Queryable } from './database';

/**
 * Runs `fn` in a transaction on one pooled connection and records pool wait, transaction
 * duration and the commit/rollback outcome. Any throw rolls back. When given a client that
 * is already inside a transaction, `fn` joins it: the outer transaction owns commit/rollback
 * and the metrics.
 */
export async function runTransaction<T>(
  db: Queryable,
  operation: string,
  fn: (tx: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!(db instanceof pg.Pool)) return fn(db);

  const waitStart = performance.now();
  let client: pg.PoolClient;
  try {
    client = await db.connect();
  } catch (err) {
    if (isBusyError(err)) dbBusyTotal.inc({ operation });
    throw err;
  }
  dbPoolAcquire.observe({ operation }, (performance.now() - waitStart) / 1000);

  const held = dbTransactionDuration.startTimer({ operation });
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    held({ outcome: 'commit' });
    dbTransactionsTotal.inc({ operation, outcome: 'commit' });
    return result;
  } catch (err) {
    // A connection that cannot even roll back is destroyed instead of returned to the pool.
    await client.query('ROLLBACK').catch(() => (broken = true));
    held({ outcome: 'rollback' });
    dbTransactionsTotal.inc({ operation, outcome: 'rollback' });
    if (isBusyError(err)) dbBusyTotal.inc({ operation });
    throw err;
  } finally {
    client.release(broken);
  }
}
