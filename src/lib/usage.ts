import { isCodexProvider, type MagpieClient } from "./client.js";
import type { MagpieAccount, MagpieQuotaCard, MagpieSessionRoute } from "../types/magpie.js";

const QUOTA_TTL_MS = 30_000;
const ACCOUNTS_TTL_MS = 60_000;

export class UsageStore {
  private cards: MagpieQuotaCard[] = [];
  private cardsCheckedAt = 0;
  private accountsCache: MagpieAccount[] = [];
  private accountsCheckedAt = 0;

  constructor(readonly client: MagpieClient) {}

  get snapshot(): MagpieQuotaCard[] {
    return this.cards;
  }

  get accounts(): MagpieAccount[] {
    return this.accountsCache;
  }

  async get(signal?: AbortSignal, force = false): Promise<MagpieQuotaCard[]> {
    if (force || Date.now() - this.cardsCheckedAt >= QUOTA_TTL_MS) {
      const next = await this.client.quotas({ kept: !force, signal });
      this.cards = next;
      this.cardsCheckedAt = Date.now();
    }
    return this.cards;
  }

  async getAccounts(signal?: AbortSignal, force = false): Promise<MagpieAccount[]> {
    if (force || Date.now() - this.accountsCheckedAt >= ACCOUNTS_TTL_MS) {
      try {
        this.accountsCache = await this.client.accounts(signal);
        this.accountsCheckedAt = Date.now();
      } catch {
        // Accounts endpoint may be unavailable on older Magpie versions or held keys.
      }
    }
    return this.accountsCache;
  }

  replaceAll(cards: MagpieQuotaCard[]): void {
    this.cards = cards;
    this.cardsCheckedAt = Date.now();
  }

  async refresh(selected?: MagpieQuotaCard[], signal?: AbortSignal): Promise<MagpieQuotaCard[]> {
    if (!selected || selected.length === 0) {
      const updated = await this.client.refreshQuotas(undefined, signal);
      this.replaceAll(updated);
      return updated;
    }
    let last: MagpieQuotaCard[] = this.cards;
    const errors: string[] = [];
    for (const card of selected) {
      try {
        last = await this.client.refreshQuotas(
          { provider: card.provider, user: card.user },
          signal,
        );
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    this.replaceAll(last);
    if (errors.length) {
      throw new Error(`${errors.length} quota refresh(es) failed: ${errors.join("; ")}`);
    }
    return last;
  }
}

export function cardKey(card: Pick<MagpieQuotaCard, "provider" | "user" | "alias" | "name">): string {
  const leaf = card.provider.split("/").at(-1)?.toLowerCase() ?? card.provider.toLowerCase();
  const owner = (card.user || card.alias || card.name).toLowerCase();
  return `${leaf}::${owner}`;
}

export function matchesCard(card: MagpieQuotaCard, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const values = [
    card.provider,
    card.name,
    card.kind,
    card.alias ?? "",
    card.user ?? "",
    card.pin ?? "",
    card.plan ?? "",
    isCodexProvider(card.provider) ? "openai-codex" : "",
  ];
  return values.some(value => value.toLowerCase() === q);
}

export interface ResolveActiveParams {
  cards: MagpieQuotaCard[];
  accounts: MagpieAccount[];
  model: { provider: string; id: string } | undefined;
  route?: MagpieSessionRoute;
  servesCodex: boolean;
  codexProvider: string;
}

/**
 * Determine which quota card(s) belong to the currently selected model.
 * Priority: exact session route match -> openai-codex takeover -> accounts?models=1 pin match -> provider prefix fallback.
 */
export function resolveActiveCards(params: ResolveActiveParams): MagpieQuotaCard[] {
  const { cards, accounts, model, route, servesCodex, codexProvider } = params;
  if (!model || !cards.length) return [];

  // 1. Exact serving account from /v1/magpie/route (when matching current model)
  if (model.provider === "magpie" && route && route.done && route.status >= 200 && route.status < 300 && route.asked === model.id) {
    if (route.accountPin) {
      const byPin = cards.filter(card => card.pin === route.accountPin);
      if (byPin.length) return byPin;
    }
    const routedProvider = route.quotaProvider || route.model?.split("/")[0];
    if (routedProvider && route.account) {
      const byUser = cards.filter(card =>
        card.provider === routedProvider &&
        Boolean(card.from) === Boolean(route.quotaProvider) &&
        (card.user === route.account || card.alias === route.account),
      );
      if (byUser.length) return byUser;
    }
  }

  // 2. Built-in openai-codex routed through Magpie
  if (model.provider === "openai-codex" && servesCodex) {
    const exact = cards.filter(card => card.provider.toLowerCase() === codexProvider.toLowerCase());
    if (exact.length) return exact;
    return cards.filter(card => isCodexProvider(card.provider));
  }

  if (model.provider !== "magpie") return [];

  // Skip routing group ids here — groups have no single account owner before a request runs.
  if (/(?:^|\/)group\/[^/]+$/.test(model.id)) return [];

  // 3. Magpie #9883 ownership: match active accounts serving <provider>/<model> via pin.
  const slash = model.id.indexOf("/");
  if (slash > 0) {
    const ownedBy = model.id.slice(0, slash);
    const bareId = model.id.slice(slash + 1);
    const matchingAccounts = accounts.filter(account =>
      account.on &&
      account.provider.toLowerCase() === ownedBy.toLowerCase() &&
      Array.isArray(account.models) &&
      account.models.includes(bareId),
    );
    if (matchingAccounts.length) {
      const pins = new Set(matchingAccounts.map(account => account.pin));
      const byPin = cards.filter(card => card.pin && pins.has(card.pin));
      if (byPin.length) return byPin;
    }
    // 4. Fallback: provider prefix match (for older Magpie servers without pin/accounts)
    const byProvider = cards.filter(card => card.provider.toLowerCase() === ownedBy.toLowerCase());
    if (byProvider.length) return byProvider;
  }

  return [];
}
