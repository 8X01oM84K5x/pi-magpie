import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isLoopbackHostname, magpieConfigDir, type MagpieConfig } from "../config.js";
import type {
  MagpieAccount,
  MagpieCarriedSkill,
  MagpieCatalogModel,
  MagpieGatewayInfo,
  MagpieLibraryBundle,
  MagpieLibraryResponse,
  MagpieMcpProbe,
  MagpieQuotaCard,
  MagpieQuotaWindow,
  MagpieResetCard,
  MagpieResetOutcome,
  MagpieRouteTry,
  MagpieSessionRoute,
} from "../types/magpie.js";
import { cleanIdentity, sanitizeText } from "../utils/privacy.js";

class MagpieHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "MagpieHttpError";
  }
}

export function resetOutcomeMessage(outcome: MagpieResetOutcome): string {
  if (outcome.message) return outcome.message;
  switch (outcome.code) {
    case "reset":
      return outcome.windows === 1 ? "1 window started again." : `${outcome.windows} windows started again.`;
    case "nothing_to_reset":
      return "Nothing to reset — no window has been used, and the reset is kept.";
    case "no_credit":
      return "No reset left on the account.";
    case "already_redeemed":
    case "already_used":
      return "That reset was already used.";
    default:
      return outcome.code || "Reset request completed.";
  }
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseWindow(raw: unknown): MagpieQuotaWindow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const w = raw as Record<string, unknown>;
  if (typeof w.name !== "string") return null;
  const remaining = asFiniteNumber(w.remaining);
  const used = asFiniteNumber(w.used);
  const computedRemaining = remaining !== undefined && remaining >= 0 && remaining <= 100
    ? remaining
    : used !== undefined && used >= 0 && used <= 100
      ? Math.max(0, 100 - used)
      : undefined;
  return {
    name: sanitizeText(w.name, "quota", 120),
    used: used !== undefined && used >= 0 && used <= 100 ? used : undefined,
    remaining: computedRemaining,
    resetsAt: cleanIdentity(w.resetsAt, 64) || undefined,
    notReadSince: cleanIdentity(w.notReadSince, 64) || undefined,
    unlimited: w.unlimited === true,
    display: sanitizeText(w.display, "", 120) || undefined,
    text: w.text === true,
    lane: sanitizeText(w.lane, "", 60) || undefined,
    amount: asFiniteNumber(w.amount),
    limit: asFiniteNumber(w.limit),
    unit: sanitizeText(w.unit, "", 40) || undefined,
    pool: sanitizeText(w.pool, "", 60) || undefined,
    runsOutAt: cleanIdentity(w.runsOutAt, 64) || undefined,
    runsOut: asFiniteNumber(w.runsOut),
    outlasts: asFiniteNumber(w.outlasts),
    free: w.free === true,
    balance: asFiniteNumber(w.balance),
    balanceText: sanitizeText(w.balanceText, "", 120) || undefined,
    aside: w.aside === true,
    apart: w.apart === true,
    credits: w.credits === true,
    group: w.group === true,
  };
}

function parseResetCard(raw: unknown): MagpieResetCard | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  return {
    id: cleanIdentity(c.id, 128) || undefined,
    until: cleanIdentity(c.until, 64) || undefined,
    window: sanitizeText(c.window, "", 40) || undefined,
  };
}

