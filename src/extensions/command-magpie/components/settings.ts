import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import type { MagpieSettings } from "../../../config.js";
import type { MagpieQuotaCard } from "../../../types/magpie.js";
import { formatStatus } from "../../usage-status/format-status.js";

type SectionId = "footer" | "routing" | "skills";
type SettingKey = keyof MagpieSettings;
type SettingValue = MagpieSettings[SettingKey];
type SettingDef = {
  label: string;
  description: string;
} & {
  [K in SettingKey]: MagpieSettings[K] extends boolean
    ? { key: K; options?: never }
    : { key: K; options: readonly MagpieSettings[K][] };
}[SettingKey];

const SECTIONS: ReadonlyArray<{ id: SectionId; label: string }> = [
  { id: "footer", label: "Footer" },
  { id: "routing", label: "Routing" },
  { id: "skills", label: "Skills" },
];

const SCOPE_OPTIONS = ["auto", "pi", "all"] as const;
const QUOTA_DISPLAY_HELP: Record<MagpieSettings["quotaDisplay"], string> = {
  remaining: "Footer, dashboard and bars show remaining quota. Filled gauges mean quota left; colors follow remaining.",
  used: "Footer, dashboard and bars show used quota. Filled gauges mean quota spent; colors still follow remaining.",
};
const MODE_HELP: Record<MagpieSettings["statusMode"], string> = {
  adaptive: "Show percentages when low or at risk. Add a countdown at high risk.",
  compact: "Show each circle with its remaining percentage.",
  minimal: "Show only the circles for percentage limits.",
  bar: "Show short horizontal bars and remaining percentages.",
  classic: "Show the original text layout with all active accounts.",
};

const SECTION_SETTINGS: Readonly<Record<SectionId, readonly SettingDef[]>> = {
  footer: [
    {
      key: "usageStatus",
      label: "Usage status",
      description: "Show Magpie quota status in Pi's footer.",
    },
    {
      key: "statusMode",
      label: "Status mode",
      description: "Choose the footer status layout.",
      options: ["adaptive", "compact", "minimal", "bar", "classic"],
    },
    {
      key: "showProvider",
      label: "Show provider",
      description: "Include the active provider name in the status line.",
    },
    {
      key: "quotaDisplay",
      label: "Quota display",
      description: "Show remaining or used quota percentages.",
      options: ["remaining", "used"],
    },
    {
      key: "quotaWarnings",
      label: "Quota warnings",
      description: "Warn when Magpie quotas run low.",
    },
  ],
  routing: [
    {
      key: "openaiCodex",
      label: "OpenAI Codex",
      description: "Take over Pi's openai-codex provider through Magpie.",
    },
    {
      key: "mcpRouter",
      label: "MCP router",
      description: "Register Magpie's MCP hub as a dynamic router.",
    },
    {
      key: "mcpScope",
      label: "MCP scope",
      description: "Auto prefers Pi's servers and tries all servers if Pi has none.",
      options: SCOPE_OPTIONS,
    },
  ],
  skills: [
    {
      key: "skillsRouter",
      label: "Skills router",
      description: "Expose Magpie Library skills without touching user folders.",
    },
    {
      key: "skillsMode",
      label: "Skills mode",
      description: "Router adds a compact index. Direct lists each skill separately.",
      options: ["router", "direct"],
    },
    {
      key: "skillsScope",
      label: "Skills scope",
      description: "Choose which Magpie Library skills to include.",
      options: SCOPE_OPTIONS,
    },
  ],
};

const ALL_SETTING_DEFS: readonly SettingDef[] = SECTIONS.flatMap(
  (section) => SECTION_SETTINGS[section.id],
);

function settingValueLabel(value: SettingValue): string {
  if (typeof value === "boolean") return value ? "On" : "Off";
  return value === "pi" ? "Pi only" : value[0].toUpperCase() + value.slice(1);
}

function cycleSettingValue(def: SettingDef, value: SettingValue, direction: 1 | -1): SettingValue {
  if (!def.options) return !value;
  const index = def.options.findIndex((option) => option === value);
  const next = index < 0 ? 0 : (index + direction + def.options.length) % def.options.length;
  return def.options[next] ?? value;
}

