import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { matchesCard, resolveActiveCards, type UsageStore } from "../../lib/usage.js";
import type { MagpieSessionRoute } from "../../types/magpie.js";
import { formatCard, toProviderEntry } from "./format.js";

export function registerUsageTool(
  pi: ExtensionAPI,
  store: UsageStore,
  getRoute: () => MagpieSessionRoute | undefined,
): void {
  pi.registerTool({
    name: "get_usage",
    label: "Usage",
    description: "Read Magpie subscription quotas, allowances, balances, credits and Codex reset availability. Does not consume reset credits. Set provider to a provider id, name, alias, account, pin or kind (use \"magpie\" for all); force refreshes usage from Magpie.",
    parameters: Type.Object({
      provider: Type.Optional(Type.String()),
      force: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      try {
        const snapshots = await store.get(signal, params.force);
        const accounts = await store.getAccounts(signal, params.force);
        const requested = params.provider?.trim();
        const selected = requested && requested.toLowerCase() !== "magpie"
          ? snapshots.filter(card => matchesCard(card, requested))
          : snapshots;
        if (requested && requested.toLowerCase() !== "magpie" && !selected.length) {
          const available = [...new Set(snapshots.map(card => card.provider))].join(", ");
          throw new Error(`Unknown subscription "${requested}". Available: ${available || "none"}`);
        }
        const visible = params.force
          ? (await store.refresh(selected, signal)).filter(card =>
              !requested || requested.toLowerCase() === "magpie" || matchesCard(card, requested),
            )
          : selected;
        const active = resolveActiveCards({
          cards: visible,
          accounts,
          model: ctx.model,
          route: getRoute(),
          servesCodex: store.client.servesCodex,
          codexProvider: store.client.codexProvider,
        });
        const providers = visible.map(card => toProviderEntry(card, active.includes(card)));
        const currentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        return {
          content: [{
            type: "text",
            text: [
              ...(currentModel ? [`Current model: ${currentModel}`] : []),
              `Checked at: ${new Date().toISOString()}`,
              ...visible.map(card => formatCard(card, active.includes(card))),
              ...(!visible.length ? ["No Magpie quota data available."] : []),
            ].join("\n\n"),
          }],
          details: { currentModel, providers },
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        return {
          content: [{ type: "text", text: `Usage unavailable: ${error instanceof Error ? error.message : String(error)}` }],
          details: { providers: [] },
          isError: true,
        };
      }
    },
  });
}