export function parseQuotaCards(data: unknown): MagpieQuotaCard[] {
  if (!Array.isArray(data)) throw new Error("Invalid Magpie quota response");
  const cards: MagpieQuotaCard[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const provider = cleanIdentity(item.provider, 120);
    if (!provider || !Array.isArray(item.windows)) continue;
    const resetsRaw = item.resets && typeof item.resets === "object" && !Array.isArray(item.resets)
      ? item.resets as Record<string, unknown>
      : undefined;
    const resets = resetsRaw && typeof resetsRaw.count === "number" && Number.isFinite(resetsRaw.count)
      ? {
          count: Math.max(0, Math.floor(resetsRaw.count)),
          until: cleanIdentity(resetsRaw.until, 64) || undefined,
          byWindow: resetsRaw.byWindow === true,
          fiveHour: asFiniteNumber(resetsRaw.fiveHour),
          weekly: asFiniteNumber(resetsRaw.weekly),
          team: resetsRaw.team === true,
          each: Array.isArray(resetsRaw.each)
            ? resetsRaw.each.map(parseResetCard).filter((entry): entry is MagpieResetCard => entry !== null)
            : undefined,
          weekEnds: cleanIdentity(resetsRaw.weekEnds, 64) || undefined,
        }
      : undefined;
    const balanceSplit = Array.isArray(item.balanceSplit)
      ? item.balanceSplit.filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object" && !Array.isArray(p)))
          .map(p => ({
            name: sanitizeText(p.name, "", 80) || undefined,
            label: sanitizeText(p.label, "", 80) || undefined,
            amount: asFiniteNumber(p.amount),
            balance: typeof p.balance === "number" && Number.isFinite(p.balance)
              ? p.balance
              : sanitizeText(p.balance, "", 80) || undefined,
            unit: sanitizeText(p.unit, "", 40) || undefined,
            expiresAt: cleanIdentity(p.expiresAt, 64) || undefined,
          }))
      : undefined;
    cards.push({
      provider,
      name: sanitizeText(item.name, provider, 120),
      kind: sanitizeText(item.kind, "subscription", 40) || "subscription",
      plan: sanitizeText(item.plan, "", 80) || undefined,
      user: cleanIdentity(item.user, 160) || undefined,
      alias: sanitizeText(item.alias, "", 120) || undefined,
      seat: sanitizeText(item.seat, "", 120) || undefined,
      from: sanitizeText(item.from, "", 80) || undefined,
      pin: cleanIdentity(item.pin, 200) || undefined,
      windows: item.windows.map(parseWindow).filter((w): w is MagpieQuotaWindow => w !== null),
      balance: sanitizeText(item.balance, "", 120) || undefined,
      balanceSplit: balanceSplit?.length ? balanceSplit : undefined,
      sharedBalance: sanitizeText(item.sharedBalance, "", 120) || undefined,
      maybeShared: item.maybeShared === true,
      creditsPool: sanitizeText(item.creditsPool, "", 120) || undefined,
      error: item.error ? sanitizeText(item.error, "unavailable", 160) : undefined,
      asOf: cleanIdentity(item.asOf, 64) || undefined,
      readAt: cleanIdentity(item.readAt, 64) || undefined,
      readDeferred: item.readDeferred === true,
      readError: item.readError ? sanitizeText(item.readError, "unavailable", 160) : undefined,
      until: cleanIdentity(item.until, 64) || undefined,
      renew: sanitizeText(item.renew, "", 20) || undefined,
      signInEnds: cleanIdentity(item.signInEnds, 64) || undefined,
      resets,
      lastServedAt: cleanIdentity(item.lastServedAt, 64) || undefined,
      last: item.last === true,
    });
  }
  return cards;
}

export function isCodexProvider(provider: string): boolean {
  const normalized = provider.toLowerCase();
  return normalized === "codex" || normalized.endsWith("/codex");
}

function parseRouteTry(raw: unknown): MagpieRouteTry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const model = cleanIdentity(t.model, 200);
  if (!model) return null;
  return {
    model,
    name: sanitizeText(t.name, "", 120) || undefined,
    who: cleanIdentity(t.who, 160) || undefined,
    kind: sanitizeText(t.kind, "", 40) || undefined,
    account: cleanIdentity(t.account, 200) || undefined,
    effort: sanitizeText(t.effort, "", 40) || undefined,
    wire: sanitizeText(t.wire, "", 120) || undefined,
    tier: sanitizeText(t.tier, "", 40) || undefined,
    tier_served: sanitizeText(t.tier_served, "", 40) || undefined,
    done: t.done === true,
    status: asFiniteNumber(t.status),
    fail: sanitizeText(t.fail, "", 80) || undefined,
    error: t.error ? sanitizeText(t.error, "", 160) : undefined,
    ms: asFiniteNumber(t.ms),
    ttft_ms: asFiniteNumber(t.ttft_ms),
  };
}

