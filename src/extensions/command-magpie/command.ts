import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { fuzzyMatch, type AutocompleteItem } from "@earendil-works/pi-tui";
import { loadSettings, saveSettings, setRuntimeOverrides } from "../../config.js";
import { isCodexProvider } from "../../lib/client.js";
import { formatGroupOff, getGroupOff, isGroup, recordGroupResponse, type Groups } from "../../lib/groups.js";
import type { McpRouterController } from "../../lib/mcp-router.js";
import type { SkillRouterController } from "../../lib/skill-router.js";
import { matchesCard, type UsageStore } from "../../lib/usage.js";
import { runCodexReset } from "../../providers/codex-resets.js";
import type { MagpieQuotaCard, MagpieSessionRoute } from "../../types/magpie.js";
import { maskEmails } from "../../utils/privacy.js";
import { pickMagpieModel } from "./components/model-picker.js";
import { formatQuotaCards, quotaDisplayHeading, QuotasComponent, type DashboardAction } from "./components/quotas-display.js";
import { openSettings } from "./components/settings.js";

const SUBCOMMANDS: Array<{ name: string; description: string }> = [
  { name: "quota", description: "Show quotas, credits, balances, and resets (alias: usage)" },
  { name: "model", description: "Live-refresh and pick a Magpie model" },
  { name: "refresh", description: "Refresh Magpie models, quotas, MCP router, and skills" },
  { name: "groups", description: "Show routing group status or recheck groups" },
  { name: "codex", description: "Inspect or toggle openai-codex takeover (status|on|off)" },
  { name: "mcp", description: "Inspect or manage Magpie MCP router (status|on|off|reconnect|pi|all)" },
  { name: "skills", description: "Inspect or manage Magpie skills router (status|on|off|refresh|router|direct|pi|all)" },
  { name: "settings", description: "Configure the quota footer, warnings, routing and skills" },
];

export interface MagpieCommandDeps {
  store: UsageStore;
  groups: Groups;
  mcpRouter?: McpRouterController;
  skillRouter?: SkillRouterController;
  getRoute: () => MagpieSessionRoute | undefined;
  setCodexEnabled: (enabled: boolean, ctx: ExtensionCommandContext) => Promise<string>;
  onStateChanged: (ctx: ExtensionCommandContext) => void;
}

function cardFilterSuggestions(cards: MagpieQuotaCard[]): string[] {
  const values = new Set<string>();
  for (const card of cards) {
    values.add(card.provider);
    if (card.alias) values.add(card.alias);
    if (card.kind) values.add(card.kind);
    if (isCodexProvider(card.provider)) values.add("openai-codex");
  }
  return [...values].sort();
}

