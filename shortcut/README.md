# Siri Shortcut and Share menu

There's no code here: the Shortcut is built by hand in Apple's Shortcuts app, one copy per phone.

- **"Hey Siri, Family Board":** asks "What do you need?", listens, sends the words to the service's `/voice` endpoint, and speaks the reply. It then asks "Anything else?" until you say "no" or "that's all".
- **"Add to Family Board"** in the Share menu: tap Share on a screenshot, photo or PDF, choose Add to Family Board, and it sends the file to the service's `/share` endpoint and shows what was added.

## Before you start: make this phone's token

On a computer with this repo:

```bash
npm run make-token -- Sam     # or Alex
```

It prints two things:

1. **The token.** This goes in the Shortcut (step 5 below). It's shown once and never saved anywhere, so build the Shortcut straight away.
2. **The hash**, as `{"Sam":"…"}`. Add this entry to the `VOICE_TOKENS` secret in Secret Manager, alongside the other phone's, for example `{"Sam":"…","Alex":"…"}`, then deploy a new revision so the service picks it up.

## Voice: build the Shortcut

In the Shortcuts app, tap **+**, name the shortcut **Family Board** (this is what you say to Siri), and add these actions in order:

1. **Speak Text**: `What do you need?`
2. **Repeat**: `10` times. Everything below goes inside the Repeat, until step 12.
3. **Dictate Text**: Language *English (United Kingdom)*, Stop Listening *After Pause*.
4. **Match Text**: pattern `^\s*(no|nope|nothing|no thanks|that's all|that is all)[\s.!]*$` in *Dictated Text*. Turn **Case Sensitive** off.
5. **If** *Matches* **has any value**:
   - **Speak Text**: `OK.`
   - **Stop This Shortcut**
   - **End If** (leave the Otherwise branch empty)
6. **Get Contents of URL**: `https://<service address>/voice`. Tap **Show More** and set:
   - Method: **POST**
   - Headers: add `Authorization` with value `Bearer <this phone's token>` (the word Bearer, one space, then the token from `make-token`)
   - Request Body: **JSON**, add a field: key `text`, type *Text*, value *Dictated Text*
