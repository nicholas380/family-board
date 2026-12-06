import type { Child } from "hono/jsx";
import type { BoardSession } from "./state.js";
import type { BrowserInfo } from "./browser.js";
import { BOARD_CHROME_FLOOR } from "./browser.js";
import { localNow } from "../time.js";
import type { SettingsStatus } from "./data.js";
import { Layout } from "./Layout.js";
import { PDF_PAGE_WIDTH } from "./pdfPages.js";
import { ADD_TEXT_MAX, TAB_ADD, type TabAddKind, type TabAddPreview } from "./shared.js";

/**
 * The board's pairing, admin and status pages. Plain HTML forms only: every
 * one must work without JavaScript. The board itself (the tabs) is in ./view.tsx and ./tabs/.
 */

const PAGE_CSS = `
  /* As on the board (#141): no blue tap flash; buttons show the tabs' pressed and focus colours instead. */
  * { -webkit-tap-highlight-color: transparent; }
  .btnlink:active { background: #E6EEE8; }
  .btnlink:focus-visible { outline: 3px solid #2E5B45; outline-offset: 2px; }
  .pad button, .actions button, .big { font-size: 28px; min-width: 96px; min-height: 72px; margin: 6px; }
  .btnlink { display: inline-block; box-sizing: border-box; line-height: 68px; padding: 0 24px; border: 2px solid #2E5B45; border-radius: 14px; color: inherit; text-decoration: none; font-weight: 700; }
  .pad { max-width: 360px; }
  .digits { font-size: 40px; letter-spacing: 12px; margin: 12px 0; }
  .error { color: #9B1C1C; font-weight: bold; }
  .msg { background: #FFF6D6; padding: 8px 12px; }
  section { margin: 0 0 28px; }
  h2 { font-size: 30px; margin: 0 0 8px; }
  h3 { font-size: 24px; margin: 12px 0 4px; }
  ul { list-style: none; padding: 0; margin: 0; }
  li { padding: 8px 0; border-bottom: 1px solid #DDD6C8; }
  li form { display: inline; }
  .meta { color: #5B574E; font-size: 18px; }
  .tag { font-size: 16px; padding: 2px 6px; border: 1px solid #5B574E; margin-left: 6px; }
  table { border-collapse: collapse; }
  td, th { padding: 8px 12px; text-align: left; border-bottom: 1px solid #DDD6C8; }
`;

/** The board's plain pages. None of them reloads itself: a meta refresh would fire under a half-filled form (#124). */
/**
 * The board's night colours for a plain page, matching body.board.night in
 * view.tsx: the same dark green, text, borders and amber note. Pages opened
 * from the board (the original email) use them when the board does.
 */
const NIGHT_PAGE_CSS = `
  body.night { background: #121A16; color: #EAE6DA; }
  .night a { color: #8FD1AE; }
  .night .btnlink { color: #EAE6DA; border-color: #2E5B45; background: #1A2420; }
  .night .btnlink:active { background: #24322B; }
  .night .btnlink:focus-visible { outline-color: #7CC4A0; }
  .night .meta, .night dt { color: #A9B0A6; }
  .night .msg { background: #3A2618; color: #F7B98A; }
  .night li, .night td, .night th { border-color: #2C3833; }
  .night .tag { border-color: #A9B0A6; }
  .night .error { color: #F7B98A; }
`;

function Page(props: { title: string; children: Child; night?: boolean }) {
  return (
    <Layout title={props.title} {...(props.night ? { bodyClass: "night" } : {})}>
      <style dangerouslySetInnerHTML={{ __html: PAGE_CSS }} />
      {props.night ? <style dangerouslySetInnerHTML={{ __html: NIGHT_PAGE_CSS }} /> : null}
      <main>{props.children}</main>
    </Layout>
  );
}

export function NotSetUpPage() {
  return (
    <Page title="Family Board">
      <h1>Family Board</h1>
      <p>Not set up yet. See docs/board-setup.md.</p>
    </Page>
  );
}

/** "15 minutes", "about 2 hours": how long a lockout has left. */
export function waitText(wait: number | undefined): string {
  if (wait === undefined) return "a while";
  if (wait >= 60) return `about ${Math.ceil(wait / 60)} hour${wait > 60 ? "s" : ""}`;
  return `${wait} minute${wait === 1 ? "" : "s"}`;
}

export function LockedPage(props: { waitMinutes?: number } = {}) {
  const text = waitText(props.waitMinutes);
  return (
    <Page title="Too many tries">
      <h1>Too many tries</h1>
      <p>Too many tries, wait {text}.</p>
      <p>
        <a href="/board/login">Back</a>
      </p>
    </Page>
  );
}

export function BusyPage() {
  return (
    <Page title="Busy">
      <h1>Busy</h1>
      <p>The board is busy. Please try again.</p>
      <p>
        <a href="/board">Back</a>
      </p>
    </Page>
  );
}

/**
 * A number pad that works without JavaScript: each key submits the form, and
 * the digits so far travel in a hidden field. At six digits the code is checked.
 */
function Keypad(props: { entered: string }) {
  const key = (k: string, label = k) => (
    <button type="submit" name="key" value={k}>
      {label}
    </button>
  );
  return (
    <div class="pad">
      <input type="hidden" name="entered" value={props.entered} />
      <p class="digits">{"●".repeat(props.entered.length) + "○".repeat(6 - props.entered.length)}</p>
      <div>{key("1")}{key("2")}{key("3")}</div>
      <div>{key("4")}{key("5")}{key("6")}</div>
      <div>{key("7")}{key("8")}{key("9")}</div>
      <div>{key("clear", "Clear")}{key("0")}{key("back", "⌫")}</div>
    </div>
  );
}

