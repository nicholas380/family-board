import { describe, expect, it } from "vitest";
import { needsConfirming, withAssumption } from "../src/capture/confidence.js";

describe("what needs a person to confirm it", () => {
  it.each([
    ["stated, trusted", { inferred: false }, true, false],
    ["stated, with a guess", { inferred: false, assumed: "6 read as 6pm" }, true, true],
    ["added, following a written rule", { inferred: true, rule: "money the evening before" }, true, false],
    ["added, following a rule but with a guess", { inferred: true, rule: "money the evening before", assumed: "no date given" }, true, true],
    ["added on Claude's own judgement", { inferred: true }, true, true],
    ["stated, untrusted sender", { inferred: false }, false, true],
    ["ruled, untrusted sender", { inferred: true, rule: "kit the night before" }, false, true],
  ])("%s", (_name, item, trustedSource, expected) => {
    expect(needsConfirming(item, { trustedSource })).toBe(expected);
  });

  it("puts what was assumed first in the notes", () => {
    expect(withAssumption("From email.", "6 read as 6pm")).toBe("Assumed: 6 read as 6pm\nFrom email.");
    expect(withAssumption("", "no end time")).toBe("Assumed: no end time");
    expect(withAssumption("From email.", null)).toBe("From email.");
  });
});
