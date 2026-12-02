// Mints a short-lived HS256 token for local development: npm run token -- <user-id>
// Production tokens come from the identity provider (JWT_JWKS_URL); this only works with JWT_SECRET.
import { SignJWT } from 'jose';

const sub = process.argv[2];
const { JWT_SECRET, JWT_ISSUER, JWT_AUDIENCE } = process.env;
if (!sub || !JWT_SECRET || !JWT_ISSUER || !JWT_AUDIENCE) {
  console.error(
    'usage: npm run token -- <user-id>   (needs JWT_SECRET, JWT_ISSUER, JWT_AUDIENCE in .env)',
  );
  process.exit(1);
}

void new SignJWT()
  .setProtectedHeader({ alg: 'HS256' })
  .setSubject(sub)
  .setIssuer(JWT_ISSUER)
  .setAudience(JWT_AUDIENCE)
  .setIssuedAt()
  .setExpirationTime('1h')
  .sign(new TextEncoder().encode(JWT_SECRET))
  .then((token) => console.log(token));
