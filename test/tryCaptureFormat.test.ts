import { describe, expect, it } from "vitest";
import { formatCapture } from "../src/scripts/try-capture-format.js";
import type { Extraction } from "../src/domain/types.js";

const base = { about: null, assignee: null, notes: "", rule: null, forEvent: null };

describe("formatCapture", () => {
  it("shows a plain task as straight on", () => {
    const x = { events: [], tasks: [{ ...base, title: "Dry cleaning", project: "Home", dueDate: null, inferred: false, assumed: null }] } as unknown as Extraction;
    const out = formatCapture("dry cleaning", x);
    expect(out).toContain("project: Home | due: (none) | inferred: false | assumed: (none) | straight on");
  });

  it("shows a guess as PROPOSED", () => {
    const x = { tasks: [], events: [{ title: "Party", date: "2026-11-26", startTime: "18:00", endTime: null, location: null, about: null, details: "", inferred: false, assumed: "6 read as 6pm" }] } as unknown as Extraction;
    const out = formatCapture("the party is at 6", x);
    expect(out).toContain("event | Party");
    expect(out).toContain("assumed: 6 read as 6pm | PROPOSED");
  });
});

describe("formatCapture on the board (#80)", () => {
  it("shows each change heard, with its refs and only the fields that change, and a delete asked for", () => {
    const x = {
      events: [],
      tasks: [],
      changes: [{ refs: ["E1", "E2"], title: null, date: null, startTime: "15:00", endTime: null, location: null, details: null, reason: "Later start." }],
      deleteAsked: true,
    } as unknown as Extraction;
    const out = formatCapture("swimming is at 3 now", x);
    expect(out).toContain("change | refs: E1, E2 | startTime: 15:00 | reason: Later start.");
    expect(out).toContain("delete asked (the board refuses it)");
    expect(out).not.toContain("(no items)");
  });
});
