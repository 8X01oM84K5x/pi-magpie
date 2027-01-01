export interface MagpieReasoningLevel {
  effort: string;
}

export interface MagpiePricing {
  prompt?: string | number;
  completion?: string | number;
  input_cache_read?: string | number;
  input_cache_write?: string | number;
}

export interface MagpieCatalogModel {
  id: string;
  object?: string;
  type?: string;
  kind?: string;
  owned_by?: string;
  name?: string;
  display_name?: string;
  magpie_label?: string;
  magpie_prefers?: string;
  native_endpoints?: string[];
  description?: string;
  context_window?: number;
  context_length?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  reasoning?: boolean;
  reasoning_levels?: string[];
  supported_reasoning_levels?: MagpieReasoningLevel[];
  modalities?: {
    input?: string[];
    output?: string[];
  };
  pricing?: MagpiePricing;
  rate?: number;
  rateWas?: number;
  free?: boolean;
}

export interface MagpieAccount {
  provider: string;
  providerName?: string;
  id: string;
  pin: string;
  kind: "account" | "key" | string;
  label: string;
  user?: string;
  plan?: string;
  on: boolean;
  models?: string[];
}

export interface MagpieBalancePart {
  name?: string;
  label?: string;
  amount?: number;
  balance?: string | number;
  unit?: string;
  expiresAt?: string;
}

export interface MagpieQuotaWindow {
  name: string;
  used?: number;
  remaining?: number;
  resetsAt?: string;
  notReadSince?: string;
  unlimited?: boolean;
  display?: string;
  text?: boolean;
  lane?: string;
  amount?: number;
  limit?: number;
  unit?: string;
  pool?: string;
  runsOutAt?: string;
  runsOut?: number;
  outlasts?: number;
  free?: boolean;
  balance?: number;
  balanceText?: string;
  aside?: boolean;
  apart?: boolean;
  credits?: boolean;
  group?: boolean;
}

export interface MagpieResetCard {
  id?: string;
  until?: string;
  window?: string;
}

export interface MagpieResetCredits {
  count: number;
  until?: string;
  byWindow?: boolean;
  fiveHour?: number;
  weekly?: number;
  team?: boolean;
  each?: MagpieResetCard[];
  weekEnds?: string;
}

export interface MagpieQuotaCard {
  provider: string;
  name: string;
  kind: "subscription" | "plan" | "balance" | string;
  plan?: string;
  user?: string;
  alias?: string;
  seat?: string;
  from?: string;
  pin?: string;
  windows: MagpieQuotaWindow[];
  balance?: string;
  balanceSplit?: MagpieBalancePart[];
  sharedBalance?: string;
  maybeShared?: boolean;
  creditsPool?: string;
  error?: string;
  asOf?: string;
  readAt?: string;
  readDeferred?: boolean;
  readError?: string;
  until?: string;
  renew?: string;
  signInEnds?: string;
  resets?: MagpieResetCredits;
  lastServedAt?: string;
  last?: boolean;
}

export interface MagpieRouteTry {
  model: string;
  name?: string;
  who?: string;
  kind?: string;
  account?: string;
  effort?: string;
  wire?: string;
  tier?: string;
  tier_served?: string;
  done?: boolean;
  status?: number;
  fail?: string;
  error?: string;
  ms?: number;
  ttft_ms?: number;
}

export interface MagpieSessionRoute {
  id: number;
  time?: string;
  asked: string;
  group?: string;
  group_name?: string;
  routing?: string;
  model?: string;
  effort?: string;
  served?: string;
  tries: MagpieRouteTry[];
  done: boolean;
  status: number;
  error?: string;
  ms?: number;
  started: number;
  duration: number;
  account?: string;
  accountPin?: string;
  quotaProvider?: string;
}

export interface MagpieResetOutcome {
  code: string;
  windows: number;
  message?: string;
}

export interface MagpieGatewayInfo {
  name?: string;
  version?: string;
  models?: number;
  mcp_hub?: boolean;
  draining?: boolean;
}

export interface MagpieMcpProbe {
  scope: "pi" | "all";
  url: string;
  hubOff: boolean;
  instructions?: string;
  summaryLine?: string;
  toolsKnown: boolean;
  toolCount?: number;
  toolNames: string[];
  directTools: string[];
}

export interface MagpieCarriedSkill {
  name: string;
  agents: string[];
  /** Relative slash path -> base64-encoded file bytes */
  files: Record<string, string>;
  exec?: string[];
  left?: string[];
  called?: string;
  note?: string;
  router?: string;
}

export interface MagpieLibraryBundle {
  noAgents?: boolean;
  instructions?: {
    agents?: string[];
    sets?: Array<{ id?: string; agents?: string[] }>;
  };
  skills: MagpieCarriedSkill[];
}

export type MagpieLibraryResponse =
  | { notModified: true; etag?: string }
  | { notModified: false; etag?: string; bundle: MagpieLibraryBundle };
