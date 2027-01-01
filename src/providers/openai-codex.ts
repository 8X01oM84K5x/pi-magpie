import { createHmac } from "node:crypto";
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
  stream as streamCodex,
  streamSimple as streamSimpleCodex,
  type OpenAICodexResponsesOptions,
} from "@earendil-works/pi-ai/api/openai-codex-responses";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { MagpieClient } from "../lib/client.js";
import { literalKey } from "./magpie.js";

export const CODEX_PROVIDER = "openai-codex";

function isAutoReviewModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower === "codex-auto-review" || lower.endsWith("/codex-auto-review");
}

function hasHeader(headers: Record<string, string | null> | undefined, name: string): boolean {
  if (!headers) return false;
  const target = name.toLowerCase();
  return Object.keys(headers).some(key => key.toLowerCase() === target);
}

/**
 * Pi's openai-codex-responses adapter extracts chatgpt_account_id from the bearer JWT using atob().
 * Sign an atob-safe dummy JWT without embedding any secret, while sending Magpie's auth token via x-api-key.
 */
export function codexToken(secret: string): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: "magpie" } }),
  ].join(".");
  return `${content}.${createHmac("sha256", secret).update(content).digest("base64url")}`;
}

/**
 * Rewrite bare openai-codex model ids (e.g. "gpt-5.6-luna" or "codex-auto-review") to
 * "<codexProvider>/<model>" so Magpie's /backend-api/codex/responses always routes through serveAgent
 * on its signed-in Codex account pool, even when only a single Codex account is enabled in Magpie.
 */
export function rewriteCodexPayload(payload: unknown, codexProvider: string): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record.model !== "string" || !record.model.trim() || record.model.includes("/")) {
    return undefined;
  }
  return {
    ...record,
    model: `${codexProvider}/${record.model}`,
  };
}

/**
 * Override endpoint, credentials, and streaming dispatch so Pi keeps its native openai-codex models
 * and protocol (HTTP SSE and WebSocket) — including out-of-loop calls like ctx.modelRegistry.streamSimple()
 * for hidden models such as codex-auto-review. Stored ChatGPT logins in auth.json stay untouched and unsent.
 */
export function codexProviderConfig(client: MagpieClient, token: string): ProviderConfig {
  return {
    baseUrl: `${client.config.baseUrl}/backend-api`,
    api: "openai-codex-responses",
    apiKey: literalKey(token),
    headers: { "x-api-key": client.config.authToken },
    oauth: {
      name: "OpenAI Codex (Magpie)",
      login: () => Promise.reject(new Error("Sign in to OpenAI Codex in Magpie instead.")),
      refreshToken: credentials => Promise.resolve(credentials),
      getApiKey: () => token,
    },
    streamSimple(model, context, options) {
      const headers = isAutoReviewModel(model.id) && !hasHeader(options?.headers, "x-openai-subagent")
        ? { ...options?.headers, "x-openai-subagent": "guardian" }
        : options?.headers;
      const withRewrittenPayload = {
        ...options,
        ...(headers ? { headers } : {}),
        onPayload: async (payload: unknown, currentModel: typeof model) => {
          const transformed = await options?.onPayload?.(payload, currentModel);
          const effective = transformed === undefined ? payload : transformed;
          return rewriteCodexPayload(effective, client.codexProvider) ?? effective;
        },
      };
      const lowLevel = options as (SimpleStreamOptions & OpenAICodexResponsesOptions) | undefined;
      const useLowLevel = Boolean(
        lowLevel &&
        lowLevel.reasoning === undefined &&
        (
          lowLevel.reasoningEffort !== undefined ||
          lowLevel.reasoningSummary !== undefined ||
          lowLevel.serviceTier !== undefined ||
          lowLevel.textVerbosity !== undefined
        ),
      );
      if (useLowLevel) {
        return streamCodex(
          model as Model<"openai-codex-responses">,
          context,
          withRewrittenPayload as OpenAICodexResponsesOptions,
        );
      }
      return streamSimpleCodex(
        model as Model<"openai-codex-responses">,
        context,
        withRewrittenPayload,
      );
    },
  };
}
