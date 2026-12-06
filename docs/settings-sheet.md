# The settings Sheet

Each family's board reads its look and settings from a Google Sheet in that family's own Drive (#231). Its dropdowns and date and time cells mean a wrong value can't be typed. The **rules Doc** stays for the free text Claude reads: who's who, schools, lead times, notes about senders. Which senders the email job trusts is here, on the **Trusted senders** tab (#237).

The template is defined in code, in `src/board/settingsTemplate.ts`, from the same labels, choices and defaults the board reads the Sheet with. A test reads the template back through the board's own parser and checks this page matches it, so if you change the layout, the test says what to change here.

## Making the Sheet

### With the script (quickest)

On a computer with this repo and `gcloud`:

```bash
gcloud auth login --enable-gdrive-access     # once: lets gcloud make files in your Drive
npm run make-settings-sheet -- --project <your-project-id>
```

It makes a Sheet called "Family Board settings" in the Drive of the account gcloud is signed in as, with all four tabs, their dropdowns, date and time cells and protected labels, and prints its link and ID. Add `--title "…"` for another name. Then move it to the family's Drive, or make it in the family's account to begin with.

- It runs as **you**, with your own sign-in, not as the service, so it doesn't change what the service can reach. It makes one call to the Sheets API, billed to `--project` (or gcloud's current project), which needs the Sheets API turned on (`gcloud services enable sheets.googleapis.com`).
- A 403 usually means gcloud was signed in without Drive access: run the `gcloud auth login --enable-gdrive-access` line again.

### By hand

In Google Sheets, make a new blank spreadsheet, then set it up as below. **File → Settings**: set the locale to United Kingdom and the time zone to London.

