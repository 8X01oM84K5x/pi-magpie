import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { MagpieSettings } from "../src/config.js";
import { openSettings } from "../src/extensions/command-magpie/components/settings.js";
import { formatStatus } from "../src/extensions/usage-status/format-status.js";
import type { MagpieQuotaCard } from "../src/types/magpie.js";

interface SettingsComponent extends Component {
  handleInput(data: string): void;
}

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const KEYS = {
  tab: "\t",
  shiftTab: "\x1b[Z",
  escape: "\x1b",
  enter: "\r",
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  space: " ",
} as const;

function baseValues(overrides: Partial<MagpieSettings> = {}): MagpieSettings {
  return {
    usageStatus: true,
    statusMode: "adaptive",
    showProvider: true,
    quotaDisplay: "remaining",
    quotaWarnings: true,
    openaiCodex: true,
    mcpRouter: true,
    mcpScope: "auto",
    skillsRouter: true,
    skillsMode: "router",
    skillsScope: "auto",
    ...overrides,
  };
}

function sampleCard(): MagpieQuotaCard {
  return {
    provider: "codex",
    name: "Codex",
    kind: "subscription",
    windows: [
      { name: "5 hours", used: 82, remaining: 18 },
      { name: "Weekly", used: 7, remaining: 93 },
    ],
  };
}

function openHarness(
  values: MagpieSettings,
  locked: Partial<Record<keyof MagpieSettings, string>> = {},
) {
  let component: SettingsComponent | undefined;
  const ctx = {
    ui: {
      custom<T>(
        factory: (
          tui: TUI,
          customTheme: Theme,
          keybindings: unknown,
          done: (result: T) => void,
        ) => Component,
      ): Promise<T> {
        return new Promise<T>((resolve) => {
          const tui = { requestRender: () => {} } as unknown as TUI;
          component = factory(tui, theme, {}, (result) => resolve(result)) as SettingsComponent;
        });
      },
    },
  } as unknown as ExtensionCommandContext;
  const result = openSettings(ctx, values, locked);
  return {
    result,
    component(): SettingsComponent {
      if (!component) throw new Error("settings component was not created");
      return component;
    },
    render(width = 96): string {
      return this.component().render(width).join("\n");
    },
  };
}