function parseRoutePayload(data: unknown, session: string): MagpieSessionRoute | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const payload = data as { session?: unknown; route?: unknown };
  if (payload.session !== session || !payload.route || typeof payload.route !== "object") return undefined;
  const r = payload.route as Record<string, unknown>;
  const id = typeof r.id === "number" && Number.isSafeInteger(r.id) && r.id > 0 ? r.id : 0;
  if (!id || !Array.isArray(r.tries)) return undefined;
  const tries = r.tries.map(parseRouteTry).filter((entry): entry is MagpieRouteTry => entry !== null);
  const lastTry = tries.at(-1);
  const timeStr = cleanIdentity(r.time, 64);
  const started = timeStr ? Date.parse(timeStr) : NaN;
  const duration = asFiniteNumber(r.ms) ?? 0;
  return {
    id,
    time: timeStr || undefined,
    asked: cleanIdentity(r.asked, 200),
    group: cleanIdentity(r.group, 120) || undefined,
    group_name: sanitizeText(r.group_name, "", 120) || undefined,
    routing: sanitizeText(r.routing, "", 60) || undefined,
    model: cleanIdentity(r.model, 200) || lastTry?.model,
    effort: sanitizeText(r.effort, "", 40) || lastTry?.effort,
    served: sanitizeText(r.served, "", 200) || undefined,
    tries,
    done: r.done === true,
    status: asFiniteNumber(r.status) ?? 0,
    error: r.error ? sanitizeText(r.error, "", 160) : undefined,
    ms: duration || undefined,
    started: Number.isFinite(started) ? started : 0,
    duration,
    accountPin: lastTry?.account || undefined,
    account: lastTry?.who || lastTry?.account || undefined,
  };
}

export class MagpieClient {
  catalog: MagpieCatalogModel[] = [];
  /** Whether Pi's built-in openai-codex provider currently routes through Magpie. */
  servesCodex = false;
  /** The Magpie provider prefix serving Codex models (e.g. "codex" or "vps/codex"). */
  codexProvider = "codex";

