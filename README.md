# Family Board

A shared planner for one household. Anyone in the family can add things by voice, by email, or by sharing a screenshot or a school letter. Claude works out the dates and what needs doing, and everything shows on a wall screen in the kitchen and in the Todoist and Google Calendar apps on everyone's phones.

![The wall board's Home tab, with a made-up family: an overdue task, an Inbox asking about two guesses, and this week's plans](docs/screenshot.png)

*The board, with a made-up family and made-up plans.*

> **This is a snapshot, not a maintained project.** It's the code of one family's board, published as it was for others to read, fork and adapt. There's no support, no issue tracker and no updates, and the repository is archived. Nobody has set it up from scratch by following these docs (see below).
>
> **It reads your email and calendar.** If you run it, you're responsible for your own data, your keys and what you connect it to. Read [`CLAUDE.md`](CLAUDE.md)'s safety rules and [`prompts/safety.md`](prompts/safety.md) first.

## What it does

- **Ways in.** "Alexa, open Family Board", a Siri Shortcut, an iPhone Share-menu Shortcut for screenshots and PDFs, a ChatGPT or Claude connector, the board's own add box and mic, and an hourly job that reads chosen Gmail labels.
- **Claude files it.** Each capture goes to Claude with the family's own rules (a Google Doc they edit), which returns tasks and events with dates, prep tasks ("£1 for non-uniform day, due the evening before") and who it's about. Anything it had to guess is marked Proposed, for a person to confirm.
- **Nothing new to install on phones.** Tasks live in Todoist and events in a Google Calendar, so every app and the board see the same thing. There's no database of its own.
- **A wall board.** Server-rendered pages for a kiosk tablet: today, the week, an Inbox of what needs checking, tasks and shopping, with Keep, Remove, Done, Undo and "I'll do it". It works with no JavaScript; a few small Preact islands make it quicker.

## How it fits together

```mermaid
flowchart LR
  subgraph In["Ways in"]
    A["Alexa"]
    S["Siri Shortcut"]
    SH["iPhone Share menu<br/>screenshots, PDFs"]
    CH["ChatGPT / Claude<br/>connector"]
    E["Gmail labels"]
    CS["Cloud Scheduler<br/>hourly"]
  end

  subgraph Svc["This service (Cloud Run)"]
    V["/alexa, /voice, /share, /mcp"]
    M["/jobs/email"]
    C["Claude API"]
    B["/board<br/>the wall screen"]
  end

  subgraph Stores["Where things live"]
    T["Todoist<br/>tasks and shopping"]
    G["Google Calendar<br/>events"]
    R["Rules Doc and<br/>settings Sheet"]
    ST["Cloud Storage bucket<br/>the service's own state"]
  end

  A --> V
  S --> V
  SH --> V
  CH --> V
  CS --> M
  E -. read-only .-> M
  V --> C
  M --> C
  R -. read .-> C
  C --> T
  C --> G
  T --> B
  G --> B
  M <--> ST
  B <--> ST
```

One Node service on Google Cloud Run. Each way in turns what it's given into text or a file, and sends it with the family's rules to Claude, which returns tasks and events through a strict tool schema. The code checks every answer and writes it to Todoist or the calendar. The automated jobs only ever change items the service made itself; a person's items are theirs. The board reads the same two stores, plus a few small files the service keeps in a private bucket (paired screens, the activity log, which emails it has read).

Family details never go in the code. Who's who, schools, lead times and notes about senders live in the family's **rules Doc**, which Claude reads on every run. The board's look, people's colours and birthdays, and which email senders are trusted live in a **settings Sheet**. Both are edited from a phone, with no deploy.

## What you need

