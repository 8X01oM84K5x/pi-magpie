import { createHmac } from "node:crypto";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { MagpieClient } from "../lib/client.js";
import { literalKey } from "./magpie.js";

export const CODEX_PROVIDER = "openai-codex";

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
 * Override only endpoint and credentials so Pi keeps its native openai-codex models and protocol
 * (HTTP SSE and WebSocket). Any ChatGPT login stored in Pi's auth.json stays untouched and unsent.
 */
export function codexProviderConfig(client: MagpieClient, token: string): ProviderConfig {
  return {
    baseUrl: `${client.config.baseUrl}/backend-api`,
    apiKey: literalKey(token),
    headers: { "x-api-key": client.config.authToken },
    oauth: {
      name: "OpenAI Codex (Magpie)",
      login: () => Promise.reject(new Error("Sign in to OpenAI Codex in Magpie instead.")),
      refreshToken: credentials => Promise.resolve(credentials),
      getApiKey: () => token,
    },
  };
}

/**
 * Rewrite bare openai-codex model ids (e.g. "gpt-5.6-luna") to "<codexProvider>/<model>" so Magpie's
 * /backend-api/codex/responses always routes through serveAgent on its signed-in Codex account pool,
 * even when only a single Codex account is enabled in Magpie.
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
