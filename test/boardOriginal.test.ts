import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth } from "../src/board/auth.js";
import { BoardDataService, type BoardItem } from "../src/board/data.js";
import { PDF_MAX_PAGES, renderPdfPage } from "../src/board/pdfPages.js";
import { ORIGINAL_CACHE_TTL_MS } from "../src/board/originalCache.js";
import { fileSize, sentLine, sniffViewable, viewableKind } from "../src/board/original.js";
import { JSDOM } from "jsdom";
import { ATTACHMENT_SCRIPT } from "../src/board/pages.js";
import { DEFAULT_SETTINGS } from "../src/board/settings.js";
import { rowView } from "../src/board/view.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { emailIdIn } from "../src/integrations/eventDescription.js";
import type { EmailMessage, GmailReader } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { email } from "./emailFakes.js";
import { event, FakeCalendarStore, FakeSharedFileStore, FakeTaskStore, task } from "./fakes.js";
import { sharedFileIn } from "../src/integrations/eventDescription.js";
import { sharedFileKey } from "../src/integrations/gcsSharedFiles.js";

// Monday 23 November 2026, 09:00 in London.
const MONDAY = new Date("2026-11-23T09:00:00Z");
const MSG = "18c2f0a1b2c3d4e5";
const OTHER = "19aa00bb11cc22dd";
const FROM_EMAIL = `From email (Gmail message ${MSG}): "Trip letter" from office@school.example.sch.uk, sent Fri 2026-11-20.`;

const ROW_OPTS = { back: "", today: "2026-11-23", settings: DEFAULT_SETTINGS, nightColours: false };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF = makePdf(["Trip consent form", "Page two: medical details"]);
const HTML = new TextEncoder().encode("<html><script>alert(1)</script></html>");

class StateObject implements VersionedStore<BoardState> {
  value: BoardState = emptyBoardState();
  generation = 1;
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    this.generation++;
    return String(this.generation);
  }
}

/** A Gmail that answers like Google's: 404 for a message that isn't there. Records every ID asked for. */
class Gmail implements Pick<GmailReader, "getMessage" | "getAttachment"> {
  asked: string[] = [];
  attachments: { messageId: string; attachmentId: string }[] = [];
  bytes = new Map<string, Uint8Array>();
  down = false;
  constructor(public messages: EmailMessage[]) {}
  async getMessage(id: string) {
    this.asked.push(id);
    if (this.down) throw Object.assign(new Error("Gmail returned 503"), { status: 503 });
    const m = this.messages.find((x) => x.id === id);
    if (!m) throw Object.assign(new Error("Gmail returned 404"), { status: 404 });
    return m;
  }
  async getAttachment(messageId: string, attachmentId: string) {
    this.attachments.push({ messageId, attachmentId });
    return this.bytes.get(attachmentId) ?? new Uint8Array(0);
  }
}

const TRIP = email({
  id: MSG,
  subject: "Trip letter <b>Friday</b>",
  fromAddress: "office@school.example.sch.uk",
  sentAt: new Date("2026-11-20T14:05:00Z"),
  text: 'Dear parents,\n<img src="https://tracker.example/pixel.gif"> <script>alert("x")</script>\nPlease return the slip.',
  attachments: [
    { attachmentId: "att-png", filename: "map.png", mimeType: "image/png", size: 2048 },
    { attachmentId: "att-pdf", filename: "Consent form.pdf", mimeType: "application/pdf", size: 1_300_000 },
    { attachmentId: "att-html", filename: "<b>page</b>.html", mimeType: "text/html", size: 900 },
    { attachmentId: "att-fake", filename: "photo.jpg", mimeType: "image/jpeg", size: 100 },
  ],
});
const SECRET = email({ id: OTHER, subject: "Bank statement", text: "Not for the board." });

async function setup(options: { gmail?: boolean; files?: boolean } = {}) {
  const clock = { now: MONDAY };
  const now = () => clock.now;
  const key = base32Decode(newSecret())!;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new StateObject(), now);
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now });
  const gmail = new Gmail([TRIP, SECRET]);
  gmail.bytes.set("att-png", PNG);
  gmail.bytes.set("att-pdf", PDF);
  gmail.bytes.set("att-html", HTML);
  gmail.bytes.set("att-fake", HTML);
  const files = new FakeSharedFileStore();
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: key, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: "Europe/London" }),
      log,
      timeZone: "Europe/London",
      now,
      people: ["Sam"],
      ...(options.gmail === false ? {} : { gmail }),
      ...(options.files === false ? {} : { sharedFiles: files }),
    },
  });
  const code = totp(key, MONDAY);
  const login = await app.request("/board/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ name: "Kitchen", entered: code.slice(0, 5), key: code[5]! }).toString(),
  });
  const cookie = /fb_session=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
  const get = (path: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });
  const fromEmail = await tasks.add(task({ title: "Sign the trip slip", project: "Kids", dueDate: "2026-11-23", notes: `Return by Friday.\n${FROM_EMAIL}` }), {
    proposed: false,
  });
  return { app, tasks, calendar, gmail, files, log, get, fromEmail, clock };
}