7. **Get Dictionary Value**: Get *Value* for `summary` in *Contents of URL*.
8. **If** *Dictionary Value* **does not have any value** (only if the service couldn't be reached at all):
   - **Speak Text**: `Family Board didn't answer. Please try again later.`
   - **Stop This Shortcut**
   - **End If**
9. **Speak Text**: *Dictionary Value*
10. **Speak Text**: `Anything else?`
11. (Nothing else inside the Repeat.)
12. **End Repeat**

Then say "Hey Siri, Family Board" to try it.

### What the service sends back

Every reply, error or not, has a `summary`, and the Shortcut speaks it. Error summaries say what kind of problem it was, never the token or what you said.

| Status | When | Spoken summary |
|---|---|---|
| 200 | Saved | What was added, e.g. "Added milk to Shopping." |
| 400 | Not JSON, or no `text` | "Sorry, that didn't come through properly. Please try again." |
| 400 | `text` is empty | "I didn't catch anything to add. Please try again." |
| 400 | `text` over 1000 characters | "That was too long for me. Please say it in shorter pieces." |
| 401 | Token wrong, or its hash isn't in `VOICE_TOKENS` | "Family Board didn't recognise this phone. Its Shortcut may need setting up again." |
| 413 | Body over 16 KB | "That was too long for me. Please say it in shorter pieces." |
| 429 | Over 20 a minute from this phone | "That's a lot in a short time. Please wait a minute and try again." |
| 500 | Something failed while saving | "Sorry, something went wrong. Please try again." |
| 503 | A setting is missing on Cloud Run | "Family Board isn't set up yet, so I couldn't save that." |

Error replies also carry `error` (for example `"Unauthorized"`) for anyone reading the logs.

If Claude is slow or confused, the service still saves your words as a task in Admin called "Sort out: …" and replies "I've saved that to needs sorting."

The body only needs `text`. Who it's from comes from the token, so any `from` field is ignored.

## Share: build the "Add to Family Board" Shortcut

This is a second Shortcut. It uses the **same token** as the voice one on the same phone.

In the Shortcuts app, tap **+**, name it **Add to Family Board**, then:

1. Tap the **ⓘ** (Shortcut details) and turn on **Show in Share Sheet**. Back in the editor, tap the first line ("Receive … input from Share Sheet") and set the types to **Images** and **PDFs** only. If there's no input, choose **Stop and Respond**.
2. **Get Item from List**: *First Item* from *Shortcut Input*. (One file at a time.)
3. **Get Details of Files**: *File Extension* of *Item from List*.
4. **If** *File Extension* **is** `pdf`:
   - **Set Variable**: name `File`, value *Item from List*.
   - **Otherwise**:
   - **Resize Image**: *Item from List*, width `2000`, height *Auto*. Full-size iPhone photos are several MB and slow to send from the Share menu, and Claude scales images down anyway, so nothing is lost.
   - **Convert Image**: *Resized Image* to **JPEG**. (This turns iPhone HEIC photos into JPEGs.)
   - **Set Variable**: name `File`, value *Converted Image*.
   - **End If**
5. **Get Contents of URL**: `https://<service address>/share`. Tap **Show More** and set:
   - Method: **POST**
   - Headers: `Authorization` with value `Bearer <this phone's token>`, exactly as in the voice Shortcut
   - Request Body: **Form**, add a field: key `file`, type **File**, value the `File` variable
   - Optional: add a second field, key `note`, type **Text**, for a hint like "this is for Jo". To be asked each time, put an **Ask for Input** (Text, "Any note?") before this step and use *Provided Input* here.
6. **Get Dictionary Value**: Get *Value* for `summary` in *Contents of URL*.
7. **If** *Dictionary Value* **does not have any value**:
   - **Show Notification**: `Family Board didn't answer. Please try again later.`
   - **Stop This Shortcut**
   - **End If**
8. **Show Notification**: *Dictionary Value*

Reading a file takes a while (up to about 25 seconds), so the notification doesn't appear straight away.

### What the service sends back

As with voice, every reply has a `summary`, and the Shortcut shows it.

| Status | When | Summary |
|---|---|---|
| 200 | Read it | What was added, e.g. "Added Return reply slip to Kids for Friday, and Nativity to the calendar for Thursday the 10th of December." Or "I didn't find anything to add in that image." |
| 200 | Claude couldn't read it in time | "I couldn't read that PDF, so I've saved it to needs sorting. Please add it by hand." |
| 400 | No file, or not sent as a form | "I didn't get a file. Please share a screenshot, photo or PDF." |
| 400 | Note over 500 characters | "That note was too long. Please keep it under 500 characters." |
| 401 | Token wrong, or its hash isn't in `VOICE_TOKENS` | "Family Board didn't recognise this phone. Its Shortcut may need setting up again." |
| 413 | File over 10 MB | "That file is too big. I can read files up to 10 MB." |
| 415 | HEIC photo (if step 4 was skipped) | "That photo is in HEIC format. Please share it as a JPEG." |
| 415 | Anything but PDF, JPEG, PNG or WebP | "I can only read PDFs, and JPEG, PNG or WebP images." |
| 429 | Over 20 a minute from this phone (voice and share together) | "That's a lot in a short time. Please wait a minute and try again." |
| 500 | Something failed while saving | "Sorry, something went wrong. Please try again." |
| 503 | A setting is missing on Cloud Run | "Family Board isn't set up yet, so I couldn't save that." |

The file's type is checked from its contents, not its name. The file is read once and isn't kept anywhere.

## Security

- Each phone gets its **own token**, so one can be revoked without breaking the other: run `make-token` again and replace that name's hash in `VOICE_TOKENS`.
- The service stores only the token's hash, so the secret on its own can't be used to call `/voice` or `/share`.
- The token sits inside the Shortcut, so install it by AirDrop rather than sharing an iCloud link.
- The name "Family Board" must match the Alexa skill's invocation name.