1. **Tabs.** Make four tabs, named exactly **Board**, **People**, **Trusted senders** and **Houses**. On each, freeze the first row (**View → Freeze → 1 row**) and make it bold.
2. **Board tab.** Type the header row `Setting`, `Value`, `What it does` in A1 to C1. Then type one row per setting, from row 2, as in the [Board tab](#board-tab) table: the setting's name in column A, its default in column B, and its help text in column C. Set column C to wrap (**Format → Wrapping → Wrap**).
3. **Board tab's formats.** Select B6:B9 (the four times) and choose **Format → Number → Custom date and time**, `hh:mm`. Select B4 (House file) and choose **Format → Number → Plain text**.
4. **Board tab's checks.** For each row, select its Value cell, choose **Data → Data validation → Add rule**, set the criteria from the table's **Check** column, and under **Advanced options** choose **Reject the input**. For a dropdown, choose **Dropdown** and add each value. For a custom formula, choose **Custom formula is** and type the formula exactly, with the cell's own address.
5. **People tab.** Type `Name`, `Colour`, `Birthday` in A1 to C1. Select B2:B31, add a dropdown rule with `blue`, `green`, `orange`, `purple`, `teal`, `red`, `grey`, and choose **Reject the input**. Select C2:C31, add the rule **Is valid date** with **Reject the input**, and format the cells as **Custom date and time** `d mmmm` (for example 18 September).
6. **Trusted senders tab.** Type `Address or domain` and `Who it's about` in A1 and B1, and leave the rest empty. Select A2:A200 and add the rule **Custom formula is** `=OR(A2="",REGEXMATCH(LOWER(TRIM(A2)),"^([^@\s]+@)?[a-z0-9-]+(\.[a-z0-9-]+)+$"))` with **Show a warning** (not Reject): the board checks every row again anyway.
7. **Houses tab.** Type `Choice` and `What it means` in A1 and B1, then the three rows from the [Houses tab](#houses-tab) section. Set column B to wrap.
8. **Protection.** For each of these, choose **Data → Protect sheets and ranges → Add a sheet or range**, give it the description, then **Set permissions → Show a warning when editing this range**:
   - Board, column A: "Setting names: the board finds settings by these"
   - Board, column C: "Help text"
   - Trusted senders, row 1: "Header: the board skips this row"
   - the whole Houses tab: "For reference only"

Check it: on the Board tab, try typing `purple` in Header colours or `25:00` in Bedtime. Both should be refused.

## Setting it up

1. Fill it in: change anything on the Board tab, add the household on People, and the senders to trust on Trusted senders.
2. Share it with the service account (`family-board-runner@…`) as a **viewer**. Share the house file too, if there is one.
3. Set `SETTINGS_SHEET_ID` to the Sheet's ID (the long part of its link, between `/d/` and `/edit`) and deploy.
4. Open `/board/screen` on a paired screen. Its **Settings** section says where the settings came from, which ones fell back to their defaults and why, and any People name the rules Doc doesn't mention.

When `SETTINGS_SHEET_ID` is set, the rules Doc's "Board settings" lines are ignored. Without it, the board reads those lines as before, with the default look.

Changes show on the board within 5 minutes. If the Sheet can't be read, the board keeps using its last good copy (kept in the state bucket), and `/board/screen` says so.

## Board tab

Columns: **Setting**, **Value** and **What it does** (for people only). The service finds each row by its label, so rows can be moved and blank rows are ignored. Labels and help text are protected with a warning.

The rows, in the template's order from row 2 (so Header colours is B2 and Board name is B12):

| Setting | Default | Check | What it does |
|---|---|---|---|
| Header colours | `green` | Dropdown: `green`, `navy`, `plum`, `slate` | The colours of the band at the top of the board. |
| House | `default` | Dropdown: `default`, `off`, `personalised` | The drawing in the header: default, off, or personalised (your own drawing, linked below). See the Houses tab. |
| House file | blank | Plain text. Custom formula: `=OR(B4="",REGEXMATCH(B4,"^(https://(drive\|docs)\.google\.com/.+\|[A-Za-z0-9_-]{20,})$"))` | Only for personalised: a link to your house drawing in Google Drive, shared with the board's service account. |
| Colours | `night` | Dropdown: `night`, `day`, `auto` | night: dark all day. day: light all day. auto: dark between Dim from and Dim until. |
| Dim from | 21:30 | Time `hh:mm`. Custom formula: `=AND(ISNUMBER(B6),B6<1)` | When the header's night touches (the owl, quieter moments) start. |
| Dim until | 06:30 | Time `hh:mm`. Custom formula: `=AND(ISNUMBER(B7),B7<1)` | When they stop. |
| Evening check | 18:00 | Time `hh:mm`. Custom formula: `=AND(ISNUMBER(B8),B8<1)` | After this, tomorrow's unfinished prep goes on the attention strip. |
| Bedtime | 21:00 | Time `hh:mm`. Custom formula: `=AND(ISNUMBER(B9),B9<1)` | After this, tomorrow's unfinished prep turns red. |
| Needs sorting is stale after (days) | 2 | Number between 1 and 30 | Unsorted items older than this go on the attention strip. |
| Snow | `on` | Dropdown: `on`, `off` | Snow now and then in the header, 1 December to 6 January. |
| Board name | Family Board | Custom formula: `=LEN(B12)<=40` | Shown on the sign-in page and the browser tab. |

(In the House file formula, type `|`, not `\|`: the backslashes are only there for this table.)

The family owns the Sheet and can remove its validation, so the service checks every value again. A value it can't use falls back to its default for that setting only.

The dim window always brings the header's night touches (the owl, the quieter moments), whatever **Colours** says. **Colours** only changes the colour scheme.

## People tab

Columns: **Name**, **Colour** (a dropdown: blue, green, orange, purple, teal, red, grey) and **Birthday** (a date; only the day and month are used). The names are offered in "Who's it about?", and a birthday puts bunting and balloons in the header on the day. A person with no colour gets one picked from their name.

Write each name as the rules Doc writes it. `/board/screen` lists any name the Doc never mentions.

## Trusted senders tab

Columns: **Address or domain** and **Who it's about** (for people only; the service doesn't read it). One per row: `office@school.example` trusts that address, and `school.example` trusts everyone at that domain, but not at its subdomains. Capitals don't matter. The header row and blank rows are skipped, and the header is protected with a warning.

What a trusted sender plainly states goes straight on the board; everything from anyone else is Proposed. Only this tab decides it: an address written in the rules Doc no longer counts. The Doc's **Senders** section is where notes for Claude go ("emails from the school are about Jo", "the details are in the PDFs").

- A row the service can't use (`@school.example`, a bare name) is skipped. `/board/screen` lists it, and the logs record only that a Trusted senders row was skipped (`board.setting_problem`), never the address.
- An empty tab trusts nobody.
- A Sheet with **no** Trusted senders tab (one copied before #237) still uses the rules Doc's list (any full address, or bare domain, written in the Doc), and `/board/screen` says so. So does a board with no settings Sheet.
- If the Sheet can't be read, the email job uses the last good copy. If there's never been one, it trusts nobody that run.

## Houses tab

For people only; the service never reads it. Its rows:

| Choice | What it means |
|---|---|
| default | The board's own house drawing. The moments (smoke, robin, owl, snow, birthday bunting and more) all appear on it. |
| off | No drawing in the header, and no moments. |
| personalised | Your own drawing: an SVG file of at most 100 KB, in one colour, in your Google Drive. Share it with the board's service account as a viewer, and paste its link into House file on the Board tab. Moments appear only where the drawing marks a place for them. If the file can't be used, the board shows the default house and says why on its screen page. |

[house-drawing.md](house-drawing.md) says what a personalised drawing needs.

## Privacy

The Sheet and the house file are the family's data. The service reads them read-only and never logs a value or a name: logs name only the setting that fell back (`board.setting_problem`). The last good copy is kept in the family's own state bucket, as the rules Doc's is.
