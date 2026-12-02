import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach } from 'vitest';
import { createApp } from '../src/app';
import { createVerifier, type JwtConfig } from '../src/auth/jwt';
import { openDatabase, type DatabaseOptions, type Db } from '../src/db/database';

// Start it with: docker compose up -d postgres
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://wallet:wallet@localhost:5432/wallet';

export const TEST_JWT = {
  issuer: 'https://auth.test',
  audience: 'wallet-api',
  secret: 'test-secret-that-is-at-least-32-bytes-long',
} satisfies JwtConfig;

/** A valid HS256 token for `sub`; options build invalid ones. */
export async function signToken(
  sub: string,
  {
    secret = TEST_JWT.secret,
    issuer = TEST_JWT.issuer,
    audience = TEST_JWT.audience,
    expiresIn = '5m' as string | number,
  } = {},
): Promise<string> {
  return new SignJWT()
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(new TextEncoder().encode(secret));
}

// Every test gets its own schema, so test files can run in parallel against one database.
const pools: Db[] = [];
const schemas: string[] = [];
let admin: pg.Pool | undefined;

export function newSchema(): string {
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  schemas.push(schema);
  return schema;
}

export async function openTestDb(
  schema: string = newSchema(),
  options: Partial<DatabaseOptions> = {},
): Promise<Db> {
  const db = await openDatabase({
    connectionString: TEST_DATABASE_URL,
    schema,
    max: 5,
    ...options,
  });
  pools.push(db);
  return db;
}

afterEach(async () => {
  // A test may already have ended its pool; ending twice throws.
  await Promise.all(pools.splice(0).map((db) => db.end().catch(() => undefined)));
  const drop = schemas.splice(0);
  if (drop.length === 0) return;
  admin ??= new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await admin.query(drop.map((s) => `DROP SCHEMA IF EXISTS "${s}" CASCADE;`).join('\n'));
});

afterAll(async () => {
  await admin?.end();
  admin = undefined;
});

export async function setup(db?: Db) {
  db ??= await openTestDb();
  const app = createApp(db, createVerifier(TEST_JWT));

  /** A client that sends a valid token for `sub` on every request. */
  async function as(sub: string) {
    return request.agent(app).set('Authorization', `Bearer ${await signToken(sub)}`);
  }
  const api = await as('user-1');
  const anon = request(app);

  async function createAccount(): Promise<string> {
    const res = await api.post('/accounts').expect(201);
    return res.body.id as string;
  }

  async function deposit(accountId: string, amount: number): Promise<void> {
    await api.post(`/accounts/${accountId}/deposit`).send({ amount }).expect(201);
  }

  async function balanceOf(accountId: string): Promise<number> {
    const res = await api.get(`/accounts/${accountId}/balance`).expect(200);
    return res.body.balance as number;
  }

  return { db, app, api, anon, as, createAccount, deposit, balanceOf };
}

export type TestContext = Awaited<ReturnType<typeof setup>>;

/** Money in the system must always equal money deposited into it. */
export async function moneySupply(db: Db): Promise<{ balances: number; deposits: number }> {
  const { rows } = await db.query<{ balances: number; deposits: number }>(
    `SELECT (SELECT COALESCE(SUM(balance), 0) FROM accounts)::bigint AS balances,
            (SELECT COALESCE(SUM(amount), 0) FROM deposits)::bigint AS deposits`,
  );
  return rows[0] ?? { balances: 0, deposits: 0 };
}

export async function countRows(
  db: Db,
  table: 'transfers' | 'deposits' | 'withdrawals',
): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return rows[0]?.n ?? 0;
}