export function LoginPage(props: { name: string; entered: string; wrong?: boolean }) {
  return (
    <Page title="Pair this screen">
      <h1>Pair this screen</h1>
      <form method="post" action="/board/login">
        <p>
          <label>
            Name this screen{" "}
            <input type="text" name="name" value={props.name} maxlength={40} />
          </label>{" "}
          {/* First submit button, so pressing Enter in the name field doesn't type a digit. */}
          <button type="submit" name="key" value="none">
            OK
          </button>
        </p>
        <p>Type the code from the Family Board authenticator app.</p>
        {props.wrong ? <p class="error">That code didn't work. Wait for the next one and try again.</p> : null}
        <Keypad entered={props.entered} />
      </form>
    </Page>
  );
}

/** "This screen": its name and what its browser can run. */
/** Where the board's settings came from, in words, for /board/screen (#231). */
export function settingsSourceLine(status: SettingsStatus, timeZone: string): string {
  const when = (d: Date | null) => {
    if (!d) return "";
    const l = localNow(d, timeZone);
    const month = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "long" }).format(new Date(`${l.date}T12:00:00Z`));
    return `${Number(l.date.slice(8, 10))} ${month} at ${l.time}`;
  };
  switch (status.source) {
    case "sheet":
      return `Read from the settings Sheet, ${when(status.readAt)}.`;
    case "copy":
      return `The settings Sheet couldn't be read just now, so the board is using its last copy, from ${when(status.readAt)}.`;
    case "reading":
      return `The board has just started, so it's using its last copy of the settings Sheet, from ${when(status.readAt)}, while it reads the Sheet again. Reload in a moment.`;
    case "doc":
      return "From the rules Doc's Board settings lines: no settings Sheet is set up.";
    default:
      return "Nothing could be read, so the board is using its defaults.";
  }
}

function SettingsSection(props: { status: SettingsStatus; timeZone: string }) {
  const { status } = props;
  return (
    <section>
      <h2>Settings</h2>
      <p>{settingsSourceLine(status, props.timeZone)}</p>
      {status.problems.length ? (
        <ul>
          {status.problems.map((p) => (
            <li>{p.message}</li>
          ))}
        </ul>
      ) : status.source === "sheet" || status.source === "copy" || status.source === "reading" ? (
        <p>Every setting was read.</p>
      ) : null}
      {status.unknownNames.length ? (
        <p>
          The rules Doc doesn't mention {status.unknownNames.join(", ")} from the People tab. If it spells {status.unknownNames.length > 1 ? "them" : "the name"} differently, make
          them match, so colours and "Who's it about?" agree with the rules.
        </p>
      ) : null}
    </section>
  );
}

export function ScreenPage(props: { name: string; browser: BrowserInfo; userAgent: string; settings?: { status: SettingsStatus; timeZone: string } }) {
  const b = props.browser;
  return (
    <Page title="This screen">
      <h1>This screen</h1>
      <table>
        <tbody>
          <tr>
            <th>Name</th>
            <td>{props.name}</td>
          </tr>
          <tr>
            <th>Browser</th>
            <td>{b.summary}</td>
          </tr>
          <tr>
            <th>Board islands</th>
            <td>
              {b.modern === null
                ? "Can't tell from this browser."
                : b.modern
                  ? `Yes: Chrome ${b.chromeMajor} is ${BOARD_CHROME_FLOOR} or later, which the board's islands are built for.`
                  : `No: Chrome ${b.chromeMajor} is older than ${BOARD_CHROME_FLOOR}, which the board's islands are built for. The plain board still works. If this screen has a kiosk app such as Fully Kiosk Browser, open the board there, not in the Chrome app.`}
            </td>
          </tr>
        </tbody>
      </table>
      <p class="meta">Full browser string: {props.userAgent || "(none sent)"}</p>
      {props.settings ? <SettingsSection status={props.settings.status} timeZone={props.settings.timeZone} /> : null}
      <section>
        <h2>Speed</h2>
        <p>
          Loads the board a few times and shows how long this screen takes to start the board's script, with what the browser says about its hardware. It takes a few
          seconds.
        </p>
        <p>
          <a class="big" href="/board?check=speed">
            Check the speed
          </a>
        </p>
      </section>
      <section>
        <h2>Header moments</h2>
        <p>
          Plays each of the header's little moments in turn and shows how smoothly this screen runs them. It takes about a minute and a half.
        </p>
        <p>
          <a class="big" href="/board?check=moments">
            Check the header moments
          </a>
        </p>
      </section>
      <p>
        <a href="/board">Back to the board</a>
      </p>
    </Page>
  );
}

