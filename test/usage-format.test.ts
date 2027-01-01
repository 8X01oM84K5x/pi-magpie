import { describe, expect, it } from "vitest";
import { QuotasComponent } from "../src/extensions/command-magpie/components/quotas-display.js";
import { QuotaWarnings } from "../src/extensions/quota-warnings/index.js";
import { formatStatus } from "../src/extensions/usage-status/format-status.js";
import { formatCard } from "../src/extensions/usage-tool/format.js";
import type { MagpieQuotaCard } from "../src/types/magpie.js";
import { maskEmails } from "../src/utils/privacy.js";
import { assessWindow, displayedPercent, quotaColor, remainingPercent } from "../src/utils/quotas-severity.js";

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function makeCard(
  name: string,
  windows: MagpieQuotaCard["windows"],
  extra: Partial<MagpieQuotaCard> = {},
  now = Date.now(),
): MagpieQuotaCard {
  return {
    provider: name.toLowerCase(),
    name,
    kind: "subscription",
    readAt: new Date(now).toISOString(),
    windows,
    ...extra,
  };
}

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
      mode: "classic",
    });
    expect(status).toContain("group/code → codex/gpt-test fallback(1)");
    expect(status).toContain("5h:80%");
    expect(status).toContain("resets:2");
    expect(status).toContain("low: work weekly 10%");
  });

  it("renders adaptive circular footer by default and shows percentage only when low or at risk", () => {
    const now = Date.now();
    const normal = makeCard("Claude", [
      { name: "5 hours", remaining: 80 },
      { name: "Weekly", remaining: 95 },
    ], {}, now);
    expect(formatStatus({ activeCards: [normal], now })).toBe("Claude  5h ◕  7d ●");

    const low = makeCard("Claude", [
      { name: "5 hours", remaining: 18 },
      { name: "Weekly", remaining: 80 },
    ], {}, now);
    expect(formatStatus({ activeCards: [low], now })).toBe("Claude  5h ◔ 18%  7d ◕");

    const highRisk = makeCard("Claude", [
      { name: "5 hours", remaining: 5, resetsAt: new Date(now + 38 * 60_000).toISOString() },
    ], {}, now);
    expect(formatStatus({ activeCards: [highRisk], now })).toBe("Claude  5h ◔ 5% ↻ 38m");

    const exhausted = makeCard("Claude", [
      { name: "5 hours", remaining: 0, resetsAt: new Date(now + 38 * 60_000).toISOString() },
    ], {}, now);
    expect(formatStatus({ activeCards: [exhausted], now })).toBe("Claude  5h ○ 0% ↻ 38m");
  });

  it("uses assessWindow pace risk and omits reset time when it is unknown or past", () => {
    const now = Date.now();
    // 35% used when only 10% of the 5h window has elapsed: pace alone makes it high risk.
    const paceRisk = makeCard("Claude", [
      { name: "5 hours", remaining: 65, resetsAt: new Date(now + 270 * 60_000).toISOString() },
    ], {}, now);
    expect(formatStatus({ activeCards: [paceRisk], now })).toBe("Claude  5h ◕ 65% ↻ 4h 30m");

    const noReset = makeCard("Claude", [{ name: "5 hours", remaining: 5 }], {}, now);
    expect(formatStatus({ activeCards: [noReset], now })).toBe("Claude  5h ◔ 5%");

    const pastReset = makeCard("Claude", [
      { name: "5 hours", remaining: 5, resetsAt: new Date(now - 60_000).toISOString() },
    ], {}, now);
    expect(formatStatus({ activeCards: [pastReset], now })).toBe("Claude  5h ◔ 5%");
  });

  it("maps circle levels to remaining percent boundaries", () => {
    const now = Date.now();
    const card = makeCard("Claude", [
      { name: "w0", remaining: 0 },
      { name: "w1", remaining: 1 },
      { name: "w25", remaining: 25 },
      { name: "w26", remaining: 26 },
      { name: "w50", remaining: 50 },
      { name: "w51", remaining: 51 },
      { name: "w89", remaining: 89 },
      { name: "w90", remaining: 90 },
      { name: "w100", remaining: 100 },
    ], {}, now);
    const text = formatStatus({ activeCards: [card], mode: "compact", now });
    expect(text).toContain("w0 ○ 0%");
    expect(text).toContain("w1 ◔ 1%");
    expect(text).toContain("w25 ◔ 25%");
    expect(text).toContain("w26 ◑ 26%");
    expect(text).toContain("w50 ◑ 50%");
    expect(text).toContain("w51 ◕ 51%");
    expect(text).toContain("w89 ◕ 89%");
    expect(text).toContain("w90 ● 90%");
    expect(text).toContain("w100 ● 100%");
  });

  it("keeps fractional remaining quota distinct from an exhausted window", () => {
    const card = makeCard("Claude", [{ name: "5 hours", remaining: 0.3 }, { name: "Weekly" }]);
    expect(formatStatus({ activeCards: [card] })).toBe("Claude  5h ◔ <1%  7d ?");
  });

  it("maps quota colors at 25/50 boundaries and clamps displayed percent", () => {
    expect(quotaColor(0)).toBe("error");
    expect(quotaColor(25)).toBe("error");
    expect(quotaColor(26)).toBe("warning");
    expect(quotaColor(50)).toBe("warning");
    expect(quotaColor(51)).toBe("success");
    expect(quotaColor(100)).toBe("success");

    expect(displayedPercent(80)).toBe(80);
    expect(displayedPercent(80, "remaining")).toBe(80);
    expect(displayedPercent(80, "used")).toBe(20);
    expect(displayedPercent(25, "used")).toBe(75);
    expect(displayedPercent(-5)).toBe(0);
    expect(displayedPercent(120)).toBe(100);
    expect(displayedPercent(120, "used")).toBe(0);
    expect(displayedPercent(-5, "used")).toBe(100);
  });

  it("switches footer percentages, circles, bars and low summaries to used direction", () => {
    const now = Date.now();
    const card = makeCard("Claude", [
      { name: "5 hours", remaining: 80 },
      { name: "Weekly", remaining: 20 },
    ], {}, now);

    expect(formatStatus({ activeCards: [card], quotaDisplay: "used", now }))
      .toBe("Claude  5h ◔  7d ◕ 80% used");
    expect(formatStatus({ activeCards: [card], mode: "compact", quotaDisplay: "used", now }))
      .toBe("Claude  5h ◔ 20% used  7d ◕ 80% used");
    expect(formatStatus({ activeCards: [card], mode: "minimal", quotaDisplay: "used", now }))
      .toBe("Claude  5h ◔  7d ◕");
    expect(formatStatus({ activeCards: [card], mode: "bar", quotaDisplay: "used", now }))
      .toBe("Claude  5h █░░░ 20% used  7d ███░ 80% used");

    const low = makeCard("Claude", [{ name: "5 hours", remaining: 18 }], {}, now);
    expect(formatStatus({ activeCards: [low], quotaDisplay: "used", now }))
      .toBe("Claude  5h ◕ 82% used");

    const mixed = makeCard("Claude", [
      { name: "5 hours", remaining: 100, notReadSince: new Date(now - 60_000).toISOString() },
      { name: "Weekly" },
      { name: "Daily", unlimited: true },
      { name: "Wallet", balance: 500, unit: "pts" },
    ], {}, now);
    expect(formatStatus({ activeCards: [mixed], mode: "compact", quotaDisplay: "used", now }))
      .toBe("Claude  5h ?  7d ?  1d ∞  Wallet 500 pts");
  });

  it("applies used direction to classic cards, counted amounts and low-elsewhere summary", () => {
    const now = Date.now();
    const active = makeCard("Claude", [
      { name: "5 hours", remaining: 80 },
      { name: "Usage credits", amount: 15, limit: 100, unit: "USD" },
      { name: "Credits", amount: 250, limit: 1000, unit: "credits" },
      { name: "Wallet", balance: 500, unit: "pts" },
    ], { balance: "$42.50", resets: { count: 2 } }, now);
    const low = makeCard("Claude", [{ name: "Weekly", remaining: 10 }], { alias: "work" }, now);

    const remaining = formatStatus({
      activeCards: [active],
      allCards: [active, low],
      mode: "classic",
      now,
    });
    expect(remaining).toContain("5h:80%");
    expect(remaining).toContain("Usage credits:85/100");
    expect(remaining).toContain("Credits:750/1000");
    expect(remaining).toContain("Wallet:500 pts");
    expect(remaining).toContain("bal:$42.50");
    expect(remaining).toContain("resets:2");
    expect(remaining).toContain("low: work weekly 10%");

    const used = formatStatus({
      activeCards: [active],
      allCards: [active, low],
      mode: "classic",
      quotaDisplay: "used",
      now,
    });
    expect(used).toBe(
      "Claude 5h:20% used Usage credits:15/100 used Credits:250/1000 used Wallet:500 pts bal:$42.50 resets:2 · low: work weekly 90% used",
    );
  });

  it("colors percentage values by real remaining in both directions", () => {
    const now = Date.now();
    const calls: Array<[string, string]> = [];
    const theme = {
      fg: (color: string, text: string) => {
        calls.push([color, text]);
        return text;
      },
    };
    const cases: Array<[number, string, string]> = [
      [25, "error", "◕ 75% used"],
      [26, "warning", "◕ 74% used"],
      [50, "warning", "◑ 50% used"],
      [51, "success", "◑ 49% used"],
    ];
    for (const [remaining, color, value] of cases) {
      calls.length = 0;
      const card = makeCard("Claude", [{ name: "5 hours", remaining }], {}, now);
      expect(formatStatus({ activeCards: [card], mode: "compact", quotaDisplay: "used", theme, now }))
        .toBe(`Claude  5h ${value}`);
      expect(calls).toContainEqual([color, value]);
    }

    calls.length = 0;
    const healthy = makeCard("Claude", [{ name: "5 hours", remaining: 80 }], {}, now);
    expect(formatStatus({ activeCards: [healthy], mode: "compact", theme, now }))
      .toBe("Claude  5h ◕ 80%");
    expect(calls).toContainEqual(["success", "◕ 80%"]);
  });

  it("keeps pace warnings and reset countdown based on real remaining in used mode", () => {
    const now = Date.now();
    const paceRisk = makeCard("Claude", [
      { name: "5 hours", remaining: 65, resetsAt: new Date(now + 270 * 60_000).toISOString() },
    ], {}, now);
    expect(assessWindow(paceRisk, paceRisk.windows[0]!, now).severity).toBe("high");
    expect(formatStatus({ activeCards: [paceRisk], now }))
      .toBe("Claude  5h ◕ 65% ↻ 4h 30m");
    expect(formatStatus({ activeCards: [paceRisk], quotaDisplay: "used", now }))
      .toBe("Claude  5h ◑ 35% used ↻ 4h 30m");

    const calls: Array<[string, string]> = [];
    const theme = {
      fg: (color: string, text: string) => {
        calls.push([color, text]);
        return text;
      },
    };
    expect(formatStatus({ activeCards: [paceRisk], quotaDisplay: "used", theme, now }))
      .toBe("Claude  5h ◑ 35% used ↻ 4h 30m");
    expect(calls).toContainEqual(["success", "◑ 35% used"]);
    expect(calls).toContainEqual(["dim", "↻ 4h 30m"]);
  });

  it("supports compact, minimal and bar variants", () => {
    const now = Date.now();
    const normal = makeCard("Claude", [
      { name: "5 hours", remaining: 80 },
      { name: "Weekly", remaining: 95 },
    ], {}, now);

    expect(formatStatus({ activeCards: [normal], mode: "compact", now }))
      .toBe("Claude  5h ◕ 80%  7d ● 95%");

    const minimal = formatStatus({ activeCards: [normal], mode: "minimal", now });
    expect(minimal).toBe("Claude  5h ◕  7d ●");
    expect(minimal).not.toContain("%");

    const risky = makeCard("Claude", [
      { name: "5 hours", remaining: 5, resetsAt: new Date(now + 38 * 60_000).toISOString() },
    ], {}, now);
    expect(formatStatus({ activeCards: [risky], mode: "compact", now }))
      .toBe("Claude  5h ◔ 5% ↻ 38m");
    const minimalRisk = formatStatus({ activeCards: [risky], mode: "minimal", now });
    expect(minimalRisk).toBe("Claude  5h ◔");
    expect(minimalRisk).not.toContain("↻");

    expect(formatStatus({ activeCards: [normal], mode: "bar", now }))
      .toBe("Claude  5h ███░ 80%  7d ████ 95%");
    const drained = makeCard("Claude", [
      { name: "5 hours", remaining: 0, resetsAt: new Date(now + 38 * 60_000).toISOString() },
    ], {}, now);
    expect(formatStatus({ activeCards: [drained], mode: "bar", now }))
      .toBe("Claude  5h ░░░░ 0% ↻ 38m");
  });

  it("shortens weekly and daily labels while keeping pools", () => {
    const now = Date.now();
    const card = makeCard("Claude", [
      { name: "5 hours", remaining: 95 },
      { name: "Weekly", pool: "team", remaining: 95 },
      { name: "Daily", pool: "claude", remaining: 95 },
    ], {}, now);
    expect(formatStatus({ activeCards: [card], now }))
      .toBe("Claude  5h ●  7d (team) ●  1d (claude) ●");
  });

  it("handles unknown, unread, unlimited, errors and balances/credits", () => {
    const now = Date.now();
    const unknown = makeCard("Claude", [
      { name: "5 hours", remaining: 100, notReadSince: new Date(now - 60_000).toISOString() },
      { name: "Weekly" },
      { name: "Daily", text: true, display: "opaque text" },
    ], {}, now);
    const unknownText = formatStatus({ activeCards: [unknown], now });
    expect(unknownText).toBe("Claude  5h ?  7d ?  1d ?");
    expect(unknownText).not.toContain("100%");
    expect(unknownText).not.toContain("●");

    const unlimited = makeCard("Claude", [{ name: "5 hours", unlimited: true }], {}, now);
    expect(formatStatus({ activeCards: [unlimited], now })).toBe("Claude  5h ∞");

    const failed = makeCard("Claude", [], { error: "boom" }, now);
    expect(formatStatus({ activeCards: [failed], now })).toBe("Claude: error");
    expect(formatStatus({ activeCards: [failed], now, showProvider: false })).toBe("error");

    const rich = makeCard("Claude", [
      { name: "5 hours", remaining: 80 },
      { name: "Usage credits", amount: 15, limit: 100, unit: "USD" },
      { name: "Credits", amount: 250, limit: 1000, unit: "credits" },
      { name: "Wallet", balance: 500, unit: "pts" },
    ], { balance: "$42.50", resets: { count: 2 } }, now);
    expect(formatStatus({ activeCards: [rich], now })).toBe("Claude  5h ◕");
    expect(formatStatus({ activeCards: [rich], mode: "compact", now })).toBe(
      "Claude  5h ◕ 80%  Usage credits 85/100 USD  Credits 750/1000 credits  Wallet 500 pts  bal:$42.50  resets:2",
    );
  });

  it("supports showProvider false in adaptive and classic modes", () => {
    const now = Date.now();
    const card = makeCard("Claude", [
      { name: "5 hours", remaining: 80 },
      { name: "Weekly", remaining: 95 },
    ], {}, now);
    expect(formatStatus({ activeCards: [card], now, showProvider: false })).toBe("5h ◕  7d ●");
    expect(formatStatus({ activeCards: [card], now, mode: "classic", showProvider: false }))
      .toBe("5h:80% weekly:95%");
  });

  it("keeps nonclassic footer focused with many accounts while counting extra warnings", () => {
    const now = Date.now();
    const primary = makeCard("Claude", [{ name: "5 hours", remaining: 80 }], {}, now);
    const hiddenHealthy = makeCard("Hidden", [{ name: "5 hours", remaining: 95 }], {}, now);
    const hiddenRisk = makeCard("Risky", [
      { name: "5 hours", remaining: 10 },
      { name: "Weekly", remaining: 0 },
    ], {}, now);
    const elsewhere = makeCard("Elsewhere", [{ name: "Weekly", remaining: 10 }], {}, now);

    const focused = formatStatus({
      activeCards: [primary, hiddenHealthy, hiddenRisk],
      allCards: [primary, hiddenHealthy, hiddenRisk, elsewhere],
      mode: "compact",
      now,
    });
    expect(focused).toBe("Claude  5h ◕ 80% · +2 · ⚠ 3");
    expect(focused).not.toContain("Hidden");
    expect(focused).not.toContain("Risky");
    expect(focused).not.toContain("Elsewhere");

    const noExtras = formatStatus({
      activeCards: [primary, hiddenHealthy],
      allCards: [primary, hiddenHealthy],
      mode: "compact",
      now,
    });
    expect(noExtras).toBe("Claude  5h ◕ 80% · +1");
  });

  it("preserves routes, group-off states and privacy in nonclassic modes", () => {
    const now = Date.now();
    const card = makeCard("Claude", [{ name: "5 hours", remaining: 80 }], {}, now);
    const route = {
      id: 1,
      asked: "group/code",
      model: "codex/gpt-test",
      tries: [{ model: "claude/claude-sonnet-5", status: 429 }, { model: "codex/gpt-test", status: 200 }],
      done: true,
      status: 200,
      started: now,
      duration: 50,
    };
    expect(formatStatus({
      activeCards: [card],
      modelId: "group/code",
      route,
      mode: "adaptive",
      now,
    })).toBe("group/code → codex/gpt-test fallback(1) · Claude  5h ◕");

    expect(formatStatus({
      activeCards: [card],
      modelId: "group/code",
      groupOff: { until: now + 38 * 60_000, status: 429 },
      mode: "minimal",
      now,
    })).toBe("group/code off ~38m (HTTP 429) · Claude  5h ◕");

    const privateCard = makeCard("Claude", [{ name: "5 hours", remaining: 95 }], { alias: "alice@example.com" }, now);
    const text = formatStatus({ activeCards: [privateCard], now });
    expect(text).toContain("a***@example.com");
    expect(text).not.toContain("alice@example.com");
  });

  it("applies theme colors to labels, risk values and errors", () => {
    const now = Date.now();
    const calls: Array<[string, string]> = [];
    const theme = {
      fg: (color: string, text: string) => {
        calls.push([color, text]);
        return text;
      },
    };
    const low = makeCard("Claude", [{ name: "5 hours", remaining: 18 }], {}, now);
    expect(formatStatus({ activeCards: [low], theme, now })).toBe("Claude  5h ◔ 18%");
    expect(calls).toContainEqual(["dim", "5h"]);
    expect(calls).toContainEqual(["error", "◔ 18%"]);

    calls.length = 0;
    const high = makeCard("Claude", [
      { name: "5 hours", remaining: 5, resetsAt: new Date(now + 38 * 60_000).toISOString() },
    ], {}, now);
    expect(formatStatus({ activeCards: [high], theme, now })).toBe("Claude  5h ◔ 5% ↻ 38m");
    expect(calls).toContainEqual(["error", "◔ 5%"]);
    expect(calls).toContainEqual(["dim", "↻ 38m"]);

    calls.length = 0;
    const failed = makeCard("Claude", [], { error: "boom" }, now);
    expect(formatStatus({ activeCards: [failed], theme, now })).toBe("Claude: error");
    expect(calls).toContainEqual(["warning", "Claude: error"]);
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
