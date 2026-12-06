import { localNow } from "../time.js";

/**
 * Noticing when the email job goes quiet.
 *
 * The error alert only fires when something logs an error. If the hourly
 * job stopped running altogether (a paused scheduler, an expired permission
 * on the scheduler's side), nothing would be logged at all. So every
 * successful run records when it finished, and a separate half-hourly check
 * logs an ERROR (which the alert emails) when there's been no successful run
 * for 3 hours during the day. It logs once per quiet spell, not every half
 * hour.
 */

export interface Heartbeat {
  /** When the email job last finished successfully (ISO), or null if never. */
  lastSuccessAt: string | null;
  /** The lastSuccessAt value already alerted about, so a quiet spell alerts once. */
  alertedFor: string | null;
}

export interface HeartbeatStore {
  load(): Promise<Heartbeat>;
  save(heartbeat: Heartbeat): Promise<void>;
}

export const QUIET_AFTER_MS = 3 * 60 * 60_000;
/** Only check between these London times: the job runs 07:00 to midnight, so 09:00 gives it room to start. "24:00" sorts after every London time, so the window runs to the end of the day. */
export const DAY_FROM = "09:00";
export const DAY_UNTIL = "24:00";
const NEVER = "never";

export interface QuietCheck {
  /** Too long since the last successful run, during the day. */
  quiet: boolean;
  /** This check should log the alert (the first time for this quiet spell). */
  alert: boolean;
  /** Hours since the last success, rounded down, or null if it has never run. */
  hoursSince: number | null;
  /** What to save afterwards. */
  next: Heartbeat;
}

export function checkQuiet(heartbeat: Heartbeat, now: Date, timeZone: string): QuietCheck {
  const time = localNow(now, timeZone).time;
  const daytime = time >= DAY_FROM && time < DAY_UNTIL;
  const last = heartbeat.lastSuccessAt ? Date.parse(heartbeat.lastSuccessAt) : null;
  const hoursSince = last === null ? null : Math.floor((now.getTime() - last) / 3_600_000);
  const quiet = daytime && (last === null || now.getTime() - last > QUIET_AFTER_MS);
  const spell = heartbeat.lastSuccessAt ?? NEVER;
  const alert = quiet && heartbeat.alertedFor !== spell;
  return { quiet, alert, hoursSince, next: alert ? { ...heartbeat, alertedFor: spell } : heartbeat };
}
