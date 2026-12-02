// Runs in a worker thread with its own SQLite connection, so transactions from
// different workers really contend for the database write lock.
import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '../../src/db/database';
import { transfer } from '../../src/modules/transfers/transfer.service';
import { AppError } from '../../src/utils/errors';

interface Job {
  dbPath: string;
  start: Int32Array;
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  attempts: number;
}

const job = workerData as Job;
const db = openDatabase(job.dbPath);
const outcome = { succeeded: 0, rejected: 0, errors: [] as string[] };

parentPort?.postMessage('ready');
Atomics.wait(job.start, 0, 0); // block until every worker is ready, then start together

for (let i = 0; i < job.attempts; i++) {
  try {
    transfer(db, job);
    outcome.succeeded++;
  } catch (err) {
    if (err instanceof AppError && err.code === 'INSUFFICIENT_FUNDS') outcome.rejected++;
    else outcome.errors.push(String(err));
  }
}

db.close();
parentPort?.postMessage(outcome);
