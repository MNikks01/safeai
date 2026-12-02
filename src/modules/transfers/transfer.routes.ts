import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/database';
import { amountSchema, CURRENCY } from '../../utils/money';
import { parseOrThrow } from '../../utils/validation';
import {
  idempotentReplaysTotal,
  transferredPaiseTotal,
  transfersTotal,
} from '../../observability/metrics';
import { fingerprint, readIdempotencyKey, runIdempotent } from '../idempotency';
import { AppError } from '../../utils/errors';
import { userIdOf } from '../../auth/jwt';
import { transfer } from './transfer.service';

const transferBodySchema = z.strictObject({
  fromAccountId: z.string().min(1),
  toAccountId: z.string().min(1),
  amount: amountSchema,
});

export function transferRouter(db: Db): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    try {
      await handleTransfer(req, res);
    } catch (err) {
      transfersTotal.inc({
        outcome: err instanceof AppError ? err.code.toLowerCase() : 'internal_error',
      });
      throw err;
    }
  });

  async function handleTransfer(req: Request, res: Response): Promise<void> {
    const key = readIdempotencyKey(req);
    const { fromAccountId, toAccountId, amount } = parseOrThrow(transferBodySchema, req.body);
    const input = { fromAccountId, toAccountId, amount };

    const userId = userIdOf(res);
    const result = await runIdempotent(
      db,
      'transfer',
      userId,
      key,
      fingerprint('transfer', input),
      async (tx) => ({
        status: 201,
        body: { ...(await transfer(tx, input, userId)), currency: CURRENCY },
      }),
    );

    // Counted after runIdempotent returns, i.e. after the transaction committed.
    if (result.replayed) {
      idempotentReplaysTotal.inc({ operation: 'transfer' });
      res.set('Idempotent-Replayed', 'true');
    } else {
      transfersTotal.inc({ outcome: 'success' });
      transferredPaiseTotal.inc(amount);
      req.log.info({ event: 'transfer.completed', ...input }, 'transfer completed');
    }
    res.status(result.status).json(result.body);
  }

  return router;
}