function buildPatch(initial: MagpieSettings, draft: MagpieSettings): Partial<MagpieSettings> {
  const patch: Partial<MagpieSettings> = {};
  for (const def of ALL_SETTING_DEFS) {
    if (draft[def.key] !== initial[def.key]) {
      Object.assign(patch, { [def.key]: draft[def.key] });
    }
  }
  return patch;
}

const sample: MagpieQuotaCard = {
  provider: "codex", name: "Codex", kind: "subscription",
  windows: [{ name: "5 hours", remaining: 18 }, { name: "Weekly", remaining: 93 }],
};

function renderTabs(active: SectionId, width: number, theme: Theme): string {
  const parts = SECTIONS.map((item) =>
    item.id === active
      ? theme.bold(theme.fg("accent", `▌ ${item.label}`))
      : theme.fg("muted", `  ${item.label}`),
  );
  const full = ` ${parts.join("  ")}`;
  const heading = ` ${theme.bold("Magpie")} ${theme.fg("dim", "· Global")}  ${full}`;
  if (visibleWidth(heading) <= width) return heading;
  if (visibleWidth(full) <= width) return truncateToWidth(full, width, "…");
  const index = SECTIONS.findIndex((item) => item.id === active) + 1;
  const label = SECTIONS.find((item) => item.id === active)?.label ?? "";
  return truncateToWidth(
    ` ${theme.bold(theme.fg("accent", `▌ ${label}`))} ${theme.fg("dim", `${index}/${SECTIONS.length}`)}`,
    width,
    "…",
  );
}

function renderSettingRow(
  def: SettingDef,
  selected: boolean,
  lockedReason: string | undefined,
  draft: MagpieSettings,
  width: number,
  theme: Theme,
): string[] {
  const valueText = settingValueLabel(draft[def.key]);
  const cursor = selected ? theme.fg("accent", "❯") : " ";
  const label = `  ${cursor} ${selected ? theme.bold(theme.fg("accent", def.label)) : def.label}`;
  const lockText = lockedReason !== undefined ? `locked by ${lockedReason}` : "";
  const value =
    lockedReason !== undefined
      ? `${theme.fg("dim", valueText)}  ${theme.fg("warning", `[${lockText}]`)}`
      : selected
        ? theme.fg("accent", valueText)
        : theme.fg("muted", valueText);

  const leftWidth = visibleWidth(label);
  const rightWidth = visibleWidth(value);
  if (leftWidth + 2 + rightWidth <= width) {
    const gap = Math.max(2, Math.min(24, width - rightWidth) - leftWidth);
    return [label + " ".repeat(gap) + value];
  }
  return [truncateToWidth(label, width, "…"), truncateToWidth(`    ${value}`, width, "…")];
}

function pushWrapped(lines: string[], text: string, prefix: string, width: number): void {
  if (!text) return;
  const available = Math.max(1, width - visibleWidth(prefix));
  for (const line of wrapTextWithAnsi(text, available)) {
    lines.push(truncateToWidth(`${prefix}${line}`, width, "…"));
  }
}

function helpText(width: number): string {
  const full =
    "↑/↓ move · ←/→/space change · Tab/Shift+Tab section · Enter save · Esc cancel";
  if (visibleWidth(` ${full}`) <= width) return ` ${full}`;
  const compact = "↑↓ move · ←→/space change · Tab section · Enter save · Esc cancel";
  if (visibleWidth(` ${compact}`) <= width) return ` ${compact}`;
  return " ↑↓ move · ←→ change · Tab sections · Enter save · Esc cancel";
}

