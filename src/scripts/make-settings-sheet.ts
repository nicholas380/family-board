/**
 * Makes a new, blank settings Sheet in your own Google Drive, from the
 * template in src/board/settingsTemplate.ts: the Board, People, Trusted
 * senders and Houses tabs, with their dropdowns, date and time cells and
 * protected labels.
 *
 *   npm run make-settings-sheet -- --project <your-project-id> [--title "Family Board settings"]
 *
 * It runs as you, with your gcloud sign-in, not as the service, so it doesn't
 * change what the service can reach. You need gcloud signed in with Drive
 * access (`gcloud auth login --enable-gdrive-access`), and a Cloud project
 * with the Sheets API turned on to bill the call to. See docs/settings-sheet.md.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { TEMPLATE_TITLE, templateSpreadsheet } from "../board/settingsTemplate.js";

const run = promisify(execFile);

function usage(message?: string): never {
  if (message) console.error(message);
  console.error('Usage: npm run make-settings-sheet -- --project <your-project-id> [--title "Family Board settings"]');
  console.error("See docs/settings-sheet.md.");
  process.exit(1);
}

function parseArgs(argv: string[]): { project: string | null; title: string } {
  let project: string | null = null;
  let title = TEMPLATE_TITLE;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const [flag = "", inline] = arg.split(/=(.*)/s, 2);
    const value = () => inline ?? argv[++i] ?? usage(`${flag} needs a value.`);
    if (flag === "--project") project = value();
    else if (flag === "--title") title = value();
    else usage(`Unknown option: ${arg}`);
  }
  if (project !== null && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) usage("That doesn't look like a Cloud project ID.");
  if (!title.trim() || title.length > 100) usage("The title must be 1 to 100 characters.");
  return { project, title: title.trim() };
}

async function gcloud(args: string[]): Promise<string> {
  try {
    const { stdout } = await run("gcloud", args, { timeout: 30_000 });
    return stdout.trim();
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") usage("gcloud isn't installed, or isn't on your PATH.");
    throw err;
  }
}

const CreatedSchema = z.object({ spreadsheetId: z.string().min(1), spreadsheetUrl: z.string().url() });

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const project = args.project ?? ((await gcloud(["config", "get-value", "project"]).catch(() => "")) || null);
  if (!project || project === "(unset)") usage("Give the Cloud project to bill the call to with --project.");

  let token: string;
  try {
    token = await gcloud(["auth", "print-access-token"]);
  } catch {
    usage("Couldn't get a token from gcloud. Run `gcloud auth login --enable-gdrive-access` and try again.");
  }

  const res = await fetch("https://sheets.googleapis.com/v4/spreadsheets", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-goog-user-project": project, "content-type": "application/json" },
    body: JSON.stringify(templateSpreadsheet(args.title)),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 600);
    console.error(`Google refused to make the Sheet (HTTP ${res.status}).`);
    if (res.status === 401 || res.status === 403) {
      console.error("Check that gcloud is signed in with Drive access (`gcloud auth login --enable-gdrive-access`),");
      console.error(`and that the Sheets API is turned on in ${project} (gcloud services enable sheets.googleapis.com --project ${project}).`);
    }
    if (body) console.error(body);
    process.exit(1);
  }
  const created = CreatedSchema.parse(await res.json());

  console.log(`Made "${args.title}" in your Drive:`);
  console.log(`  ${created.spreadsheetUrl}`);
  console.log("");
  console.log(`Its ID, for SETTINGS_SHEET_ID: ${created.spreadsheetId}`);
  console.log("");
  console.log("Next: fill in People and Trusted senders, change anything on Board, share the Sheet");
  console.log("with the service account as a viewer, and set SETTINGS_SHEET_ID (docs/settings-sheet.md).");
}

main().catch((err: unknown) => {
  console.error(`Couldn't make the Sheet: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
