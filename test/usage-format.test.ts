import { describe, expect, it } from "vitest";
import { QuotasComponent } from "../src/extensions/command-magpie/components/quotas-display.js";
import { QuotaWarnings } from "../src/extensions/quota-warnings/index.js";
import { formatStatus } from "../src/extensions/usage-status/format-status.js";
import { formatCard } from "../src/extensions/usage-tool/format.js";
import type { MagpieQuotaCard } from "../src/types/magpie.js";
import { maskEmails } from "../src/utils/privacy.js";
import { assessWindow, remainingPercent } from "../src/utils/quotas-severity.js";

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

describe("quota formatting, status, warnings and dashboard", () => {
  it("masks emails while keeping domains", () => {
    expect(maskEmails("alice@example.com and bob.smith@corp.io")).toBe("a***@example.com and b***@corp.io");
  });

  it("never treats notReadSince windows as 100% left or triggers warnings on them", () => {
    const now = Date.now();
    const card: MagpieQuotaCard = {
      provider: "codex",
      name: "Codex",
      kind: "subscription",
      user: "alice@example.com",
      readAt: new Date(now).toISOString(),
      windows: [{
        name: "5 hours",
        used: 0,
        remaining: 100,
        notReadSince: new Date(now - 60_000).toISOString(),
      }],
    };
    expect(remainingPercent(card, card.windows[0]!)).toBeNull();
    expect(assessWindow(card, card.windows[0]!, now).severity).toBe("none");
    expect(formatCard(card, false, now)).toContain("usage unread");
    expect(formatCard(card, false, now)).not.toContain("100% left");
    expect(new QuotaWarnings().check([card], now)).toEqual([]);
  });

  it("formats credits, wallet balances, Claude extra usage caps and Codex resets", () => {
    const now = Date.now();
    const card: MagpieQuotaCard = {
      provider: "claude",
      name: "Claude",
      kind: "subscription",
      plan: "max",
      user: "bob@example.com",
      readAt: new Date(now).toISOString(),
      windows: [
        { name: "5 hours", used: 40, remaining: 60, resetsAt: new Date(now + 3_600_000).toISOString() },
        { name: "Usage credits", amount: 15, limit: 100, unit: "USD" },
        { name: "Credits", amount: 250, limit: 1000, unit: "credits" },
        { name: "Wallet", balance: 500, unit: "pts", balanceText: "500 pts left" },
      ],
      balance: "$42.50",
    };
    const text = formatCard(card, true, now);
    expect(text).toContain("b***@example.com");
    expect(text).toContain("5h: 60% left (40% used)");
    expect(text).toContain("Usage credits: 15 / 100 USD used");
    expect(text).toContain("Credits: 750 / 1000 credits left (250 used)");
    expect(text).toContain("Wallet: 500 pts left");
    expect(text).toContain("Balance: $42.50");
    // Claude extra usage spending cap must never trigger percentage warnings.
    expect(new QuotaWarnings().check([card], now)).toEqual([]);
  });

  it("deduplicates quota warnings across local and relayed cards and enforces cooldown/escalation", () => {
    const now = Date.now();
    const warnings = new QuotaWarnings();
    const localCard: MagpieQuotaCard = {
      provider: "claude",
      name: "Claude",
      kind: "subscription",
      user: "bob@example.com",
      readAt: new Date(now).toISOString(),
      windows: [{ name: "5 hours", used: 82, remaining: 18, resetsAt: new Date(now + 3_600_000).toISOString() }],
    };
    const relayedCard: MagpieQuotaCard = {
      ...localCard,
      provider: "vps/claude",
      from: "vps",
    };

    const first = warnings.check([localCard, relayedCard], now);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("warning risk");

    // Same severity inside cooldown: suppressed.
    expect(warnings.check([localCard], now + 60_000)).toEqual([]);

    // Escalation bypasses cooldown immediately.
    const escalated: MagpieQuotaCard = {
      ...localCard,
      windows: [{ name: "5 hours", used: 95, remaining: 5, resetsAt: new Date(now + 3_600_000).toISOString() }],
    };
    const second = warnings.check([escalated], now + 120_000);
    expect(second).toHaveLength(1);
    expect(second[0]).toContain("high risk");

    // After hourly cooldown expires with a fresh reading, notify again.
    const later = now + 60 * 60_000 + 120_001;
    expect(warnings.check([{ ...escalated, readAt: new Date(later).toISOString() }], later)).toHaveLength(1);
  });

  it("renders footer status with low-elsewhere indicator and group route", () => {
    const now = Date.now();
    const active: MagpieQuotaCard = {
      provider: "codex",
      name: "Codex",
      kind: "subscription",
      readAt: new Date(now).toISOString(),
      windows: [{ name: "5 hours", used: 20, remaining: 80 }],
      resets: { count: 2 },
    };
    const low: MagpieQuotaCard = {
      provider: "claude",
      name: "Claude",
      kind: "subscription",
      alias: "work",
      readAt: new Date(now).toISOString(),
      windows: [{ name: "Weekly", used: 90, remaining: 10 }],
    };
    const status = formatStatus({
      activeCards: [active],
      allCards: [active, low],
      modelId: "group/code",
      route: {
        id: 1,
        asked: "group/code",
        model: "codex/gpt-test",
        tries: [{ model: "claude/claude-sonnet-5", status: 429 }, { model: "codex/gpt-test", status: 200 }],
        done: true,
        status: 200,
        started: now,
        duration: 50,
      },
      now,
    });
    expect(status).toContain("group/code → codex/gpt-test fallback(1)");
    expect(status).toContain("5h:80%");
    expect(status).toContain("resets:2");
    expect(status).toContain("low: work weekly 10%");
  });

  it("handles QuotasComponent keyboard actions", () => {
    const actions: string[] = [];
    const now = Date.now();
    const card: MagpieQuotaCard = {
      provider: "codex",
      name: "Codex",
      kind: "subscription",
      readAt: new Date(now).toISOString(),
      windows: [{ name: "5 hours", used: 50, remaining: 50 }],
      resets: { count: 1, each: [{ id: "c1" }] },
    };
    const component = new QuotasComponent(mockTheme as never, [card], undefined, action => actions.push(action), () => {});
    expect(component.render(80).join("\n")).toContain("magpie · Provider Quotas");
    component.handleInput("r");
    component.handleInput("x");
    component.handleInput("q");
    expect(actions).toEqual(["refresh", "reset", "close"]);
  });
});
