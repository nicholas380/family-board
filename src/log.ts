/**
 * Structured logs, one JSON object per line, which Cloud Logging reads as
 * severity + message + fields.
 *
 * Log what happened (counts, which store, timings, error kinds). Never log
 * tokens, keys, or the words someone said: pass only the fields you mean to.
 */

export type LogFields = Record<string, string | number | boolean | null | undefined>;
type Severity = "INFO" | "WARNING" | "ERROR";

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

function write(severity: Severity, message: string, fields?: LogFields) {
  const line = JSON.stringify({ severity, message, ...fields });
  if (severity === "INFO") console.log(line);
  else console.error(line);
}

export const log: Logger = {
  info: (m, f) => write("INFO", m, f),
  warn: (m, f) => write("WARNING", m, f),
  error: (m, f) => write("ERROR", m, f),
};

/** For tests: records log lines instead of printing them. */
export function memoryLogger(): Logger & { lines: { severity: Severity; message: string; fields?: LogFields }[] } {
  const lines: { severity: Severity; message: string; fields?: LogFields }[] = [];
  return {
    lines,
    info: (message, fields) => lines.push({ severity: "INFO", message, fields }),
    warn: (message, fields) => lines.push({ severity: "WARNING", message, fields }),
    error: (message, fields) => lines.push({ severity: "ERROR", message, fields }),
  };
}

/**
 * A short, safe description of an error for logs: its class and HTTP status
 * if it has one. Messages are left out because some APIs echo request
 * content back in them.
 */
export function errorKind(err: unknown): string {
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    return typeof status === "number" ? `${err.name} (${status})` : err.name;
  }
  return typeof err;
}