  constructor(readonly config: MagpieConfig) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Accept: "application/json",
      Authorization: `Bearer ${this.config.authToken}`,
      ...extra,
    };
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit = {},
    signal?: AbortSignal,
    timeoutMs?: number,
    headers?: Record<string, string>,
  ): Promise<T> {
    const ms = timeoutMs ?? (init.method === "POST" ? 30_000 : 10_000);
    const timeout = AbortSignal.timeout(ms);
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: headers ?? this.authHeaders(init.body ? { "Content-Type": "application/json" } : undefined),
    });
    if (!response.ok) {
      let message = `magpie HTTP ${response.status}`;
      try {
        const body = await response.json() as { error?: { message?: string } };
        if (typeof body.error?.message === "string" && body.error.message.trim()) {
          message += `: ${sanitizeText(body.error.message, "", 240)}`;
        }
      } catch { /* Never expose raw HTTP bodies. */ }
      throw new MagpieHttpError(response.status, message);
    }
    return await response.json() as T;
  }

  async models(signal?: AbortSignal): Promise<MagpieCatalogModel[]> {
    const result = await this.requestJson<{ data?: unknown }>(`${this.config.baseUrl}/v1/models`, {}, signal);
    if (!Array.isArray(result.data) || result.data.some(model => !model || typeof (model as MagpieCatalogModel).id !== "string")) {
      throw new Error("Invalid Magpie model catalog");
    }
    const chatModels = (result.data as MagpieCatalogModel[])
      .filter(model => !model.kind || model.kind === "chat");
    this.catalog = chatModels;
    return chatModels;
  }

  async accounts(signal?: AbortSignal): Promise<MagpieAccount[]> {
    const result = await this.requestJson<{ data?: unknown }>(
      `${this.config.baseUrl}/v1/magpie/accounts?models=1`,
      {},
      signal,
    );
    if (!Array.isArray(result.data)) throw new Error("Invalid Magpie accounts response");
    return result.data.filter((item): item is MagpieAccount =>
      Boolean(item && typeof item === "object" && typeof (item as MagpieAccount).provider === "string" && typeof (item as MagpieAccount).id === "string"),
    );
  }

  async quotas(options: { kept?: boolean; signal?: AbortSignal } = {}): Promise<MagpieQuotaCard[]> {
    const kept = options.kept !== false;
    const query = kept ? "?kept=1&holds=0" : "";
    const result = await this.requestJson<{ data?: unknown }>(
      `${this.config.baseUrl}/v1/magpie/quotas${query}`,
      {},
      options.signal,
      kept ? 10_000 : 20_000,
    );
    return parseQuotaCards(result.data);
  }

  async refreshQuotas(
    target?: { provider: string; user?: string },
    signal?: AbortSignal,
  ): Promise<MagpieQuotaCard[]> {
    const url = new URL(`${this.config.baseUrl}/v1/magpie/quotas/refresh`);
    if (target?.provider) {
      url.searchParams.set("provider", target.provider);
      if (target.user) url.searchParams.set("user", target.user);
    }
    try {
      const result = await this.requestJson<{ data?: unknown } | unknown[]>(
        url.toString(),
        { method: "POST" },
        signal,
        35_000,
      );
      const data = Array.isArray(result) ? result : result?.data;
      return parseQuotaCards(data);
    } catch (error) {
      if (error instanceof MagpieHttpError && error.status === 404) {
        return this.quotas({ kept: false, signal });
      }
      throw error;
    }
  }

  async resetCodex(user: string, creditId?: string, signal?: AbortSignal): Promise<MagpieResetOutcome> {
    const url = new URL(`${this.config.baseUrl}/v1/magpie/quotas/codex-reset`);
    url.searchParams.set("user", user);
    if (creditId) url.searchParams.set("credit", creditId);
    const result = await this.requestJson<{ code?: unknown; windows?: unknown; message?: unknown }>(
      url.toString(),
      { method: "POST" },
      signal,
      30_000,
    );
    const outcome: MagpieResetOutcome = {
      code: typeof result.code === "string" ? result.code : "unknown",
      windows: typeof result.windows === "number" && Number.isFinite(result.windows) ? result.windows : 0,
      message: typeof result.message === "string" ? sanitizeText(result.message, "", 240) : undefined,
    };
    return { ...outcome, message: resetOutcomeMessage(outcome) };
  }

  private async lookupAccountInUsage(
    origin: string,
    session: string,
    route: MagpieSessionRoute,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<string | undefined> {
    const provider = route.model?.split("/")[0] ?? "";
    if (!provider) return undefined;
    const bareModel = route.model!.slice(provider.length + 1);
    try {
      for (let offset = 0; offset < 1000; offset += 100) {
        const usageUrl = new URL(`${origin}/v1/magpie/usage/requests`);
        usageUrl.searchParams.set("period", "all");
        usageUrl.searchParams.set("route", String(route.id));
        usageUrl.searchParams.set("limit", "100");
        usageUrl.searchParams.set("offset", String(offset));
        const body = await this.requestJson<{ rows?: unknown; total?: unknown }>(
          usageUrl.toString(),
          {},
          signal,
          5_000,
          headers,
        );
        if (!Array.isArray(body.rows) || typeof body.total !== "number") break;
        const match = (body.rows as Record<string, unknown>[]).find(row =>
          row.route_id === route.id &&
          row.session === session &&
          row.provider === provider &&
          (row.model === route.model || row.model === bareModel) &&
          !row.source &&
          typeof row.status === "number" &&
          row.status >= 200 &&
          row.status < 300,
        );
        if (match) {
          const found = cleanIdentity(match.providerAccount, 160);
          return found || undefined;
        }
        if (offset + body.rows.length >= body.total || body.rows.length === 0) break;
      }
    } catch { /* Usage lookup is best-effort enrichment. */ }
    return undefined;
  }

  private async lookupRelayAccount(
    relay: string,
    session: string,
    route: MagpieSessionRoute,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const providersPath = join(magpieConfigDir(), "providers.json");
      const raw = JSON.parse(await readFile(providersPath, { encoding: "utf8", signal })) as { providers?: unknown };
      if (!Array.isArray(raw.providers)) return;
      const remote = (raw.providers as Record<string, unknown>[]).find(p =>
        p?.id === relay && p.preset === "remote-magpie",
      );
      if (typeof remote?.chat !== "string" || typeof remote.key !== "string" || !remote.key) return;
      const address = new URL(remote.chat);
      if (!["http:", "https:"].includes(address.protocol) || address.username || address.password) return;
      const headers = { Accept: "application/json", Authorization: `Bearer ${remote.key}` };
      const innerUrl = new URL(`${address.origin}/v1/magpie/route`);
      innerUrl.searchParams.set("session", session);
      const innerData = await this.requestJson<unknown>(innerUrl.toString(), {}, signal, 5_000, headers);
      const inner = parseRoutePayload(innerData, session);
      if (!inner || !inner.done || inner.status < 200 || inner.status >= 300) return;
      if (!route.served || inner.served !== route.served) return;
      const delay = inner.started - route.started;
      if (!(delay >= -2_000 && delay <= route.duration + 2_000)) return;
      const innerProvider = inner.model?.split("/")[0] ?? "";
      if (!innerProvider || innerProvider === "group" || !inner.model?.includes("/")) return;
      const account = inner.account || await this.lookupAccountInUsage(address.origin, session, inner, signal, headers);
      if (account) {
        route.quotaProvider = `${relay}/${innerProvider}`;
        route.account = account;
        if (inner.accountPin) route.accountPin = `${relay}/${inner.accountPin}`;
      }
    } catch { /* Keep the outer route when relay lookup fails. */ }
  }

  async route(session: string, signal?: AbortSignal): Promise<MagpieSessionRoute | undefined> {
    const url = new URL(`${this.config.baseUrl}/v1/magpie/route`);
    url.searchParams.set("session", session);
    const data = await this.requestJson<unknown>(url.toString(), {}, signal, 5_000);
    const route = parseRoutePayload(data, session);
    if (!route || !route.done || route.status < 200 || route.status >= 300) return route;
    if (!route.account && !route.accountPin) {
      route.account = await this.lookupAccountInUsage(this.config.baseUrl, session, route, signal);
    }
    const hostname = new URL(this.config.baseUrl).hostname;
    if (!route.account && !route.accountPin && route.model && route.model.split("/").length > 2 && isLoopbackHostname(hostname)) {
      await this.lookupRelayAccount(route.model.split("/")[0]!, session, route, signal);
    }
    return route;
  }

  /**
   * Detect whether Magpie can serve Pi's built-in openai-codex provider.
   * NEVER sends a plain GET to /backend-api/codex/responses (Magpie relays that to chatgpt.com).
   */
  async canServeCodex(signal?: AbortSignal): Promise<boolean> {
    const timeout = AbortSignal.timeout(5_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const accounts = await this.accounts(combined);
      const codexAccounts = accounts.filter(account => account.on && isCodexProvider(account.provider));
      if (!codexAccounts.length) return false;
      const direct = codexAccounts.find(account => account.provider.toLowerCase() === "codex");
      this.codexProvider = direct ? direct.provider : codexAccounts[0]!.provider;
      return true;
    } catch (error) {
      // Held gateway keys get 403 on /v1/magpie/accounts; fall back to inspecting /v1/models.
      if (!(error instanceof MagpieHttpError && error.status === 403)) {
        return false;
      }
      try {
        const models = this.catalog.length ? this.catalog : await this.models(combined);
        const codexModels = models.filter(model => {
          if (model.owned_by && isCodexProvider(model.owned_by)) return true;
          const parts = model.id.split("/");
          return parts.length >= 2 && isCodexProvider(parts.slice(0, -1).join("/"));
        });
        if (!codexModels.length) return false;
        const direct = codexModels.find(model => model.owned_by?.toLowerCase() === "codex" || model.id.toLowerCase().startsWith("codex/"));
        if (direct) {
          this.codexProvider = direct.owned_by && isCodexProvider(direct.owned_by)
            ? direct.owned_by
            : direct.id.split("/")[0]!;
        } else {
          const first = codexModels[0]!;
          this.codexProvider = first.owned_by && isCodexProvider(first.owned_by)
            ? first.owned_by
            : first.id.split("/").slice(0, -1).join("/");
        }
        return true;
      } catch {
        return false;
      }
    }
  }

  /** Send a minimal streamed probe to check whether a routing group currently accepts requests. */
  async probeGroup(modelId: string, signal?: AbortSignal): Promise<{ status: number; headers: Headers }> {
    const timeout = AbortSignal.timeout(60_000);
    const response = await fetch(`${this.config.baseUrl}/v1/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        model: modelId,
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    await response.body?.cancel();
    return { status: response.status, headers: response.headers };
  }

  /** Fetch gateway info (`GET /v1`). Returns undefined if unreachable or not Magpie. */
  async info(signal?: AbortSignal): Promise<MagpieGatewayInfo | undefined> {
    try {
      const data = await this.requestJson<MagpieGatewayInfo>(
        `${this.config.baseUrl}/v1`,
        {},
        signal,
        4_000,
      );
      return data?.name === "magpie" ? data : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Probe Magpie's Streamable HTTP MCP hub (`/mcp/magpie/hub/pi` or `/mcp/magpie/hub`).
   * Parses both `application/json` and `text/event-stream` replies, extracts `HubLine`
   * summary and always-loaded direct tools, and closes any allocated session cleanly.
   */
  async probeMcpHub(scope: "pi" | "all", signal?: AbortSignal): Promise<MagpieMcpProbe> {
    const url = scope === "all"
      ? `${this.config.baseUrl}/mcp/magpie/hub`
      : `${this.config.baseUrl}/mcp/magpie/hub/pi`;

    const initResponse = await fetchMcpJsonRpc(
      url,
      this.config.authToken,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "pi-magpie", version: "0.1.0" },
        },
      },
      undefined,
      4_000,
      signal,
    );

    const sessionId = initResponse.sessionId;
    try {
      const result = initResponse.result as { instructions?: unknown } | undefined;
      const instructions = typeof result?.instructions === "string" ? result.instructions : undefined;
      const hubOff = Boolean(instructions && /magpie's MCP hub is off/i.test(instructions));
      const summaryLine = !hubOff && instructions
        ? instructions.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 250)
        : undefined;

      if (hubOff) {
        return {
          scope,
          url,
          hubOff: true,
          instructions,
          summaryLine: undefined,
          toolsKnown: true,
          toolCount: 0,
          toolNames: [],
          directTools: [],
        };
      }

      let toolsKnown = false;
      let toolCount: number | undefined;
      let toolNames: string[] = [];
      let directTools: string[] = [];
      try {
        const listResponse = await fetchMcpJsonRpc(
          url,
          this.config.authToken,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          },
          sessionId,
          3_500,
          signal,
        );
        const tools = (listResponse.result as { tools?: unknown } | undefined)?.tools;
        if (Array.isArray(tools)) {
          toolsKnown = true;
          toolCount = tools.length;
          const direct = new Set<string>();
          for (const raw of tools) {
            if (!raw || typeof raw !== "object") continue;
            const tool = raw as { name?: unknown; _meta?: Record<string, unknown> };
            if (typeof tool.name !== "string" || !tool.name) continue;
            toolNames.push(tool.name);
            const meta = tool._meta;
            if (
              BUILTIN_DIRECT_MCP_TOOLS.has(tool.name) ||
              meta?.["anthropic/alwaysLoad"] === true ||
              meta?.["antigravity/alwaysLoad"] === true
            ) {
              direct.add(tool.name);
            }
          }
          directTools = [...direct];
        }
      } catch {
        toolsKnown = false;
        toolNames = [];
        directTools = [];
      }

      return {
        scope,
        url,
        hubOff: false,
        instructions,
        summaryLine,
        toolsKnown,
        toolCount,
        toolNames,
        directTools,
      };
    } finally {
      if (sessionId) {
        void fetch(url, {
          method: "DELETE",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${this.config.authToken}`,
            "Mcp-Session-Id": sessionId,
          },
          signal: AbortSignal.timeout(2_000),
        }).catch(() => undefined);
      }
    }
  }

  /** Fetch shared Magpie Library bundle (`GET /v1/magpie/library`) with ETag support. */
  async library(etag?: string, signal?: AbortSignal): Promise<MagpieLibraryResponse> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(`${this.config.baseUrl}/v1/magpie/library`, {
      method: "GET",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: this.authHeaders(etag ? { "If-None-Match": etag } : undefined),
    });
    const nextEtag = response.headers.get("etag") ?? undefined;
    if (response.status === 304) {
      await response.body?.cancel();
      return { notModified: true, etag: nextEtag ?? etag };
    }
    if (!response.ok) {
      let message = `magpie HTTP ${response.status}`;
      try {
        const body = await response.json() as { error?: { message?: string } };
        if (typeof body.error?.message === "string" && body.error.message.trim()) {
          message += `: ${sanitizeText(body.error.message, "", 240)}`;
        }
      } catch { /* Never expose raw HTTP bodies. */ }
      throw new MagpieHttpError(response.status, message);
    }
    const raw = await response.json() as Record<string, unknown>;
    return {
      notModified: false,
      etag: nextEtag,
      bundle: parseLibraryBundle(raw),
    };
  }
}

