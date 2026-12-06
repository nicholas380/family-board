import type { RowView } from "../shared.js";

/** What a row's buttons (or a swipe) can do. */
export type RowAction = "complete" | "confirm" | "dismiss" | "delete";

/** How far a finger has to travel sideways for a swipe to count. */
export const SWIPE_MIN_PX = 100;
/** How far a finger moves before deciding whether it's a swipe or a scroll. */
export const SWIPE_LOCK_PX = 12;

/** Sideways enough to be a swipe rather than a scroll: within about 26° of level. */
export function sideways(dx: number, dy: number): boolean {
  return Math.abs(dx) > Math.abs(dy) * 2;
}

/**
 * What a finished swipe does, or null. Right confirms a Proposed item, or
 * else ticks off a task. Left dismisses a Family Board suggestion, or deletes
 * a Shopping item. Only what the row's buttons already offer.
 */
export function swipeAction(row: RowView, dx: number, dy: number): RowAction | null {
  if (Math.abs(dx) < SWIPE_MIN_PX || !sideways(dx, dy)) return null;
  if (dx > 0) return row.confirm ? "confirm" : row.kind === "task" ? "complete" : null;
  return row.dismiss ? "dismiss" : row.delete ? "delete" : null;
}

/** Whether a swipe that way would do anything, so the row only moves when it would. */
export function canSwipe(row: RowView, dx: number): boolean {
  return dx > 0 ? row.confirm || row.kind === "task" : row.dismiss || row.delete;
}

const LABELS: Record<RowAction, string> = { complete: "Done", confirm: "Confirm", dismiss: "Dismiss", delete: "Delete" };

/**
 * What letting go of a swipe this way would do, as the label shown behind
 * the row: exactly swipeAction's answer for a full-length swipe. Null when
 * the row can't be swiped this way (it doesn't move either).
 */
export function swipeLabel(row: RowView, dx: number): string | null {
  if (dx === 0 || !canSwipe(row, dx)) return null;
  const action = swipeAction(row, dx > 0 ? SWIPE_MIN_PX : -SWIPE_MIN_PX, 0);
  return action ? LABELS[action] : null;
}
