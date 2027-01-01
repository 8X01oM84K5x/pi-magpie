import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildArgumentCompletions } from "../src/extensions/command-magpie/command.js";
import { registerUsageTool } from "../src/extensions/usage-tool/index.js";
import { MagpieClient } from "../src/lib/client.js";
import { getGroupOff, recordGroupResponse, type Groups } from "../src/lib/groups.js";
import { resolveActiveCards, UsageStore } from "../src/lib/usage.js";
import { availableResetCredits, runCodexReset } from "../src/providers/codex-resets.js";
import { mapModel, providerConfig } from "../src/providers/magpie.js";
import { fakeMagpie } from "./fake-magpie.js";

describe("Magpie protocol discovery", () => {
  const gateway = "https://gateway.example/prefix";

  it.each<[string, string | undefined, string, string]>([
    ["claude/claude-sonnet-5", "claude", "anthropic-messages", ""],
    ["vps/claude/future-model", "vps/claude", "anthropic-messages", ""],
    ["vps/codex/codex-auto-review", undefined, "openai-responses", "/v1"],
    ["custom-alias", "anthropic", "anthropic-messages", ""],
    ["openrouter/anthropic/claude-fable-5", "openrouter", "anthropic-messages", ""],
    ["copilot/claude-sonnet-5", "copilot", "anthropic-messages", ""],
    ["copilot/gpt-5.6-luna", "copilot", "openai-responses", "/v1"],
    ["copilot/unknown", "copilot", "openai-completions", "/v1"],
    ["google/gemini-2.5-flash", undefined, "google-generative-ai", "/v1beta"],
    ["group/claude-sonnet-5", "group", "openai-completions", "/v1"],
    ["custom/claude-sonnet-5", "custom", "openai-completions", "/v1"],
  ])("resolves %s without gateway hints", (id, owned_by, api, base) => {
    const mapped = mapModel({ id, owned_by }, gateway);
    expect(mapped).toMatchObject({ id, api, baseUrl: gateway + base });
  });

  it("respects explicit gateway choices and breaks native endpoint ties with Pi's model API", () => {
    const model = { id: "claude/claude-sonnet-5", owned_by: "claude" };
    const native_endpoints = ["/v1/responses", "/v1/messages", "/v1/chat/completions"];
    expect(mapModel({ ...model, native_endpoints }, gateway).api).toBe("anthropic-messages");
    const chat = mapModel({ ...model, native_endpoints, magpie_prefers: "/v1/chat/completions" }, gateway);
    expect(chat).toMatchObject({ api: "openai-completions", baseUrl: `${gateway}/v1` });
    expect(chat).not.toHaveProperty("compat");
    expect(mapModel({ ...model, native_endpoints: ["/v1/responses"] }, gateway).api).toBe("openai-responses");
    expect(mapModel({ ...model, native_endpoints: ["/unknown"] }, gateway).api).toBe("openai-completions");
  });

  it("keeps gateway effort limits for adaptive Messages models without enabling adaptive mode on older ones", () => {
    const reasoning_levels = ["low", "high", "max"];
    const adaptive = mapModel({ id: "claude/claude-sonnet-5", reasoning_levels }, gateway);
    expect(adaptive).toMatchObject({
      compat: { forceAdaptiveThinking: true },
      thinkingLevelMap: { low: "low", medium: null, high: "high", max: "max" },
    });
    const budget = mapModel({ id: "claude/claude-haiku-4-5", reasoning_levels }, gateway);
    expect(budget).not.toHaveProperty("compat");
    expect(budget).not.toHaveProperty("thinkingLevelMap");
  });
});