const BUILTIN_DIRECT_MCP_TOOLS = new Set([
  "magpie-memory__memory_search",
  "magpie-artifacts__publish_artifact",
  "magpie-artifacts__artifact_guide",
  "magpie-artifacts__artifact_data",
]);

interface JsonRpcReply {
  result?: unknown;
  sessionId?: string;
}

function parseSseJsonRpc(body: string, expectedId: number): Record<string, unknown> | undefined {
  let last: Record<string, unknown> | undefined;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      const msg = JSON.parse(payload) as Record<string, unknown>;
      if (msg && typeof msg === "object") {
        last = msg;
        if (msg.id === expectedId) return msg;
      }
    } catch { /* skip malformed SSE frame */ }
  }
  return last;
}

async function fetchMcpJsonRpc(
  url: string,
  authToken: string,
  message: { jsonrpc: "2.0"; id: number; method: string; params?: Record<string, unknown> },
  sessionId: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<JsonRpcReply> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    Authorization: `Bearer ${authToken}`,
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;

  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers,
    body: JSON.stringify(message),
  });
  const nextSessionId = response.headers.get("mcp-session-id") ?? sessionId;
  if (!response.ok) {
    await response.body?.cancel();
    throw new MagpieHttpError(response.status, `magpie MCP HTTP ${response.status}`);
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const text = await response.text();
  const payload = contentType.includes("text/event-stream")
    ? parseSseJsonRpc(text, message.id)
    : JSON.parse(text) as Record<string, unknown>;
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid MCP JSON-RPC response");
  }
  if (payload.error && typeof payload.error === "object") {
    const errMsg = (payload.error as { message?: unknown }).message;
    throw new Error(typeof errMsg === "string" ? sanitizeText(errMsg, "MCP error", 240) : "MCP JSON-RPC error");
  }
  return { result: payload.result, sessionId: nextSessionId };
}

