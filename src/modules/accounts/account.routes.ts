import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/database';
import { amountSchema, CURRENCY } from '../../utils/money';
import { parseOrThrow } from '../../utils/validation';
import {
  depositedPaiseTotal,
  depositsTotal,
  idempotentReplaysTotal,
  withdrawalsTotal,
  withdrawnPaiseTotal,
} from '../../observability/metrics';
import { parsePageQuery } from '../../utils/pagination';
import { fingerprint, readIdempotencyKey, runIdempotent } from '../idempotency';
import { userIdOf } from '../../auth/jwt';
import {
  createAccount,
  deposit,
  getAccount,
  listAccounts,
  listTransactions,
  withdraw,
} from './account.service';

const amountBodySchema = z.strictObject({ amount: amountSchema });

export function accountRouter(db: Db): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const account = await createAccount(db, userIdOf(res));
    req.log.info({ event: 'account.created', accountId: account.id }, 'account created');
    res.status(201).json({ ...account, currency: CURRENCY });
  });

  router.get('/', async (req, res) => {
    const page = await listAccounts(db, userIdOf(res), parsePageQuery(req.query));
    res.json({
      items: page.items.map((a) => ({ ...a, currency: CURRENCY })),
      nextCursor: page.nextCursor,
    });
  });

  router.get('/:accountId/transactions', async (req, res) => {
    const { accountId } = req.params;
    const page = await listTransactions(db, accountId, userIdOf(res), parsePageQuery(req.query));
    res.json({
      items: page.items.map((t) => ({ ...t, currency: CURRENCY })),
      nextCursor: page.nextCursor,
    });
  });

  router.get('/:accountId/balance', async (req, res) => {
    const account = await getAccount(db, req.params.accountId, userIdOf(res));
    res.json({ accountId: account.id, balance: account.balance, currency: CURRENCY });
  });

  router.post('/:accountId/deposit', async (req, res) => {
    const { accountId } = req.params;
    const key = readIdempotencyKey(req);
    const { amount } = parseOrThrow(amountBodySchema, req.body);

    const userId = userIdOf(res);
    const result = await runIdempotent(
      db,
      'deposit',
      userId,
      key,
      fingerprint('deposit', { accountId, amount }),
      async (tx) => {
        const record = await deposit(tx, accountId, userId, amount);
        return {
          status: 201,
          body: {
            depositId: record.id,
            accountId: record.accountId,
            amount: record.amount,
            balance: record.balance,
            currency: CURRENCY,
            createdAt: record.createdAt,
          },
        };
      },
    );

    // Counted after runIdempotent returns, i.e. after the transaction committed.
    if (result.replayed) {
      idempotentReplaysTotal.inc({ operation: 'deposit' });
      res.set('Idempotent-Replayed', 'true');
    } else {
      depositsTotal.inc();
      depositedPaiseTotal.inc(amount);
      req.log.info({ event: 'deposit.completed', accountId, amount }, 'deposit completed');
    }
    res.status(result.status).json(result.body);
  });

  router.post('/:accountId/withdraw', async (req, res) => {
    const { accountId } = req.params;
    const key = readIdempotencyKey(req);
    const { amount } = parseOrThrow(amountBodySchema, req.body);
    const userId = userIdOf(res);

    const result = await runIdempotent(
      db,
      'withdraw',
      userId,
      key,
      fingerprint('withdraw', { accountId, amount }),
      async (tx) => {
        const record = await withdraw(tx, accountId, userId, amount);
        return {
          status: 201,
          body: {
            withdrawalId: record.id,
            accountId: record.accountId,
            amount: record.amount,
            balance: record.balance,
            currency: CURRENCY,
            createdAt: record.createdAt,
          },
        };
      },
    );

    // Counted after runIdempotent returns, i.e. after the transaction committed.
    if (result.replayed) {
      idempotentReplaysTotal.inc({ operation: 'withdraw' });
      res.set('Idempotent-Replayed', 'true');
    } else {
      withdrawalsTotal.inc();
      withdrawnPaiseTotal.inc(amount);
      req.log.info({ event: 'withdrawal.completed', accountId, amount }, 'withdrawal completed');
    }
    res.status(result.status).json(result.body);
  });

  return router;
}