describe("magpie HTTP integration", () => {
  let server: Awaited<ReturnType<typeof fakeMagpie>>;
  let client: MagpieClient;

  beforeEach(async () => {
    server = await fakeMagpie();
    client = new MagpieClient({
      baseUrl: server.baseUrl,
      apiKey: "sk-magpie-test",
      authToken: "sk-magpie-test",
      usageStatus: true,
      quotaWarnings: true,
      openaiCodex: true,
      mcpRouter: true,
      mcpScope: "auto",
      skillsRouter: true,
      skillsMode: "router",
      skillsScope: "auto",
    });
  });

  afterEach(async () => {
    await server.close();
  });

  it("discovers chat models, native APIs, pricing and capabilities while filtering non-chat kinds", async () => {
    const catalog = await client.models();
    expect(catalog.some(m => m.id === "openai/dall-e-test")).toBe(false);
    const mapped = catalog.map(model => mapModel(model, server.baseUrl));
    expect(mapped.map(m => m.api)).toEqual([
      "openai-responses",
      "anthropic-messages",
      "openai-completions",
      "openai-completions",
      "openai-completions",
    ]);
    expect(mapped[0]).toMatchObject({
      id: "codex/gpt-test",
      name: "GPT Test · Codex",
      baseUrl: `${server.baseUrl}/v1`,
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 200_000,
      maxTokens: 32_000,
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
      compat: { supportsStrictMode: true, supportsOpenAIGrammarTools: true },
      cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 0 },
    });
    expect(mapped[1]).toMatchObject({
      id: "claude/claude-sonnet-5",
      baseUrl: server.baseUrl,
      input: ["text"],
      reasoning: true,
      contextWindow: 128_000,
      maxTokens: 8_192,
    });
    expect("thinkingLevelMap" in mapped[1]! ? mapped[1]!.thinkingLevelMap : undefined).toBeUndefined();
    expect(mapped[2]).toMatchObject({ id: "custom/chat-only", api: "openai-completions", reasoning: false });
    expect(server.state.requests[0]!.authorization).toBe("Bearer sk-magpie-test");

    // Even when native_endpoints/magpie_prefers are stripped (e.g. named gateway key), codex/* stays on Responses.
    const trimmedCodex = mapModel({ id: "codex/codex-auto-review", owned_by: "codex" }, server.baseUrl);
    expect(trimmedCodex).toMatchObject({
      id: "codex/codex-auto-review",
      api: "openai-responses",
      baseUrl: `${server.baseUrl}/v1`,
    });
  });

  it("persists catalog and falls back to cached models offline or on network failure", async () => {
    const config = providerConfig(client);
    let stored: RefreshModelsContext["stored"];
    const context: RefreshModelsContext = {
      allowNetwork: true,
      signal: new AbortController().signal,
      publish: async publication => {
        if (publication.persist) stored = publication.persist;
        return true;
      },
    };
    const online = await config.refreshModels!(context);
    expect(online).toHaveLength(5);
    expect(stored?.models).toHaveLength(5);

    const offline = await config.refreshModels!({ ...context, stored, allowNetwork: false });
    expect(offline).toHaveLength(5);

    // Dynamically adding a model in Magpie appears on next refresh without touching models.json.
    server.state.models.push({ id: "custom/new-model", owned_by: "custom", display_name: "New Model" });
    const refreshed = await config.refreshModels!({ ...context, stored, allowNetwork: true });
    expect(refreshed.some(m => m.id === "custom/new-model")).toBe(true);

    // Transient failure preserves the cached catalog (now 6 models).
    server.state.error = { status: 502, message: "gateway down" };
    const fallback = await config.refreshModels!({ ...context, stored, allowNetwork: true });
    expect(fallback).toHaveLength(6);
  });

  it("persists inferred protocols and replaces them when the gateway changes its hints", async () => {
    server.state.models = [{ id: "claude/claude-sonnet-5" }, { id: "google/gemini-2.5-flash" }];
    const config = providerConfig(client, await client.models());
    let stored: RefreshModelsContext["stored"];
    const context: RefreshModelsContext = {
      allowNetwork: false,
      signal: new AbortController().signal,
      publish: async publication => {
        stored = publication.persist ?? undefined;
        return true;
      },
    };
    await config.refreshModels!(context);
    const cached = await providerConfig(client).refreshModels!({ ...context, stored });
    expect(cached.map(model => model.api)).toEqual(["anthropic-messages", "google-generative-ai"]);
    expect(server.state.requests).toHaveLength(1);
    server.state.models[0].magpie_prefers = "/v1/chat/completions";
    const refreshed = await config.refreshModels!({ ...context, stored, allowNetwork: true });
    expect(refreshed[0]).toMatchObject({ api: "openai-completions", baseUrl: `${server.baseUrl}/v1` });
  });

  it("resolves active cards via route, openai-codex takeover, and accounts?models=1 pin", async () => {
    const store = new UsageStore(client);
    const cards = await store.get(undefined, true);
    const accounts = await store.getAccounts(undefined, true);

    const byPin = resolveActiveCards({
      cards,
      accounts,
      model: { provider: "magpie", id: "codex/gpt-test" },
      servesCodex: false,
      codexProvider: "codex",
    });
    expect(byPin.map(c => c.pin)).toEqual(["codex/acct-codex-1"]);

    const byRoute = resolveActiveCards({
      cards,
      accounts,
      model: { provider: "magpie", id: "group/code" },
      route: {
        id: 1,
        asked: "group/code",
        model: "claude/claude-sonnet-5",
        tries: [{ model: "claude/claude-sonnet-5", account: "claude/acct-claude-1", who: "bob@example.com" }],
        done: true,
        status: 200,
        started: Date.now(),
        duration: 100,
        accountPin: "claude/acct-claude-1",
      },
      servesCodex: false,
      codexProvider: "codex",
    });
    expect(byRoute.map(c => c.pin)).toEqual(["claude/acct-claude-1"]);

    const byCodex = resolveActiveCards({
      cards,
      accounts,
      model: { provider: "openai-codex", id: "gpt-5.6-luna" },
      servesCodex: true,
      codexProvider: "codex",
    });
    expect(byCodex.map(c => c.provider)).toEqual(["codex"]);
  });

  it("supports group off/on state transitions and retry-after clamping", () => {
    const groups: Groups = new Map();
    const now = 1_000_000;
    expect(recordGroupResponse(groups, "group/code", 429, { "retry-after": "60" }, now)).toBe("off");
    expect(getGroupOff(groups, "group/code", now + 1000)?.until).toBe(now + 15 * 60_000);
    expect(recordGroupResponse(groups, "group/code", 200, {}, now + 2000)).toBe("on");
    expect(getGroupOff(groups, "group/code", now + 2000)).toBeUndefined();
  });

  it("chooses soonest-expiring reset credit and honors confirm/cancel", async () => {
    const store = new UsageStore(client);
    const cards = await store.get(undefined, true);
    const codex = cards.find(c => c.provider === "codex")!;
    expect(availableResetCredits(codex).map(c => c.id)).toEqual(["soon", "later"]);

    const notify = vi.fn();
    await runCodexReset(client, codex, { confirm: async () => false, notify });
    expect(server.state.requests.some(r => r.path === "/v1/magpie/quotas/codex-reset")).toBe(false);

    const confirm = vi.fn(async () => true);
    const result = await runCodexReset(client, codex, { confirm, notify });
    expect(result.outcome?.code).toBe("reset");
    expect(confirm).toHaveBeenCalledOnce();
    const resetReq = server.state.requests.find(r => r.path === "/v1/magpie/quotas/codex-reset")!;
    expect(resetReq.url).toContain("user=alice%40example.com");
    expect(resetReq.url).toContain("credit=soon");
  });

  it("falls back to GET /v1/magpie/quotas when refresh endpoint returns 404", async () => {
    server.state.refreshUnsupported = true;
    const cards = await client.refreshQuotas();
    expect(cards.length).toBeGreaterThan(0);
    expect(server.state.requests.some(r => r.path === "/v1/magpie/quotas" && r.method === "GET")).toBe(true);
  });

  it("registers get_usage tool with structured provider output and masked emails", async () => {
    const store = new UsageStore(client);
    let tool!: ToolDefinition;
    const pi = { registerTool: (def: ToolDefinition) => { tool = def; } } as unknown as ExtensionAPI;
    registerUsageTool(pi, store, () => undefined);
    const ctx = { model: { provider: "magpie", id: "codex/gpt-test" } } as unknown as ExtensionToolContext;
    const result = await tool.execute("call-1", { provider: "codex" }, undefined, undefined, ctx);
    const text = result.content[0]!.type === "text" ? result.content[0]!.text : "";
    expect(text).toContain("a***@example.com");
    expect(text).not.toContain("alice@example.com");
    expect(text).toContain("5h: 62% left");
    expect(text).toContain("weekly: 41% left");
  });

  it("provides multi-level /magpie autocomplete suggestions", async () => {
    const store = new UsageStore(client);
    await client.models();
    await store.get(undefined, true);
    const deps = { store };

    expect(buildArgumentCompletions("", deps)?.map(i => i.label)).toEqual(["quota", "model", "refresh", "groups", "codex", "mcp", "skills", "settings"]);
    expect(buildArgumentCompletions("set", deps)?.map(i => i.label)).toEqual(["settings"]);
    expect(buildArgumentCompletions("q", deps)?.map(i => i.label)).toEqual(["quota"]);
    expect(buildArgumentCompletions("quota ", deps)?.some(i => i.label === "refresh")).toBe(true);
    expect(buildArgumentCompletions("quota ", deps)?.some(i => i.label === "openai-codex")).toBe(true);
    expect(buildArgumentCompletions("quota reset ", deps)?.some(i => i.label === "codex")).toBe(true);
    expect(buildArgumentCompletions("model son", deps)?.[0]?.label).toBe("claude/claude-sonnet-5");
    expect(buildArgumentCompletions("groups ", deps)?.map(i => i.label)).toEqual(["recheck"]);
    expect(buildArgumentCompletions("codex ", deps)?.map(i => i.label)).toEqual(["status", "on", "off"]);
  });
});