export function buildArgumentCompletions(
  prefix: string,
  deps: Pick<MagpieCommandDeps, "store">,
): AutocompleteItem[] | null {
  const hasTrailingSpace = /\s$/.test(prefix);
  const tokens = prefix.trimStart().split(/\s+/).filter(Boolean);
  if (!tokens.length) {
    return SUBCOMMANDS.map(sub => ({
      value: `${sub.name} `,
      label: sub.name,
      description: sub.description,
    }));
  }

  const [rawSub, second, third, ...rest] = tokens;
  if (rest.length > 0) return null;
  const sub = rawSub!.toLowerCase();

  // Completing the first token (subcommand name)
  if (tokens.length === 1 && !hasTrailingSpace) {
    const matches = SUBCOMMANDS
      .filter(entry => entry.name.startsWith(sub))
      .map(entry => ({
        value: `${entry.name} `,
        label: entry.name,
        description: entry.description,
      }));
    return matches.length ? matches : null;
  }

  // Completing level 2 (and level 3 for quota/usage)
  if (sub === "quota" || sub === "usage") {
    if (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace)) {
      const part = (second ?? "").toLowerCase();
      const items: AutocompleteItem[] = [
        { value: `${rawSub} refresh`, label: "refresh", description: "Refresh quotas from Magpie" },
        { value: `${rawSub} reset`, label: "reset", description: "Redeem a Codex reset credit" },
        ...cardFilterSuggestions(deps.store.snapshot).map(value => ({
          value: `${rawSub} ${value}`,
          label: value,
          description: "Filter by provider/kind/alias",
        })),
      ].filter(item => item.label.toLowerCase().startsWith(part));
      return items.length ? items : null;
    }
    if (second === "refresh" || second === "reset") {
      const part = (third ?? "").toLowerCase();
      const items = cardFilterSuggestions(deps.store.snapshot)
        .filter(value => value.toLowerCase().startsWith(part))
        .map(value => ({ value: `${rawSub} ${second} ${value}`, label: value }));
      return items.length ? items : null;
    }
    return null;
  }

  if (sub === "model") {
    const query = prefix.trimStart().slice(rawSub!.length).trim();
    const models = deps.store.client.catalog;
    const scored = models
      .map(model => {
        const display = model.magpie_label || model.display_name || model.name || model.id;
        if (!query) return { model, display, score: 0 };
        const match = fuzzyMatch(query, `${model.id} ${display}`);
        return match.matches ? { model, display, score: match.score } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort((a, b) => a.score - b.score || a.model.id.localeCompare(b.model.id))
      .slice(0, 30);
    return scored.length
      ? scored.map(({ model, display }) => ({
          value: `${rawSub} ${model.id}`,
          label: model.id,
          description: display !== model.id ? display : undefined,
        }))
      : null;
  }

  if (sub === "groups") {
    if (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace)) {
      const part = (second ?? "").toLowerCase();
      const items = [{ value: `${rawSub} recheck`, label: "recheck", description: "Probe all routing groups" }]
        .filter(item => item.label.startsWith(part));
      return items.length ? items : null;
    }
    return null;
  }

  if (sub === "codex") {
    if (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace)) {
      const part = (second ?? "").toLowerCase();
      const items = [
        { value: `${rawSub} status`, label: "status", description: "Show openai-codex takeover status" },
        { value: `${rawSub} on`, label: "on", description: "Route openai-codex through Magpie" },
        { value: `${rawSub} off`, label: "off", description: "Restore Pi's own openai-codex provider" },
      ].filter(item => item.label.startsWith(part));
      return items.length ? items : null;
    }
    return null;
  }

  if (sub === "mcp") {
    if (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace)) {
      const part = (second ?? "").toLowerCase();
      const items = [
        { value: `${rawSub} status`, label: "status", description: "Show Magpie MCP router status" },
        { value: `${rawSub} on`, label: "on", description: "Enable Magpie MCP router for this session" },
        { value: `${rawSub} off`, label: "off", description: "Disable Magpie MCP router for this session" },
        { value: `${rawSub} reconnect`, label: "reconnect", description: "Re-probe and reconnect Magpie MCP hub" },
        { value: `${rawSub} pi`, label: "pi", description: "Use /mcp/magpie/hub/pi endpoint" },
        { value: `${rawSub} all`, label: "all", description: "Use /mcp/magpie/hub (all servers)" },
      ].filter(item => item.label.startsWith(part));
      return items.length ? items : null;
    }
    return null;
  }

  if (sub === "skills") {
    if (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace)) {
      const part = (second ?? "").toLowerCase();
      const items = [
        { value: `${rawSub} status`, label: "status", description: "Show Magpie skills router status" },
        { value: `${rawSub} on`, label: "on", description: "Enable Magpie skills router for this session" },
        { value: `${rawSub} off`, label: "off", description: "Disable Magpie skills router for this session" },
        { value: `${rawSub} refresh`, label: "refresh", description: "Force refresh skills from Magpie" },
        { value: `${rawSub} router`, label: "router", description: "Compact magpie-skills index + /skill:* stubs" },
        { value: `${rawSub} direct`, label: "direct", description: "Expose every skill directly" },
        { value: `${rawSub} pi`, label: "pi", description: "Only include skills assigned to Pi" },
        { value: `${rawSub} all`, label: "all", description: "Include all skills in Magpie Library" },
      ].filter(item => item.label.startsWith(part));
      return items.length ? items : null;
    }
    return null;
  }

  return null;
}

