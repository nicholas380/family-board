import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, hotp, newSecret, otpauthUri, STEP_SECONDS, totp, verifyTotp } from "../src/board/totp.js";

/** RFC 6238 Appendix B: the test vectors, for each hash and its seed. */
const SEEDS = {
  sha1: Buffer.from("12345678901234567890"),
  sha256: Buffer.from("12345678901234567890123456789012"),
  sha512: Buffer.from("1234567890123456789012345678901234567890123456789012345678901234"),
};
const VECTORS: [number, string, keyof typeof SEEDS][] = [
  [59, "94287082", "sha1"], [59, "46119246", "sha256"], [59, "90693936", "sha512"],
  [1111111109, "07081804", "sha1"], [1111111109, "68084774", "sha256"], [1111111109, "25091201", "sha512"],
  [1111111111, "14050471", "sha1"], [1111111111, "67062674", "sha256"], [1111111111, "99943326", "sha512"],
  [1234567890, "89005924", "sha1"], [1234567890, "91819424", "sha256"], [1234567890, "93441116", "sha512"],
  [2000000000, "69279037", "sha1"], [2000000000, "90698825", "sha256"], [2000000000, "38618901", "sha512"],
  [20000000000, "65353130", "sha1"], [20000000000, "77737706", "sha256"], [20000000000, "47863826", "sha512"],
];

describe("TOTP (RFC 6238)", () => {
  it.each(VECTORS)("at T=%i the code is %s (%s)", (seconds, code, alg) => {
    expect(totp(SEEDS[alg], new Date(seconds * 1000), 8, alg)).toBe(code);
  });

  it("matches RFC 4226's HOTP vectors at 6 digits", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expect(expected.map((_, i) => hotp(SEEDS.sha1, i))).toEqual(expected);
  });

  it("accepts the previous, current and next step, and nothing further", () => {
    const now = new Date(1_763_900_000_000);
    const at = (steps: number) => totp(SEEDS.sha1, new Date(now.getTime() + steps * STEP_SECONDS * 1000));
    const step = Math.floor(now.getTime() / 1000 / STEP_SECONDS);
    expect(verifyTotp(SEEDS.sha1, at(-1), now)).toBe(step - 1);
    expect(verifyTotp(SEEDS.sha1, at(0), now)).toBe(step);
    expect(verifyTotp(SEEDS.sha1, at(1), now)).toBe(step + 1);
    expect(verifyTotp(SEEDS.sha1, at(-2), now)).toBeNull();
    expect(verifyTotp(SEEDS.sha1, at(2), now)).toBeNull();
  });

  it.each(["", "12345", "1234567", "12345a", " 123456", "１２３４５６"])("refuses a malformed code %j", (code) => {
    expect(verifyTotp(SEEDS.sha1, code, new Date())).toBeNull();
  });
});

describe("base32 and secrets", () => {
  it.each([
    ["", ""], ["f", "MY"], ["fo", "MZXQ"], ["foo", "MZXW6"], ["foob", "MZXW6YQ"], ["fooba", "MZXW6YTB"], ["foobar", "MZXW6YTBOI"],
  ])("encodes %j as %s (RFC 4648, unpadded)", (text, encoded) => {
    expect(base32Encode(Buffer.from(text))).toBe(encoded);
    expect(base32Decode(encoded)!.toString()).toBe(text);
  });

  it("decodes lower case, spaces and padding, and refuses other characters", () => {
    expect(base32Decode("mzxw 6ytb oi======")!.toString()).toBe("foobar");
    expect(base32Decode("MZXW1")).toBeNull();
    expect(base32Decode("MZXW!")).toBeNull();
  });

  it("makes 160-bit secrets", () => {
    const s = newSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(s)!.length).toBe(20);
    expect(newSecret()).not.toBe(s);
  });

  it("builds the otpauth URI for the app", () => {
    expect(otpauthUri("JBSWY3DPEHPK3PXP", "Wall board")).toBe(
      "otpauth://totp/Family%20Board:Wall%20board?secret=JBSWY3DPEHPK3PXP&issuer=Family%20Board&algorithm=SHA1&digits=6&period=30",
    );
  });
});
