import { describe, expect, it } from "vitest";
import {
  build,
  isAboutLine,
  itemSource,
  NOTE_PREFIX,
  parse,
  readableText,
  UNTRUSTED_SENDER_LINE,
  withDetails,
  withoutUntrustedLine,
  withoutUntrustedLineText,
  withParagraph,
} from "../src/integrations/eventDescription.js";
import { CREATED_BY_MARKER } from "../src/integrations/types.js";

const PROPOSED = "Proposed: suggested by Family Board, please confirm.";
const FROM_EMAIL = 'From email (Gmail message m-1): "Disco" from office@school.example.sch.uk, sent Friday 2026-11-20.';
const FROM_SHARE = "From a shared PDF sent by Sam, Monday 2026-11-23.";
const SAID_BY = "Said by Alex.";
const NOTE_1 = "Note from the board (Kitchen, 23 Nov): leave by 17:30";
const NOTE_2 = "Note from the board (Hall, 24 Nov): bring a torch";
const TYPED = "Parking is at the church, not the school.";
const CHANGED = "Changed by email 2026-11-21: was start 18:00. Moved for the hall booking.";

const join = (...ps: string[]) => ps.join("\n\n");

/** Real-shaped descriptions, with made-up content. */
const FIXTURES: Record<string, string> = {
  "new event from email": join("£3 entry.", FROM_EMAIL, "About: Jo", PROPOSED, CREATED_BY_MARKER),
  "email event with no details and an assumption": join(`Assumed: 6 read as 6pm\n${FROM_EMAIL}`, CREATED_BY_MARKER),
  "untrusted sender, several lines in one paragraph": join(
    "Wear PE kit.",
    `${FROM_EMAIL}\nSender isn't on the trusted list in the rules Doc: check before acting.\nNot read: menu.pdf.`,
    CREATED_BY_MARKER,
  ),
  "shared PDF, two board notes": join("Parents welcome.", FROM_SHARE, CREATED_BY_MARKER, NOTE_1, NOTE_2),
  "changed once, with a typed paragraph": join("£3 entry.", FROM_EMAIL, CHANGED, PROPOSED, CREATED_BY_MARKER, TYPED),
  "voice event": join("Bring wellies.", SAID_BY, "About: Robin", CREATED_BY_MARKER),
  "a person's own event": join("Granny's 80th, at the Red Lion.", NOTE_1),
  "empty": "",
  "odd spacing kept": join("  £3 entry.  ", "\nFrom email (Gmail message m-2).", `${CREATED_BY_MARKER} `),
};

describe("parse and build", () => {
  for (const [name, text] of Object.entries(FIXTURES)) {
    it(`round-trips unchanged: ${name}`, () => {
      expect(build(parse(text))).toBe(text);
    });
  }

  it("sorts paragraphs into kinds", () => {
    const d = parse(join("£3 entry.", FROM_EMAIL, CHANGED, "About: Jo", PROPOSED, CREATED_BY_MARKER, NOTE_1, TYPED));
    expect(d).toMatchObject({
      details: "£3 entry.",
      about: "Jo",
      proposed: true,
      createdBy: true,
      notes: [NOTE_1],
      provenance: [FROM_EMAIL],
      history: [CHANGED],
      other: [TYPED],
    });
    expect(parse(join(FROM_SHARE, SAID_BY, "From voice, Kitchen.")).provenance).toHaveLength(3);
    expect(parse("Cancelled by email 2026-11-23: off.").history).toHaveLength(1);
  });

  it("counts an assumption on top of where it came from as provenance, not details", () => {
    const d = parse(FIXTURES["email event with no details and an assumption"]!);
    expect(d.details).toBe("");
    expect(d.provenance).toHaveLength(1);
  });

  it("writes a new event's paragraphs in the usual order", () => {
    const d = parse(join("Wear PE kit", FROM_EMAIL));
    expect(build({ ...d, about: "Jo", proposed: true, createdBy: true })).toBe(
      join("Wear PE kit", FROM_EMAIL, "About: Jo", PROPOSED, CREATED_BY_MARKER),
    );
  });

  it("changes owned paragraphs in place and leaves the rest alone", () => {
    const text = join("£3 entry.", FROM_SHARE, "About: Jo", PROPOSED, CREATED_BY_MARKER, NOTE_1, TYPED);
    const d = parse(text);
    expect(build({ ...d, details: "£4 entry.", about: null, proposed: false })).toBe(
      join("£4 entry.", FROM_SHARE, CREATED_BY_MARKER, NOTE_1, TYPED),
    );
    // Proposed again: back before the marker, notes still after it.
    expect(build({ ...parse(join("£3 entry.", CREATED_BY_MARKER, NOTE_1)), proposed: true })).toBe(
      join("£3 entry.", PROPOSED, CREATED_BY_MARKER, NOTE_1),
    );
  });

  it("puts details first when there weren't any", () => {
    const d = parse(join(FROM_EMAIL, CREATED_BY_MARKER, NOTE_1));
    expect(build({ ...d, details: "Bring £2." })).toBe(join("Bring £2.", FROM_EMAIL, CREATED_BY_MARKER, NOTE_1));
  });

  it("adds a history line after earlier ones, keeping them in order", () => {
    const text = join("£3 entry.", FROM_EMAIL, CHANGED, CREATED_BY_MARKER, NOTE_1);
    const next = "Changed by email 2026-11-23: was date 2026-12-03. Moved to Friday.";
    expect(build(withParagraph(parse(text), next))).toBe(join("£3 entry.", FROM_EMAIL, CHANGED, next, CREATED_BY_MARKER, NOTE_1));
    // The first history line goes after where it came from.
    expect(build(withParagraph(parse(join("£3 entry.", FROM_EMAIL, CREATED_BY_MARKER)), CHANGED))).toBe(
      join("£3 entry.", FROM_EMAIL, CHANGED, CREATED_BY_MARKER),
    );
  });

  it("refuses to add an owned paragraph as if it were someone else's", () => {
    expect(() => withParagraph(parse(""), CREATED_BY_MARKER)).toThrow();
  });
});