describe("emailIdIn (#198)", () => {
  it("reads the ID from the email job's own line, the last one if there are two", () => {
    expect(emailIdIn(`Bring £5\n${FROM_EMAIL}`)).toBe(MSG);
    expect(emailIdIn(`From email (Gmail message ${OTHER}).\nlater\n${FROM_EMAIL}`)).toBe(MSG);
    expect(emailIdIn(`Sort out\nFrom email (Gmail message ${OTHER}).`)).toBe(OTHER);
  });

  it("ignores an ID anywhere but the start of a line, or one that isn't Gmail's shape", () => {
    expect(emailIdIn(`The letter says: From email (Gmail message ${OTHER})`)).toBeNull();
    expect(emailIdIn("From email (Gmail message ../../labels)")).toBeNull();
    expect(emailIdIn("Said by Sam to Siri, Monday 2026-11-23.")).toBeNull();
  });
});

describe("the Original email link (#198)", () => {
  it("is in the tray and on the item page of an item made from an email", async () => {
    const s = await setup();
    const home = await (await s.get("/board")).text();
    const href = `/board/original?kind=task&amp;id=${s.fromEmail.id}&amp;back=`;
    // Without JavaScript: the title's page has the link.
    const item = /<a class="title tap" href="([^"]+)">Sign the trip slip<\/a>/.exec(home)![1]!.replace(/&amp;/g, "&");
    expect(await (await s.get(item)).text()).toContain(`href="${href}"`);
    // The island's tray gets it from the row.
    const data = await (await s.get("/board/data")).json();
    const item2 = data.today.tasks.find((t: BoardItem) => t.id === s.fromEmail.id);
    expect(rowView(item2, ROW_OPTS).original).toEqual({ href: `/board/original?kind=task&id=${s.fromEmail.id}&back=`, label: "Original email" });
    expect(rowView(item2, ROW_OPTS).trayHref).toContain("/board/item?");
    expect(rowView(item2, { ...ROW_OPTS, shopping: true }).original).toBeUndefined();
  });

  it("isn't offered on a person's item, even one naming an email, or on an item from somewhere else", async () => {
    const s = await setup();
    const mine = s.tasks.addByPerson(task({ title: "My own task", project: "Home", dueDate: "2026-11-23", notes: FROM_EMAIL }));
    await s.tasks.add(task({ title: "From Siri", project: "Home", dueDate: "2026-11-23", notes: "Said by Sam to Siri, Monday 2026-11-23." }), { proposed: false });
    const data = await (await s.get("/board/data")).json();
    const offered = (data.today.tasks as BoardItem[]).filter((t) => rowView(t, ROW_OPTS).original).map((t) => t.title);
    expect(offered).toEqual(["Sign the trip slip"]);
    expect((await s.get(`/board/original?kind=task&id=${mine.id}`)).headers.get("location")).toBe("/board?msg=not-found");
  });

  it("works for an event made from an email", async () => {
    const s = await setup();
    const trip = await s.calendar.add(event({ title: "School trip", date: "2026-11-27", details: `Packed lunch.\n\n${FROM_EMAIL}` }), { proposed: false });
    const page = await (await s.get(`/board/original?kind=event&id=${trip.id}&back=%2Fcalendar`)).text();
    expect(page).toContain("Please return the slip.");
    expect(page).toContain('href="/board/calendar"');
  });
});

