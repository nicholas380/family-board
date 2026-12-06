import { z } from "zod";
import { CHAT_APPS, ProposedEventSchema, ProposedTaskSchema, WHOLE_NUMBER } from "../domain/types.js";
import { updateVersioned, type VersionedStore } from "../integrations/versioned.js";
import { KEEP_DAYS as ACTIVITY_KEEP_DAYS } from "../activity/log.js";
import type { BoardExtras } from "./data.js";
import { UNDO_WINDOW_MS } from "./shared.js";

/**
 * The board's state: one JSON object (state/board.json in STATE_BUCKET).
 *
 * Holds the paired screens (by the SHA-256 of their session ID, never the ID
 * itself), the last authenticator step used, the failed-code count and
 * lockout, short-lived admin grants, recent completions and deletions for
 * undo, "I'll do it" claims on tasks a person made, notes written on the
 * board about tasks (tasks themselves only get a Todoist comment), and which
 * Inbox records have been marked Seen, and which suggested
 * changes have been applied or ignored, and connected assistants (#190).
 *
 * Every change is a read-modify-write with ifGenerationMatch. If another
 * instance wrote in between, the change is re-applied to the fresh copy, so
 * checks like "this code was already used" stay correct across instances.
 */

export const BOARD_STATE_OBJECT = "state/board.json";

