/**
 * Makes the wall board's authenticator secret.
 *
 *   npm run make-totp
 *
 * Prints a new secret (for BOARD_TOTP_SECRET in Secret Manager), the
 * otpauth:// URI, and a QR code to scan into Microsoft Authenticator.
 * Nothing is written to disk or logged; it's shown once, here.
 */
import QRCode from "qrcode";
import { newSecret, otpauthUri } from "../board/totp.js";

const secret = newSecret();
const uri = otpauthUri(secret, "Wall board");
const qr = await QRCode.toString(uri, { type: "terminal", small: true, errorCorrectionLevel: "M" });

console.log(`
Family Board: new authenticator secret

1. Scan this with Microsoft Authenticator (Add account > Other account > Scan a QR code):

${qr}
   If scanning doesn't work, add it by hand with this URI:
   ${uri}

2. Put the secret in Secret Manager as BOARD_TOTP_SECRET:

   ${secret}

This replaces any earlier secret: once deployed, codes from the old one stop
working, and the old entry in the app can be deleted. Paired screens stay paired.
Clear your terminal (or close it) when you're done.
`);