export function AdminCodePage(props: { csrf: string; entered: string; wrong?: boolean }) {
  return (
    <Page title="Screens">
      <h1>Screens</h1>
      <p>Type a fresh code from the authenticator app to manage paired screens.</p>
      {props.wrong ? <p class="error">That code didn't work. Wait for the next one and try again.</p> : null}
      <form method="post" action="/board/admin">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <Keypad entered={props.entered} />
      </form>
      <p>
        <a href="/board">Back to the board</a>
      </p>
    </Page>
  );
}

export function AdminListPage(props: {
  csrf: string;
  grant: string;
  screens: (BoardSession & { key: string; isThisScreen: boolean })[];
  /** Connected assistants: ChatGPT, Claude (#190). */
  connections?: { target: string; name: string; app: string; createdAt: string; lastSeenAt: string }[];
  message?: string;
}) {
  const revoke = (target: string) => (
    <form method="post" action="/board/admin/revoke">
      <input type="hidden" name="_csrf" value={props.csrf} />
      <input type="hidden" name="grant" value={props.grant} />
      <input type="hidden" name="target" value={target} />
      <button type="submit" class="big">
        Revoke
      </button>
    </form>
  );
  return (
    <Page title="Screens">
      <h1>Screens</h1>
      {props.message ? <p class="msg">{props.message}</p> : null}
      <table>
        <tr>
          <th>Name</th>
          <th>Paired</th>
          <th>Last seen</th>
          <th></th>
        </tr>
        {props.screens.map((s) => (
          <tr>
            <td>
              {s.name}
              {s.isThisScreen ? <span class="tag">this screen</span> : null}
            </td>
            <td>{s.createdAt.slice(0, 10)}</td>
            <td>{s.lastSeenAt.slice(0, 16).replace("T", " ")}</td>
            <td>{revoke(s.key)}</td>
          </tr>
        ))}
      </table>
      {props.connections && props.connections.length > 0 ? (
        <section>
          <h2>Connected assistants</h2>
          <table>
            <tr>
              <th>Assistant</th>
              <th>Signed in as</th>
              <th>Connected</th>
              <th>Last used</th>
              <th></th>
            </tr>
            {props.connections.map((k) => (
              <tr>
                <td>{k.app}</td>
                <td>{k.name}</td>
                <td>{k.createdAt.slice(0, 10)}</td>
                <td>{k.lastSeenAt.slice(0, 16).replace("T", " ")}</td>
                <td>{revoke(k.target)}</td>
              </tr>
            ))}
          </table>
        </section>
      ) : null}
      <p class="meta">This list works for 5 minutes. After that, type a fresh code again.</p>
      <p>
        <a href="/board">Back to the board</a>
      </p>
    </Page>
  );
}

/**
 * One row's actions, without JavaScript (#151): what the island's tray shows
 * when the row's title is tapped, as links to each action's own page.
 */
export function ItemPage(props: {
  kind: "task" | "event";
  id: string;
  title: string;
  back: string;
  /** Who sent it and how ("From Alex, via ChatGPT"), if Family Board knows (#184). */
  source?: string | null;
  /** The whole write-up, when the row's line leaves some out (#200). */
  details?: string | null;
  /** Each action, already checked to be allowed here, with its label. */
  actions: { href: string; label: string }[];
}) {
  return (
    <Page title={props.title}>
      <h1>{props.title}</h1>
      {props.source ? <p class="source">{props.source}</p> : null}
      {props.details ? (
        <p class="details" style="white-space: pre-line; font-size: 24px; line-height: 1.4; max-width: 900px;">
          {props.details}
        </p>
      ) : null}
      <div class="actions">
        {props.actions.map((a) => (
          <a class="big btnlink" href={a.href}>
            {a.label}
          </a>
        ))}
      </div>
      <p>
        <a href={`/board${props.back}`}>Back</a>
      </p>
    </Page>
  );
}

/** Writing a note about one item. A plain form, so the screen's on-screen keyboard is all it needs. */
export function NotePage(props: { csrf: string; kind: "task" | "event"; id: string; title: string; back: string; max: number }) {
  return (
    <Page title="Add a note">
      <h1>Add a note</h1>
      <p>
        To: <strong>{props.title}</strong>
      </p>
      <form method="post" action="/board/actions/note">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <input type="hidden" name="kind" value={props.kind} />
        <input type="hidden" name="id" value={props.id} />
        <input type="hidden" name="back" value={props.back} />
        <p>
          <label for="note-text">Note</label>
        </p>
        <p>
          <textarea id="note-text" name="text" rows={4} cols={40} maxlength={props.max} required style="font-size: 26px; width: 100%; max-width: 900px;"></textarea>
        </p>
        <p>
          <button type="submit" class="big">
            Save note
          </button>{" "}
          <a href={`/board${props.back}`}>Cancel</a>
        </p>
      </form>
    </Page>
  );
}

/**
 * "Who's it about?" for an event, without JavaScript: tick each name, then
 * Save. Saving with none ticked means nobody in particular. (#132)
 */
export function AboutPage(props: { csrf: string; id: string; title: string; back: string; names: string[]; current: string[] }) {
  const now = props.current.map((n) => n.toLowerCase());
  return (
    <Page title="Who's it about?">
      <h1>Who's it about?</h1>
      <p>
        <strong>{props.title}</strong>
      </p>
      <form method="post" action="/board/actions/about">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <input type="hidden" name="kind" value="event" />
        <input type="hidden" name="id" value={props.id} />
        <input type="hidden" name="back" value={props.back} />
        <p>
          {props.names.map((name) => (
            <label style="display:block;margin:0.6em 0;font-size:1.2em">
              <input type="checkbox" name="names" value={name} checked={now.includes(name.toLowerCase())} /> {name}
            </label>
          ))}
        </p>
        <button type="submit" class="big">
          Save
        </button>
        <p>Tick nobody and save to say it's about nobody in particular.</p>
      </form>
      <p>
        <a href={`/board${props.back}`}>Cancel</a>
      </p>
    </Page>
  );
}

/** Saying who's doing a task: one big button per person. */
export function ClaimPage(props: { csrf: string; id: string; title: string; back: string; people: string[]; current?: string | null }) {
  return (
    <Page title="Who's doing this?">
      <h1>Who's doing this?</h1>
      <p>
        <strong>{props.title}</strong>
      </p>
      <div class="actions">
        {props.people.map((name) => (
          <form method="post" action="/board/actions/claim" style="display:inline">
            <input type="hidden" name="_csrf" value={props.csrf} />
            <input type="hidden" name="kind" value="task" />
            <input type="hidden" name="id" value={props.id} />
            <input type="hidden" name="back" value={props.back} />
            <input type="hidden" name="name" value={name} />
            <button type="submit" class="big" aria-current={name === props.current ? "true" : undefined}>
              {name === props.current ? `${name} (now)` : name}
            </button>
          </form>
        ))}
        {props.current ? (
          <form method="post" action="/board/actions/claim" style="display:inline">
            <input type="hidden" name="_csrf" value={props.csrf} />
            <input type="hidden" name="kind" value="task" />
            <input type="hidden" name="id" value={props.id} />
            <input type="hidden" name="back" value={props.back} />
            <input type="hidden" name="release" value="1" />
            <button type="submit" class="big">
              Nobody
            </button>
          </form>
        ) : null}
      </div>
      <p>
        <a href={`/board${props.back}`}>Cancel</a>
      </p>
    </Page>
  );
}

/** Moving a task to Admin, Home or Kids, without JavaScript: one big button per project (#168). */
export function MovePage(props: { csrf: string; id: string; title: string; back: string; current: string; projects: readonly string[] }) {
  return (
    <Page title="Move to">
      <h1>Move to</h1>
      <p>
        <strong>{props.title}</strong> is in {props.current}.
      </p>
      <div class="actions">
        {props.projects
          .filter((p) => p !== props.current)
          .map((project) => (
            <form method="post" action="/board/actions/move" style="display:inline">
              <input type="hidden" name="_csrf" value={props.csrf} />
              <input type="hidden" name="kind" value="task" />
              <input type="hidden" name="id" value={props.id} />
              <input type="hidden" name="back" value={props.back} />
              <input type="hidden" name="project" value={project} />
              <button type="submit" class="big">
                {project}
              </button>
            </form>
          ))}
      </div>
      <p>
        <a href={`/board${props.back}`}>Cancel</a>
      </p>
    </Page>
  );
}

/**
 * Making a task into a calendar event, or an event into a task (#162): what
 * the new item needs (a day and optional times, or a project), then Preview.
 * Nothing is written from this page.
 */
export function ConvertPage(props: {
  csrf: string;
  kind: "task" | "event";
  id: string;
  title: string;
  back: string;
  /** Task to event: the day and times to start with. */
  date: string | null;
  startTime: string | null;
  endTime?: string | null;
  /** Event to task: the projects to pick from. */
  projects: readonly string[];
  /** Why the last try didn't go through. */
  reason?: string;
}) {
  const heading = props.kind === "task" ? "Make it an event" : "Make it a task";
  const hidden = (
    <>
      <input type="hidden" name="_csrf" value={props.csrf} />
      <input type="hidden" name="kind" value={props.kind} />
      <input type="hidden" name="id" value={props.id} />
      <input type="hidden" name="back" value={props.back} />
    </>
  );
  const field = "font-size: 26px; min-height: 56px;";
  return (
    <Page title={heading}>
      <h1>{heading}</h1>
      <p>
        <strong>{props.title}</strong>
      </p>
      {props.reason ? <p class="error">{props.reason}</p> : null}
      {props.kind === "task" ? (
        <form method="post" action="/board/actions/convert-preview">
          {hidden}
          <p>
            <label for="convert-date">Day</label>{" "}
            <input id="convert-date" type="date" name="date" value={props.date ?? ""} required style={field} />
          </p>
          <p>
            <label for="convert-start">Starts</label>{" "}
            <input id="convert-start" type="time" name="startTime" value={props.startTime ?? ""} style={field} />{" "}
            <label for="convert-end">Ends</label>{" "}
            <input id="convert-end" type="time" name="endTime" value={props.endTime ?? ""} style={field} />
          </p>
          <p class="meta">Leave the times blank for an all-day event.</p>
          <p>
            <button type="submit" class="big">
              Preview
            </button>{" "}
            <a href={`/board${props.back}`}>Cancel</a>
          </p>
        </form>
      ) : (
        <>
          <p>Which list should the task go in?</p>
          <div class="actions">
            {props.projects.map((project) => (
              <form method="post" action="/board/actions/convert-preview" style="display:inline">
                {hidden}
                <input type="hidden" name="project" value={project} />
                <button type="submit" class="big">
                  {project}
                </button>
              </form>
            ))}
          </div>
          <p>
            <a href={`/board${props.back}`}>Cancel</a>
          </p>
        </>
      )}
    </Page>
  );
}

/** The new item as it will be, and what happens to the original, then Convert or Cancel. Nothing has changed yet. */
export function ConvertPreviewPage(props: {
  csrf: string;
  kind: "task" | "event";
  id: string;
  title: string;
  back: string;
  stamp: string;
  lines: { label: string; value: string }[];
  original: string;
  /** The form's values, sent again with Convert. */
  input: Record<string, string>;
}) {
  const heading = props.kind === "task" ? "Make it an event" : "Make it a task";
  return (
    <Page title="Check before converting">
      <h1>Check before converting</h1>
      <p>
        <strong>{props.title}</strong>
      </p>
      <table class="change-lines">
        {props.lines.map((l) => (
          <tr>
            <th>{l.label}</th>
            <td style="white-space: pre-line">{l.value}</td>
          </tr>
        ))}
      </table>
      <p>{props.original}</p>
      <p class="meta">Nothing has changed yet. You can undo it for 10 minutes after.</p>
      <form method="post" action="/board/actions/convert" style="display:inline">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <input type="hidden" name="kind" value={props.kind} />
        <input type="hidden" name="id" value={props.id} />
        <input type="hidden" name="back" value={props.back} />
        <input type="hidden" name="stamp" value={props.stamp} />
        {Object.entries(props.input).map(([name, value]) => (
          <input type="hidden" name={name} value={value} />
        ))}
        <button type="submit" class="big">
          {heading}
        </button>
      </form>{" "}
      <a href={`/board/convert?kind=${props.kind}&id=${encodeURIComponent(props.id)}&back=${encodeURIComponent(props.back)}`}>Change it</a>
      {" · "}
      <a href={`/board${props.back}`}>Cancel</a>
    </Page>
  );
}

/**
 * Changing one item, without JavaScript: type the change, then Preview.
 * Plain forms, on a page of its own (the board's script doesn't send these
 * in the background, so a preview is asked for once).
 */
export function ChangePage(props: {
  csrf: string;
  kind: "task" | "event";
  id: string;
  title: string;
  back: string;
  max: number;
  placeholder: string;
  text?: string;
  /** Why the last try changed nothing. */
  reason?: string;
}) {
  return (
    <Page title="Change">
      <h1>Change</h1>
      <p>
        <strong>{props.title}</strong>
      </p>
      {props.reason ? <p class="error">{props.reason}</p> : null}
      <form method="post" action="/board/actions/change-preview">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <input type="hidden" name="kind" value={props.kind} />
        <input type="hidden" name="id" value={props.id} />
        <input type="hidden" name="back" value={props.back} />
        <p>
          <label for="change-text">What should change?</label>
        </p>
        <p>
          <textarea id="change-text" name="text" rows={3} cols={40} maxlength={props.max} required placeholder={props.placeholder} style="font-size: 26px; width: 100%; max-width: 900px;">
            {props.text ?? ""}
          </textarea>
        </p>
        <p>
          <button type="submit" class="big">
            Preview
          </button>{" "}
          <a href={`/board${props.back}`}>Cancel</a>
        </p>
      </form>
    </Page>
  );
}

/** The preview: before → after for each field, then Apply or Cancel. Nothing has changed yet. */
export function ChangePreviewPage(props: {
  csrf: string;
  kind: "task" | "event";
  id: string;
  title: string;
  back: string;
  token: string;
  lines: { label: string; from: string; to: string }[];
  also: string;
  /** From Home's box: what was added from the same words, if anything. */
  note?: string;
}) {
  return (
    <Page title="Check the change">
      <h1>Check the change</h1>
      {props.note ? (
        <p class="msg" role="status">
          {props.note}
        </p>
      ) : null}
      <p>
        <strong>{props.title}</strong>
      </p>
      <table class="change-lines">
        {props.lines.map((l) => (
          <tr>
            <th>{l.label}</th>
            <td>{l.from}</td>
            <td>→</td>
            <td>
              <strong>{l.to}</strong>
            </td>
          </tr>
        ))}
      </table>
      {props.also ? <p class="meta">{props.also}</p> : null}
      <p class="meta">Nothing has changed yet. You can undo it for 10 minutes after.</p>
      <form method="post" action="/board/actions/change-apply" style="display:inline">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <input type="hidden" name="kind" value={props.kind} />
        <input type="hidden" name="id" value={props.token} />
        <input type="hidden" name="back" value={props.back} />
        <button type="submit" class="big">
          Apply
        </button>
      </form>{" "}
      <a href={`/board/change?kind=${props.kind}&id=${encodeURIComponent(props.id)}&back=${encodeURIComponent(props.back)}`}>Change it</a>
      {" · "}
      <a href={`/board${props.back}`}>Cancel</a>
    </Page>
  );
}

/**
 * Home's add box, on a page of its own: after a failed or refused add, with
 * the words still in it so nothing typed is lost.
 */
export function AddTextPage(props: { csrf: string; max: number; placeholder: string; text?: string; reason?: string }) {
  return (
    <Page title="Add">
      <h1>Add</h1>
      {props.reason ? <p class="error">{props.reason}</p> : null}
      <form method="post" action="/board/voice-add">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <p>
          <label for="add-text">Say or type what to add</label>
        </p>
        <p>
          <textarea id="add-text" name="text" rows={3} cols={40} maxlength={props.max} required placeholder={props.placeholder} style="font-size: 26px; width: 100%; max-width: 900px;">
            {props.text ?? ""}
          </textarea>
        </p>
        <p>
          <button type="submit" class="big">
            Add
          </button>{" "}
          <a href="/board">Back</a>
        </p>
      </form>
    </Page>
  );
}

/**
 * A Calendar or Tasks tab's add box on a page of its own, without
 * JavaScript (#144): what Add will make, with Add and Cancel; or, when
 * nothing could be made of the words, why, with the words back in the box.
 */
export function TabAddPage(props: {
  csrf: string;
  kind: TabAddKind;
  text: string;
  reason?: string;
  preview?: TabAddPreview;
}) {
  const tab = TAB_ADD[props.kind];
  const { preview } = props;
  return (
    <Page title={preview ? "Check before adding" : tab.label}>
      <h1>{preview ? "Check before adding" : tab.label}</h1>
      {props.reason ? <p class="error">{props.reason}</p> : null}
      {preview ? (
        <>
          <ul class="tabadd-items">
            {preview.items.map((item) => (
              <li>
                <strong>{item.title}</strong>
                {item.lines.map((l) => (
                  <span class="meta"> · {l}</span>
                ))}
              </li>
            ))}
          </ul>
          <p class="meta">Nothing is saved until you press Add.</p>
          <form method="post" action="/board/tab-add/apply" style="display:inline">
            <input type="hidden" name="_csrf" value={props.csrf} />
            <input type="hidden" name="kind" value={props.kind} />
            <input type="hidden" name="id" value={preview.token} />
            <button type="submit" class="big">
              Add
            </button>
          </form>{" "}
          <a href={`/board${tab.back}`}>Cancel</a>
        </>
      ) : null}
      <form method="post" action="/board/tab-add">
        <input type="hidden" name="_csrf" value={props.csrf} />
        <input type="hidden" name="kind" value={props.kind} />
        <p>
          <label for="tab-add-text">{preview ? "Or put it another way" : tab.label}</label>
        </p>
        <p>
          <textarea id="tab-add-text" name="text" rows={3} cols={40} maxlength={ADD_TEXT_MAX} required placeholder={tab.placeholder} style="font-size: 26px; width: 100%; max-width: 900px;">
            {props.text}
          </textarea>
        </p>
        <p>
          <button type="submit" class={preview ? "" : "big"}>
            {preview ? "Try again" : "Check"}
          </button>{" "}
          {preview ? null : <a href={`/board${tab.back}`}>Back</a>}
        </p>
      </form>
    </Page>
  );
}

/**
 * A change heard in Home's box that could mean more than one item (#80),
 * without JavaScript: each item, its before → after, and its own Apply.
 * Nothing has changed until one is applied.
 */
export function HeardChoicesPage(props: {
  csrf: string;
  choices: { kind: "task" | "event"; id: string; title: string; when: string; preview: { token: string; lines: { label: string; from: string; to: string }[]; also: string } }[];
  note?: string;
}) {
  return (
    <Page title="Which one?">
      <h1>Which one?</h1>
      {props.note ? (
        <p class="msg" role="status">
          {props.note}
        </p>
      ) : null}
      <p class="meta">That could be any of these. Nothing has changed yet. You can undo it for 10 minutes after.</p>
      {props.choices.map((c) => (
        <section class="choice">
          <h2>
            {c.title}
            {c.when ? <span class="meta"> · {c.when}</span> : null}
          </h2>
          <table class="change-lines">
            {c.preview.lines.map((l) => (
              <tr>
                <th>{l.label}</th>
                <td>{l.from}</td>
                <td>→</td>
                <td>
                  <strong>{l.to}</strong>
                </td>
              </tr>
            ))}
          </table>
          {c.preview.also ? <p class="meta">{c.preview.also}</p> : null}
          <form method="post" action="/board/actions/change-apply">
            <input type="hidden" name="_csrf" value={props.csrf} />
            <input type="hidden" name="kind" value={c.kind} />
            <input type="hidden" name="id" value={c.preview.token} />
            <input type="hidden" name="back" value="" />
            <button type="submit" class="big">
              Apply to this one
            </button>
          </form>
        </section>
      ))}
      <p>
        <a href="/board">Cancel</a>
      </p>
    </Page>
  );
}

/** What was added, built from what was actually saved (the same words Siri and Alexa say). */
export function AddedPage(props: { summary: string; reason?: string }) {
  return (
    <Page title="Added">
      <h1>Added</h1>
      <p class="msg" role="status">
        {props.summary}
      </p>
      {props.reason ? <p class="error">{props.reason}</p> : null}
      <p class="meta">It's in the Inbox on Home as New.</p>
      <p class="actions">
        <a href="/board" class="big">
          Back
        </a>
        {" · "}
        <a href="/board/voice-add">Add something else</a>
      </p>
    </Page>
  );
}

/** One attachment on the "Original" page: its name and size, and where to open it, if the board can show it. */
export interface OriginalAttachmentView {
  /** Untrusted: from the email. Shown as text only. */
  name: string;
  /** "240 KB", "1.2 MB". */
  size: string;
  /** Where tapping it goes, or null when the board can't show this kind of file. */
  href: string | null;
}

/** What the "Original" page shows: the email, or why it can't. */
export type OriginalView =
  | {
      state: "found";
      /** Untrusted: from the email. Shown as escaped text only, never as HTML. */
      subject: string;
      from: string;
      /** When it was sent, in the family's timezone: "Mon 23 Nov 2026, 14:05". */
      sent: string;
      /** The plain-text body (an HTML email is turned into text first: no HTML, no remote images). */
      body: string;
      attachments: OriginalAttachmentView[];
    }
  | { state: "gone" }
  | { state: "unavailable" }
  | { state: "not-set-up" };

const ORIGINAL_CSS = `
  .original { max-width: 1000px; }
  .original dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; font-size: 22px; margin: 0 0 20px; }
  .original dt { color: #5B574E; }
  .original dd { margin: 0; overflow-wrap: anywhere; }
  .original .body { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 22px; line-height: 1.45; padding: 16px; border: 1px solid #DDD6C8; border-radius: 12px; background: #FFFDF7; }
  .original .files li { font-size: 22px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
  .original .files .name { overflow-wrap: anywhere; }
  /* The picture, with a spinner behind it until it has come (#198): a PDF page is drawn after the page around it is sent. */
  .sheet { position: relative; min-height: 240px; }
  .sheet .loading { position: absolute; top: 0; left: 0; right: 0; padding-top: 96px; text-align: center; color: #5B574E; font-size: 22px; }
  .sheet .loading::before { content: ""; display: block; box-sizing: border-box; width: 56px; height: 56px; margin: 0 auto 16px; border: 6px solid #DDD6C8; border-top-color: #2E5B45; border-radius: 50%; animation: fb-spin 0.9s linear infinite; }
  @keyframes fb-spin { to { transform: rotate(360deg); } }
  .sheet img { position: relative; display: block; max-width: 100%; height: auto; border: 1px solid #DDD6C8; }
  /* A PDF page whose size isn't known yet: as wide as a page is drawn, A4-shaped until it comes. */
  .sheet img.unsized { width: ${PDF_PAGE_WIDTH}px; aspect-ratio: auto 1 / 1.414; }
  .sheet.ready { min-height: 0; }
  .sheet.ready img { background: #FFFFFF; }
  .sheet.ready .loading { display: none; }
  .sheet.failed img { display: none; }
  .sheet.failed .loading::before { display: none; }
  .pager { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px; margin: 12px 0; }
  .pager .prev { justify-self: start; margin: 0; }
  .pager .next { justify-self: end; margin: 0; }
  .pager .where { font-size: 24px; text-align: center; }
  .backs { display: flex; gap: 12px; flex-wrap: wrap; }
  .night .original .body { background: #16201B; border-color: #2C3833; }
  .night .sheet img { border-color: #2C3833; }
  .night .sheet .loading { color: #A9B0A6; }
  .night .sheet .loading::before { border-color: #2C3833; border-top-color: #7CC4A0; }
`;

/**
 * Where an item came from, to read on the board (#198): the email as plain
 * text, with its attachments listed. Everything from the email is untrusted
 * and is only ever shown as escaped text: its HTML is never rendered and no
 * remote image is loaded. Written so a shared file (#199) can use it too.
 */
export function OriginalPage(props: { heading: string; title: string; back: string; view: OriginalView; night?: boolean }) {
  const { view } = props;
  return (
    <Page title={props.heading} night={props.night}>
      <style dangerouslySetInnerHTML={{ __html: ORIGINAL_CSS }} />
      <div class="original">
        <h1>{props.heading}</h1>
        <p>
          For: <strong>{props.title}</strong>
        </p>
        {view.state === "found" ? (
          <>
            <dl>
              <dt>Subject</dt>
              <dd>{view.subject}</dd>
              <dt>From</dt>
              <dd>{view.from || "Unknown sender"}</dd>
              <dt>Sent</dt>
              <dd>{view.sent}</dd>
            </dl>
            <div class="body">{view.body || "(This email has no text.)"}</div>
            {view.attachments.length > 0 ? (
              <section>
                <h2>Attachments</h2>
                <ul class="files">
                  {view.attachments.map((a) => (
                    <li>
                      <span class="name">{a.name}</span>
                      <span class="meta">{a.size}</span>
                      {a.href ? (
                        <a class="big btnlink" href={a.href} aria-label={`Open ${a.name}`}>
                          Open
                        </a>
                      ) : (
                        <span class="meta">Can't be shown on the board</span>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        ) : view.state === "gone" ? (
          <p class="msg">This email is no longer in Gmail.</p>
        ) : view.state === "unavailable" ? (
          <p class="msg">Gmail couldn't be reached. Please try again in a minute.</p>
        ) : (
          <p class="msg">The board can't read email yet: Gmail isn't set up for it.</p>
        )}
        <p>
          <a class="big btnlink" href={`/board${props.back}`}>
            Back
          </a>
        </p>
      </div>
    </Page>
  );
}

/** A PDF's place on its attachment page: which page this is, and Previous and Next. */
export interface PdfPager {
  page: number;
  /** How many pages can be shown: null until a page of the PDF has been drawn (ATTACHMENT_SCRIPT then fills it in). */
  pages: number | null;
  /** The whole PDF's pages, when there are more than can be shown. */
  totalPages: number | null;
  prevHref: string | null;
  nextHref: string | null;
  /** The next page's picture, asked for ahead so it's ready when Next is tapped. */
  nextImage?: string | null;
}

/** Previous at the picture's left edge, Next at its right, the page between: an empty slot keeps each in place on the first and last pages. */
function Pager(props: { pager: PdfPager; width?: number }) {
  const { pager } = props;
  return (
    <p class="pager" style={`max-width: ${props.width ?? PDF_PAGE_WIDTH}px;`} {...(pager.pages === null ? { "data-unknown": "" } : {})}>
      {pager.prevHref ? (
        <a class="big btnlink prev" href={pager.prevHref} data-turn="prev">
          Previous
        </a>
      ) : (
        <span></span>
      )}
      <span class="where">{pager.pages === null ? `Page ${pager.page}` : `Page ${pager.page} of ${pager.pages}`}</span>
      {pager.nextHref ? (
        <a class="big btnlink next" href={pager.nextHref} data-turn="next" {...(pager.nextImage ? { "data-image": pager.nextImage } : {})}>
          Next
        </a>
      ) : (
        <span></span>
      )}
    </p>
  );
}

/**
 * The attachment page's script (#198), adding to what works without it:
 *
 * - The picture: when it has come, the spinner goes; if it can't come, the
 *   spinner says so instead of turning forever.
 * - A PDF page sent before any of the PDF was drawn says "Page 2", not
 *   "Page 2 of 5": once its picture has come, the page is asked for again
 *   (quick now, from the service's memory) and its Previous and Next put in.
 * - Then the next page's picture is asked for ahead, so the service has it
 *   drawn when Next is tapped. The browser doesn't keep it (no-store); the
 *   service does, for a few minutes.
 * - Turning pages with a swipe, or the arrow keys on a computer: it follows
 *   the Previous or Next link. A swipe must be mostly sideways, one finger,
 *   and quick, so scrolling down the page never turns it; and not while the
 *   page is pinch-zoomed, where a sideways drag means moving around.
 */
export const ATTACHMENT_SCRIPT = `
(function () {
  function turn(which) {
    var link = document.querySelector('a[data-turn="' + which + '"]');
    if (link) { link.click(); }
  }

  // ---- The picture ----
  var sheet = document.querySelector(".sheet");
  var img = sheet && sheet.querySelector("img");
  function ahead() {
    var next = document.querySelector('a[data-turn="next"][data-image]');
    if (next) { new Image().src = next.getAttribute("data-image"); }
  }
  // Previous and Next, and how many pages, from the page as it is now the PDF has been read.
  function fillIn() {
    var pagers = document.querySelectorAll(".pager[data-unknown]");
    if (!pagers.length || !window.fetch || !window.DOMParser) { ahead(); return; }
    fetch(window.location.href, { credentials: "same-origin" }).then(function (res) {
      return res.ok ? res.text() : "";
    }).then(function (text) {
      var doc = text ? new DOMParser().parseFromString(text, "text/html") : null;
      var fresh = doc ? doc.querySelectorAll(".pager") : [];
      if (fresh.length === pagers.length) {
        for (var i = 0; i < pagers.length; i++) { pagers[i].replaceWith(document.importNode(fresh[i], true)); }
        var more = doc.querySelector(".attachment .more");
        var last = document.querySelectorAll(".pager");
        if (more && !document.querySelector(".attachment .more")) { last[last.length - 1].after(document.importNode(more, true)); }
      }
      ahead();
    }).catch(function () {});
  }
  function ready() {
    sheet.classList.add("ready");
    fillIn();
  }
  function failed() {
    sheet.classList.add("failed");
    var loading = sheet.querySelector(".loading");
    if (loading) { loading.textContent = "This page couldn't be shown on the board."; }
  }
  if (sheet && img) {
    if (img.complete && img.naturalWidth) { ready(); }
    else if (img.complete && img.getAttribute("src")) { failed(); }
    else {
      img.addEventListener("load", ready);
      img.addEventListener("error", failed);
    }
  }

  // ---- Turning pages ----
  var start = null;
  document.addEventListener("touchstart", function (e) {
    var zoomed = window.visualViewport && window.visualViewport.scale > 1.01;
    start = e.touches.length === 1 && !zoomed ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
  }, { passive: true });
  document.addEventListener("touchmove", function (e) {
    if (e.touches.length > 1) { start = null; }
  }, { passive: true });
  document.addEventListener("touchend", function (e) {
    if (!start || e.changedTouches.length !== 1) { start = null; return; }
    var dx = e.changedTouches[0].clientX - start.x;
    var dy = e.changedTouches[0].clientY - start.y;
    var quick = Date.now() - start.t < 800;
    start = null;
    if (quick && Math.abs(dx) > 80 && Math.abs(dx) > 2 * Math.abs(dy)) { turn(dx < 0 ? "next" : "prev"); }
  }, { passive: true });
  document.addEventListener("keydown", function (e) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) { return; }
    if (e.key === "ArrowRight") { turn("next"); }
    if (e.key === "ArrowLeft") { turn("prev"); }
  });
})();
`;

/**
 * One attachment, on a page with a way back (the wall screen has no browser
 * Back button): an image, or one page of a PDF drawn as a picture with
 * Previous and Next (#198), or why it can't be shown.
 */
export function AttachmentPage(props: {
  /** Untrusted: from the email. Shown as text only. */
  name: string;
  /** The email it came with, if it came with one. */
  backHref?: string;
  /** The board tab the item was opened from: straight back, without the email in between. */
  boardHref: string;
  night?: boolean;
  /** This request's script nonce, for ATTACHMENT_SCRIPT. */
  nonce?: string;
  image?: { src: string; width?: number; height?: number };
  pager?: PdfPager;
  message?: string;
}) {
  const { pager } = props;
  const backs = (
    <p class="backs">
      <a class="big btnlink" href={props.boardHref}>
        Back to the board
      </a>
      {props.backHref ? (
        <a class="big btnlink" href={props.backHref}>
          Back to the email
        </a>
      ) : null}
    </p>
  );
  return (
    <Page title={props.name} night={props.night}>
      <style dangerouslySetInnerHTML={{ __html: ORIGINAL_CSS }} />
      <div class="attachment">
        {backs}
        <h1 style="overflow-wrap: anywhere;">{props.name}</h1>
        {props.message ? <p class="msg">{props.message}</p> : null}
        {pager ? <Pager pager={pager} width={props.image?.width} /> : null}
        {props.image ? (
          <div class="sheet">
            <p class="loading" role="status">
              {pager ? "Drawing the page…" : "Loading…"}
            </p>
            <img
              src={props.image.src}
              alt={pager ? `${props.name}, page ${pager.page}` : props.name}
              {...(props.image.width && props.image.height
                ? { width: props.image.width, height: props.image.height }
                : pager
                  ? { class: "unsized" }
                  : {})}
            />
          </div>
        ) : null}
        {pager ? <Pager pager={pager} width={props.image?.width} /> : null}
        {pager && pager.pages !== null && pager.totalPages !== null && pager.totalPages > pager.pages ? (
          <p class="meta more">
            The board shows the first {pager.pages} of its {pager.totalPages} pages.
          </p>
        ) : null}
        {/* Again at the bottom, so a long page needn't be scrolled back up. */}
        {props.image ? backs : null}
      </div>
      {props.image && props.nonce ? <script nonce={props.nonce} dangerouslySetInnerHTML={{ __html: ATTACHMENT_SCRIPT }} /> : null}
    </Page>
  );
}
