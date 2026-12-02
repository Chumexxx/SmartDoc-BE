import { OAuth2Client } from 'google-auth-library';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { env } from '../config/env.js';

/** Who a Google or Apple sign-in says the person is, after checking the token's signature, issuer and audience. */
export interface VerifiedIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
}

export type Provider = 'google' | 'apple';

export interface IdentityVerifier {
  verify(provider: Provider, idToken: string): Promise<VerifiedIdentity>;
}

const google = new OAuth2Client();
const appleKeys = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

class RealVerifier implements IdentityVerifier {
  async verify(provider: Provider, idToken: string): Promise<VerifiedIdentity> {
    if (provider === 'google') {
      if (!env.GOOGLE_CLIENT_IDS.length) throw new Error('Google sign-in is not configured');
      const ticket = await google.verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_IDS });
      const p = ticket.getPayload();
      if (!p?.sub) throw new Error('Invalid Google token');
      return { sub: p.sub, email: p.email?.toLowerCase() ?? null, emailVerified: !!p.email_verified, firstName: p.given_name ?? null, lastName: p.family_name ?? null };
    }
    if (!env.APPLE_CLIENT_IDS.length) throw new Error('Apple sign-in is not configured');
    const { payload } = await jwtVerify(idToken, appleKeys, { issuer: 'https://appleid.apple.com', audience: env.APPLE_CLIENT_IDS });
    if (!payload.sub) throw new Error('Invalid Apple token');
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
    // Apple sends the name only to the app, on first sign-in; the app passes it along.
    return { sub: payload.sub, email, emailVerified: payload.email_verified === true || payload.email_verified === 'true', firstName: null, lastName: null };
  }
}

export const identityConfigured = (provider: Provider) => (provider === 'google' ? env.GOOGLE_CLIENT_IDS.length > 0 : env.APPLE_CLIENT_IDS.length > 0);

let verifier: IdentityVerifier = new RealVerifier();
export const identityVerifier = () => verifier;
/** Tests replace the verifier so no real Google or Apple token is needed. */
export const setIdentityVerifier = (v: IdentityVerifier) => {
  verifier = v;
};
