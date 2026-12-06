import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ClaudeExtractor } from "../src/integrations/claude.js";
import { EmailExtractionSchema, ExtractionSchema } from "../src/domain/types.js";
import { runExtraction } from "../src/integrations/claudeShared.js";
import { sampleRequests } from "../src/integrations/sampleRequests.js";
import { ExtractionError } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { fixedRules } from "./fakes.js";

/**
 * The API's limits on strict schemas, counted across everything strict in one
 * request (tools with `strict: true`, and an `output_config.format` schema):
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs#schema-complexity-limits
 * Over any of them, the API refuses the request with a 400 before Claude
 * runs. The tests use a fake createMessage, so without this nothing would
 * notice (#61: the email tool reached 18 union-type parameters).
 */
const LIMITS = { strictTools: 20, optionalParameters: 24, unionParameters: 16 };
/** Our own target for the email and share tools, which carry the change fields, so new fields have room. */
const EMAIL_UNION_TARGET = 12;
/**
 * Not a published limit: a tripwire for the compiled-grammar size (#113).
 * The API refuses a request whose strict schemas compile to too large a
 * grammar. It isn't a simple count, but measured on the live API on 25 Nov
 * 2026 the email tool was refused at 50 properties (with the #81
 * suggestions list) and, padded with plain string fields, at 49; it's
 * accepted at 40. Keep under this, and run `npm run check-claude-schemas`
 * for any change to a tool: that's the real check.
 */
const PROPERTY_BUDGET = 44;

