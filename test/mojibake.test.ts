import { describe, expect, it } from "vitest";
import { looksGarbled, repairMojibake } from "../src/text/mojibake.js";

describe("repairMojibake", () => {
  it.each([
    // UTF-8 read as Latin-1: â then two C1 controls (what the iCloud import left).
    ["Santaâ\u0080\u0099s", "Santa’s"],
    // UTF-8 read as Windows-1252.
    ["Santaâ€™s", "Santa’s"],
    // Both forms in one string: ” is E2 80 9D, and 0x9D has no Windows-1252 character.
    ["â€œhelloâ€\u009d", "“hello”"],
    ["9â€“10am", "9–10am"],
    ["9â\u0080\u009310am", "9–10am"],
    ["Bring a coat â€” it's cold", "Bring a coat — it's cold"],
    ["CafÃ©", "Café"],
    ["Â£5", "£5"],
    ["Â£5 entry", "£5 entry"],
    ["Hall â€¦ then home", "Hall … then home"],
    ["ðŸŽ… Santa", "🎅 Santa"],
    ["1430 Santaâ\u0080\u0099s grotto at Brothers in Arms ", "1430 Santa’s grotto at Brothers in Arms "],
  ])("repairs %j", (garbled, fixed) => {
    expect(repairMojibake(garbled)).toBe(fixed);
    expect(looksGarbled(garbled)).toBe(true);
  });

  it.each(["pâté", "Café", "£5", "naïve", "Crème brûlée", "Plain ASCII, nothing odd.", "", "SÃO PAULO", "â", "Ã", "â€", "Santa’s “grotto” – 2pm"])(
    "leaves %j unchanged",
    (text) => {
      expect(repairMojibake(text)).toBe(text);
      expect(looksGarbled(text)).toBe(false);
    },
  );

  it("fixes the garbled part of a mixed string and keeps the correct part", () => {
    expect(repairMojibake("Café and Santaâ\u0080\u0099s")).toBe("Café and Santa’s");
    expect(repairMojibake("Jo’s PE – Santaâ€™s")).toBe("Jo’s PE – Santa’s");
  });

  it("leaves a run alone if its bytes aren't valid UTF-8", () => {
    // E2 followed by 41 ("A") isn't a continuation byte; Ã followed by a C0 control isn't either.
    expect(repairMojibake("âAB")).toBe("âAB");
    expect(repairMojibake("Ã\u0001")).toBe("Ã\u0001");
    // Decodes to a control character (U+0085): not a believable repair.
    expect(repairMojibake("Â\u0085")).toBe("Â\u0085");
  });
});
