import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyRuntimeOverrides, loadConfig, setRuntimeOverrides } from "./config.js";
import { registerMagpieCommand } from "./extensions/command-magpie/command.js";
import { QuotaWarnings } from "./extensions/quota-warnings/index.js";
import { formatStatus } from "./extensions/usage-status/format-status.js";
import { registerUsageTool } from "./extensions/usage-tool/index.js";
import { MagpieClient } from "./lib/client.js";
import { formatGroupOff, getGroupOff, isGroup, recordGroupResponse, type Groups } from "./lib/groups.js";
import { McpRouterController } from "./lib/mcp-router.js";
import { SkillRouterController } from "./lib/skill-router.js";
import { resolveActiveCards, UsageStore } from "./lib/usage.js";
import { providerConfig } from "./providers/magpie.js";
import { CODEX_PROVIDER, codexProviderConfig, codexToken } from "./providers/openai-codex.js";
import type { MagpieCatalogModel, MagpieSessionRoute } from "./types/magpie.js";

const STATUS_KEY = "magpie-usage";
const POLL_INTERVAL_MS = 60_000;
const instanceId = randomUUID();

export function sessionKey(sessionId: string): string {
  return `${sessionId}-${instanceId}`;
}

export default async function magpie(pi: ExtensionAPI): Promise<void> {
  const config = applyRuntimeOverrides(await loadConfig());
  const client = new MagpieClient(config);
  const store = new UsageStore(client);
  const warnings = new QuotaWarnings();
  const groups: Groups = new Map();
  const mcpRouter = new McpRouterController(pi, client, config);
  const skillRouter = new SkillRouterController(client, config);

  let initialCatalog: MagpieCatalogModel[] | undefined;
  if (process.env.PI_OFFLINE === undefined) {
    try {
      initialCatalog = await client.models();
    } catch {
      // Pi restores the last persisted catalog through refreshModels during registration.
    }
  }

  pi.registerProvider("magpie", providerConfig(client, initialCatalog));

  const token = codexToken(config.authToken);
  if (config.openaiCodex && process.env.PI_OFFLINE === undefined && await client.canServeCodex()) {
    client.servesCodex = true;
    pi.registerProvider(CODEX_PROVIDER, codexProviderConfig(client, token));
  }

  if (process.env.PI_OFFLINE === undefined && config.mcpRouter) {
    await mcpRouter.sync();
  }

  pi.on("resources_discover", async event => {
    const dir = await skillRouter.discover(event.cwd);
    return dir ? { skillPaths: [dir] } : {};
  });

  let timer: ReturnType<typeof setInterval> | undefined;
  let routeTimer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let routeController: AbortController | undefined;
  let route: MagpieSessionRoute | undefined;
  let routeVersion = 0;
  let requestPending = false;
  let busy = false;

  function isMagpieActive(ctx: ExtensionContext): boolean {
    return ctx.model?.provider === "magpie" || (client.servesCodex && ctx.model?.provider === CODEX_PROVIDER);
  }

  function paintStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    if (!config.usageStatus || !isMagpieActive(ctx)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const cards = store.snapshot;
    const active = resolveActiveCards({
      cards,
      accounts: store.accounts,
      model: ctx.model,
      route,
      servesCodex: client.servesCodex,
      codexProvider: client.codexProvider,
    });
    const groupOff = ctx.model?.provider === "magpie" ? getGroupOff(groups, ctx.model.id) : undefined;
    const display = {
      mode: config.statusMode,
      showProvider: config.showProvider,
      quotaDisplay: config.quotaDisplay,
      theme: ctx.ui.theme,
    };
    const text = formatStatus({
      ...display,
      activeCards: active.length ? active : (cards.length && !groupOff ? [] : cards),
      allCards: cards,
      modelId: ctx.model?.provider === "magpie" ? ctx.model.id : undefined,
      route: ctx.model?.provider === "magpie" ? route : undefined,
      groupOff,
    });
    if (text) {
      ctx.ui.setStatus(STATUS_KEY, text);
    } else if (!cards.length) {
      ctx.ui.setStatus(STATUS_KEY, "magpie: no quotas");
    } else if (ctx.model?.provider === "magpie" && isGroup(ctx.model.id)) {
      ctx.ui.setStatus(STATUS_KEY, `magpie: ${ctx.model.id}`);
    } else {
      const overview = formatStatus({ ...display, activeCards: cards });
      ctx.ui.setStatus(STATUS_KEY, overview || "magpie: quota unavailable");
    }
  }

  async function update(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI || busy || !controller) return;
    if (!isMagpieActive(ctx)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    busy = true;
    const signal = controller.signal;
    try {
      const [cards, accounts] = await Promise.all([
        store.get(signal),
        store.getAccounts(signal),
      ]);
      if (signal.aborted) return;
      paintStatus(ctx);
      if (config.quotaWarnings) {
        const active = resolveActiveCards({
          cards,
          accounts,
          model: ctx.model,
          route,
          servesCodex: client.servesCodex,
          codexProvider: client.codexProvider,
        });
        const targets = active.length ? active : cards;
        for (const message of warnings.check(targets)) {
          ctx.ui.notify(message, "warning");
        }
      }
    } catch {
      if (!signal.aborted && config.usageStatus) {
        ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("warning", "magpie: quota unavailable"));
      }
    } finally {
      busy = false;
    }
  }

  async function updateRoute(ctx: ExtensionContext, attempt = 0): Promise<void> {
    if (routeTimer) {
      clearTimeout(routeTimer);
      routeTimer = undefined;
    }
    if (!ctx.hasUI || !controller || requestPending || ctx.model?.provider !== "magpie") return;
    const version = ++routeVersion;
    routeController?.abort();
    const current = new AbortController();
    routeController = current;
    const signal = AbortSignal.any([controller.signal, current.signal]);
    const session = sessionKey(ctx.sessionManager.getSessionId());
    try {
      const found = await client.route(session, signal);
      if (version !== routeVersion || signal.aborted) return;
      route = found?.asked === ctx.model.id ? found : undefined;
    } catch {
      if (version !== routeVersion || signal.aborted) return;
      route = undefined;
    }
    paintStatus(ctx);
    const shouldRetry = (!route && attempt < 4) ||
      Boolean(route && (!route.done || (route.status >= 200 && route.status < 300 && !route.account && !route.accountPin && attempt < 4)));
    if (shouldRetry && !signal.aborted) {
      routeTimer = setTimeout(() => {
        void updateRoute(ctx, route && !route.done ? 0 : attempt + 1);
      }, 2_000);
      routeTimer.unref();
    }
  }

  async function setCodexEnabled(enabled: boolean): Promise<string> {
    setRuntimeOverrides({ openaiCodex: enabled });
    if (!enabled) {
      client.servesCodex = false;
      pi.unregisterProvider(CODEX_PROVIDER);
      return "openai-codex takeover disabled (restored Pi's built-in openai-codex provider).";
    }
    if (process.env.PI_OFFLINE !== undefined) {
      throw new Error("Cannot enable openai-codex takeover while PI_OFFLINE is set.");
    }
    const ready = await client.canServeCodex();
    if (!ready) {
      throw new Error("Magpie has no enabled Codex account available (or is unreachable).");
    }
    client.servesCodex = true;
    pi.registerProvider(CODEX_PROVIDER, codexProviderConfig(client, token));
    return `openai-codex takeover enabled (routing through Magpie provider "${client.codexProvider}").`;
  }

  registerMagpieCommand(pi, {
    store,
    groups,
    mcpRouter,
    skillRouter,
    getRoute: () => route,
    setCodexEnabled: async (enabled, _ctx) => setCodexEnabled(enabled),
    onStateChanged: ctx => {
      paintStatus(ctx);
    },
  });

  registerUsageTool(pi, store, () => route);

  pi.on("before_provider_headers", (event, ctx) => {
    if (ctx.model?.provider !== "magpie") return;
    for (const key of Object.keys(event.headers)) {
      if (key.toLowerCase() === "x-magpie-session") delete event.headers[key];
    }
    event.headers["X-Magpie-Session"] = sessionKey(ctx.sessionManager.getSessionId());
    requestPending = true;
    route = undefined;
    if (routeTimer) {
      clearTimeout(routeTimer);
      routeTimer = undefined;
    }
    routeController?.abort();
    ++routeVersion;
    paintStatus(ctx);
  });

  pi.on("after_provider_response", (event, ctx) => {
    if (ctx.model?.provider !== "magpie") return;
    requestPending = false;
    if (isGroup(ctx.model.id)) {
      const transition = recordGroupResponse(groups, ctx.model.id, event.status, event.headers);
      if (transition === "off" && ctx.hasUI) {
        const state = getGroupOff(groups, ctx.model.id);
        if (state) {
          ctx.ui.notify(
            `Magpie ${ctx.model.id} is ${formatGroupOff(state)}: every member is out of quota or capped. Run /magpie groups recheck to try again.`,
            "warning",
          );
        }
      }
    }
    void updateRoute(ctx);
  });

  pi.on("session_start", (_event, ctx) => {
    controller?.abort();
    routeController?.abort();
    if (timer) clearInterval(timer);
    if (routeTimer) clearTimeout(routeTimer);
    controller = new AbortController();
    warnings.clear();
    route = undefined;
    requestPending = false;
    void update(ctx);
    timer = setInterval(() => { void update(ctx); }, POLL_INTERVAL_MS);
    timer.unref();
  });

  pi.on("turn_end", (_event, ctx) => {
    requestPending = false;
    void updateRoute(ctx);
    void update(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    warnings.clear();
    route = undefined;
    requestPending = false;
    if (routeTimer) {
      clearTimeout(routeTimer);
      routeTimer = undefined;
    }
    routeController?.abort();
    ++routeVersion;
    paintStatus(ctx);
    void update(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    controller?.abort();
    routeController?.abort();
    controller = undefined;
    routeController = undefined;
    if (timer) clearInterval(timer);
    if (routeTimer) clearTimeout(routeTimer);
    timer = undefined;
    routeTimer = undefined;
    warnings.clear();
    route = undefined;
    requestPending = false;
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
