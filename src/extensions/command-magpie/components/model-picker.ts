import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { fuzzyMatch, SelectList, Text } from "@earendil-works/pi-tui";
import { formatGroupOff, type GroupOff } from "../../../lib/groups.js";

/** Moves an exhausted routing group below similar matches; a clearly better match still comes first. */
const OFF_PENALTY = 50;

export interface PickerItem {
  value: string;
  label: string;
  description?: string;
  model: ReturnType<ExtensionCommandContext["modelRegistry"]["getAvailable"]>[number];
  state?: GroupOff;
  score: number;
}

export function rankModels(
  models: ReturnType<ExtensionCommandContext["modelRegistry"]["getAvailable"]>,
  query: string,
  groupOff: (id: string) => GroupOff | undefined,
  now = Date.now(),
): PickerItem[] {
  const tokens = query.trim().split(/[\s/]+/).filter(Boolean);
  const all: PickerItem[] = [];
  for (const model of models) {
    const state = groupOff(model.id);
    const label = `${model.id}${state ? ` · ${formatGroupOff(state, now)}` : ""}`;
    const searchText = `magpie/${model.id} ${model.name}`;
    let score = 0;
    let matched = true;
    for (const token of tokens) {
      const result = fuzzyMatch(token, searchText);
      if (!result.matches) {
        matched = false;
        break;
      }
      score += result.score;
    }
    if (!matched) continue;
    if (state) score += OFF_PENALTY;
    all.push({
      value: model.id,
      label,
      description: model.name !== model.id ? model.name : undefined,
      model,
      state,
      score,
    });
  }
  if (tokens.length) {
    all.sort((a, b) => a.score - b.score || a.value.localeCompare(b.value));
  }
  return all;
}

export async function pickMagpieModel(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  query: string,
  groupOff: (id: string) => GroupOff | undefined,
): Promise<void> {
  try {
    await ctx.modelRegistry.refresh({ providers: ["magpie"], allowNetwork: true });
  } catch {
    await ctx.modelRegistry.refresh({ providers: ["magpie"], allowNetwork: false });
  }
  const configError = ctx.modelRegistry.getError();
  if (configError && ctx.hasUI) ctx.ui.notify(configError, "warning");

  const models = ctx.modelRegistry.getAvailable().filter(model => model.provider === "magpie");
  const trimmed = query.trim();
  const exact = trimmed ? models.find(model => model.id === trimmed || `magpie/${model.id}` === trimmed) : undefined;
  if (exact) {
    const state = groupOff(exact.id);
    if (state) {
      ctx.ui.notify(`Magpie ${exact.id} is ${formatGroupOff(state)}. Run /magpie groups recheck to try again.`, "warning");
      return;
    }
    const ok = await pi.setModel(exact);
    ctx.ui.notify(ok ? `Switched to magpie/${exact.id}` : `Failed to switch to magpie/${exact.id}`, ok ? "info" : "error");
    return;
  }

  const items = rankModels(models, trimmed, groupOff);
  if (!items.length) {
    ctx.ui.notify("No Magpie models match. Run /magpie refresh or /model to see all providers.", "warning");
    return;
  }
  if (!ctx.hasUI) {
    ctx.ui.notify(items.map(item => item.label).join("\n"), "info");
    return;
  }

  let selected: string | undefined;
  if (ctx.mode === "tui") {
    selected = await ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
      const title = new Text(theme.fg("accent", "Select a Magpie model"), 0, 0);
      let capacity = 0;
      let list: SelectList | undefined;
      return {
        render(width) {
          const heading = title.render(width);
          const rows = Math.max(1, tui.terminal.rows - heading.length - 2);
          if (!list || capacity !== rows) {
            const current = list?.getSelectedItem()?.value ?? (ctx.model?.provider === "magpie" ? ctx.model.id : undefined);
            capacity = rows;
            list = new SelectList(items, rows, {
              selectedPrefix: text => theme.fg("accent", text),
              selectedText: text => theme.fg("accent", text),
              description: text => theme.fg("muted", text),
              scrollInfo: text => theme.fg("dim", text),
              noMatch: text => text,
            });
            list.setSelectedIndex(Math.max(0, items.findIndex(item => item.value === current)));
            list.onSelect = item => done(item.value);
            list.onCancel = () => done(undefined);
          }
          return [...heading, ...list.render(width)];
        },
        handleInput(data) {
          list?.handleInput(data);
          tui.requestRender();
        },
        invalidate() {},
      };
    });
  } else {
    const choice = await ctx.ui.select("Select a Magpie model", items.map(item => item.label));
    selected = items.find(item => item.label === choice)?.value;
  }

  if (!selected) return;
  const chosen = items.find(item => item.value === selected);
  if (!chosen) return;
  if (chosen.state) {
    ctx.ui.notify(`Magpie ${chosen.value} is ${formatGroupOff(chosen.state)}. Run /magpie groups recheck to try again.`, "warning");
    return;
  }
  const ok = await pi.setModel(chosen.model);
  if (!ok) ctx.ui.notify(`Failed to switch to magpie/${chosen.value}`, "error");
}
