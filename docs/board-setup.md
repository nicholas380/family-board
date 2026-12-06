# Wall board: setup

The board at `/board` only shows to screens that have been paired with a code from the family's authenticator app. Pairing is done once per screen; after that the screen stays signed in as long as it's used at least every 400 days.

## 1. Make the secret

On a computer with this repo:

```bash
npm run make-totp
```

It prints:

- a **QR code** to scan into Microsoft Authenticator
- the same thing as an `otpauth://` URI, in case scanning doesn't work
- the **secret** itself, 32 letters and digits

Nothing is saved to disk. Close or clear the terminal when you're done.

## 2. Put the secret in Secret Manager

```bash
printf '%s' 'THE-SECRET' | gcloud secrets create board-totp-secret --data-file=- --project PROJECT
gcloud secrets add-iam-policy-binding board-totp-secret \
  --member="serviceAccount:family-board-runner@PROJECT.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor" --project PROJECT
```

Then set the Cloud Run service's `BOARD_TOTP_SECRET` from that secret (Edit & deploy new revision → Variables & Secrets → Reference a secret), and deploy.

The board also needs `STATE_BUCKET` (the same private bucket the email job uses; the board keeps `state/board.json` there) and `TODOIST_API_TOKEN`. Until all three are set, `/board` says "Not set up yet".

## 3. Scan the QR code

In Microsoft Authenticator, tap **+** → **Other account** → **Scan a QR code**, and scan the code from step 1. It appears as **Family Board**, showing a 6-digit code that changes every 30 seconds.

Anyone who should be able to pair or manage screens can scan the same code into their own phone. To stop someone, make a new secret (step 1 again) and re-scan it on the phones that should keep access.

## 4. Pair the wall screen

1. On the wall screen, open `https://SERVICE-URL/board`. It goes to the pairing page.
2. Check the name (it defaults to **Kitchen**). To change it, type a new name and tap **OK**.
3. Type the code from the authenticator app on the on-screen number pad. At the sixth digit it signs in and shows the board.

The board refreshes itself every minute.

Things to know:

- **Each code works once.** If pairing a second screen straight after the first, wait for the next code.
- **Five wrong codes lock pairing for 15 minutes**, for every screen. The page says "Too many tries, wait 15 minutes". Wait, then try again with a fresh code.
- **The screen stays signed in.** The cookie lasts 400 days and renews itself while the screen is in use. Clearing the browser's data signs it out; pair it again.

## 5. Revoke a screen

On any paired screen, tap **Screens** at the bottom of the board. Type a fresh code from the authenticator app (it asks every time). The list shows each paired screen's name, when it was paired and when it was last seen.

Tap **Revoke** next to a screen and it's signed out at once. The list stays usable for 5 minutes; after that, type a fresh code again.

If no screen is to hand, changing the secret doesn't sign screens out. Instead, delete `state/board.json` from the bucket: that signs out every screen, and they all need pairing again.

## 6. The mic (optional)

The **Speak** button by Home's add box and Shopping's **Add** records up to 30 seconds and turns it into text with Google Cloud Speech-to-Text (V1). It only shows when Claude is set up too, since the words go through the same add as typing.

1. In the Cloud project, enable the **Cloud Speech-to-Text API** (APIs & Services → Library). The service account needs no extra role for V1; if `board.transcribe` logs `PERMISSION_DENIED`, give it **Cloud Speech Client**.
2. **Leave data logging off** (Speech-to-Text → Settings). It's off by default: with it on, Google keeps the audio in return for a lower rate.
3. **Cost:** the first 60 minutes a month are free. After that it's about $0.024 a minute (standard rate, no data logging); check Google's pricing page, as each request may be rounded up. At a few short clips a day the board stays inside the free minutes.
4. **In Fully Kiosk:** Settings → Web Content Settings → turn on **Enable Microphone Access**. The first tap on **Speak** asks Android for the microphone; allow it. If the button does nothing, check the permission under Android Settings → Apps → Fully Kiosk Browser → Permissions.

Neither the audio nor the words are stored or logged: the log line `board.transcribe` has only the clip's size, word count, time taken and outcome.

## Checking it works

In Cloud Run's logs:

- `board.login_ok` and `board.admin_ok`: a screen paired, or opened the Screens page (with the screen's name)
- `board.screen_paired` (**ERROR**): a screen was just added, with its name and `newName` (false if that name was already paired). Alert on this.
- `board.login_failed` (with the running count): a wrong code
- `board.locked` (**ERROR**): a lockout has just begun, with `waitMinutes` and `lockouts` (how many in a row). Alert on this. Waits are 15 minutes, 30, 1 hour, then 2 hours; they start again from 15 minutes after a good code or 24 hours without a lockout. `board.locked_refused` (warning) is a try made during one.

To be emailed or pushed when either happens: Cloud Logging → Alerting → Create policy → a log-based alert with the query `jsonPayload.message="board.screen_paired" OR jsonPayload.message="board.locked"` (use `textPayload` or the field your logs show if the message isn't under `jsonPayload`), and your own email as the notification channel.
- `board.action`: Done, Confirm, Dismiss and Undo, with the outcome and the screen's name
- `board.transcribe`: a mic clip, with its size, word count, time taken and outcome (`too-large`, `too-many` and `failed` with the error kind)
- `board.calendar_unavailable` or `board.tasks_unavailable`: the board couldn't read a store; the page says so too
