import type { EmailExtraction, Extraction } from "../src/domain/types.js";
import type {
  EmailExtractionRequest,
  EmailExtractor,
  EmailMessage,
  GmailReader,
  ProcessedState,
  ProcessedStore,
} from "../src/integrations/types.js";
import { extraction } from "./fakes.js";

/** Wraps an object so every method call is recorded as "name.method". */
export function recorded<T extends object>(name: string, target: T, calls: string[]): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(`${name}.${String(prop)}`);
        return (value as (...a: unknown[]) => unknown).apply(obj, args);
      };
    },
  });
}

export function email(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id: "msg-1",
    subject: "PE days this term",
    fromAddress: "office@school.example.sch.uk",
    sentAt: new Date("2026-11-20T08:30:00Z"),
    labels: ["Family Inbox/School - Oakfield"],
    text: "Year 2 PE is on Thursdays.",
    attachments: [],
    ...overrides,
  };
}

export class FakeGmail implements GmailReader {
  attachmentBytes = new Map<string, Uint8Array>();
  failGet = new Set<string>();
  constructor(public messages: EmailMessage[] = []) {}

  /** The lookbackDays of each listNew call (undefined for the normal window). */
  lookbacks: (number | undefined)[] = [];
  async listNew(options: { exclude?: ReadonlySet<string>; lookbackDays?: number } = {}) {
    this.lookbacks.push(options.lookbackDays);
    return this.messages
      .filter((m) => !options.exclude?.has(m.id))
      .map((m) => ({ id: m.id, receivedAt: m.sentAt }))
      .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  }
  async getMessage(id: string) {
    if (this.failGet.has(id)) throw new Error("Gmail down");
    const m = this.messages.find((x) => x.id === id);
    if (!m) throw new Error("not found");
    return m;
  }
  async getAttachment(_messageId: string, attachmentId: string) {
    return this.attachmentBytes.get(attachmentId) ?? new Uint8Array(10 * 1024);
  }
}

export class FakeProcessedStore implements ProcessedStore {
  generation = 1;
  saves = 0;
  /** Simulates another run saving first, on this save (1-based). */
  conflictOnSave: number | null = null;
  constructor(public state: ProcessedState = { processed: {}, failures: {} }) {}

  async load() {
    return { state: structuredClone(this.state), generation: String(this.generation) };
  }
  async save(state: ProcessedState, generation: string) {
    this.saves++;
    if (this.saves === this.conflictOnSave) this.generation++;
    if (generation !== String(this.generation)) return null;
    this.state = structuredClone(state);
    this.generation++;
    return String(this.generation);
  }
}

export class FakeEmailExtractor implements EmailExtractor {
  requests: EmailExtractionRequest[] = [];
  constructor(
    private readonly answer: (r: EmailExtractionRequest) => Extraction | Partial<EmailExtraction> | Promise<Extraction | Partial<EmailExtraction>> = () => extraction(),
  ) {}
  async extract(request: EmailExtractionRequest): Promise<EmailExtraction> {
    this.requests.push(request);
    return { ...extraction(), updates: [], cancellations: [], suggestions: [], ...(await this.answer(request)) };
  }
}
