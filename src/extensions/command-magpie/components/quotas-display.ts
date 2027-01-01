import { DynamicBorder, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { QuotaDisplay } from "../../../config.js";
import type {
  MagpieBalancePart,
  MagpieQuotaCard,
  MagpieQuotaWindow,
  MagpieResetCard,
  MagpieSessionRoute,
} from "../../../types/magpie.js";
import { maskEmails } from "../../../utils/privacy.js";
import {
  displayedPercent,
  isExtraUsageWindow,
  isPercentWindow,
  isUnreadSinceReset,
  parseIsoMs,
  quotaColor,
  remainingPercent,
  windowLabel,
} from "../../../utils/quotas-severity.js";
import { formatRouteSummary } from "../../usage-tool/format.js";

export type DashboardAction = "close" | "refresh" | "reset";

const BAR_WIDTH = 24;
const MIN_BAR_WIDTH = 6;
const PCT_WIDTH = 4;
const LABEL_MIN_WIDTH = 6;
const INDENT = "  ";
const CLOCK_REFRESH_MS = 30_000;
const EXPIRY_WARN_MS = 86_400_000;

type ColorName = "dim" | "warning" | "error" | "success" | "accent";
type Colorize = (color: ColorName, text: string) => string;

interface QuotaRow {
  kind: "percent" | "ratio" | "plain";
  label: string;
  remaining?: number;
  displayed?: number;
  percentText?: string;
  value?: string;
  suffix?: string;
}

interface CardSection {
  before: string[];
  rows: QuotaRow[];
  after: string[];
}

export interface QuotaCardsOptions {
  display?: QuotaDisplay;
  width?: number;
  theme?: Pick<Theme, "fg" | "bold">;
  now?: number;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatMinutes(totalMinutes: number): string {
  if (totalMinutes >= 1440) {
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    return `${days}d ${pad2(hours)}h`;
  }
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}h ${pad2(minutes)}m`;
  }
  return `${totalMinutes}m`;
}

function countdownText(value: string | number | null | undefined, now: number): string | undefined {
  const ms = parseIsoMs(value);
  if (ms === null) return undefined;
  if (ms <= now) return "now";
  return formatMinutes(Math.ceil((ms - now) / 60_000));
}

function agoText(ms: number, now: number): string {
  if (ms >= now) return "just now";
  const delta = now - ms;
  if (delta < 60_000) return "just now";
  return `${formatMinutes(Math.floor(delta / 60_000))} ago`;
}

function formatAgo(value: string | number | null | undefined, now: number): string {
  const ms = parseIsoMs(value);
  return ms === null ? "unknown" : agoText(ms, now);
}

function deadlineText(value: string | number | null | undefined, now: number): string | undefined {
  const ms = parseIsoMs(value);
  if (ms === null) return undefined;
  if (ms <= now) return `expired ${agoText(ms, now)}`;
  return `expires ${formatMinutes(Math.ceil((ms - now) / 60_000))}`;
}

function formatCreditDeadline(credit: MagpieResetCard, now: number): string {
  const ms = parseIsoMs(credit.until);
  if (ms === null) return "no expiry";
  if (ms <= now) return `expired ${agoText(ms, now)} [EXPIRED]`;
  const countdown = formatMinutes(Math.ceil((ms - now) / 60_000));
  const warning = ms - now <= EXPIRY_WARN_MS ? " [EXPIRES WITHIN 24H]" : "";
  return `expires ${countdown}${warning}`;
}

function percentText(displayed: number): string {
  return displayed > 0 && displayed < 1 ? "<1%" : `${Math.round(displayed)}%`;
}

function padLabel(label: string, width: number): string {
  const truncated = truncateToWidth(label, width, "…");
  return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
}

function formatBalancePartValue(part: MagpieBalancePart): string {
  if (part.balance !== undefined) {
    return `${part.balance}${part.unit ? ` ${part.unit}` : ""}`;
  }
  if (part.amount !== undefined) {
    return `${formatNumber(part.amount)}${part.unit ? ` ${part.unit}` : ""}`;
  }
  return "unknown";
}

function ratioRow(
  label: string,
  window: MagpieQuotaWindow,
  display: QuotaDisplay,
  suffix: string | undefined,
): QuotaRow {
  const limit = window.limit!;
  const amount = window.amount!;
  const remainingValue = Math.max(0, Math.min(100, ((limit - amount) / limit) * 100));
  const shown = displayedPercent(remainingValue, display);
  const left = Math.max(0, limit - amount);
  const unit = window.unit ? ` ${window.unit}` : "";
  const value = display === "used"
    ? `${formatNumber(amount)} / ${formatNumber(limit)}${unit} used`
    : `${formatNumber(left)} / ${formatNumber(limit)}${unit} left`;
  return { kind: "ratio", label, remaining: remainingValue, displayed: shown, value, suffix };
}

function buildWindowRow(
  card: MagpieQuotaCard,
  window: MagpieQuotaWindow,
  display: QuotaDisplay,
  now: number,
): QuotaRow {
  const label = windowLabel(window);
  if (isUnreadSinceReset(window)) {
    const since = formatAgo(window.notReadSince, now);
    return {
      kind: "plain",
      label,
      value: `reset passed ${since}; usage unread until next request/refresh`,
    };
  }
  if (window.unlimited) {
    return { kind: "plain", label, value: "unlimited" };
  }
  const reset = countdownText(window.resetsAt, now);
  if (isExtraUsageWindow(card, window)) {
    if (typeof window.limit === "number" && window.limit > 0 && typeof window.amount === "number") {
      return ratioRow(label, window, display, reset);
    }
    return { kind: "plain", label, value: window.display || "unknown", suffix: reset };
  }
  if (window.balance !== undefined) {
    const unit = window.unit ? ` ${window.unit}` : "";
    const value = window.balanceText || `${formatNumber(window.balance)}${unit} balance`;
    const expires = deadlineText(window.runsOutAt, now);
    return { kind: "plain", label, value, suffix: expires || reset };
  }
  if (window.text) {
    return { kind: "plain", label, value: window.display || "unknown" };
  }
  if (typeof window.limit === "number" && window.limit > 0 && typeof window.amount === "number") {
    const expires = deadlineText(window.runsOutAt, now);
    const suffix = [reset, expires].filter(Boolean).join(" · ") || undefined;
    return ratioRow(label, window, display, suffix);
  }
  if (!isPercentWindow(card, window)) {
    return { kind: "plain", label, value: window.display || "usage unknown", suffix: reset };
  }
  const remaining = remainingPercent(card, window)!;
  const shown = displayedPercent(remaining, display);
  const suffixParts = [reset, window.credits ? "credits after limit" : undefined].filter(Boolean);
  return {
    kind: "percent",
    label,
    remaining,
    displayed: shown,
    percentText: percentText(shown),
    suffix: suffixParts.length ? suffixParts.join(" · ") : undefined,
  };
}

function buildCardSection(
  card: MagpieQuotaCard,
  display: QuotaDisplay,
  now: number,
  colorize: Colorize,
  bold: (text: string) => string,
): CardSection {
  const title = [
    card.alias || card.name,
    `(${[card.provider, card.kind, card.plan].filter(Boolean).join(", ")})`,
    card.from ? `via ${card.from}` : "",
  ].filter(Boolean).join(" ");
  const before = [bold(colorize("accent", title))];
  const info = [
    card.user ? `Account: ${card.user}` : "",
    `Read: ${formatAgo(card.readAt ?? card.asOf, now)}`,
  ].filter(Boolean);
  before.push(colorize("dim", `  ${info.join(" · ")}`));
  if (card.error) {
    before.push(colorize("warning", `  Status: error — ${card.error}`));
  } else if (card.readError) {
    before.push(`  Last read error: ${card.readError}`);
  }

  const rows = card.windows.map(window => buildWindowRow(card, window, display, now));
  const after: string[] = [];
  if (card.balance) after.push(`  Balance: ${card.balance}`);
  if (card.balanceSplit?.length) {
    for (const part of card.balanceSplit) {
      const label = part.label || part.name || "Part";
      const expiry = part.expiresAt ? deadlineText(part.expiresAt, now) : undefined;
      after.push(`  ${label}: ${formatBalancePartValue(part)}${expiry ? `; ${expiry}` : ""}`);
    }
  }
  if (!card.windows.length && !card.balance) {
    after.push("  no quota windows reported");
  }
  if (card.resets && card.resets.count > 0) {
    if (card.resets.byWindow) {
      after.push(
        `  Usage limit resets: ${card.resets.fiveHour ?? 0} 5h, ${card.resets.weekly ?? 0} weekly (redeem on vendor page)`,
      );
    } else {
      after.push(`  Usage limit resets: ${card.resets.count} available (redeem from /magpie quota reset)`);
      for (const credit of card.resets.each ?? []) {
        const idLabel = credit.id ? `Reset ${credit.id}` : "Reset";
        const deadline = formatCreditDeadline(credit, now);
        const line = `  ${idLabel}: ${deadline}`;
        after.push(deadline.includes("[EXPIRED]") || deadline.includes("[EXPIRES WITHIN 24H]")
          ? colorize("warning", line)
          : line);
      }
    }
  }
  return { before, rows, after };
}

function computeLayout(sections: CardSection[], width: number): { labelWidth: number; barWidth: number } {
  let maxLabel = 0;
  let maxPercentSuffix = 0;
  for (const section of sections) {
    for (const row of section.rows) {
      maxLabel = Math.max(maxLabel, visibleWidth(row.label));
      if (row.kind === "percent" && row.suffix) {
        maxPercentSuffix = Math.max(maxPercentSuffix, visibleWidth(row.suffix));
      }
    }
  }
  const desiredLabel = Math.max(LABEL_MIN_WIDTH, maxLabel);
  const suffixWidth = maxPercentSuffix > 0 ? 3 + maxPercentSuffix : 0;
  const fixedWithoutLabel = INDENT.length + 1 + PCT_WIDTH + suffixWidth;
  const labelWidth = Math.min(desiredLabel, Math.max(1, width - fixedWithoutLabel));
  const baseWithoutBar = INDENT.length + labelWidth + 1 + PCT_WIDTH + suffixWidth;
  const available = width - baseWithoutBar;
  let barWidth = 0;
  if (available >= BAR_WIDTH + 1) barWidth = BAR_WIDTH;
  else if (available - 1 >= MIN_BAR_WIDTH) barWidth = available - 1;
  return { labelWidth, barWidth };
}

function renderBar(displayed: number, remaining: number, width: number, colorize: Colorize): string {
  const clamped = Math.max(0, Math.min(100, displayed));
  const filled = Math.max(0, Math.min(width, Math.round((clamped / 100) * width)));
  const color = quotaColor(remaining);
  const filledText = filled > 0 ? colorize(color, "█".repeat(filled)) : "";
  const emptyText = width - filled > 0 ? colorize("dim", "░".repeat(width - filled)) : "";
  return `${filledText}${emptyText}`;
}

function renderPercentRow(row: QuotaRow, layout: { labelWidth: number; barWidth: number }, colorize: Colorize): string {
  const remaining = row.remaining!;
  const color = quotaColor(remaining);
  const bar = layout.barWidth > 0
    ? `${renderBar(row.displayed!, remaining, layout.barWidth, colorize)} `
    : "";
  const label = padLabel(row.label, layout.labelWidth);
  const rawPercent = row.percentText!;
  const percent = `${" ".repeat(Math.max(0, PCT_WIDTH - visibleWidth(rawPercent)))}${colorize(color, rawPercent)}`;
  const suffix = row.suffix ? ` │ ${row.suffix}` : "";
  return `${INDENT}${bar}${label} ${percent}${suffix}`;
}

function renderRatioRow(
  row: QuotaRow,
  layout: { labelWidth: number; barWidth: number },
  width: number,
  colorize: Colorize,
): string {
  const label = padLabel(row.label, layout.labelWidth);
  const value = row.value ?? "";
  const suffix = row.suffix ? ` │ ${row.suffix}` : "";
  if (layout.barWidth > 0) {
    const prefix = `${INDENT}${renderBar(row.displayed!, row.remaining!, layout.barWidth, colorize)} ${label} `;
    if (visibleWidth(prefix) + visibleWidth(value) + visibleWidth(suffix) <= width) {
      return `${prefix}${value}${suffix}`;
    }
  }
  const prefix = `${INDENT}${label} `;
  const available = width - visibleWidth(prefix) - visibleWidth(suffix);
  if (available >= 1) {
    return `${prefix}${truncateToWidth(value, available, "…")}${suffix}`;
  }
  return `${prefix}${value}${suffix}`;
}

function renderPlainRow(
  row: QuotaRow,
  layout: { labelWidth: number; barWidth: number },
  width: number,
): string {
  const label = padLabel(row.label, layout.labelWidth);
  const value = row.value ?? "";
  const suffix = row.suffix ? ` │ ${row.suffix}` : "";
  const prefix = `${INDENT}${label} `;
  const available = width - visibleWidth(prefix) - visibleWidth(suffix);
  if (available >= 1) {
    return `${prefix}${truncateToWidth(value, available, "…")}${suffix}`;
  }
  return `${prefix}${value}${suffix}`;
}

export function quotaDisplayHeading(display: QuotaDisplay = "remaining"): string {
  return `% ${display === "used" ? "used" : "remaining"}`;
}

export function formatQuotaCards(cards: MagpieQuotaCard[], options: QuotaCardsOptions = {}): string[] {
  const display = options.display ?? "remaining";
  const width = Math.max(1, options.width ?? 100);
  const now = options.now ?? Date.now();
  const colorize: Colorize = options.theme
    ? (color, text) => options.theme!.fg(color, text)
    : (_color, text) => text;
  const bold = options.theme ? (text: string) => options.theme!.bold(text) : (text: string) => text;
  const sections = cards.map(card => buildCardSection(card, display, now, colorize, bold));
  const layout = computeLayout(sections, width);
  const finish = (line: string): string => truncateToWidth(maskEmails(line), width, "…");
  const lines: string[] = [];
  sections.forEach((section, index) => {
    if (index > 0) lines.push("");
    lines.push(...section.before.map(finish));
    for (const row of section.rows) {
      const line = row.kind === "percent"
        ? renderPercentRow(row, layout, colorize)
        : row.kind === "ratio"
          ? renderRatioRow(row, layout, width, colorize)
          : renderPlainRow(row, layout, width);
      lines.push(finish(line));
    }
    lines.push(...section.after.map(finish));
  });
  return lines;
}

/** Interactive scrollable quota dashboard: compact aligned quota lines, r refresh, x reset Codex, esc/q close. */
export class QuotasComponent implements Component {
  private offset = 0;
  private viewportHeight = 16;
  private lineCount = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly cards: MagpieQuotaCard[],
    private readonly route: MagpieSessionRoute | undefined,
    private readonly done: (action: DashboardAction) => void,
    private readonly requestRender: () => void,
    private readonly quotaDisplay: QuotaDisplay = "remaining",
  ) {
    this.timer = setInterval(() => this.requestRender(), CLOCK_REFRESH_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.dispose();
      this.done("close");
      return;
    }
    if (data === "r") {
      this.dispose();
      this.done("refresh");
      return;
    }
    if (data === "x" && this.cards.some(card => card.resets && card.resets.count > 0 && !card.resets.byWindow)) {
      this.dispose();
      this.done("reset");
      return;
    }
    if (matchesKey(data, "up")) this.offset--;
    else if (matchesKey(data, "down")) this.offset++;
    else if (matchesKey(data, "pageUp")) this.offset -= this.viewportHeight;
    else if (matchesKey(data, "pageDown")) this.offset += this.viewportHeight;
    this.offset = Math.max(0, Math.min(Math.max(0, this.lineCount - this.viewportHeight), this.offset));
    this.requestRender();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const lines: string[] = [];
    if (this.route) {
      lines.push(this.theme.fg("dim", ` Last route: ${formatRouteSummary(this.route)}`));
      lines.push("");
    }
    const cardLines = formatQuotaCards(this.cards, {
      display: this.quotaDisplay,
      width: safeWidth,
      theme: this.theme,
    });
    lines.push(...cardLines);
    if (!this.cards.length) {
      lines.push("No Magpie quota data available.");
    }
    this.viewportHeight = Math.max(1, (process.stdout.rows || 24) - 10);
    this.lineCount = lines.length;
    this.offset = Math.min(this.offset, Math.max(0, lines.length - this.viewportHeight));
    const border = new DynamicBorder(text => this.theme.fg("border", text));
    const title = this.theme.fg(
      "accent",
      this.theme.bold(` magpie · Provider Quotas · ${quotaDisplayHeading(this.quotaDisplay)}`),
    );
    return [
      ...border.render(width),
      title,
      ...lines.slice(this.offset, this.offset + this.viewportHeight),
      this.theme.fg("dim", ` r refresh · x reset Codex · ↑/↓ scroll · esc/q close (${this.offset + 1}/${Math.max(1, lines.length)})`),
      ...border.render(width),
    ].map(line => truncateToWidth(line, safeWidth, "…"));
  }
}