async function resetUsage(
  store: UsageStore,
  cards: MagpieQuotaCard[],
  ctx: ExtensionCommandContext,
): Promise<void> {
  const candidates = cards.filter(card => card.resets && card.resets.count > 0 && !card.resets.byWindow);
  if (!candidates.length) {
    ctx.ui.notify("No Codex accounts with available reset credits.", "warning");
    return;
  }
  let selected = candidates[0]!;
  if (candidates.length > 1) {
    const choices = candidates.map(card => maskEmails(`${card.alias || card.name} (${card.user || card.provider})`));
    const choice = await ctx.ui.select("Reset which Codex account?", choices);
    if (!choice) return;
    selected = candidates[choices.indexOf(choice)]!;
  }
  const result = await runCodexReset(store.client, selected, ctx.ui);
  if (result.cards.length) store.replaceAll(result.cards);
}

async function recheckGroups(
  store: UsageStore,
  groups: Groups,
  ctx: ExtensionCommandContext,
  onlyOff: boolean,
): Promise<string[]> {
  const now = Date.now();
  const groupModels = ctx.modelRegistry.getAvailable().filter(model =>
    model.provider === "magpie" &&
    isGroup(model.id) &&
    (!onlyOff || getGroupOff(groups, model.id, now)),
  );
  const lines = await Promise.all(groupModels.map(async model => {
    const answer = await store.client.probeGroup(model.id).catch(() => undefined);
    if (answer) recordGroupResponse(groups, model.id, answer.status, answer.headers, Date.now());
    const state = getGroupOff(groups, model.id, Date.now());
    const checked = answer && (answer.status === 402 || answer.status === 429 || (answer.status >= 200 && answer.status < 300));
    const statusParts = [
      !checked ? `not checked${answer ? ` (HTTP ${answer.status})` : ""}` : "",
      state ? formatGroupOff(state, Date.now()) : checked ? "on" : "",
    ].filter(Boolean);
    return `${model.id}: ${statusParts.join(", ")}`;
  }));
  return lines;
}