describe("the Original email page (#198)", () => {
  it("shows the subject, sender, date and body as escaped text: no HTML, no remote images", async () => {
    const s = await setup();
    const res = await s.get(`/board/original?kind=task&id=${s.fromEmail.id}&back=%2Ftasks`);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Trip letter &lt;b&gt;Friday&lt;/b&gt;");
    expect(page).toContain("office@school.example.sch.uk");
    expect(page).toContain("Fri 20 Nov 2026, 14:05");
    expect(page).toContain("&lt;img src=&quot;https://tracker.example/pixel.gif&quot;&gt;");
    expect(page).not.toContain("<img");
    expect(page).not.toContain('<script>alert("x")');
    expect(page).toContain('href="/board/tasks"');
    expect(s.gmail.asked).toEqual([MSG]);
  });

  it("lists every attachment by name and size, with Open only for images and PDFs", async () => {
    const s = await setup();
    const page = await (await s.get(`/board/original?kind=task&id=${s.fromEmail.id}&back=`)).text();
    const q = `kind=task&amp;id=${s.fromEmail.id}&amp;back=`;
    expect(page).toContain("map.png");
    expect(page).toContain("2 KB");
    expect(page).toContain(`href="/board/original/attachment?${q}&amp;n=0"`);
    expect(page).toContain("Consent form.pdf");
    expect(page).toContain("1.2 MB");
    expect(page).toContain(`href="/board/original/attachment?${q}&amp;n=1"`);
    expect(page).toContain("&lt;b&gt;page&lt;/b&gt;.html");
    expect(page).not.toContain("n=2");
    expect(page).toContain("Can&#39;t be shown on the board");
  });

  it("never reads a message other than the one on the item, whatever the address asks for", async () => {
    const s = await setup();
    await s.get(`/board/original?kind=task&id=${s.fromEmail.id}&email=${OTHER}&id=${OTHER}`);
    await s.get(`/board/original/file?kind=task&id=${s.fromEmail.id}&n=0&messageId=${OTHER}`);
    expect(s.gmail.asked.every((id) => id === MSG)).toBe(true);
    expect(s.gmail.attachments.every((a) => a.messageId === MSG)).toBe(true);
  });

  it("says when the email is no longer in Gmail, or Gmail can't be reached, instead of an error", async () => {
    const s = await setup();
    s.gmail.messages = [];
    const gone = await s.get(`/board/original?kind=task&id=${s.fromEmail.id}&back=`);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain("This email is no longer in Gmail.");
    s.gmail.down = true;
    const down = await s.get(`/board/original?kind=task&id=${s.fromEmail.id}&back=`);
    expect(down.status).toBe(503);
    expect(await down.text()).toContain("Gmail couldn&#39;t be reached");
  });

  it("says email isn't set up when the board has no Gmail", async () => {
    const s = await setup({ gmail: false });
    expect(await (await s.get(`/board/original?kind=task&id=${s.fromEmail.id}&back=`)).text()).toContain("Gmail isn&#39;t set up");
  });

  it("needs a paired screen", async () => {
    const s = await setup();
    const res = await s.app.request(`/board/original?kind=task&id=${s.fromEmail.id}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/board/login");
    const file = await s.app.request(`/board/original/file?kind=task&id=${s.fromEmail.id}&n=0`);
    expect(file.headers.get("content-type") ?? "").not.toContain("image");
    expect(s.gmail.asked).toEqual([]);
  });

  it("logs neither the subject, the sender nor a file's name", async () => {
    const s = await setup();
    await s.get(`/board/original?kind=task&id=${s.fromEmail.id}&back=`);
    await s.get(`/board/original/file?kind=task&id=${s.fromEmail.id}&n=3`);
    const logged = JSON.stringify(s.log.lines);
    for (const secret of ["Trip letter", "office@school", "map.png", "photo.jpg", MSG]) expect(logged).not.toContain(secret);
  });
});

describe("opening an attachment (#198)", () => {
  it("shows an image on a page with a way back to the email", async () => {
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=`;
    const page = await (await s.get(`/board/original/attachment?${q}&n=0`)).text();
    expect(page).toContain(`<img src="/board/original/file?${q.replace(/&/g, "&amp;")}&amp;n=0" alt="map.png"`);
    expect(page).toContain(`href="/board/original?${q.replace(/&/g, "&amp;")}"`);
  });

  it("serves an image or PDF straight from Gmail, as the kind of file it is", async () => {
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=`;
    const png = await s.get(`/board/original/file?${q}&n=0`);
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("x-content-type-options")).toBe("nosniff");
    expect(png.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await png.arrayBuffer())).toEqual(PNG);
    const pdf = await s.get(`/board/original/file?${q}&n=1`);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toBe('inline; filename="attachment.pdf"');
    expect(s.gmail.attachments).toEqual([
      { messageId: MSG, attachmentId: "att-png" },
      { messageId: MSG, attachmentId: "att-pdf" },
    ]);
  });

  it("never serves an HTML file, or one whose bytes aren't the image it claims to be", async () => {
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=`;
    const html = await s.get(`/board/original/file?${q}&n=2`);
    expect(html.status).toBe(404);
    expect(s.gmail.attachments).toEqual([]);
    const fake = await s.get(`/board/original/file?${q}&n=3`);
    expect(fake.status).toBe(415);
    expect(await fake.text()).not.toContain("<script>");
  });

  it("refuses a position that isn't one of the message's attachments", async () => {
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=`;
    for (const n of ["4", "-1", "att-png", "", "1e0"]) expect((await s.get(`/board/original/file?${q}&n=${n}`)).status).toBe(404);
    expect((await s.get(`/board/original/attachment?${q}&n=9`)).headers.get("location")).toBe(`/board/original?${q}`);
    expect(s.gmail.attachments).toEqual([]);
  });
});

describe("finding the way back, in the board's colours (#198)", () => {
  it("goes straight back to the board tab from an image or a PDF page, as well as to the email", async () => {
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=%2Ftasks`;
    for (const path of [`/board/original/attachment?${q}&n=0`, `/board/original/attachment?${q}&n=1&p=2`]) {
      const html = await (await s.get(path)).text();
      // At the top, and again under the picture.
      expect(html.match(/<a class="big btnlink" href="\/board\/tasks">Back to the board<\/a>/g)).toHaveLength(2);
      expect(html).toContain(`href="/board/original?${q.replace(/&/g, "&amp;")}">Back to the email`);
    }
  });

  it("never flashes blue when a button is tapped: the board's pressed and focus colours instead (#141)", async () => {
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=`;
    for (const path of [`/board/original?${q}`, `/board/original/attachment?${q}&n=0`, `/board/original/attachment?${q}&n=1`]) {
      const html = await (await s.get(path)).text();
      expect(html.match(/-webkit-tap-highlight-color/g), path).toEqual(["-webkit-tap-highlight-color"]);
      expect(html).toContain("* { -webkit-tap-highlight-color: transparent; }");
      expect(html).toContain(".night .btnlink:active { background: #24322B; }");
      expect(html).toContain(".night .btnlink:focus-visible { outline-color: #7CC4A0; }");
    }
  });

  it("answers a tap at once on the email and its attachments, as the board does", async () => {
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=`;
    for (const path of [`/board/original?${q}`, `/board/original/attachment?${q}&n=0`, `/board/original/attachment?${q}&n=1`]) {
      const html = await (await s.get(path)).text();
      expect(html, path).toMatch(/<script nonce="[^"]+">\n\(function \(\) \{\n  var root = document.documentElement;/);
    }
  });

  it("uses the board's night colours on the email and its attachments, as the board does", async () => {
    expect(DEFAULT_SETTINGS.scheme).toBe("night");
    const s = await setup();
    const q = `kind=task&id=${s.fromEmail.id}&back=`;
    for (const path of [`/board/original?${q}`, `/board/original/attachment?${q}&n=0`, `/board/original/attachment?${q}&n=1`]) {
      const html = await (await s.get(path)).text();
      expect(html).toContain('<body class="night">');
      expect(html).toContain("body.night { background: #121A16; color: #EAE6DA; }");
    }
  });
});

describe("a PDF, page by page (#198)", () => {
  const pdfPage = (s: { fromEmail: { id: string } }, p?: string) =>
    `/board/original/attachment?kind=task&id=${s.fromEmail.id}&back=&n=1${p === undefined ? "" : `&p=${p}`}`;
  const pdfImage = (s: { fromEmail: { id: string } }, p: string) => `/board/original/page?kind=task&id=${s.fromEmail.id}&back=&n=1&p=${p}`;
  const amp = (x: string) => x.replace(/&/g, "&amp;");

  it("sends the page around the PDF at once, with a spinner, before any of the PDF is fetched", async () => {
    const s = await setup();
    const res = await s.get(pdfPage(s));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div class="sheet"><p class="loading" role="status">Drawing the page…</p>');
    expect(html).toContain(`<img src="${amp(pdfImage(s, "1"))}" alt="Consent form.pdf, page 1" class="unsized"/>`);
    // How many pages isn't known until the PDF is read: Next is offered all the same.
    expect(html).toContain('<span class="where">Page 1</span>');
    expect(html).toContain(`href="${amp(pdfPage(s, "2"))}" data-turn="next" data-image="${amp(pdfImage(s, "2"))}"`);
    expect(html).toContain(`href="/board/original?kind=task&amp;id=${s.fromEmail.id}&amp;back="`);
    expect(s.gmail.attachments).toEqual([]);
  });

  it("draws the page as a picture: the Elo can't show a PDF", async () => {
    const s = await setup();
    const res = await s.get(pdfImage(s, "1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it("knows the pages, and the picture's size, once one has been drawn", async () => {
    const s = await setup();
    await s.get(pdfImage(s, "1"));
    const one = await (await s.get(pdfPage(s))).text();
    expect(one).toContain('<p class="pager" style="max-width: 1200px;"><span></span><span class="where">Page 1 of 2</span><a class="big btnlink next"');
    expect(one).toContain('alt="Consent form.pdf, page 1" width="1200" height="1553"/>');
    const two = await (await s.get(pdfPage(s, "2"))).text();
    expect(two).toContain("Page 2 of 2</span><span></span></p>");
    expect(two).toContain(`<a class="big btnlink prev" href="${amp(pdfPage(s, "1"))}"`);
    expect(two).not.toContain(">Next<");
    for (const p of ["3", "0", "x", "1.5"]) expect((await s.get(pdfPage(s, p))).headers.get("location")).toBe(pdfPage(s));
    expect((await s.get(pdfImage(s, "3"))).status).toBe(404);
  });

  it("reads the message and the file from Gmail once while pages are turned, and draws each page once", async () => {
    const s = await setup();
    for (const path of [pdfPage(s), pdfImage(s, "1"), pdfImage(s, "2"), pdfPage(s, "2"), pdfImage(s, "2"), pdfPage(s), pdfImage(s, "1")]) {
      expect((await s.get(path)).status, path).toBe(200);
    }
    expect(s.gmail.asked).toEqual([MSG]);
    expect(s.gmail.attachments).toEqual([{ messageId: MSG, attachmentId: "att-pdf" }]);
    expect(s.log.lines.filter((l) => l.message === "board.pdf_page")).toHaveLength(2);
  });

  it("forgets the email after a few minutes, and fetches it again from Gmail", async () => {
    const s = await setup();
    await s.get(pdfImage(s, "1"));
    s.clock.now = new Date(s.clock.now.getTime() + ORIGINAL_CACHE_TTL_MS + 1);
    await s.get(pdfImage(s, "1"));
    expect(s.gmail.asked).toEqual([MSG, MSG]);
    expect(s.gmail.attachments).toHaveLength(2);
  });

  it("tries Gmail again next time when it couldn't be reached", async () => {
    const s = await setup();
    s.gmail.down = true;
    expect((await s.get(pdfImage(s, "1"))).status).toBe(503);
    s.gmail.down = false;
    expect((await s.get(pdfImage(s, "1"))).status).toBe(200);
  });

  it("keeps the same check on every picture: the item's own message, never one from the address", async () => {
    const s = await setup();
    for (const path of [
      `/board/original/page?kind=task&id=nope&back=&n=1&p=1`,
      `/board/original/page?kind=task&id=${s.fromEmail.id}&back=&n=0&p=1`,
      `/board/original/page?kind=task&id=${s.fromEmail.id}&back=&n=2&p=1`,
      `/board/original/page?kind=task&id=${s.fromEmail.id}&back=&n=1&p=x`,
    ]) {
      expect((await s.get(path)).status, path).toBe(404);
    }
    expect(s.gmail.attachments).toEqual([]);
  });

  it("says so, rather than failing, when the PDF can't be read", async () => {
    const s = await setup();
    s.gmail.bytes.set("att-pdf", new TextEncoder().encode("%PDF-1.7\nnot really a pdf"));
    expect((await s.get(pdfImage(s, "1"))).status).toBe(415);
    const res = await s.get(pdfPage(s));
    expect(res.status).toBe(415);
    expect(await res.text()).toContain("This PDF couldn&#39;t be shown on the board.");
  });

  it("refuses a file that says it's a PDF but isn't", async () => {
    const s = await setup();
    s.gmail.bytes.set("att-pdf", HTML);
    const img = await s.get(pdfImage(s, "1"));
    expect(img.status).toBe(415);
    expect(await img.text()).not.toContain("<script>");
    const res = await s.get(pdfPage(s));
    expect(res.status).toBe(415);
    expect(await res.text()).toContain("This file can&#39;t be shown on the board.");
  });

  it("logs no file name or text from the PDF", async () => {
    const s = await setup();
    await s.get(pdfPage(s));
    await s.get(pdfImage(s, "1"));
    const logged = JSON.stringify(s.log.lines);
    expect(logged).toContain("board.pdf_page");
    for (const secret of ["Consent form", "Trip consent", MSG]) expect(logged).not.toContain(secret);
  });

  it("offers at most PDF_MAX_PAGES pages of a long PDF", async () => {
    const long = makePdf(Array.from({ length: PDF_MAX_PAGES + 2 }, (_, i) => `Page ${i + 1}`));
    const last = await renderPdfPage(long, PDF_MAX_PAGES);
    expect(last).toMatchObject({ page: PDF_MAX_PAGES, pages: PDF_MAX_PAGES, totalPages: PDF_MAX_PAGES + 2 });
    expect(await renderPdfPage(long, PDF_MAX_PAGES + 1)).toEqual({ outcome: "no-page", pages: PDF_MAX_PAGES });
  });

  it("has the script for the picture and for turning pages, and the spinner on an image too", async () => {
    const s = await setup();
    const one = await (await s.get(pdfPage(s))).text();
    expect(one).toMatch(/<script nonce="[^"]+">\n\(function \(\) \{\n  function turn/);
    const image = await (await s.get(`/board/original/attachment?kind=task&id=${s.fromEmail.id}&back=&n=0`)).text();
    expect(image).toContain('<p class="loading" role="status">Loading…</p>');
    // An image has no pages to turn.
    expect(image).not.toMatch(/<a [^>]*data-turn=/);
  });
});

describe("the picture and the pager, in the browser (#198)", () => {
  function page(body: string, shell?: string) {
    const dom = new JSDOM(`<body><div class="attachment">${body}</div></body>`, { runScripts: "outside-only", url: "https://board.example/board/original/attachment?n=1" });
    const { window } = dom;
    const asked: string[] = [];
    Object.defineProperty(window, "Image", {
      value: class {
        set src(v: string) {
          asked.push(v);
        }
      },
    });
    (window as unknown as { fetch: unknown }).fetch = async (url: string) => {
      asked.push(url);
      return { ok: true, text: async () => shell ?? "" };
    };
    window.eval(ATTACHMENT_SCRIPT);
    const img = window.document.querySelector("img")!;
    const settle = () => new Promise((r) => setTimeout(r, 0));
    return { window, img, asked, settle, sheet: window.document.querySelector(".sheet")! };
  }
  const SHEET = '<div class="sheet"><p class="loading">Drawing the page…</p><img src="/p1"></div>';
  const pager = (where: string, unknown: boolean) =>
    `<p class="pager"${unknown ? " data-unknown" : ""}><span></span><span class="where">${where}</span><a href="/a2" data-turn="next" data-image="/p2">Next</a></p>`;

  it("takes the spinner away when the picture has come, then fills in the pages and asks for the next picture ahead", async () => {
    const p = page(pager("Page 1", true) + SHEET + pager("Page 1", true), `<div class="attachment">${pager("Page 1 of 2", false)}<p class="meta more">x</p>${pager("Page 1 of 2", false)}</div>`);
    p.img.dispatchEvent(new p.window.Event("load"));
    expect(p.sheet.className).toBe("sheet ready");
    await p.settle();
    await p.settle();
    const where = [...p.window.document.querySelectorAll(".where")].map((w) => w.textContent);
    expect(where).toEqual(["Page 1 of 2", "Page 1 of 2"]);
    expect(p.window.document.querySelectorAll("[data-unknown]")).toHaveLength(0);
    const pagers = p.window.document.querySelectorAll(".pager");
    expect(pagers[1]!.nextElementSibling!.className).toBe("meta more");
    expect(p.asked).toEqual(["https://board.example/board/original/attachment?n=1", "/p2"]);
  });

  it("asks for the next picture straight away when the pages are already known", async () => {
    const p = page(pager("Page 1 of 2", false) + SHEET);
    p.img.dispatchEvent(new p.window.Event("load"));
    expect(p.asked).toEqual(["/p2"]);
  });

  it("says the page couldn't be shown, instead of spinning for ever", () => {
    const p = page(SHEET);
    p.img.dispatchEvent(new p.window.Event("error"));
    expect(p.sheet.className).toBe("sheet failed");
    expect(p.sheet.querySelector(".loading")!.textContent).toBe("This page couldn't be shown on the board.");
    expect(p.asked).toEqual([]);
  });
});

describe("turning a PDF's pages with a swipe or the arrow keys (#198)", () => {
  function page(links: ("prev" | "next")[]) {
    const dom = new JSDOM(
      `<body>${links.map((l) => `<a href="/${l}" data-turn="${l}">${l}</a>`).join("")}</body>`,
      { runScripts: "outside-only", url: "https://board.example/" },
    );
    const { window } = dom;
    const followed: string[] = [];
    window.document.querySelectorAll("a").forEach((a) =>
      a.addEventListener("click", (e) => {
        e.preventDefault();
        followed.push(a.getAttribute("data-turn")!);
      }),
    );
    window.eval(ATTACHMENT_SCRIPT);
    const touch = (type: string, points: { x: number; y: number }[]) => {
      const e = new window.Event(type);
      const list = points.map((p) => ({ clientX: p.x, clientY: p.y }));
      Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : list });
      Object.defineProperty(e, "changedTouches", { value: list });
      window.document.dispatchEvent(e);
    };
    const swipe = (from: { x: number; y: number }, to: { x: number; y: number }) => {
      touch("touchstart", [from]);
      touch("touchmove", [to]);
      touch("touchend", [to]);
    };
    const key = (k: string, extra: Record<string, boolean> = {}) => window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, ...extra }));
    return { followed, swipe, touch, key };
  }

  it("follows Next on a swipe to the left and Previous on a swipe to the right", () => {
    const p = page(["prev", "next"]);
    p.swipe({ x: 600, y: 400 }, { x: 300, y: 420 });
    p.swipe({ x: 300, y: 400 }, { x: 600, y: 380 });
    expect(p.followed).toEqual(["next", "prev"]);
  });

  it("leaves scrolling, short drags and two-finger pinches alone", () => {
    const p = page(["prev", "next"]);
    p.swipe({ x: 600, y: 800 }, { x: 560, y: 200 });
    p.swipe({ x: 600, y: 400 }, { x: 560, y: 400 });
    p.swipe({ x: 600, y: 400 }, { x: 400, y: 250 });
    p.touch("touchstart", [{ x: 600, y: 400 }]);
    p.touch("touchmove", [{ x: 500, y: 400 }, { x: 700, y: 400 }]);
    p.touch("touchend", [{ x: 300, y: 400 }]);
    expect(p.followed).toEqual([]);
  });

  it("does nothing past the first or last page", () => {
    const p = page(["next"]);
    p.swipe({ x: 300, y: 400 }, { x: 600, y: 400 });
    p.key("ArrowLeft");
    expect(p.followed).toEqual([]);
  });

  it("turns with the arrow keys on a computer, but not with a modifier held", () => {
    const p = page(["prev", "next"]);
    p.key("ArrowRight");
    p.key("ArrowLeft");
    p.key("ArrowRight", { altKey: true });
    p.key("ArrowLeft", { metaKey: true });
    expect(p.followed).toEqual(["next", "prev"]);
  });
});

