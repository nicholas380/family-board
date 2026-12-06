import { OAuth2Client } from "google-auth-library";
import { bearerToken } from "./voiceTokens.js";

/**
 * Checks that a request comes from Cloud Scheduler: a Google-signed OIDC ID
 * token for our service URL (the audience), issued to the scheduler's
 * service account. The service accepts unauthenticated traffic (Alexa and
 * the Shortcut need that), so the job route checks for itself.
 */

export interface IdTokenPayload {
  email?: string;
  email_verified?: boolean;
}

/** Verifies the token's signature, expiry, issuer and audience, or throws. */
export type IdTokenVerifier = (token: string) => Promise<IdTokenPayload | undefined>;

export function googleIdTokenVerifier(audience: string, client = new OAuth2Client()): IdTokenVerifier {
  return async (idToken) => (await client.verifyIdToken({ idToken, audience })).getPayload();
}

export type SchedulerCheck = { ok: true } | { ok: false; reason: string };

export async function checkSchedulerToken(
  authorization: string | undefined,
  verify: IdTokenVerifier,
  expectedEmail: string,
): Promise<SchedulerCheck> {
  const token = bearerToken(authorization);
  if (!token) return { ok: false, reason: "missing-token" };
  let payload: IdTokenPayload | undefined;
  try {
    payload = await verify(token);
  } catch {
    // Bad signature, expired, wrong audience or wrong issuer. The library's
    // message isn't logged: it can include the token's contents.
    return { ok: false, reason: "invalid-token" };
  }
  if (!payload?.email || payload.email.toLowerCase() !== expectedEmail.toLowerCase()) {
    return { ok: false, reason: "wrong-email" };
  }
  if (payload.email_verified !== true) return { ok: false, reason: "email-not-verified" };
  return { ok: true };
}
