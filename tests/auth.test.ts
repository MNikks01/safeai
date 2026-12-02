import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeEach, describe, expect, it } from 'vitest';
import { createVerifier } from '../src/auth/jwt';
import { setup, signToken, TEST_JWT, type TestContext } from './helpers';

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

describe('authentication', () => {
  let ctx: TestContext;
  let account: string;

  beforeEach(async () => {
    ctx = await setup();
    account = await ctx.createAccount();
    await ctx.deposit(account, 10000);
  });

  const withToken = (token: string) =>
    ctx.anon.get(`/accounts/${account}/balance`).set('Authorization', `Bearer ${token}`);

  it('rejects every wallet route without a token, with 401 and WWW-Authenticate', async () => {
    const requests = [
      ctx.anon.post('/accounts'),
      ctx.anon.get(`/accounts/${account}/balance`),
      ctx.anon.post(`/accounts/${account}/deposit`).send({ amount: 100 }),
      ctx.anon.post('/transfers').send({ fromAccountId: account, toAccountId: account, amount: 1 }),
    ];
    for (const res of await Promise.all(requests)) {
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }
    expect(await ctx.balanceOf(account)).toBe(10000);
  });

  it('keeps /health open', async () => {
    await ctx.anon.get('/health').expect(200);
  });

  it('rejects a non-Bearer scheme', async () => {
    await ctx.anon
      .get(`/accounts/${account}/balance`)
      .set('Authorization', `Basic ${await signToken('user-1')}`)
      .expect(401);
  });

  it.each([
    ['a wrong signature', { secret: 'another-secret-that-is-at-least-32-bytes' }],
    ['a wrong issuer', { issuer: 'https://evil.test' }],
    ['a wrong audience', { audience: 'other-api' }],
    ['an expired token', { expiresIn: now() - 120 }], // beyond the 30s clock tolerance
  ])('rejects %s', async (_label, options) => {
    const res = await withToken(await signToken('user-1', options)).expect(401);
    expect(res.body.error).toEqual({ code: 'UNAUTHORIZED', message: 'Invalid or expired token' });
  });

  it('rejects alg=none and garbage tokens', async () => {
    const payload = {
      sub: 'user-1',
      iss: TEST_JWT.issuer,
      aud: TEST_JWT.audience,
      exp: now() + 60,
    };
    await withToken(`${b64({ alg: 'none' })}.${b64(payload)}.`).expect(401);
    await withToken('not-a-jwt').expect(401);
  });

  it('rejects a token without sub or exp', async () => {
    const key = new TextEncoder().encode(TEST_JWT.secret);
    const base = () =>
      new SignJWT()
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(TEST_JWT.issuer)
        .setAudience(TEST_JWT.audience);
    await withToken(await base().setExpirationTime('5m').sign(key)).expect(401);
    await withToken(await base().setSubject('user-1').sign(key)).expect(401);
  });
});

describe('authorization (account ownership)', () => {
  let ctx: TestContext;
  let mine: string;
  let other: Awaited<ReturnType<TestContext['as']>>;

  beforeEach(async () => {
    ctx = await setup();
    mine = await ctx.createAccount();
    await ctx.deposit(mine, 10000);
    other = await ctx.as('user-2');
  });

  it("returns 404 for another user's account balance, deposit and transfer source", async () => {
    const theirs = (await other.post('/accounts').expect(201)).body.id as string;

    const balance = await other.get(`/accounts/${mine}/balance`).expect(404);
    expect(balance.body.error.code).toBe('ACCOUNT_NOT_FOUND');
    await other.post(`/accounts/${mine}/deposit`).send({ amount: 100 }).expect(404);
    await other
      .post('/transfers')
      .send({ fromAccountId: mine, toAccountId: theirs, amount: 100 })
      .expect(404);

    expect(await ctx.balanceOf(mine)).toBe(10000);
    expect((await other.get(`/accounts/${theirs}/balance`).expect(200)).body.balance).toBe(0);
  });

  it("allows paying into another user's account", async () => {
    const theirs = (await other.post('/accounts').expect(201)).body.id as string;
    await ctx.api
      .post('/transfers')
      .send({ fromAccountId: mine, toAccountId: theirs, amount: 2500 })
      .expect(201);
    expect(await ctx.balanceOf(mine)).toBe(7500);
    expect((await other.get(`/accounts/${theirs}/balance`).expect(200)).body.balance).toBe(2500);
  });

  it('scopes idempotency keys per user', async () => {
    const theirs = (await other.post('/accounts').expect(201)).body.id as string;
    const mineRes = await ctx.api
      .post(`/accounts/${mine}/deposit`)
      .set('Idempotency-Key', 'shared-key')
      .send({ amount: 100 })
      .expect(201);
    const theirsRes = await other
      .post(`/accounts/${theirs}/deposit`)
      .set('Idempotency-Key', 'shared-key')
      .send({ amount: 300 })
      .expect(201); // not 409 IDEMPOTENCY_KEY_REUSED, and not a replay of user-1's response
    expect(theirsRes.headers['idempotent-replayed']).toBeUndefined();
    expect(theirsRes.body.depositId).not.toBe(mineRes.body.depositId);
  });
});

describe('createVerifier', () => {
  it('fails closed on missing or ambiguous configuration', () => {
    const { issuer, audience, secret } = TEST_JWT;
    expect(() => createVerifier({ issuer, audience })).toThrow(/exactly one/);
    expect(() =>
      createVerifier({ issuer, audience, secret, jwksUrl: 'https://idp.test/jwks' }),
    ).toThrow(/exactly one/);
    expect(() => createVerifier({ audience, secret })).toThrow(/JWT_ISSUER/);
    expect(() => createVerifier({ issuer, audience, secret: 'short' })).toThrow(/32 bytes/);
  });

  it('verifies ES256 tokens against a JWKS endpoint, and rejects HS256 there', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
    const server = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const verify = createVerifier({
        issuer: TEST_JWT.issuer,
        audience: TEST_JWT.audience,
        jwksUrl: `http://127.0.0.1:${port}/jwks`,
      });
      const token = await new SignJWT()
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setSubject('idp-user')
        .setIssuer(TEST_JWT.issuer)
        .setAudience(TEST_JWT.audience)
        .setExpirationTime('5m')
        .sign(privateKey);
      expect(await verify(token)).toBe('idp-user');
      await expect(verify(await signToken('idp-user'))).rejects.toThrow();
    } finally {
      server.close();
    }
  });
});