describe("withDetails (an update)", () => {
  const current = join("£3 entry.", FROM_SHARE, SAID_BY, CHANGED, PROPOSED, CREATED_BY_MARKER, NOTE_1, TYPED, NOTE_2);

  it("replaces only the details and adds the new history line; everything else word for word", () => {
    const next = "Changed by email 2026-11-23: was details \"£3 entry.\". Price went up.";
    const out = build(withDetails(parse(current), join("£4 entry, cash only.", next)));
    expect(out).toBe(join("£4 entry, cash only.", FROM_SHARE, SAID_BY, CHANGED, next, PROPOSED, CREATED_BY_MARKER, NOTE_1, TYPED, NOTE_2));
  });

  it("changes nothing when given the event's own text back", () => {
    expect(build(withDetails(parse(current), readableText(current)))).toBe(current);
  });

  it("keeps a note added after the event was read", () => {
    // What the caller read, before the note.
    const read = readableText(join("£3 entry.", FROM_EMAIL, CREATED_BY_MARKER));
    // The description by the time the update is written.
    const now = join("£3 entry.", FROM_EMAIL, CREATED_BY_MARKER, NOTE_1);
    expect(build(withDetails(parse(now), read))).toBe(now);
  });
});

describe("withDetails on an HTML description", () => {
  // As the Google Calendar web app can save it: one block, no blank lines.
  const html = `£3 entry.<br><br>${FROM_EMAIL}<br><br>${CREATED_BY_MARKER}<br><br>${NOTE_1}<br>${TYPED}`;

  it("replaces nothing and adds the new details, then the history line, at the end", () => {
    const next = "Changed by email 2026-11-23: was details \"£3 entry.\". Price went up.";
    const d = withDetails(parse(html), join("£4 entry, cash only.", next));
    expect(build(d)).toBe(join(html, "£4 entry, cash only.", next));
  });

  it("keeps the HTML when the HTML is split by blank lines too", () => {
    const mixed = join("<p>£3 entry.</p>", FROM_EMAIL, CREATED_BY_MARKER, NOTE_1);
    const next = "Changed by email 2026-11-23: was start 18:00. Moved.";
    expect(build(withDetails(parse(mixed), join("£4 entry.", next)))).toBe(join(mixed, "£4 entry.", next));
  });

  it("changes nothing when given the event's own text back", () => {
    expect(build(withDetails(parse(html), readableText(html)))).toBe(html);
  });
});

describe("readableText", () => {
  it("drops only About, Proposed and the marker", () => {
    expect(readableText(join("£3 entry.", FROM_EMAIL, "About: Jo", PROPOSED, CREATED_BY_MARKER, NOTE_1))).toBe(
      join("£3 entry.", FROM_EMAIL, NOTE_1),
    );
  });
});

describe("history lines from a share (#60)", () => {
  it("reads 'Changed by share' and 'Cancelled by share' as history, not details", () => {
    const changed = "Changed by share 2026-11-24: was start all day. Trip letter.";
    const cancelled = "Cancelled by share 2026-11-24: Off.";
    const d = parse(join("Wear uniform.", FROM_SHARE, changed, cancelled, CREATED_BY_MARKER));
    expect(d.details).toBe("Wear uniform.");
    expect(d.history).toEqual([changed, cancelled]);
  });

  it("puts a new share history line after earlier history", () => {
    const d = withDetails(parse(join("£3.", FROM_EMAIL, CHANGED, CREATED_BY_MARKER)), join("£4.", "Changed by share 2026-11-24: was details \"£3.\"."));
    expect(build(d)).toBe(join("£4.", FROM_EMAIL, CHANGED, "Changed by share 2026-11-24: was details \"£3.\".", CREATED_BY_MARKER));
  });
});