async function handleQuota(args: string[], deps: MagpieCommandDeps, ctx: ExtensionCommandContext): Promise<void> {
  const { store, groups, getRoute, onStateChanged } = deps;
  const words = [...args];
  const operation = words[0] === "refresh" || words[0] === "reset" ? words.shift() : undefined;
  const query = words.join(" ").trim();
  const select = (items: MagpieQuotaCard[]) => query ? items.filter(card => matchesCard(card, query)) : items;

  let cards = await store.get(undefined, operation === "refresh");
  if (query && !select(cards).length) {
    throw new Error(`Unknown subscription "${query}". Use a provider id, name, alias, pin or kind.`);
  }

  if (!ctx.hasUI || ctx.mode !== "tui") {
    if (operation === "refresh") cards = await store.refresh(select(cards));
    const display = store.client.config.quotaDisplay ?? "remaining";
    const body = formatQuotaCards(select(cards), { display, width: 100 });
    const text = body.length
      ? [`Magpie quotas · ${quotaDisplayHeading(display)}`, ...body].join("\n")
      : "No Magpie quota data available.";
    ctx.ui.notify(text, "info");
    if (operation === "reset") ctx.ui.notify("Codex reset requires interactive mode.", "warning");
    return;
  }

  if (operation === "refresh") {
    cards = await store.refresh(select(cards));
    if (groups.size) {
      const checked = await recheckGroups(store, groups, ctx, true);
      if (checked.length) ctx.ui.notify(`Groups rechecked:\n${checked.join("\n")}`, "info");
    }
    onStateChanged(ctx);
  } else if (operation === "reset") {
    await resetUsage(store, select(cards), ctx);
    onStateChanged(ctx);
  }

  while (true) {
    cards = await store.get();
    const visible = select(cards);
    const action = await ctx.ui.custom<DashboardAction>((tui, theme, _kb, done) =>
      new QuotasComponent(
        theme,
        visible,
        getRoute(),
        done,
        () => tui.requestRender(),
        store.client.config.quotaDisplay,
      ),
    );
    if (!action || action === "close") break;
    try {
      if (action === "refresh") {
        await store.refresh(visible);
        if (groups.size) await recheckGroups(store, groups, ctx, true);
      } else {
        await resetUsage(store, visible, ctx);
      }
      onStateChanged(ctx);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
  }
}

async function handleSettings(deps: MagpieCommandDeps, ctx: ExtensionCommandContext): Promise<void> {
  // Edit persistent preferences. Temporary command overrides stay session-local.
  const { values, locked } = await loadSettings(ctx.cwd);
  if (!ctx.hasUI || ctx.mode !== "tui") {
    ctx.ui.notify(Object.entries(values).map(([name, value]) => `${name} = ${value}`).join("\n"), "info");
    return;
  }
  const patch = await openSettings(ctx, values, locked);
  if (!patch || !Object.keys(patch).length) return;
  await saveSettings(patch);

  const routingKeys = ["openaiCodex", "mcpRouter", "mcpScope", "skillsRouter", "skillsMode", "skillsScope"] as const;
  const changed = routingKeys.filter(key => key in patch);
  for (const key of changed) setRuntimeOverrides({ [key]: undefined });
  Object.assign(deps.store.client.config, patch);
  deps.onStateChanged(ctx);
  if (!changed.length) {
    ctx.ui.notify("Magpie settings saved.", "info");
    return;
  }
  if (!ctx.isIdle()) {
    ctx.ui.notify("Magpie settings saved. Run /reload when idle to apply routing changes.", "info");
    return;
  }
  ctx.ui.notify("Magpie settings saved. Reloading routing and skills…", "info");
  await ctx.reload();
}

export function registerMagpieCommand(pi: ExtensionAPI, deps: MagpieCommandDeps): void {
  pi.registerCommand("magpie", {
    description: "Magpie gateway: /magpie [quota|model|refresh|groups|codex|mcp|skills|settings]",
    getArgumentCompletions(prefix) {
      return buildArgumentCompletions(prefix, deps);
    },
    async handler(args, ctx) {
      try {
        const trimmed = args.trim();
        const words = trimmed ? trimmed.split(/\s+/) : [];
        const sub = (words[0] ?? "quota").toLowerCase();
        const rest = words.slice(1);

        if (sub === "settings") {
          await handleSettings(deps, ctx);
          return;
        }

        if (sub === "quota" || sub === "usage") {
          await handleQuota(rest, deps, ctx);
          return;
        }

        if (sub === "model") {
          await pickMagpieModel(pi, ctx, rest.join(" "), id => getGroupOff(deps.groups, id));
          return;
        }

        if (sub === "refresh") {
          const beforeIds = new Set(deps.store.client.catalog.map(m => m.id));
          await ctx.modelRegistry.refresh({ providers: ["magpie"], allowNetwork: true });
          const afterIds = new Set(deps.store.client.catalog.map(m => m.id));
          const added = [...afterIds].filter(id => !beforeIds.has(id)).length;
          const removed = [...beforeIds].filter(id => !afterIds.has(id)).length;
          const cards = await deps.store.refresh();

          const extras: string[] = [];
          if (deps.mcpRouter?.enabled) {
            await deps.mcpRouter.reconnect(ctx.cwd);
            extras.push(`MCP: ${deps.mcpRouter.summary()}`);
          }
          let skillsChanged = false;
          if (deps.skillRouter?.enabled) {
            const syncResult = await deps.skillRouter.sync(ctx.cwd, { force: true });
            skillsChanged = syncResult.changed;
            extras.push(`skills: ${deps.skillRouter.summary()}`);
          }

          deps.onStateChanged(ctx);
          const message = `Magpie refreshed: ${afterIds.size} models (+${added} / -${removed}), ${cards.length} quota card${cards.length === 1 ? "" : "s"}${extras.length ? `, ${extras.join(", ")}` : ""}.`;
          ctx.ui.notify(message, "info");
          if (skillsChanged && typeof ctx.reload === "function") {
            await ctx.reload();
          }
          return;
        }

        if (sub === "groups") {
          const op = rest[0]?.toLowerCase();
          if (op && op !== "recheck") {
            ctx.ui.notify("Usage: /magpie groups [recheck]", "error");
            return;
          }
          const models = ctx.modelRegistry.getAvailable().filter(model => model.provider === "magpie" && isGroup(model.id));
          if (!models.length) {
            ctx.ui.notify("No Magpie routing groups available.", "warning");
            return;
          }
          const now = Date.now();
          const lines = op === "recheck"
            ? await recheckGroups(deps.store, deps.groups, ctx, false)
            : models.map(model => {
                const state = getGroupOff(deps.groups, model.id, now);
                return `${model.id}: ${state ? formatGroupOff(state, now) : "on"}`;
              });
          deps.onStateChanged(ctx);
          ctx.ui.notify(
            `Magpie groups:\n${lines.join("\n")}`,
            lines.some(line => / off |not checked/.test(line)) ? "warning" : "info",
          );
          return;
        }

        if (sub === "codex") {
          const op = (rest[0] ?? "status").toLowerCase();
          if (op === "status") {
            const state = deps.store.client.servesCodex
              ? `enabled (routing openai-codex through Magpie provider "${deps.store.client.codexProvider}")`
              : "disabled (using Pi's own openai-codex provider)";
            ctx.ui.notify(`openai-codex takeover: ${state}`, "info");
            return;
          }
          if (op === "on" || op === "off") {
            const message = await deps.setCodexEnabled(op === "on", ctx);
            deps.onStateChanged(ctx);
            ctx.ui.notify(message, "info");
            return;
          }
          ctx.ui.notify("Usage: /magpie codex [status|on|off]", "error");
          return;
        }

        if (sub === "mcp") {
          const router = deps.mcpRouter;
          if (!router) {
            ctx.ui.notify("Magpie MCP router is not available.", "warning");
            return;
          }
          const op = (rest[0] ?? "status").toLowerCase();
          if (op === "status") {
            ctx.ui.notify(router.formatStatus(), "info");
            return;
          }
          if (op === "on" || op === "off") {
            const message = await router.setEnabled(op === "on", ctx.cwd);
            ctx.ui.notify(message, router.lastError ? "error" : "info");
            return;
          }
          if (op === "reconnect") {
            const message = await router.reconnect(ctx.cwd);
            ctx.ui.notify(message, router.lastError ? "error" : "info");
            return;
          }
          if (op === "pi" || op === "all") {
            const message = await router.setScope(op, ctx.cwd);
            ctx.ui.notify(message, router.lastError ? "error" : "info");
            return;
          }
          ctx.ui.notify("Usage: /magpie mcp [status|on|off|reconnect|pi|all]", "error");
          return;
        }

        if (sub === "skills") {
          const router = deps.skillRouter;
          if (!router) {
            ctx.ui.notify("Magpie skills router is not available.", "warning");
            return;
          }
          const op = (rest[0] ?? "status").toLowerCase();
          if (op === "status") {
            ctx.ui.notify(router.formatStatus(), "info");
            return;
          }
          if (op === "on" || op === "off") {
            await router.setEnabled(op === "on");
            await router.discover(ctx.cwd, { force: op === "on" });
            const message = router.formatStatus();
            ctx.ui.notify(message, "info");
            if (typeof ctx.reload === "function") await ctx.reload();
            return;
          }
          if (op === "refresh") {
            router.invalidateCache();
            await router.discover(ctx.cwd, { force: true });
            const message = router.formatStatus();
            ctx.ui.notify(message, router.getStatus().lastError ? "warning" : "info");
            if (typeof ctx.reload === "function") await ctx.reload();
            return;
          }
          if (op === "router" || op === "direct") {
            await router.setMode(op);
            await router.discover(ctx.cwd);
            const message = router.formatStatus();
            ctx.ui.notify(message, "info");
            if (typeof ctx.reload === "function") await ctx.reload();
            return;
          }
          if (op === "pi" || op === "all") {
            await router.setScope(op);
            await router.discover(ctx.cwd);
            const message = router.formatStatus();
            ctx.ui.notify(message, "info");
            if (typeof ctx.reload === "function") await ctx.reload();
            return;
          }
          ctx.ui.notify("Usage: /magpie skills [status|on|off|refresh|router|direct|pi|all]", "error");
          return;
        }

        ctx.ui.notify(`Unknown subcommand "${words[0]}". Use: ${SUBCOMMANDS.map(item => item.name).join(", ")}.`, "error");
      } catch (error) {
        ctx.ui.notify(`Magpie error: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