type Schema = {
  type?: string | string[];
  anyOf?: unknown[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
};

/** Counts parameters that use a union (anyOf or a type array), and parameters left out of `required`. */
export function countSchema(schema: Schema): { unionParameters: number; optionalParameters: number; properties: number } {
  let unionParameters = 0;
  let optionalParameters = 0;
  let properties = 0;
  const walk = (s: Schema | undefined) => {
    if (!s || typeof s !== "object") return;
    for (const [name, prop] of Object.entries(s.properties ?? {})) {
      if (Array.isArray(prop.type) || Array.isArray(prop.anyOf)) unionParameters++;
      if (!(s.required ?? []).includes(name)) optionalParameters++;
      properties++;
      walk(prop);
    }
    walk(s.items);
    for (const branch of (s.anyOf ?? []) as Schema[]) walk(branch);
  };
  walk(schema);
  return { unionParameters, optionalParameters, properties };
}

/** Totals for one request, across all its strict schemas. */
function countRequest(body: Anthropic.MessageCreateParamsNonStreaming) {
  const strict = (body.tools ?? []).filter((t): t is Anthropic.Tool => "strict" in t && t.strict === true);
  const schemas: Schema[] = strict.map((t) => t.input_schema as Schema);
  const format = (body as { output_config?: { format?: { schema?: Schema } } }).output_config?.format?.schema;
  if (format) schemas.push(format);
  const totals = { strictTools: strict.length, optionalParameters: 0, unionParameters: 0, properties: 0 };
  for (const s of schemas) {
    const c = countSchema(s);
    totals.optionalParameters += c.optionalParameters;
    totals.unionParameters += c.unionParameters;
    totals.properties += c.properties;
  }
  return totals;
}

const common = {
  createMessage: async (): Promise<never> => {
    throw new Error("unused");
  },
  timeZone: "Europe/London",
  log: memoryLogger(),
  instructions: "i",
};

/**
 * The real request each extractor sends, from made-up input. Voice and Alexa
 * share the capture extractor. The same requests go to the live API in
 * `npm run check-claude-schemas`.
 */
const REQUESTS = sampleRequests({ instructions: "i" });

describe("strict schema limits (the API refuses a request over them)", () => {
  for (const [name, build] of Object.entries(REQUESTS)) {
    it(`${name}: within every limit`, () => {
      const totals = countRequest(build());
      expect(totals.strictTools, `${name}: ${totals.strictTools} strict tools (limit ${LIMITS.strictTools})`).toBeLessThanOrEqual(LIMITS.strictTools);
      expect(
        totals.optionalParameters,
        `${name}: ${totals.optionalParameters} optional parameters across strict schemas (limit ${LIMITS.optionalParameters})`,
      ).toBeLessThanOrEqual(LIMITS.optionalParameters);
      expect(
        totals.unionParameters,
        `${name}: ${totals.unionParameters} union-type parameters (anyOf or type arrays) across strict schemas (limit ${LIMITS.unionParameters})`,
      ).toBeLessThanOrEqual(LIMITS.unionParameters);
      expect(
        totals.properties,
        `${name}: ${totals.properties} properties across strict schemas (budget ${PROPERTY_BUDGET}, #113); run npm run check-claude-schemas before raising it`,
      ).toBeLessThanOrEqual(PROPERTY_BUDGET);
    });
  }

  for (const name of ["email", "share"]) {
    it(`${name}: at most ${EMAIL_UNION_TARGET} union-type parameters, leaving room for new fields`, () => {
      const { unionParameters } = countRequest(REQUESTS[name]!());
      expect(unionParameters, `${name} tool has ${unionParameters} union-type parameters (target ${EMAIL_UNION_TARGET})`).toBeLessThanOrEqual(
        EMAIL_UNION_TARGET,
      );
    });
  }

  it("counts the way the API does", () => {
    expect(
      countSchema({
        type: "object",
        required: ["a", "b", "list"],
        properties: {
          a: { type: ["string", "null"] },
          b: { anyOf: [{ type: "string" }, { type: "null" }] },
          c: { type: "string" },
          list: { type: "array", items: { type: "object", required: [], properties: { d: { type: ["integer", "null"] } } } },
        },
      }),
    ).toEqual({ unionParameters: 3, optionalParameters: 2, properties: 5 });
  });
});

describe("free-text fields: \"\" means none", () => {
  it("turns \"\" into null for the rest of the code, and still accepts null", () => {
    const parsed = ExtractionSchema.parse({
      events: [
        { title: "Disco", date: "2026-12-04", startTime: null, endTime: null, location: "", about: " ", details: "", inferred: false, assumed: "" },
      ],
      tasks: [
        { title: "£3", dueDate: null, project: "Kids", about: "", assignee: "", notes: "", inferred: true, assumed: "", rule: "", forEvent: 0 },
        { title: "Kit", dueDate: null, project: "Kids", about: null, assignee: null, notes: "", inferred: false, assumed: null, rule: null, forEvent: null },
      ],
      summary: "",
      informationOnly: false,
    });
    expect(parsed.events[0]).toMatchObject({ location: null, about: null, assumed: null });
    expect(parsed.tasks[0]).toMatchObject({ about: null, assignee: null, assumed: null, rule: null, forEvent: 0 });
    expect(parsed.tasks[1]).toMatchObject({ about: null, assignee: null, assumed: null, rule: null });
  });

  it("keeps real values, trimmed", () => {
    const parsed = EmailExtractionSchema.parse({
      events: [{ title: "Disco", date: "2026-12-04", startTime: "18:00", endTime: null, location: " Village Hall ", about: "Jo", details: "", inferred: false, assumed: "6 read as 6pm" }],
      tasks: [{ title: "£3", dueDate: "2026-12-03", project: "Kids", about: "Jo", assignee: "Alex", notes: "", inferred: true, assumed: "", rule: "money the evening before", forEvent: 0 }],
      summary: "",
      informationOnly: false,
    });
    expect(parsed.events[0]).toMatchObject({ location: "Village Hall", about: "Jo", assumed: "6 read as 6pm" });
    expect(parsed.tasks[0]).toMatchObject({ about: "Jo", assignee: "Alex", rule: "money the evening before" });
  });
});

describe("logging an API refusal", () => {
  const refused = (message: string, requestId = "req_011CSHoEeqs5C35K2UUqR7Fy") =>
    Anthropic.APIError.generate(
      400,
      { type: "error", error: { type: "invalid_request_error", message } },
      undefined,
      new Headers({ "request-id": requestId }),
    );

  async function failWith(err: Error) {
    const log = memoryLogger();
    await expect(
      runExtraction({
        createMessage: async () => {
          throw err;
        },
        body: { model: "m", max_tokens: 1, messages: [] },
        toolName: "record_extraction",
        deadlineAt: Date.now() + 10_000,
        log,
      }),
    ).rejects.toBeInstanceOf(ExtractionError);
    return log.lines.find((l) => l.message === "claude.failed")!;
  }

  it("adds the error type, the request ID and schema: true, but never the message", async () => {
    const line = await failWith(refused("tools.0.custom: Schema is too complex for compilation. Jo's panto letter"));
    expect(line.severity).toBe("ERROR");
    expect(line.fields).toMatchObject({
      reason: "api",
      error: "BadRequestError (400)",
      errorType: "invalid_request_error",
      requestId: "req_011CSHoEeqs5C35K2UUqR7Fy",
      schema: true,
    });
    expect(JSON.stringify(line)).not.toMatch(/panto|too complex|tools\.0/);
  });

  it("leaves schema out when the refusal isn't about the schema", async () => {
    const line = await failWith(refused("messages.0.content: something else"));
    expect(line.fields).toMatchObject({ errorType: "invalid_request_error" });
    expect(line.fields).not.toHaveProperty("schema");
  });

  it("adds nothing for errors that aren't from the API", async () => {
    const line = await failWith(new TypeError("fetch failed"));
    expect(line.fields).toEqual({ reason: "api", error: "TypeError", ms: expect.any(Number) });
  });
});

describe("the board's capture tool (#80)", () => {
  const build = (source: "board" | "siri") =>
    new ClaudeExtractor({ ...common, rules: fixedRules(""), model: "m", timeoutMs: 1 }).buildRequest(
      { text: "x", from: "Kitchen", source, candidates: source === "board" ? [] : undefined },
      "",
    );

  it("adds changes and deleteAsked with no new union-type or optional parameters", () => {
    const board = countRequest(build("board"));
    const siri = countRequest(build("siri"));
    expect(board.unionParameters).toBe(siri.unionParameters);
    expect(board.optionalParameters).toBe(siri.optionalParameters);
    const props = (build("board").tools![0] as Anthropic.Tool).input_schema.properties as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(expect.arrayContaining(["changes", "deleteAsked"]));
  });

  it("is only for the board: Siri and Alexa keep the plain capture tool", () => {
    const props = (build("siri").tools![0] as Anthropic.Tool).input_schema.properties as Record<string, unknown>;
    expect(Object.keys(props)).not.toContain("changes");
  });
});