export async function openSettings(
  ctx: ExtensionCommandContext,
  values: MagpieSettings,
  locked: Partial<Record<keyof MagpieSettings, string>>,
): Promise<Partial<MagpieSettings> | undefined> {
  return ctx.ui.custom<Partial<MagpieSettings> | undefined>((tui, theme, keybindings, done) => {
    const draft: MagpieSettings = { ...values };
    let section: SectionId = "footer";
    let selected = 0;

    const switchSection = (step: 1 | -1): void => {
      const index = SECTIONS.findIndex((item) => item.id === section);
      const next =
        SECTIONS[(index + step + SECTIONS.length) % SECTIONS.length] ?? SECTIONS[0]!;
      section = next.id;
      selected = 0;
      tui.requestRender();
    };

    const component: Component = {
      render(width: number): string[] {
        if (width <= 0) return [];
        const border = theme.fg("border", "─".repeat(width));
        const defs = SECTION_SETTINGS[section];
        const tabs = renderTabs(section, width, theme);
        const changed = Object.keys(buildPatch(values, draft)).length;
        const badge = changed ? theme.fg("warning", `${changed} unsaved `) : "";
        const gap = width - visibleWidth(tabs) - visibleWidth(badge);
        const header = badge && gap >= 2 ? tabs + " ".repeat(gap) + badge : tabs;
        const lines: string[] = [border, header, border];
        for (const [index, def] of defs.entries()) {
          lines.push(...renderSettingRow(def, index === selected, locked[def.key], draft, width, theme));
        }

        const active = defs[selected];
        const description = active.key === "statusMode"
          ? MODE_HELP[draft.statusMode]
          : active.key === "quotaDisplay"
            ? QUOTA_DISPLAY_HELP[draft.quotaDisplay]
            : active.description;
        const details: string[] = [];
        const source = locked[active.key];
        const note = source ? `Read-only here. Set by ${source}.` : description;
        pushWrapped(details, theme.fg(source ? "warning" : "muted", note), "  ", width);
        const help: string[] = [];
        pushWrapped(help, theme.fg("dim", helpText(width).trim()), " ", width);
        const height = tui.terminal?.rows ?? 32;
        const available = height - lines.length - help.length - 4;
        if (section === "footer" && available >= 2) {
          const preview = draft.usageStatus
            ? formatStatus({
                activeCards: [sample],
                theme,
                mode: draft.statusMode,
                showProvider: draft.showProvider,
                quotaDisplay: draft.quotaDisplay,
              })
            : theme.fg("dim", "Footer hidden");
          const label = theme.bold(theme.fg("muted", "Preview"));
          if (visibleWidth(preview) + 12 <= width) lines.push("", `  ${label}   ${preview}`);
          else lines.push(`  ${label}`, `  ${preview}`);
          if (draft.usageStatus && draft.quotaDisplay === "used" && available >= 3) {
            const sampleRemaining = sample.windows[0]?.remaining ?? 0;
            lines.push(`  ${theme.fg("dim", `Sample: ${sampleRemaining}% remaining → ${100 - sampleRemaining}% used`)}`);
          }
        }
        if (lines.length + details.length + help.length + 4 <= height) {
          lines.push("", ...details);
        }
        lines.push("", ...help.slice(0, 3));
        lines.push(border);
        return lines.map((line) => truncateToWidth(line, width, "…"));
      },

      handleInput(data: string): void {
        if (keybindings.matches?.(data, "tui.select.cancel") ?? matchesKey(data, "escape")) {
          done(undefined);
          return;
        }
        if (keybindings.matches?.(data, "tui.select.confirm") ?? matchesKey(data, "enter")) {
          done(buildPatch(values, draft));
          return;
        }
        if (matchesKey(data, "shift+tab")) {
          switchSection(-1);
          return;
        }
        if (matchesKey(data, "tab")) {
          switchSection(1);
          return;
        }

        const defs = SECTION_SETTINGS[section];
        if (keybindings.matches?.(data, "tui.select.up") ?? matchesKey(data, "up")) {
          selected = (selected - 1 + defs.length) % defs.length;
          tui.requestRender();
          return;
        }
        if (keybindings.matches?.(data, "tui.select.down") ?? matchesKey(data, "down")) {
          selected = (selected + 1) % defs.length;
          tui.requestRender();
          return;
        }

        const def = defs[selected];
        if (!def) return;
        let direction: 1 | -1 | undefined;
        if (matchesKey(data, "left")) direction = -1;
        else if (matchesKey(data, "right") || matchesKey(data, "space") || data === " ") {
          direction = 1;
        }
        if (direction === undefined) return;
        if (locked[def.key] !== undefined) return;

        const next = cycleSettingValue(def, draft[def.key], direction);
        Object.assign(draft, { [def.key]: next });
        tui.requestRender();
      },

      invalidate(): void {},
    };

    return component;
  }, { blocked: { kind: "question", message: "Edit Magpie settings" } });
}
