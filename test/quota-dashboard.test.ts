import { visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerMagpieCommand } from "../src/extensions/command-magpie/command.js";
import {
  formatQuotaCards,
  quotaDisplayHeading,
  QuotasComponent,
} from "../src/extensions/command-magpie/components/quotas-display.js";
import type { UsageStore } from "../src/lib/usage.js";
import type { MagpieQuotaCard, MagpieSessionRoute } from "../src/types/magpie.js";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function makeCard(windows: MagpieQuotaCard["windows"], extra: Partial<MagpieQuotaCard> = {}): MagpieQuotaCard {
  return {
    provider: "codex",
    name: "Codex",
    kind: "subscription",
    readAt: iso(NOW - 2 * MINUTE),
    windows,
    ...extra,
  };
}

function makeTheme(): {
  theme: { fg: (color: string, text: string) => string; bold: (text: string) => string };
  calls: Array<[string, string]>;
} {
  const calls: Array<[string, string]> = [];
  return {
    calls,
    theme: {
      fg: (color, text) => {
        calls.push([color, text]);
        return text;
      },
      bold: (text) => text,
    },
  };
}

describe("quota dashboard", () => {
  it("renders one aligned line per quota with compact relative resets", () => {
    const card = makeCard([
      { name: "5 hours", remaining: 23, resetsAt: iso(NOW + 3 * HOUR + 44 * MINUTE) },
      { name: "Weekly", remaining: 87, resetsAt: iso(NOW + 6 * DAY + 7 * HOUR) },
    ]);
    const lines = formatQuotaCards([card], { width: 47, now: NOW });
    const first = `  ${"█".repeat(6)}${"░".repeat(18)} 5h      23% │ 3h 44m`;
    const second = `  ${"█".repeat(21)}${"░".repeat(3)} weekly  87% │ 6d 07h`;

    expect(lines).toContain(first);
    expect(lines).toContain(second);
    expect(visibleWidth(first)).toBe(47);
    expect(visibleWidth(second)).toBe(47);
    const quotaLines = lines.filter(line => line.includes("│"));
    expect(quotaLines).toHaveLength(2);
    expect(new Set(quotaLines.map(line => visibleWidth(line.slice(0, line.indexOf("│")))))).toHaveProperty("size", 1);

    const { theme } = makeTheme();
    const component = new QuotasComponent(theme as never, [card], undefined, () => {}, () => {}, "remaining");
    expect(component.render(80).join("\n")).toContain("magpie · Provider Quotas · % remaining");
    component.dispose();
  });

  it("uses the configured direction and colors fill and percentage by remaining", () => {
    expect(quotaDisplayHeading()).toBe("% remaining");
    expect(quotaDisplayHeading("used")).toBe("% used");

    const card = makeCard([{ name: "5 hours", remaining: 23, resetsAt: iso(NOW + 3 * HOUR + 44 * MINUTE) }]);

    const remainingText = formatQuotaCards([card], { width: 80, now: NOW }).join("\n");
    expect(remainingText).toContain("23%");

    const { theme, calls } = makeTheme();
    const usedText = formatQuotaCards([card], { width: 80, now: NOW, display: "used", theme }).join("\n");
    expect(usedText).toContain("77%");
    expect(usedText).toContain(`${"█".repeat(18)}${"░".repeat(6)}`);
    expect(calls).toContainEqual(["error", "█".repeat(18)]);
    expect(calls).toContainEqual(["dim", "░".repeat(6)]);
    expect(calls).toContainEqual(["error", "77%"]);

    const usedComponent = new QuotasComponent(theme as never, [card], undefined, () => {}, () => {}, "used");
    expect(usedComponent.render(80).join("\n")).toContain("magpie · Provider Quotas · % used");
    usedComponent.dispose();

    for (const [remaining, expectedColor] of [
      [51, "success"],
      [50, "warning"],
      [26, "warning"],
      [25, "error"],
      [0, "error"],
      [100, "success"],
    ] as const) {
      const probe = makeTheme();
      const probeCard = makeCard([{ name: "5 hours", remaining }]);
      const text = formatQuotaCards([probeCard], { width: 80, now: NOW, theme: probe.theme }).join("\n");
      expect(text).toContain(`${remaining}%`);
      expect(probe.calls.some(([color, value]) => color === expectedColor && value === `${remaining}%`)).toBe(true);
    }
  });

  it("shows compact relative timestamps only", () => {
    const card = makeCard(
      [
        { name: "5 hours", remaining: 60, resetsAt: iso(NOW + HOUR + 5 * MINUTE) },
        { name: "Weekly", remaining: 87, resetsAt: iso(NOW + 6 * DAY + 7 * HOUR) },
        {
          name: "Wallet",
          balance: 500,
          unit: "pts",
          runsOutAt: iso(NOW + 2 * DAY + 3 * HOUR),
        },
      ],
      {
        user: "alice@example.com",
        balanceSplit: [{ label: "Bonus", balance: 12, unit: "USD", expiresAt: iso(NOW + 5 * HOUR) }],
        resets: { count: 1, each: [{ id: "c1", until: iso(NOW + 2 * HOUR + 5 * MINUTE) }] },
      },
    );
    const text = formatQuotaCards([card], { width: 100, now: NOW }).join("\n");

    expect(text).toContain("Account: a***@example.com");
    expect(text).toContain("Read: 2m ago");
    expect(text).toContain("1h 05m");
    expect(text).toContain("6d 07h");
    expect(text).toContain("expires 2d 03h");
    expect(text).toContain("expires 5h 00m");
    expect(text).toContain("Reset c1: expires 2h 05m [EXPIRES WITHIN 24H]");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(text).not.toMatch(/T\d{2}:\d{2}:\d{2}/);
  });

  it("keeps masked info, special quota cases, errors, reset credits and route controls", () => {
    const card: MagpieQuotaCard = {
      provider: "claude",
      name: "Claude",
      kind: "subscription",
      plan: "max",
      alias: "Work",
      user: "bob@example.com",
      readAt: iso(NOW - 30_000),
      windows: [
        { name: "5 hours", remaining: 60, resetsAt: iso(NOW + 3 * HOUR) },
        { name: "Unlimited", unlimited: true },
        { name: "Unread", remaining: 100, notReadSince: iso(NOW - 90 * MINUTE) },
        { name: "Opaque", text: true, display: "opaque text" },
        { name: "Usage credits", amount: 15, limit: 100, unit: "USD", resetsAt: iso(NOW + 5 * HOUR) },
        { name: "Credits", amount: 250, limit: 1000, unit: "credits", runsOutAt: iso(NOW + 2 * DAY) },
        { name: "Wallet", balance: 500, unit: "pts", balanceText: "500 pts left", runsOutAt: iso(NOW + DAY) },
      ],
      balance: "$42.50",
      balanceSplit: [{ label: "Bonus", amount: 10, unit: "USD", expiresAt: iso(NOW + 4 * HOUR) }],
      resets: {
        count: 2,
        each: [
          { id: "c1", until: iso(NOW + 2 * HOUR + 5 * MINUTE) },
          { id: "c2", until: iso(NOW + 3 * DAY) },
        ],
      },
    };
    const failed = makeCard([], { name: "Broken", error: "boom" });
    const readFailed = makeCard([{ name: "5 hours", remaining: 90 }], { name: "Stale", readError: "timeout" });
    const empty = makeCard([], { name: "Empty" });
    const windowResets = makeCard([{ name: "5 hours", remaining: 90 }], {
      name: "WindowReset",
      resets: { count: 3, byWindow: true, fiveHour: 1, weekly: 2 },
    });

    const text = formatQuotaCards([card, failed, readFailed, empty, windowResets], { width: 120, now: NOW }).join("\n");

    expect(text).toContain("Work (claude, subscription, max)");
    expect(text).toContain("Account: b***@example.com");
    expect(text).toContain("Unlimited");
    expect(text).toContain("unlimited");
    expect(text).toContain("reset passed 1h 30m ago; usage unread until next request/refresh");
    expect(text).toContain("opaque text");
    expect(text).toContain("85 / 100 USD left");
    expect(text).toContain("750 / 1000 credits left");
    expect(text).toContain("500 pts left");
    expect(text).toContain("Balance: $42.50");
    expect(text).toContain("Bonus: 10 USD; expires 4h 00m");
    expect(text).toContain("Usage limit resets: 2 available (redeem from /magpie quota reset)");
    expect(text).toContain("Reset c1: expires 2h 05m [EXPIRES WITHIN 24H]");
    expect(text).toContain("Reset c2: expires 3d 00h");
    expect(text).toContain("Status: error — boom");
    expect(text).toContain("Last read error: timeout");
    expect(text).toContain("no quota windows reported");
    expect(text).toContain("Usage limit resets: 1 5h, 2 weekly (redeem on vendor page)");
    expect(text).not.toContain("left (");
    expect(text).not.toContain("projected");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

    const usedText = formatQuotaCards([card], { width: 120, now: NOW, display: "used" }).join("\n");
    expect(usedText).toContain("15 / 100 USD used");
    expect(usedText).toContain("250 / 1000 credits used");

    const route: MagpieSessionRoute = {
      id: 1,
      asked: "group/code",
      model: "codex/gpt-test",
      tries: [{ model: "codex/gpt-test", status: 200 }],
      done: true,
      status: 200,
      started: NOW,
      duration: 50,
    };
    const { theme } = makeTheme();
    const component = new QuotasComponent(theme as never, [card], route, () => {}, () => {}, "used");
    const rendered = component.render(100).join("\n");
    expect(rendered).toContain("Last route:");
    expect(rendered).toContain("group/code → codex/gpt-test");
    expect(rendered).toContain("r refresh · x reset Codex · ↑/↓ scroll · esc/q close");
    component.dispose();
  });

  it("shortens then omits bars on narrow widths while keeping percentage, countdown and wide labels", () => {
    const card = makeCard([
      { name: "5 hours", remaining: 23, resetsAt: iso(NOW + 3 * HOUR + 44 * MINUTE) },
      { name: "Weekly", remaining: 87, resetsAt: iso(NOW + 6 * DAY + 7 * HOUR) },
    ]);

    for (const width of [80, 50, 47, 40, 35, 30, 28, 24, 20, 18]) {
      const lines = formatQuotaCards([card], { width, now: NOW });
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      const quotaText = lines.filter(line => line.includes("│")).join("\n");
      expect(quotaText).toContain("23%");
      expect(quotaText).toContain("3h 44m");
      expect(quotaText).toContain("87%");
      expect(quotaText).toContain("6d 07h");
      if (width <= 28) {
        expect(quotaText).not.toContain("█");
        expect(quotaText).not.toContain("░");
      }
      if (width >= 40) expect(quotaText).toContain("█");
    }

    const full = formatQuotaCards([card], { width: 80, now: NOW }).join("\n");
    expect(full).toContain(`${"█".repeat(6)}${"░".repeat(18)}`);
    expect(full).toContain(`${"█".repeat(21)}${"░".repeat(3)}`);

    const shortBarLine = formatQuotaCards([card], { width: 35, now: NOW })
      .find(line => line.includes("5h"))!;
    const shortBar = shortBarLine.match(/[█░]+/)![0];
    expect(visibleWidth(shortBar)).toBeGreaterThan(0);
    expect(visibleWidth(shortBar)).toBeLessThan(24);

    const wideLabelCard = makeCard([
      {
        name: "Weekly",
        pool: "very-long-pool-name",
        remaining: 23,
        resetsAt: iso(NOW + 3 * HOUR + 44 * MINUTE),
      },
    ]);
    for (const width of [80, 60, 40, 30, 20]) {
      const lines = formatQuotaCards([wideLabelCard], { width, now: NOW });
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      const quotaLine = lines.find(line => line.includes("23%"))!;
      expect(quotaLine).toContain("23%");
      expect(quotaLine).toContain("3h 44m");
    }
  });

  it("uses compact relative dashboard output for non-TUI /magpie quota with the configured setting", async () => {
    let handler!: (args: string, ctx: unknown) => Promise<void>;
    const pi = {
      registerCommand(_name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        handler = command.handler;
      },
    } as unknown as ExtensionAPI;
    const now = Date.now();
    const card: MagpieQuotaCard = {
      provider: "codex",
      name: "Codex",
      kind: "subscription",
      readAt: iso(now - MINUTE),
      windows: [{ name: "5 hours", remaining: 23, resetsAt: iso(now + 3 * HOUR + 44 * MINUTE) }],
    };
    const store = {
      client: { config: { quotaDisplay: "used" } },
      get: async () => [card],
      refresh: async () => [card],
    } as unknown as UsageStore;
    registerMagpieCommand(pi, {
      store,
      groups: new Map(),
      getRoute: () => undefined,
      setCodexEnabled: vi.fn(),
      onStateChanged: vi.fn(),
    });

    const notify = vi.fn();
    await handler("quota", { hasUI: false, mode: "print", cwd: process.cwd(), ui: { notify } });

    expect(notify).toHaveBeenCalledOnce();
    const text = notify.mock.calls[0]![0] as string;
    expect(text).toContain("Magpie quotas · % used");
    expect(text).toContain("77%");
    expect(text).toContain("3h 44m");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });
});
