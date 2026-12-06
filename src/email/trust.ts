import { readTrustedSenders, SettingsBundleSchema, trustedByList } from "../board/settingsSheet.js";
import type { RulesSource } from "../integrations/types.js";
import type { Logger } from "../log.js";
import { isTrustedSender } from "./helpers.js";

/** Where this run's list of trusted senders came from. */
export type TrustSource = "sheet" | "doc" | "nobody";

/**
 * Who the email job trusts this run (#237), decided in code, so nothing in an
 * email can change it.
 *
 * - With a settings Sheet that has a Trusted senders tab: only the tab's
 *   rows. An address elsewhere in the rules Doc no longer counts, and an
 *   empty tab trusts nobody.
 * - Without a Sheet, or with one that has no such tab: the rules Doc, as
 *   before (`isTrustedSender`), so an older Sheet doesn't suddenly trust
 *   nobody.
 * - If the Sheet can't be read, its last good copy is used (the source keeps
 *   it). With no copy at all, nobody is trusted this run: everything is
 *   Proposed, which is the safe way to be wrong.
 *
 * Logs only counts, never an address.
 */
export async function senderTrust(
  settingsSheet: RulesSource | undefined,
  rulesText: string,
  log: Logger,
): Promise<{ source: TrustSource; trusted: (address: string) => boolean }> {
  if (!settingsSheet) return { source: "doc", trusted: (address) => isTrustedSender(address, rulesText) };

  let senders: ReturnType<typeof readTrustedSenders>["senders"] | undefined;
  let skipped = 0;
  try {
    const { text } = await settingsSheet.read();
    const parsed = text ? SettingsBundleSchema.safeParse(JSON.parse(text)) : null;
    if (parsed?.success) {
      const read = readTrustedSenders(parsed.data.trusted);
      senders = read.senders;
      skipped = read.senders ? read.problems.length : 0;
    }
  } catch {
    senders = undefined;
  }

  if (senders === undefined) {
    log.warn("email.trusted_senders_unavailable", {});
    return { source: "nobody", trusted: () => false };
  }
  if (senders === null) {
    log.info("email.trusted_senders", { source: "doc" });
    return { source: "doc", trusted: (address) => isTrustedSender(address, rulesText) };
  }
  const list = senders;
  log.info("email.trusted_senders", { source: "sheet", rows: list.length, skipped });
  return { source: "sheet", trusted: (address) => trustedByList(address, list) };
}