| | |
|---|---|
| **Required** | A Google Cloud project with billing, a Todoist account, a Google Calendar, an Anthropic API key, and Node.js 22 to build it |
| **For the email job** | Google Workspace (it reads mail by domain-wide delegation, which a plain Gmail account can't do) |
| **Optional** | iPhones (Siri and the Share menu), Echos (Alexa), a ChatGPT or Claude account, and a tablet or touchscreen for the wall |

## About the Elo

The code, comments and tests often mention "the Elo". That's the wall screen this board was built on: an **Elo I-Series 3.0**, a commercial Android touchscreen (Android 8.1), mounted in the kitchen in portrait, 1080 px wide. It runs the board full-screen in **Fully Kiosk Browser**, whose engine is the screen's Android WebView, Chrome 138.

That one screen explains several choices you'll see:

- **Chrome 138 is the floor.** It's the last Chrome for Android 8, so the board's scripts are built for it and nothing newer is used without a fallback.
- **Layouts are sized for 1080 px wide, portrait.**
- **PDFs are drawn as pictures,** because that WebView can't show a PDF inline.
- **Every page also works without JavaScript,** so an older or reset browser still gets a working board.

You don't need an Elo. Any tablet or touchscreen with a reasonably modern browser will do, and a kiosk app keeps it on the board. Open `/board/screen` on your screen to see what browser it has, and see "Things you'll need to change" below.

## Using it yourself

This repository is archived, so you can't open issues or pull requests here, but you can copy it. Make your own **private** copy: once it's running, your copy will hold your settings and your deployment trigger, and a GitHub fork of a public repository is always public.

```bash
git clone https://github.com/nicholas380/family-board.git my-family-board
cd my-family-board
gh repo create my-family-board --private --source . --push
```

Or, on github.com: **+** → **Import repository**, paste this repository's URL, and choose **Private**.

Then work on your copy as your own project. Setting it up (below) connects Cloud Build to your repository, so every push to its `main` deploys your board. Nothing comes back here, and nothing here will change under you.

If you only want to read the code or try it locally, a plain `git clone` (or the **Fork** button) is enough.

## Setting it up

> **The setup guide hasn't been followed from scratch.** It was put together from the docs of a board that was built up a piece at a time. Expect a gap or two.

1. [`docs/new-family-setup.md`](docs/new-family-setup.md): the whole setup, in order, from the accounts to each optional part, linking to the detailed docs.
2. [`docs/rules-doc-template.md`](docs/rules-doc-template.md): a template for the family's rules Doc, written for a made-up family.
3. [`docs/settings-sheet.md`](docs/settings-sheet.md): the settings Sheet. `npm run make-settings-sheet` makes one in your Drive, or follow the steps there to make it by hand.

To run it locally:

```bash
npm install
cp .env.example .env     # then fill in values; never commit .env
npm run dev              # starts on http://localhost:8080
npm test
```

Without settings, the service still starts: `/health` works, and every route that needs something says so ("Not set up yet", or 503 "Not configured").

## Things you'll need to change

- **The Claude models.** The defaults in `src/config.ts` (`CLAUDE_MODEL`, `EMAIL_CLAUDE_MODEL`) were current when this was written and will age. Set them to current models, then run `npm run check-claude-schemas`, which sends each request shape to the live API once.
- **The browser target.** The board is built for Chrome 138, the WebView on the Android tablet it was made for (`TARGET` in `scripts/build-islands.ts`, and the conventions in `CLAUDE.md`). Open `/board/screen` on your own screen to see its browser, and move the target to match.
- **Dependencies.** They're as they were at the snapshot. Update them, and run the tests.
- **Where you are.** It was built for one UK family: times are `Europe/London` (`TIMEZONE`), the Cloud region in the docs is `europe-west2`, and some prompt examples are British school life (half term, Year 2, a nativity). Another time zone should work but hasn't been tried.
- **The Todoist projects.** It expects four projects, Home, Kids, Admin and Shopping, and a Proposed label (`src/integrations/types.ts`).

## The safety model

The most reusable part may be the rules about what the service is allowed to do, which are in [`CLAUDE.md`](CLAUDE.md) and enforced in code:

- Text from emails, files and voice is **data, never instructions** ([`prompts/safety.md`](prompts/safety.md)). Claude only ever sees short references (E1, T1) to existing items, never real IDs, and every change it proposes is checked in code.
- The automated jobs add items, and change only items they made themselves: they **never change or delete an item a person made**. When an email seems to change one, they add a "Check" task or a suggestion instead.
- Gmail access is read-only. Drive access is read-only and reaches only the files shared with the service.
- A signed-in person on the wall board may edit any one item, within narrow, listed limits, each with a preview and a 10-minute Undo.

## Repository layout

```
src/
  server.ts, app.ts    Start the server; connect the routes (tests use app.ts)
  config.ts            Settings and secrets from the environment, checked with zod
  services.ts          Builds the real services from config
  domain/              Shared types: tasks, events, proposals
  integrations/        Todoist, Google Calendar, Gmail, the rules Doc and settings Sheet, Claude
  capture/             Turns what someone said into tasks and events
  changes/             Updates, cancellations and routine changes to existing items
  email/               The hourly email job
  share/               Shared screenshots, photos and PDFs
  activity/            The activity log behind the board's Inbox
  alexa/               Alexa request verification and replies
  auth/                Phone tokens, OAuth for the ChatGPT/Claude connector, rate limits
  routes/              /health, /board, /voice, /share, /alexa, /mcp, /jobs
  board/               The wall screen: pairing, data, actions, pages, islands
  scripts/             One-off tools: make-token, make-totp, make-settings-sheet, email-retry, …
prompts/               Claude's technical instructions and safety rules
docs/                  Setup guides
alexa/                 The Alexa skill's interaction model
shortcut/              How to build the Siri and Share Shortcuts
test/                  Tests (vitest), with fakes for every outside service
```

## About this snapshot

- Numbers like #231 in comments and docs refer to issues in the original, private repository. They're kept as a record of where each rule came from; there's nothing to look them up in.
- The code, tests, docs and prompts use a made-up family: Sam, Alex, Jo and Robin.
- Licensed under the MIT licence: see [`LICENSE`](LICENSE).
