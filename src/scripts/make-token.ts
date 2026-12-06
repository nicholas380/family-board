/**
 * Makes a new /voice token for one phone.
 *
 *   npm run make-token -- Sam
 *
 * Prints the token (for the Shortcut) and its hash (for VOICE_TOKENS in
 * Secret Manager). The token is shown once here and never written anywhere.
 */
import { hashToken, newToken } from "../auth/voiceTokens.js";

const name = process.argv[2]?.trim();
if (!name || !/^[A-Za-z][A-Za-z0-9 _-]{0,39}$/.test(name)) {
  console.error("Usage: npm run make-token -- <name>   (for example: npm run make-token -- Sam)");
  process.exit(1);
}

const token = newToken();
const hash = hashToken(token);

console.log(`
Token for ${name}'s phone (put this in the Shortcut's Authorization header,
after "Bearer "; it won't be shown again):

  ${token}

Hash (add this to the VOICE_TOKENS secret):

  ${JSON.stringify({ [name]: hash })}

VOICE_TOKENS holds every phone's entry in one JSON object, for example
{"Sam":"<hash>","Alex":"<hash>"}. Replacing an entry revokes the old token.
`);