describe("attachment helpers (#198)", () => {
  it("knows images and PDFs by what the email says and by their first bytes", () => {
    expect(viewableKind("IMAGE/JPEG")).toBe("image");
    expect(viewableKind("application/pdf; name=x.pdf")).toBe("pdf");
    expect(viewableKind("image/svg+xml")).toBeNull();
    expect(viewableKind("text/html")).toBeNull();
    expect(sniffViewable(PNG)).toBe("image/png");
    expect(sniffViewable(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffViewable(new TextEncoder().encode("GIF89a..."))).toBe("image/gif");
    expect(sniffViewable(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffViewable(PDF)).toBe("application/pdf");
    expect(sniffViewable(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'>"))).toBeNull();
    expect(sniffViewable(new Uint8Array(0))).toBeNull();
  });

  it("describes sizes and dates for people", () => {
    expect(fileSize(512)).toBe("512 bytes");
    expect(fileSize(2048)).toBe("2 KB");
    expect(fileSize(3 * 1024 * 1024)).toBe("3 MB");
    expect(sentLine(new Date("2026-07-01T07:30:00Z"), "Europe/London")).toBe("Wed 1 Jul 2026, 08:30");
  });
});

/** A small real PDF, one line of Helvetica on each US Letter page. */
function makePdf(pages: string[]): Uint8Array {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`];
  const font = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const content = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe("the original shared file (#199)", () => {
  const PNG_KEY = sharedFileKey(PNG);
  const PDF_KEY = sharedFileKey(PDF);
  const footer = (kind: "PDF" | "image", key: string) => `From a shared ${kind} sent by Sam, Monday 2026-11-23. Original: ${key}`;
  const amp = (x: string) => x.replace(/&/g, "&amp;");

  async function shared() {
    const s = await setup();
    await s.files.keep(PNG_KEY, { bytes: PNG, mediaType: "image/png" }, "2026-11-23");
    await s.files.keep(PDF_KEY, { bytes: PDF, mediaType: "application/pdf" }, "2026-11-23");
    const photo = await s.tasks.add(task({ title: "Book the dentist", project: "Home", dueDate: "2026-11-23", notes: footer("image", PNG_KEY) }), { proposed: false });
    const letter = await s.calendar.add(event({ title: "Nativity", date: "2026-11-23", details: `Parents welcome.\n\n${footer("PDF", PDF_KEY)}` }), { proposed: false });
    return { ...s, photo, letter };
  }

  it("is offered in the tray and on the item page, labelled by kind, and not on a person's item", async () => {
    const s = await shared();
    const mine = s.tasks.addByPerson(task({ title: "My own task", project: "Home", dueDate: "2026-11-23", notes: footer("image", PNG_KEY) }));
    const data = await (await s.get("/board/data")).json();
    const rows = [...data.today.tasks, ...data.today.events] as BoardItem[];
    const photo = rows.find((r) => r.id === s.photo.id)!;
    expect(rowView(photo, ROW_OPTS).originalFile).toEqual({ href: `/board/original/shared?kind=task&id=${s.photo.id}&back=`, label: "Original picture" });
    expect(rowView(rows.find((r) => r.id === s.letter.id)!, ROW_OPTS).originalFile?.label).toBe("Original PDF");
    expect(rowView(rows.find((r) => r.id === mine.id)!, ROW_OPTS).originalFile).toBeUndefined();
    expect(rowView(photo, { ...ROW_OPTS, shopping: true }).originalFile).toBeUndefined();
    const item = await (await s.get(`/board/item?kind=task&id=${s.photo.id}&back=`)).text();
    expect(item).toContain(`href="${amp(`/board/original/shared?kind=task&id=${s.photo.id}&back=`)}"`);
    expect(item).toContain("Original picture");
    expect((await s.get(`/board/original/shared?kind=task&id=${mine.id}&back=`)).headers.get("location")).toBe("/board?msg=not-found");
  });

  it("shows a picture on a page with a way back to the board, and serves it as the kind of file it is", async () => {
    const s = await shared();
    const q = `kind=task&id=${s.photo.id}&back=%2Ftasks`;
    const page = await (await s.get(`/board/original/shared?${q}`)).text();
    expect(page).toContain(`<img src="${amp(`/board/original/shared/file?${q}`)}" alt="Original picture: Book the dentist"`);
    expect(page).toContain('href="/board/tasks">Back to the board');
    expect(page).not.toContain("Back to the email");
    const file = await s.get(`/board/original/shared/file?${q}`);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("content-disposition")).toBe('inline; filename="attachment.png"');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
  });

  it("draws a shared PDF page by page, as an email's", async () => {
    const s = await shared();
    const q = `kind=event&id=${s.letter.id}&back=`;
    const page = await (await s.get(`/board/original/shared?${q}`)).text();
    expect(page).toContain(`<img src="${amp(`/board/original/shared/page?${q}&p=1`)}" alt="Original PDF: Nativity, page 1"`);
    const picture = await s.get(`/board/original/shared/page?${q}&p=2`);
    expect(picture.status).toBe(200);
    expect(picture.headers.get("content-type")).toBe("image/png");
    expect((await s.get(`/board/original/shared/page?${q}&p=9`)).status).toBe(404);
  });

  it("only ever reads the key on the item: never one from the address", async () => {
    const s = await shared();
    const asked: string[] = [];
    const get = s.files.get.bind(s.files);
    s.files.get = async (key) => (asked.push(key), get(key));
    const other = "c".repeat(64);
    await s.get(`/board/original/shared/file?kind=task&id=${s.photo.id}&back=&key=${other}`);
    await s.get(`/board/original/shared/file?kind=task&id=nope&back=&key=${other}`);
    expect(asked).toEqual([PNG_KEY]);
  });

  it("never serves a kept file whose bytes aren't what the item says it is", async () => {
    const s = await setup();
    const key = sharedFileKey(HTML);
    await s.files.keep(key, { bytes: HTML, mediaType: "image/png" }, "2026-11-23");
    const t = await s.tasks.add(task({ title: "Odd", project: "Home", dueDate: "2026-11-23", notes: footer("image", key) }), { proposed: false });
    const res = await s.get(`/board/original/shared/file?kind=task&id=${t.id}&back=`);
    expect(res.status).toBe(415);
    expect(await res.text()).not.toContain("<script>");
  });

  it("says when the file is no longer kept, or storage can't be reached, instead of a broken picture", async () => {
    const s = await shared();
    s.files.files.delete(PNG_KEY);
    const gone = await s.get(`/board/original/shared?kind=task&id=${s.photo.id}&back=`);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain("This file is no longer kept.");
    s.files.getFails = new Error("GCS get returned 503");
    const down = await s.get(`/board/original/shared?kind=event&id=${s.letter.id}&back=`);
    expect(down.status).toBe(503);
    expect(await down.text()).toContain("be fetched. Please try again");
  });

  it("isn't offered, and isn't served, when the board has no store", async () => {
    const s = await setup({ files: false });
    const t = await s.tasks.add(task({ title: "Book the dentist", project: "Home", dueDate: "2026-11-23", notes: footer("image", PNG_KEY) }), { proposed: false });
    expect(await (await s.get(`/board/item?kind=task&id=${t.id}&back=`)).text()).not.toContain("Original picture");
    expect((await s.get(`/board/original/shared/file?kind=task&id=${t.id}&back=`)).status).toBe(404);
  });

  it("reads the key the share service writes", () => {
    expect(sharedFileIn(footer("PDF", PDF_KEY))).toEqual({ key: PDF_KEY, kind: "pdf" });
  });
});
