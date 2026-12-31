import type { MagpieClient } from "../lib/client.js";
import type { MagpieQuotaCard, MagpieResetCard, MagpieResetOutcome } from "../types/magpie.js";
import { maskEmails } from "../utils/privacy.js";
import { formatTimestamp, parseIsoMs, remainingPercent, windowLabel } from "../utils/quotas-severity.js";

function expiryMs(credit: MagpieResetCard): number {
  return parseIsoMs(credit.until) ?? Number.MAX_SAFE_INTEGER;
}

export function availableResetCredits(card: MagpieQuotaCard, now = Date.now()): MagpieResetCard[] {
  const resets = card.resets;
  if (!resets || resets.count <= 0 || resets.byWindow) return [];
  const candidates = (resets.each ?? []).filter(credit => {
    if (!credit.id) return false;
    const ms = parseIsoMs(credit.until);
    return ms === null || ms > now;
  });
  return [...candidates].sort((a, b) => expiryMs(a) - expiryMs(b)).slice(0, resets.count);
}

export function creditExpiry(credit: MagpieResetCard, now = Date.now()): string {
  const ms = parseIsoMs(credit.until);
  if (ms === null) return "no expiry";
  const warning = ms <= now ? " [EXPIRED]" : ms - now <= 86_400_000 ? " [EXPIRES WITHIN 24H]" : "";
  return `${formatTimestamp(ms)}${warning}`;
}

export function resetConfirmation(
  card: MagpieQuotaCard,
  credit: MagpieResetCard | undefined,
  hasExplicitApiKey: boolean,
  now = Date.now(),
): string {
  const count = card.resets?.count ?? 0;
  const lines = [
    credit
      ? `Reset credit ${credit.id} — expires ${creditExpiry(credit, now)}`
      : `Soonest-expiring reset credit — ${count} available`,
    `${count} usage limit reset${count === 1 ? "" : "s"} available for ${maskEmails(card.user || card.alias || card.name)}.`,
    ...card.windows.map(window => {
      const remaining = remainingPercent(card, window);
      return `${windowLabel(window)}: ${remaining === null ? "usage unknown" : `${Math.round(100 - remaining)}% used`}`;
    }),
    "This consumes one credit and cannot be undone.",
  ];
  if (!hasExplicitApiKey) {
    lines.push("Note: Magpie requires a full-access gateway key (MAGPIE_API_KEY) to redeem a Codex reset.");
  }
  return lines.join("\n");
}

export interface ResetUI {
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

/** Refresh the Codex card, confirm the soonest-expiring reset credit, then POST once (never retry). */
export async function runCodexReset(
  client: MagpieClient,
  card: MagpieQuotaCard,
  ui: ResetUI,
  signal?: AbortSignal,
): Promise<{ cards: MagpieQuotaCard[]; outcome?: MagpieResetOutcome }> {
  if (!card.user) {
    ui.notify("Cannot reset: Magpie card does not include an account identifier.", "warning");
    return { cards: [] };
  }
  const refreshed = await client.refreshQuotas({ provider: card.provider, user: card.user }, signal);
  const current = refreshed.find(item =>
    item.provider === card.provider && item.user?.toLowerCase() === card.user!.toLowerCase(),
  ) ?? card;
  const count = current.resets?.count ?? 0;
  if (count <= 0) {
    ui.notify("No available Codex usage limit reset credits.", "warning");
    return { cards: refreshed };
  }
  if (current.resets?.byWindow) {
    ui.notify("This provider's resets must be redeemed on the vendor's website.", "warning");
    return { cards: refreshed };
  }
  const credit = availableResetCredits(current)[0];
  const label = maskEmails(current.alias || current.user || current.name);
  const confirmed = await ui.confirm(
    `Reset ${label} usage?`,
    resetConfirmation(current, credit, Boolean(client.config.apiKey)),
  );
  if (!confirmed) return { cards: refreshed };
  const targetUser = current.user ?? card.user;
  const outcome = await client.resetCodex(targetUser, credit?.id, signal);
  ui.notify(outcome.message ?? outcome.code, outcome.code === "reset" ? "info" : "warning");
  const updated = outcome.code === "reset"
    ? await client.quotas({ kept: true, signal }).catch(() => refreshed)
    : refreshed;
  return { cards: updated, outcome };
}