function parseLibraryBundle(raw: Record<string, unknown>): MagpieLibraryBundle {
  const rawSkills = Array.isArray(raw.skills) ? raw.skills : [];
  const skills: MagpieCarriedSkill[] = [];
  for (const item of rawSkills) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    if (typeof s.name !== "string" || !s.name.trim()) continue;
    const files: Record<string, string> = {};
    if (s.files && typeof s.files === "object" && !Array.isArray(s.files)) {
      for (const [k, v] of Object.entries(s.files as Record<string, unknown>)) {
        if (typeof v === "string") files[k] = v;
      }
    }
    skills.push({
      name: s.name.trim(),
      agents: Array.isArray(s.agents) ? s.agents.filter((a): a is string => typeof a === "string") : [],
      files,
      exec: Array.isArray(s.exec) ? s.exec.filter((e): e is string => typeof e === "string") : undefined,
      left: Array.isArray(s.left) ? s.left.filter((e): e is string => typeof e === "string") : undefined,
      called: typeof s.called === "string" ? s.called : undefined,
      note: typeof s.note === "string" ? s.note : undefined,
      router: typeof s.router === "string" ? s.router : undefined,
    });
  }

  let instructions: MagpieLibraryBundle["instructions"];
  if (raw.instructions && typeof raw.instructions === "object" && !Array.isArray(raw.instructions)) {
    const inst = raw.instructions as Record<string, unknown>;
    instructions = {
      agents: Array.isArray(inst.agents) ? inst.agents.filter((a): a is string => typeof a === "string") : undefined,
      sets: Array.isArray(inst.sets)
        ? inst.sets
            .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
            .map(entry => ({
              id: typeof entry.id === "string" ? entry.id : undefined,
              agents: Array.isArray(entry.agents) ? entry.agents.filter((a): a is string => typeof a === "string") : undefined,
            }))
        : undefined,
    };
  }

  return {
    noAgents: raw.noAgents === true,
    instructions,
    skills,
  };
}
