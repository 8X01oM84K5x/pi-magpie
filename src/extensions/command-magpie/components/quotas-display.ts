import { DynamicBorder, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { MagpieQuotaCard, MagpieSessionRoute } from "../../../types/magpie.js";
import { remainingPercent, windowLabel } from "../../../utils/quotas-severity.js";
import { formatCard, formatRouteSummary } from "../../usage-tool/format.js";

export type DashboardAction = "close" | "refresh" | "reset";

function progressBar(theme: Theme, ratio: number, barWidth: number, label: string): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * barWidth);
  const color = clamped <= 0.1 ? "error" : clamped <= 0.2 ? "warning" : "success";
  return `  ${theme.fg(color, "█".repeat(filled))}${theme.fg("dim", "░".repeat(barWidth - filled))} ${label}`;
}

/** Interactive scrollable quota dashboard: progress bars, r refresh, x reset Codex, esc/q close. */
export class QuotasComponent implements Component {
  private offset = 0;
  private viewportHeight = 16;
  private lineCount = 0;

  constructor(
    private readonly theme: Theme,
    private readonly cards: MagpieQuotaCard[],
    private readonly route: MagpieSessionRoute | undefined,
    private readonly done: (action: DashboardAction) => void,
    private readonly requestRender: () => void,
  ) {}

  invalidate(): void {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.done("close");
      return;
    }
    if (data === "r") {
      this.done("refresh");
      return;
    }
    if (data === "x" && this.cards.some(card => card.resets && card.resets.count > 0 && !card.resets.byWindow)) {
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
    const lines: string[] = [];
    if (this.route) {
      lines.push(this.theme.fg("dim", ` Last route: ${formatRouteSummary(this.route)}`));
      lines.push("");
    }
    const barWidth = Math.max(1, Math.min(24, width - 8));
    for (const card of this.cards) {
      lines.push(...formatCard(card).split("\n").map((line, index) => {
        if (index === 0) return this.theme.fg("accent", this.theme.bold(line));
        if (line.includes("[EXPIRES WITHIN 24H]") || line.includes("[EXPIRED]")) return this.theme.fg("warning", line);
        return line;
      }));
      for (const window of card.windows) {
        const remaining = remainingPercent(card, window);
        if (remaining !== null) {
          lines.push(progressBar(themeOr(this.theme), remaining / 100, barWidth, windowLabel(window)));
        } else if (typeof window.limit === "number" && window.limit > 0 && typeof window.amount === "number") {
          const ratio = Math.max(0, window.limit - window.amount) / window.limit;
          lines.push(progressBar(this.theme, ratio, barWidth, windowLabel(window)));
        }
      }
      lines.push("");
    }
    if (!this.cards.length) {
      lines.push("No Magpie quota data available.");
    }
    this.viewportHeight = Math.max(1, (process.stdout.rows || 24) - 10);
    this.lineCount = lines.length;
    this.offset = Math.min(this.offset, Math.max(0, lines.length - this.viewportHeight));
    const border = new DynamicBorder(text => this.theme.fg("border", text));
    const safeWidth = Math.max(1, width);
    return [
      ...border.render(width),
      this.theme.fg("accent", this.theme.bold(" magpie · Provider Quotas")),
      ...lines.slice(this.offset, this.offset + this.viewportHeight),
      this.theme.fg("dim", ` r refresh · x reset Codex · ↑/↓ scroll · esc/q close (${this.offset + 1}/${Math.max(1, lines.length)})`),
      ...border.render(width),
    ].map(line => truncateToWidth(line, safeWidth));
  }
}

function themeOr(theme: Theme): Theme {
  return theme;
}
