import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { VoiceTokens } from "../config.js";

/**
 * Each phone has its own random token. The service only knows each token's
 * SHA-256 hash (VOICE_TOKENS), so a leaked config can't be used to call /voice.
 */

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 32 random bytes, base64url: 43 characters, safe in a header. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Longer than any real token; stops someone making us hash megabytes. */
const MAX_TOKEN_LENGTH = 256;

/** Returns a function that maps a presented token to its owner's name, or null. */
export function voiceTokenVerifier(tokens: VoiceTokens): (token: string) => string | null {
  const known = Object.entries(tokens).map(([name, hash]) => ({
    name,
    hash: Buffer.from(hash.toLowerCase(), "hex"),
  }));
  return (token) => {
    if (!token || token.length > MAX_TOKEN_LENGTH) return null;
    const presented = createHash("sha256").update(token, "utf8").digest();
    let match: string | null = null;
    // Check every entry, so the time taken doesn't depend on which one matched.
    for (const k of known) {
      if (timingSafeEqual(presented, k.hash) && match === null) match = k.name;
    }
    return match;
  };
}

/** Reads `Authorization: Bearer <token>`. */
export function bearerToken(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return m ? m[1]! : null;
}
