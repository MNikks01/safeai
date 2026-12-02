import pg from 'pg';
import { logger } from '../observability/logger';
import { SCHEMA_SQL } from './schema';

// BIGINT columns are capped at Number.MAX_SAFE_INTEGER by CHECK constraints, so parsing them
// as numbers is exact. (pg returns them as strings by default.)
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Db = pg.Pool;
/** The pool, or a client already inside a transaction (see runTransaction). */
export type Queryable = pg.Pool | pg.PoolClient;

export interface DatabaseOptions {
  connectionString: string;
  /** Connections per process. */
  max?: number;
  /** Waiting longer than this for a row lock fails with 55P03 (mapped to 503). */
  lockTimeoutMs?: number;
  /** Tests isolate themselves in a throwaway schema. */
  schema?: string;
}

const SCHEMA_LOCK_ID = 7_302_001; // any constant; serializes schema init across replicas

export async function openDatabase(opts: DatabaseOptions): Promise<Db> {
  if (opts.schema !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(opts.schema)) {
    throw new Error(`Invalid schema name: ${opts.schema}`);
  }
  const settings = [`-c lock_timeout=${opts.lockTimeoutMs ?? 5000}`, '-c statement_timeout=10000'];
  if (opts.schema) settings.push(`-c search_path=${opts.schema}`);

  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    max: opts.max ?? 10,
    connectionTimeoutMillis: 5000, // waiting longer for a free connection fails (mapped to 503)
    options: settings.join(' '),
  });
  // An idle client losing its connection must not crash the process; the pool replaces it.
  pool.on('error', (err) => logger.error({ err }, 'idle database client error'));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Waiting for another replica's init is expected; the request-path lock_timeout does not apply.
    await client.query("SET LOCAL lock_timeout = '60s'");
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK_ID]);
    if (opts.schema) await client.query(`CREATE SCHEMA IF NOT EXISTS "${opts.schema}"`);
    await client.query(SCHEMA_SQL);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    await pool.end();
    throw err;
  } finally {
    client.release();
  }
  return pool;
}

const BUSY_SQLSTATES = new Set([
  '55P03', // lock_not_available: lock_timeout expired
  '57014', // query_canceled: statement_timeout expired
  '40P01', // deadlock_detected (rows are locked in a fixed order, so not expected)
]);

/** Transient overload: the request can be retried. */
export function isBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ('code' in err && typeof err.code === 'string' && BUSY_SQLSTATES.has(err.code)) return true;
  return err.message.includes('timeout exceeded when trying to connect'); // pool exhausted
}

export function isCheckViolation(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === '23514';
}