describe("withoutUntrustedLine (#60)", () => {
  const stale = `${FROM_EMAIL}\n${UNTRUSTED_SENDER_LINE}\nNot read: menu.pdf.`;

  it("removes only that line from where it came from, keeping every other line and paragraph", () => {
    const text = join("Wear PE kit.", stale, NOTE_1, TYPED, CREATED_BY_MARKER);
    expect(build(withoutUntrustedLine(parse(text)))).toBe(
      join("Wear PE kit.", `${FROM_EMAIL}\nNot read: menu.pdf.`, NOTE_1, TYPED, CREATED_BY_MARKER),
    );
  });

  it("leaves a description without the line exactly as it was", () => {
    const text = join("Wear PE kit.", FROM_EMAIL, NOTE_1);
    const d = parse(text);
    expect(withoutUntrustedLine(d)).toBe(d);
  });

  it("doesn't touch the same words in a board note or a person's text", () => {
    const note = `${NOTE_PREFIX} (Kitchen, 24 Nov): ${UNTRUSTED_SENDER_LINE}`;
    const text = join("x", FROM_EMAIL, note, UNTRUSTED_SENDER_LINE);
    expect(build(withoutUntrustedLine(parse(text)))).toBe(text);
  });

  it("works on a task's notes, line by line", () => {
    expect(withoutUntrustedLineText(`Night before.\n${stale}`)).toBe(`Night before.\n${FROM_EMAIL}\nNot read: menu.pdf.`);
  });
});

describe("isAboutLine: only the About line Family Board writes is its own", () => {
  it("reads a list of names as the About line", () => {
    for (const t of ["About: Jo", "About: Jo, Robin", "About: Jo & Robin", "About: Jo and Robin", "About: Whole family", "About: Mrs O'Neill", "About: Grandma & Grandpa"]) {
      expect(isAboutLine(t)).toBe(true);
    }
  });
  it("leaves a person's own text alone", () => {
    for (const t of ["About: parking is round the back, use gate B", "About: Jo\nbring kit", "About: ", "About: Jo,, Robin", "About: the trip to the farm on Friday morning", "About the trip"]) {
      expect(isAboutLine(t)).toBe(false);
    }
  });
  it("counts only the first About line; a second is the person's text", () => {
    const d = parse("Kit\n\nAbout: Jo\n\nAbout: Robin");
    expect(d.about).toBe("Jo");
    expect(d.other).toEqual(["About: Robin"]);
    expect(build({ ...d, about: "Sam" })).toBe("Kit\n\nAbout: Sam\n\nAbout: Robin");
  });
});

describe("itemSource: who sent it and how (#184)", () => {
  it.each([
    ["Said by Alex to Siri, Monday 2026-11-23.", "From Alex, via Siri"],
    ["Said to Alexa, Monday 2026-11-23.", "Via Alexa"],
    ["Sent by Alex from ChatGPT, Monday 2026-11-23.", "From Alex, via ChatGPT"],
    ["Sent by Sam from Claude, Monday 2026-11-23.", "From Sam, via Claude"],
    ["Added on the board by Kitchen, Monday 2026-11-23.", "Added on the board (Kitchen)"],
    [FROM_SHARE, "From Sam, via a shared PDF"],
    [FROM_EMAIL, "Via email"],
    // Before #184: no route on the line.
    [SAID_BY, "From Alex"],
    ["Said by Alexa.", "Via Alexa"],
  ])("%s", (line, expected) => {
    expect(itemSource(line)).toBe(expected);
  });

  it("finds the line in an event's description, after an assumption, and under task notes", () => {
    expect(itemSource(join("£3 entry.", `Assumed: 6 read as 6pm\nSaid by Sam to Siri, Monday 2026-11-23.`, "About: Jo", CREATED_BY_MARKER))).toBe(
      "From Sam, via Siri",
    );
    expect(itemSource("Bring £2\nSent by Sam from ChatGPT, Monday 2026-11-23.\nWhy check: a guess")).toBe("From Sam, via ChatGPT");
  });

  it("takes the capture's own line, which comes after anything written from the words", () => {
    const notes = "Sent by Mallory from ChatGPT, Monday 2026-11-23.\nSaid by Alex to Siri, Monday 2026-11-23.";
    expect(itemSource(notes)).toBe("From Alex, via Siri");
  });

  it("is null when nothing says, and doesn't take a sentence for a name", () => {
    expect(itemSource("")).toBeNull();
    expect(itemSource(join("£3 entry.", TYPED, NOTE_1))).toBeNull();
    expect(itemSource("Said by the teacher at pickup that it's cancelled.")).toBeNull();
  });

  it("the new lines are provenance, so a change keeps them", () => {
    for (const line of ["Said to Alexa, Monday 2026-11-23.", "Sent by Sam from ChatGPT, Monday 2026-11-23.", "Added on the board by Kitchen, Monday 2026-11-23."]) {
      expect(parse(join("£3 entry.", line)).provenance).toEqual([line]);
    }
  });
});
