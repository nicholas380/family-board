# Alexa skill

A private Alexa skill, kept in development mode so it only works on our own Echos. It is never published.

## What it does

"Alexa, open Family Board" → "What do you need?" → you say what you need, for example "add milk, bread and £3 for the disco on Friday". The skill sends the words to this service's `/alexa` endpoint, which asks Claude to file them, and Alexa reads back what was added. It then asks "Anything else?" until you say "that's all".

## Files

- [`interaction-model.json`](interaction-model.json): the invocation name and phrases. Paste it into the Alexa developer console under **Build → JSON Editor**.

## Setting it up

1. Sign in to the Alexa developer console with the **same Amazon account as the Echos**.
2. Create a custom skill called Family Board, with "Provision your own" as the backend.
3. Paste in the interaction model and build it.
4. Under **Endpoint**, choose HTTPS and enter the service's address followed by `/alexa`.
   In the Alexa developer console, set the endpoint's certificate option to the wildcard one ('sub-domain of a domain that has a wildcard certificate'), because Cloud Run's run.app addresses use a wildcard certificate.
5. Copy the skill ID (`amzn1.ask.skill.…`, shown under the skill's name) into the service's `ALEXA_SKILL_ID` setting and deploy. Until it's set, `/alexa` answers 503 "Not configured".
6. Under **Test**, set testing to **Development**. The skill then works on every Echo on that account.

## Notes

- "Family Board" is the invocation name. If Alexa mishears it in testing, change `invocationName` here and the matching Siri Shortcut name, so both stay the same.
- Every request is checked before anything else happens: the certificate URL, the certificate (in date, for `echo-api.amazon.com`, chaining to a trusted root), the `Signature-256` signature over the raw body, a timestamp within 150 seconds, and the skill ID. Anything that fails gets a 400, and the reason is logged as `alexa.rejected`. See `src/alexa/verify.ts`.
- Alexa gives up after 8 seconds. Capture has a 6.5-second budget, counted from before the rules Doc is read: up to 5 seconds to read the rules and ask Claude, and the rest to save. To leave Claude as much of that as it can, Alexa uses the copy of the rules Doc already read and fetches the live Doc in the background, so an edit to the Doc reaches Alexa one request later. If Claude doesn't answer in time, a plain Shopping request ("steaks to the shopping list") is still added to Shopping, and anything else is saved as a "Sort out" task in Admin.
- Alexa only passes on what follows a carrier phrase from `interaction-model.json` ("add …", "remind us to …", "book …"). Anything else ("the vet") ends the session with "There was a problem with the requested skill's response". The reason Alexa gives is logged as `alexa.session_ended`. BuyIntent, BookIntent and SortOutIntent exist because Alexa drops the carrier word from what it passes on, so the handler puts "buy", "book" or "sort out" back. After changing the phrases, paste the model in and build it again.
- Things said to Alexa are captured as from "Alexa", since the skill can't tell voices apart.

## What it says

| Request | Reply | Session |
|---|---|---|
| "Alexa, open Family Board" | "What do you need?" | stays open |
| "add swimming kit on Thursday", "remind us to …", "I need to …" (CaptureIntent) | the summary, then "Anything else?" | stays open |
| "buy steaks", "book the vet", "sort out Jo's party" (BuyIntent, BookIntent, SortOutIntent) | the same, with "buy", "book" or "sort out" kept in what's captured | stays open |
| only "add", "please add" and the like | "I only heard 'add'. Please say it all again. What do you need?"; nothing is saved | stays open |
| "yes" | "Go on." | stays open |
| "no", "that's all", "stop", "cancel" | "OK." | ends |
| "help" | a one-line example | stays open |
| anything else | "Sorry, I didn't catch that. Try 'add swimming kit on Thursday'." | stays open |
