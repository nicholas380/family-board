import { describe, expect, it } from "vitest";
import { heardTooLittle, plainShoppingItem, tooLittleReply } from "../src/capture/fromWords.js";

describe("heardTooLittle", () => {
  it.each(["add", "Add.", "please add", "Remind us to", "we need", "um", "", "don't forget"])("%j is too little", (text) => {
    expect(heardTooLittle(text)).toBe(true);
  });

  it.each(["milk", "add milk", "book", "get", "book the vet", "PE on Friday", "Jo's party"])("%j is enough", (text) => {
    expect(heardTooLittle(text)).toBe(false);
  });

  it("only repeats letters, numbers and spaces back", () => {
    expect(tooLittleReply('add <"x">')).toBe("I only heard 'add x'. Please say it all again.");
    expect(tooLittleReply("...")).toBe("I didn't catch that. Please say it all again.");
  });
});

describe("plainShoppingItem", () => {
  it.each([
    ["steaks to the shopping list", "Steaks"],
    ["Add milk to shopping.", "Milk"],
    ["please put some eggs on the shopping list", "Eggs"],
    ["buy bin bags for shopping", null],
    ["kitchen roll onto our shopping list", "Kitchen roll"],
    ["could you add oat milk and bananas to the shopping", "Oat milk and bananas"],
  ])("%j gives %j", (text, title) => {
    expect(plainShoppingItem(text)?.title ?? null).toBe(title);
  });

  it.each([
    "book the vet",
    "add to the shopping list",
    "remind us to buy a present for Jo's party on Saturday to the shopping list",
    "steaks",
  ])("%j isn't a plain shopping request", (text) => {
    expect(plainShoppingItem(text)).toBeNull();
  });

  it("makes an item for Shopping with no date, as asked (not inferred)", () => {
    expect(plainShoppingItem("steaks to the shopping list")).toMatchObject({
      project: "Shopping",
      dueDate: null,
      inferred: false,
      assumed: null,
    });
  });
});