const SessionSchema = z.object({
  name: z.string(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  expiresAt: z.string(),
});

/** A change as kept between Preview and Apply, or for Undo. "" in a field means "clear it" (only Undo uses that). */
const KeptChangesSchema = z.object({
  title: z.string().nullable(),
  date: z.string().nullable(),
  startTime: z.string().nullable(),
  endTime: z.string().nullable(),
  location: z.string().nullable(),
  details: z.string().nullable(),
  moreDetails: z.string().optional(),
  dueDate: z.string().nullable(),
});

const KeptChangeSchema = z.object({
  kind: z.enum(["task", "event"]),
  id: z.string(),
  changes: KeptChangesSchema,
  /** The item's stamp (see board/change.ts) when previewed, or just after the change: Apply and Undo refuse if it differs. */
  stamp: z.string(),
  /** Undo only: the event's description, or the task's notes, exactly as before the change, to put back. */
  restore: z.string().optional(),
  /** The screen that made it. */
  by: z.string(),
  at: z.string(),
});
export type KeptChange = z.infer<typeof KeptChangeSchema>;

/** What a tab's add box will make (#144), between its preview and Add. */
const PendingAddSchema = z.object({
  kind: z.enum(["event", "task"]),
  events: z.array(ProposedEventSchema),
  tasks: z.array(ProposedTaskSchema),
  /** The screen that previewed it. */
  by: z.string(),
  at: z.string(),
});
export type PendingAdd = z.infer<typeof PendingAddSchema>;

/** An OAuth authorisation code, between sign-in and the assistant swapping it for tokens (#190). */
/** Which assistant signed in (#190). Before Claude could, it was always ChatGPT. */
const ChatAppSchema = z.enum(CHAT_APPS).catch("ChatGPT");

const OAuthCodeSchema = z.object({
  name: z.string(),
  app: ChatAppSchema.default("ChatGPT"),
  clientId: z.string(),
  redirectUri: z.string(),
  /** The PKCE S256 challenge. */
  challenge: z.string(),
  expiresAt: z.string(),
});

/** A connected ChatGPT or Claude (#190). Only hashes of its tokens are kept, never the tokens. */
const OAuthGrantSchema = z.object({
  name: z.string(),
  app: ChatAppSchema.default("ChatGPT"),
  clientId: z.string(),
  createdAt: z.string(),
  /** When it last refreshed its tokens: about hourly while in use. */
  lastSeenAt: z.string(),
  accessHash: z.string(),
  accessExpiresAt: z.string(),
  refreshHash: z.string(),
  refreshExpiresAt: z.string(),
});
export type OAuthGrant = z.infer<typeof OAuthGrantSchema>;

export const BoardStateSchema = z.object({
  /** SHA-256 (hex) of the session ID -> the screen. */
  sessions: z.record(z.string(), SessionSchema).default({}),
  /** The last authenticator time step accepted. That step and earlier are refused. */
  lastUsedStep: z.number().refine(Number.isInteger, WHOLE_NUMBER).default(0),
  failures: z
    .object({
      count: z.number().refine(Number.isInteger, WHOLE_NUMBER),
      lastAt: z.string().nullable(),
      lockedUntil: z.string().nullable(),
      /** How many lockouts in a row, which sets how long the next one lasts. */
      level: z.number().refine(Number.isInteger, WHOLE_NUMBER).nonnegative().default(0),
    })
    .default({ count: 0, lastAt: null, lockedUntil: null, level: 0 }),
  /** SHA-256 of an admin grant -> when it expires and which screen it was given to. */
  adminGrants: z.record(z.string(), z.object({ expiresAt: z.string(), session: z.string() })).default({}),
  /** Task ID -> when it was ticked off on the board, for undo. */
  recentlyCompleted: z.record(z.string(), z.string()).default({}),
  /** "task:ID" or "event:ID" -> when it was confirmed (Keep) on the board, for undo. */
  recentlyConfirmed: z.record(z.string(), z.string()).default({}),
  /** "task:ID" or "event:ID" -> when it was dismissed on the board, for undo. Only Family Board's own items can be dismissed. */
  recentlyDismissed: z.record(z.string(), z.string()).default({}),
  /** Shopping item ID -> what it was, for 10 minutes after it's deleted, so it can be put back. */
  recentlyDeleted: z
    .record(z.string(), z.object({ title: z.string(), notes: z.string(), at: z.string() }))
    .default({}),
  /** Task ID -> who said "I'll do it", for tasks a person made (the service's own tasks record it in the task). */
  claims: z.record(z.string(), z.object({ name: z.string(), at: z.string() })).default({}),
  /**
   * Event ID -> who it was about before "Who's it about?" changed it on the
   * board, and what it was set to, for Undo within 10 minutes (#132).
   */
  recentAbout: z
    .record(z.string(), z.object({ previous: z.string().nullable(), now: z.string().nullable(), at: z.string() }))
    .default({}),
  /**
   * Task ID -> the project a task was moved from on the board, and to, for
   * Undo within 10 minutes (#168).
   */
  recentMoves: z
    .record(z.string(), z.object({ from: z.string(), to: z.string(), at: z.string() }))
    .default({}),
  /**
   * "task:ID" or "event:ID" of the item a conversion made on the board
   * (#162) -> the item it was made from, the new item's stamp then, and
   * when, for Undo within 10 minutes.
   */
  recentConversions: z
    .record(
      z.string(),
      z.object({
        from: z.object({ kind: z.enum(["task", "event"]), id: z.string() }),
        stamp: z.string().nullable(),
        at: z.string(),
      }),
    )
    .default({}),
  /** Task ID -> notes written on the board. */
  notes: z
    .record(z.string(), z.array(z.object({ text: z.string(), by: z.string(), at: z.string() })))
    .default({}),
  /**
   * Activity record ID -> when it was marked Seen in the Inbox. Shared by
   * every screen. Kept as long as the activity log keeps records.
   */
  inboxSeen: z.record(z.string(), z.string()).default({}),
  /**
   * `suggested` activity record ID -> when its suggestion was applied or
   * ignored in the Inbox (#82), so its row goes. Shared by every screen.
   * Kept as long as the activity log keeps records, like inboxSeen.
   */
  suggestionsDone: z.record(z.string(), z.string()).default({}),
  /** Change previews waiting for Apply, by random token, for 10 minutes. */
  pendingChanges: z.record(z.string(), KeptChangeSchema).default({}),
  /** Changes made on the board, by token, with the values to put back, for Undo within 10 minutes. */
  recentChanges: z.record(z.string(), KeptChangeSchema).default({}),
  /** The Calendar and Tasks tabs' add previews waiting for Add, by random token, for 10 minutes (#144). */
  pendingAdds: z.record(z.string(), PendingAddSchema).default({}),
  /** SHA-256 of an OAuth authorisation code -> what it was issued for, for 5 minutes, used once (#190). */
  oauthCodes: z.record(z.string(), OAuthCodeSchema).default({}),
  /** Connected assistants (ChatGPT, Claude; #190), by random ID: who signed in, and the SHA-256 of their current tokens. */
  oauthGrants: z.record(z.string(), OAuthGrantSchema).default({}),
});
export type BoardState = z.infer<typeof BoardStateSchema>;
export type BoardSession = z.infer<typeof SessionSchema>;

export const emptyBoardState = (): BoardState => BoardStateSchema.parse({});

export type { VersionedStore };

/** Thrown when the state kept changing under us. Rare: the board is a few screens and some phones. */
export class BoardStateBusyError extends Error {
  override name = "BoardStateBusyError";
}

export { UNDO_WINDOW_MS };
/** Claims and task notes are kept this long, then dropped to keep the file small. */
const KEEP_MS = 60 * 86_400_000;
/** Seen marks are kept as long as the activity log keeps the records they're for. */
const SEEN_KEEP_MS = ACTIVITY_KEEP_DAYS * 86_400_000;

/** The key for recentlyConfirmed. */
export const confirmKey = (kind: "task" | "event", id: string) => `${kind}:${id}`;

/** What the board's data needs from board state: claims, notes, recent Shopping deletions, Inbox Seen marks and suggestions done. */
export async function boardExtras(state: Pick<BoardStateService, "read">): Promise<BoardExtras> {
  const s = await state.read();
  return {
    claims: Object.fromEntries(Object.entries(s.claims).map(([id, c]) => [id, c.name])),
    notes: s.notes,
    deleted: Object.entries(s.recentlyDeleted).map(([id, d]) => ({ id, title: d.title, at: d.at })),
    inboxSeen: s.inboxSeen,
    suggestionsDone: s.suggestionsDone,
  };
}

export class BoardStateService {
  constructor(
    private readonly store: VersionedStore<BoardState>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async read(): Promise<BoardState> {
    return (await this.store.load()).value;
  }

  /**
   * Applies `change` to a fresh copy and saves it. If someone else saved
   * first, reloads and applies it again. `change` may mutate its argument
   * and return a result; if it leaves the state unchanged, nothing is written.
   */
  update<R>(change: (state: BoardState) => R): Promise<R> {
    return updateVersioned(this.store, change, {
      tidy: (s) => this.prune(s),
      busy: () => new BoardStateBusyError("Board state kept changing; try again"),
    });
  }

  /** Drops expired sessions, grants and undo entries, so the file stays small. */
  private prune(state: BoardState): BoardState {
    const now = this.now().getTime();
    const live = (iso: string) => Date.parse(iso) > now;
    return {
      ...state,
      sessions: Object.fromEntries(Object.entries(state.sessions).filter(([, s]) => live(s.expiresAt))),
      adminGrants: Object.fromEntries(Object.entries(state.adminGrants).filter(([, g]) => live(g.expiresAt))),
      recentlyCompleted: Object.fromEntries(
        Object.entries(state.recentlyCompleted).filter(([, at]) => Date.parse(at) + UNDO_WINDOW_MS > now),
      ),
      recentlyConfirmed: Object.fromEntries(
        Object.entries(state.recentlyConfirmed).filter(([, at]) => Date.parse(at) + UNDO_WINDOW_MS > now),
      ),
      recentlyDismissed: Object.fromEntries(
        Object.entries(state.recentlyDismissed).filter(([, at]) => Date.parse(at) + UNDO_WINDOW_MS > now),
      ),
      recentConversions: Object.fromEntries(
        Object.entries(state.recentConversions).filter(([, c]) => Date.parse(c.at) + UNDO_WINDOW_MS > now),
      ),
      recentMoves: Object.fromEntries(
        Object.entries(state.recentMoves).filter(([, m]) => Date.parse(m.at) + UNDO_WINDOW_MS > now),
      ),
      recentAbout: Object.fromEntries(
        Object.entries(state.recentAbout).filter(([, a]) => Date.parse(a.at) + UNDO_WINDOW_MS > now),
      ),
      pendingChanges: Object.fromEntries(
        Object.entries(state.pendingChanges).filter(([, c]) => Date.parse(c.at) + UNDO_WINDOW_MS > now),
      ),
      recentChanges: Object.fromEntries(
        Object.entries(state.recentChanges).filter(([, c]) => Date.parse(c.at) + UNDO_WINDOW_MS > now),
      ),
      pendingAdds: Object.fromEntries(
        Object.entries(state.pendingAdds).filter(([, a]) => Date.parse(a.at) + UNDO_WINDOW_MS > now),
      ),
      oauthCodes: Object.fromEntries(Object.entries(state.oauthCodes).filter(([, c]) => live(c.expiresAt))),
      oauthGrants: Object.fromEntries(Object.entries(state.oauthGrants).filter(([, g]) => live(g.refreshExpiresAt))),
      inboxSeen: Object.fromEntries(Object.entries(state.inboxSeen).filter(([, at]) => Date.parse(at) + SEEN_KEEP_MS > now)),
      suggestionsDone: Object.fromEntries(
        Object.entries(state.suggestionsDone).filter(([, at]) => Date.parse(at) + SEEN_KEEP_MS > now),
      ),
      recentlyDeleted: Object.fromEntries(
        Object.entries(state.recentlyDeleted).filter(([, d]) => Date.parse(d.at) + UNDO_WINDOW_MS > now),
      ),
      claims: Object.fromEntries(Object.entries(state.claims).filter(([, c]) => Date.parse(c.at) + KEEP_MS > now)),
      notes: Object.fromEntries(
        Object.entries(state.notes)
          .map(([id, list]) => [id, list.filter((n) => Date.parse(n.at) + KEEP_MS > now)] as const)
          .filter(([, list]) => list.length > 0),
      ),
    };
  }
}