describe("Magpie settings TUI", () => {
  it("renders Footer tabs and a live formatStatus example preview", async () => {
    const harness = openHarness(baseValues());
    const initial = harness.render();
    expect(initial).toContain("Footer");
    expect(initial).toContain("Routing");
    expect(initial).toContain("Skills");
    expect(initial).toContain("Usage status");
    expect(initial).toContain("Status mode");
    expect(initial).toContain("Adaptive");
    expect(initial).toContain("Show provider");
    expect(initial).toContain("Quota display");
    expect(initial).toContain("Remaining");
    expect(initial).toContain("Quota warnings");
    expect(initial).toContain("Preview");

    const adaptive = formatStatus({
      activeCards: [sampleCard()],
      theme,
      mode: "adaptive",
      showProvider: true,
    });
    expect(adaptive).toContain("5h");
    expect(adaptive).toContain("18%");
    expect(initial).toContain(adaptive);

    const view = harness.component();
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.right);
    const compact = formatStatus({
      activeCards: [sampleCard()],
      theme,
      mode: "compact",
      showProvider: true,
    });
    expect(harness.render()).toContain(compact);

    view.handleInput(KEYS.down);
    view.handleInput(KEYS.space);
    const hiddenProvider = formatStatus({
      activeCards: [sampleCard()],
      theme,
      mode: "compact",
      showProvider: false,
    });
    expect(hiddenProvider).not.toContain("Codex");
    expect(harness.render()).toContain(hiddenProvider);

    view.handleInput(KEYS.escape);
    await expect(harness.result).resolves.toBeUndefined();
  });

  it("cycles quota display with a live inverted preview", async () => {
    const harness = openHarness(baseValues());
    const remaining = formatStatus({
      activeCards: [sampleCard()],
      theme,
      mode: "adaptive",
      showProvider: true,
      quotaDisplay: "remaining",
    });
    expect(remaining).toContain("18%");
    expect(harness.render()).toContain(remaining);

    const view = harness.component();
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.down);
    expect(harness.render()).toContain("Quota display");
    expect(harness.render()).toContain("Remaining");
    view.handleInput(KEYS.right);

    const used = formatStatus({
      activeCards: [sampleCard()],
      theme,
      mode: "adaptive",
      showProvider: true,
      quotaDisplay: "used",
    });
    expect(used).toContain("82% used");
    const rendered = harness.render();
    expect(rendered).toContain("Used");
    expect(rendered).toContain(used);
    expect(rendered).toContain("18% remaining → 82% used");

    for (const width of [60, 24, 12, 1]) {
      for (const line of view.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    view.handleInput(KEYS.enter);
    await expect(harness.result).resolves.toEqual({ quotaDisplay: "used" });
  });

  it("ignores quota display changes when the project locks it", async () => {
    const values = baseValues();
    const harness = openHarness(values, { quotaDisplay: ".pi/magpie.json" });
    const view = harness.component();
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.down);
    expect(harness.render(100)).toContain("locked by .pi/magpie.json");
    view.handleInput(KEYS.right);
    view.handleInput(KEYS.space);
    const rendered = harness.render(100);
    expect(rendered).toContain("Quota display");
    expect(rendered).toContain("Remaining");
    expect(rendered).not.toContain("Used");
    view.handleInput(KEYS.enter);
    await expect(harness.result).resolves.toEqual({});
  });

  it("moves between sections and rows, cycles values, and saves only changed keys", async () => {
    const values = baseValues();
    const original = structuredClone(values);
    const locked = {};
    const originalLocked = { ...locked };
    const harness = openHarness(values, locked);
    const view = harness.component();

    view.handleInput(KEYS.tab);
    const routing = harness.render();
    expect(routing).toContain("OpenAI Codex");
    expect(routing).toContain("MCP router");
    expect(routing).not.toContain("Preview");

    view.handleInput(KEYS.down);
    view.handleInput(KEYS.down);
    expect(harness.render()).toContain("Auto");
    view.handleInput(KEYS.right);
    expect(harness.render()).toContain("Pi only");
    view.handleInput(KEYS.left);
    view.handleInput(KEYS.left);
    expect(harness.render()).toContain("All");

    view.handleInput(KEYS.tab);
    const skills = harness.render();
    expect(skills).toContain("Skills router");
    expect(skills).toContain("Router");
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.space);
    expect(harness.render()).toContain("Direct");

    view.handleInput(KEYS.shiftTab);
    expect(harness.render()).toContain("MCP scope");
    view.handleInput(KEYS.shiftTab);
    expect(harness.render()).toContain("Usage status");
    view.handleInput(KEYS.up);
    view.handleInput(KEYS.space);
    expect(harness.render()).toContain("Quota warnings");

    view.handleInput(KEYS.enter);
    await expect(harness.result).resolves.toEqual({
      mcpScope: "all",
      skillsMode: "direct",
      quotaWarnings: false,
    });
    expect(values).toEqual(original);
    expect(locked).toEqual(originalLocked);
  });

  it("returns an empty patch when Enter saves without changes", async () => {
    const harness = openHarness(baseValues());
    harness.component().handleInput(KEYS.enter);
    await expect(harness.result).resolves.toEqual({});
  });

  it("previews a hidden footer and tracks unsaved changes across tabs", async () => {
    const harness = openHarness(baseValues());
    const view = harness.component();
    view.handleInput(KEYS.space);
    expect(harness.render()).toContain("Footer hidden");
    expect(harness.render()).not.toContain("5h");
    view.handleInput(KEYS.tab);
    expect(harness.render()).toContain("1 unsaved");
    view.handleInput(KEYS.shiftTab);
    view.handleInput(KEYS.space);
    expect(harness.render()).not.toContain("unsaved");
    view.handleInput(KEYS.enter);
    await expect(harness.result).resolves.toEqual({});
  });

  it("shows lock sources and ignores edit keys on locked rows", async () => {
    const values = baseValues();
    const locked: Partial<Record<keyof MagpieSettings, string>> = {
      mcpRouter: "MAGPIE_MCP env",
      mcpScope: ".pi/magpie.json",
    };
    const originalLocked = { ...locked };
    const harness = openHarness(values, locked);
    const view = harness.component();

    view.handleInput(KEYS.tab);
    const routing = harness.render(100);
    expect(routing).toContain("locked by MAGPIE_MCP env");
    expect(routing).toContain("locked by .pi/magpie.json");

    view.handleInput(KEYS.down);
    view.handleInput(KEYS.space);
    view.handleInput(KEYS.right);
    view.handleInput(KEYS.left);
    expect(harness.render(100)).toContain("locked by MAGPIE_MCP env");

    view.handleInput(KEYS.down);
    view.handleInput(KEYS.right);
    view.handleInput(KEYS.space);
    const afterScopeKeys = harness.render(100);
    expect(afterScopeKeys).toContain("MCP scope");
    expect(afterScopeKeys).toContain("Auto");

    view.handleInput(KEYS.up);
    view.handleInput(KEYS.up);
    view.handleInput(KEYS.space);
    view.handleInput(KEYS.enter);
    await expect(harness.result).resolves.toEqual({ openaiCodex: false });
    expect(locked).toEqual(originalLocked);
    expect(values).toEqual(baseValues());
  });

  it("keeps every rendered line within narrow widths", async () => {
    const harness = openHarness(baseValues());
    const view = harness.component();
    for (const width of [60, 32, 24, 12, 4, 1]) {
      const lines = view.render(width);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    const narrow = harness.render(24);
    expect(narrow).toContain("Footer");
    expect(narrow).toContain("Usage status");

    view.handleInput(KEYS.tab);
    const narrowRouting = harness.render(24);
    expect(narrowRouting).toContain("Routing");
    expect(narrowRouting).toContain("MCP router");

    view.handleInput(KEYS.escape);
    await expect(harness.result).resolves.toBeUndefined();
  });
});
