import { describe, expect, it } from "vitest";
import { localNow, spokenDate } from "../src/time.js";

describe("time in London", () => {
  it("uses London's date, not UTC's, after the clocks go forward", () => {
    expect(localNow(new Date("2026-03-31T23:30:00Z"), "Europe/London")).toEqual({
      date: "2026-04-01",
      time: "00:30",
      dayName: "Wednesday",
    });
  });

  it("matches UTC in winter", () => {
    expect(localNow(new Date("2026-12-31T23:30:00Z"), "Europe/London").date).toBe("2026-12-31");
  });
});

describe("spoken dates", () => {
  const monday = "2026-11-23";
  it.each([
    ["2026-11-23", "today"],
    ["2026-11-24", "tomorrow"],
    ["2026-11-26", "Thursday"],
    ["2026-11-29", "Sunday"],
    ["2026-11-30", "Monday the 30th"],
    ["2026-12-04", "Friday the 4th of December"],
    ["2026-12-01", "Tuesday the 1st of December"],
    ["2026-12-22", "Tuesday the 22nd of December"],
    ["2026-12-13", "Sunday the 13th of December"],
    ["2026-11-20", "Friday the 20th"],
  ])("%s is %s", (date, spoken) => {
    expect(spokenDate(date, monday)).toBe(spoken);
  });
});
