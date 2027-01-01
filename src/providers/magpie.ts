import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { isCodexProvider, type MagpieClient } from "../lib/client.js";
import type { MagpieCatalogModel } from "../types/magpie.js";

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function modelEfforts(model: MagpieCatalogModel): string[] {
  if (Array.isArray(model.reasoning_levels) && model.reasoning_levels.length > 0) {
    return model.reasoning_levels.filter((level): level is string => typeof level === "string" && level.length > 0);
  }
  if (Array.isArray(model.supported_reasoning_levels) && model.supported_reasoning_levels.length > 0) {
    return model.supported_reasoning_levels
      .map(entry => entry?.effort)
      .filter((effort): effort is string => typeof effort === "string" && effort.length > 0);
  }
  return [];
}

function thinkingLevelMap(efforts: string[]): ThinkingLevelMap | undefined {
  if (!efforts.length) return undefined;
  // null (not omission) tells Pi that a level is unsupported.
  return Object.fromEntries(LEVELS.map(level => [
    level,
    efforts.includes(level) ? level : level === "off" && efforts.includes("none") ? "none" : null,
  ]));
}

function positive(value: number | null | undefined, fallback: number): number {
  return value != null && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function perMillion(value: string | number | undefined): number {
  if (value === undefined) return 0;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 1_000_000 * 1_000_000) / 1_000_000;
}

function pickApi(model: MagpieCatalogModel): "openai-responses" | "anthropic-messages" | "openai-completions" {
  const prefers = model.magpie_prefers;
  if (prefers === "/v1/responses") return "openai-responses";
  if (prefers === "/v1/messages") return "anthropic-messages";
  if (prefers === "/v1/chat/completions") return "openai-completions";
  const native = model.native_endpoints ?? [];
  if (native.length > 0) {
    if (native.includes("/v1/responses")) return "openai-responses";
    if (native.includes("/v1/messages")) return "anthropic-messages";
    return "openai-completions";
  }
  // When native_endpoints/magpie_prefers are stripped (e.g. named gateway keys or LAN access),
  // keep Magpie Codex models on Responses natively instead of translating through Chat.
  if ((model.owned_by && isCodexProvider(model.owned_by)) || /(?:^|\/)codex\/[^/]+$/i.test(model.id)) {
    return "openai-responses";
  }
  return "openai-completions";
}

export function mapModel(model: MagpieCatalogModel, baseUrl: string): ProviderModelConfig {
  const api = pickApi(model);
  const efforts = modelEfforts(model);
  const reasoning = Boolean(model.reasoning || efforts.length > 0);
  const contextWindow = positive(model.context_window ?? model.context_length ?? model.max_input_tokens, 128_000);
  const supportsImage = model.modalities?.input?.includes("image") === true;
  const displayName = model.magpie_label || model.display_name || model.name || model.id;
  const pricing = model.pricing;
  const cost = {
    input: perMillion(pricing?.prompt),
    output: perMillion(pricing?.completion),
    cacheRead: perMillion(pricing?.input_cache_read),
    cacheWrite: perMillion(pricing?.input_cache_write),
  };
  return {
    id: model.id,
    name: displayName,
    api,
    // Anthropic's SDK appends /v1/messages; OpenAI's SDK appends /responses or /chat/completions.
    baseUrl: api === "anthropic-messages" ? baseUrl : `${baseUrl}/v1`,
    reasoning,
    ...(reasoning && api !== "anthropic-messages" && efforts.length > 0
      ? { thinkingLevelMap: thinkingLevelMap(efforts) }
      : {}),
    ...(api === "openai-responses"
      ? { compat: { supportsStrictMode: true, supportsOpenAIGrammarTools: true } }
      : {}),
    input: supportsImage ? ["text", "image"] : ["text"],
    contextWindow,
    maxTokens: Math.min(contextWindow, positive(model.max_output_tokens, 8192)),
    cost,
  };
}

/** Escape literal keys so Pi does not treat $VAR or !cmd as config interpolation. */
export function literalKey(key: string): string {
  const escaped = key.replaceAll("$", () => "$$");
  return escaped.startsWith("!") ? `$!${escaped.slice(1)}` : escaped;
}

export function providerConfig(client: MagpieClient, initialCatalog?: MagpieCatalogModel[]): ProviderConfig {
  const { baseUrl, authToken } = client.config;
  let initialModels = initialCatalog?.map(model => mapModel(model, baseUrl));

  async function persist(
    context: Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0],
    models: ProviderModelConfig[],
  ): Promise<void> {
    await context.publish({
      persist: {
        models: models.map(model => ({
          ...model,
          provider: "magpie",
          api: model.api!,
          baseUrl: model.baseUrl!,
        })),
        checkedAt: Date.now(),
      },
    });
  }

  return {
    name: "magpie",
    baseUrl: `${baseUrl}/v1`,
    api: "openai-completions",
    apiKey: literalKey(authToken),
    authHeader: true,
    models: initialModels ?? [],
    async refreshModels(context) {
      // Pi initially refreshes newly registered providers cache-only (including --list-models).
      // Publish the factory's already-fetched catalog without additional network I/O.
      if (initialModels) {
        const models = initialModels;
        await persist(context, models);
        initialModels = undefined;
        return models;
      }
      const cached = (context.stored?.models ?? []).filter((model): model is Model<Api> =>
        (!("type" in model) || model.type === "chat") &&
        model.provider === "magpie" &&
        model.baseUrl === (model.api === "anthropic-messages" ? baseUrl : `${baseUrl}/v1`),
      );
      if (!context.allowNetwork) return cached;
      let models: ProviderModelConfig[];
      try {
        models = (await client.models(context.signal)).map(model => mapModel(model, baseUrl));
      } catch (error) {
        if (context.signal.aborted || !cached.length) throw error;
        return cached;
      }
      await persist(context, models);
      return models;
    },
  };
}
