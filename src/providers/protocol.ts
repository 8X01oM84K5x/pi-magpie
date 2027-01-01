import { hasApi, type Api, type Model } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { MagpieCatalogModel } from "../types/magpie.js";

// Each SDK appends its own request path. Keep discovery and cache validation
// on the same base URL. Order breaks ties when neither catalog has a preference.
const endpoints = [
  { path: "/v1/responses", api: "openai-responses", base: "/v1" },
  { path: "/v1/messages", api: "anthropic-messages", base: "" },
  { path: "/v1beta/models/{model}:generateContent", api: "google-generative-ai", base: "/v1beta" },
  { path: "/v1/chat/completions", api: "openai-completions", base: "/v1" },
] as const;

export function apiBaseUrl(api: Api, baseUrl: string): string | undefined {
  const endpoint = endpoints.find(entry => entry.api === api);
  return endpoint && baseUrl + endpoint.base;
}

// Translate provider names, leaving model IDs and protocol choices to the catalogs.
const aliases = new Map([
  ["claude", "anthropic"],
  ["codex", "openai-codex"],
  ["copilot", "github-copilot"],
  ["gemini", "google"],
]);

const providers = new Map<string, { models: Map<string, Model<Api>>; commonApi?: Api }>();
for (const provider of getBuiltinProviders()) {
  const models: Model<Api>[] = getBuiltinModels(provider);
  const apis = new Set(models.map(model => model.api));
  providers.set(provider, {
    models: new Map(models.map(model => [model.id, model])),
    commonApi: apis.size === 1 ? models[0].api : undefined,
  });
}

function catalogHint(model: MagpieCatalogModel) {
  // owned_by may be namespaced (vps/claude), and the model ID itself can
  // contain slashes (openrouter/anthropic/...). Only strip the owner prefix.
  const owner = model.owned_by || model.id.substring(0, model.id.lastIndexOf("/"));
  const name = owner.slice(owner.lastIndexOf("/") + 1).toLowerCase();
  const provider = providers.get(aliases.get(name) ?? name);
  if (!provider) return;
  const id = model.id.startsWith(`${owner}/`) ? model.id.slice(owner.length + 1) : model.id;
  const exact = provider.models.get(id);
  // An unlisted model is only predictable on a single-protocol provider.
  const api = exact?.api ?? provider.commonApi;
  return {
    // The gateway exposes the public Responses route for Codex catalog entries.
    api: api === "openai-codex-responses" ? "openai-responses" : api,
    exact,
  };
}

export function resolveProtocol(model: MagpieCatalogModel) {
  const builtin = catalogHint(model);
  const preferred = endpoints.find(endpoint => endpoint.path === model.magpie_prefers);
  const native = model.native_endpoints;
  const allowed = Array.isArray(native) && native.length
    ? endpoints.filter(endpoint => native.includes(endpoint.path))
    : undefined;
  const match = (allowed ?? endpoints).find(endpoint => endpoint.api === builtin?.api);
  const api = (preferred ?? match ?? allowed?.[0])?.api ?? "openai-completions";
  const exact = builtin?.exact;
  const messages = api === "anthropic-messages" && exact && hasApi(exact, api) ? exact.compat : undefined;
  return { api, messages };
}
