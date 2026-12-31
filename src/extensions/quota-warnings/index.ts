import { cardKey } from "../../lib/usage.js";
import type { MagpieQuotaCard } from "../../types/magpie.js";
import { maskEmails } from "../../utils/privacy.js";
import {
  assessWindow,
  formatTimeRemaining,
  isUnreadSinceReset,
  parseIsoMs,
  severityRank,
  windowLabel,
  type RiskSeverity,
} from "../../utils/quotas-severity.js";

const COOLDOWN_MS = 60 * 60 * 1000;
const STALE_AFTER_MS = 15 * 60 * 1000;

/**
 * Quota warning tracker with hourly cooldown and immediate severity escalation.
 * Deduplicates across local and relayed cards (e.g. `claude` and `vps/claude`).
 */
export class QuotaWarnings {
  private readonly alerts = new Map<string, { severity: RiskSeverity; notifiedAt: number }>();

  clear(): void {
    this.alerts.clear();
  }

  check(cards: MagpieQuotaCard[], now = Date.now()): string[] {
    const messages: string[] = [];
    const notifiedAccounts = new Set<string>();

    for (const card of cards) {
      if (card.error) continue;
      const readMs = parseIsoMs(card.readAt ?? card.asOf);
      if (readMs !== null && (readMs > now || now - readMs >= STALE_AFTER_MS)) continue;

      const acctKey = cardKey(card);
      if (notifiedAccounts.has(acctKey)) continue;

      const lines: string[] = [];
      for (const window of card.windows) {
        if (isUnreadSinceReset(window)) continue;
        const assessment = assessWindow(card, window, now);
        if (assessment.severity === "none" || assessment.usedPercent === null) continue;
        const key = `${acctKey}::${windowLabel(window)}`;
        const previous = this.alerts.get(key);
        if (
          previous &&
          severityRank(assessment.severity) <= severityRank(previous.severity) &&
          now - previous.notifiedAt < COOLDOWN_MS
        ) {
          continue;
        }
        this.alerts.set(key, { severity: assessment.severity, notifiedAt: now });
        const resetMs = parseIsoMs(window.resetsAt);
        const reset = resetMs !== null && resetMs > now ? `; resets in ${formatTimeRemaining(resetMs, now)}` : "";
        const projected = assessment.projectedPercent === null
          ? ""
          : `, projected ${Math.round(assessment.projectedPercent)}% at reset`;
        lines.push(`- ${windowLabel(window)}: ${Math.round(assessment.usedPercent)}% used${projected}${reset} (${assessment.severity} risk)`);
      }

      if (lines.length) {
        notifiedAccounts.add(acctKey);
        const label = maskEmails(card.alias || card.name);
        messages.push(`${label} quota warning:\n${lines.join("\n")}`);
      }
    }

    return messages;
  }
}
