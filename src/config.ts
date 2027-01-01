import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type MagpieTargetScope = "auto" | "pi" | "all";
export type MagpieSkillsMode = "router" | "direct";
export type StatusMode = "adaptive" | "compact" | "minimal" | "bar" | "classic";
export type QuotaDisplay = "remaining" | "used";

export interface MagpieConfig {
  baseUrl: string;
  apiKey?: string;
  authToken: string;
  usageStatus: boolean;
  quotaWarnings: boolean;
  /** Serve Pi's built-in openai-codex provider through Magpie. */
  openaiCodex: boolean;
  /** Dynamically register Magpie's MCP router via pi.registerMcpServer("magpie", ...). */
  mcpRouter: boolean;
  /** Which Magpie MCP hub endpoint to use: "auto" (prefers /pi, falls back to all when /pi is empty), "pi", or "all". */
  mcpScope: MagpieTargetScope;
  /** Dynamically expose Magpie Library skills via resources_discover without touching user skill folders. */
  skillsRouter: boolean;
  /** "router" (single compact magpie-skills entry + /skill:* stubs) or "direct" (every skill top-level). */
  skillsMode: MagpieSkillsMode;
  /** Which Magpie Library skills to include: "auto", "pi", or "all". */
  skillsScope: MagpieTargetScope;
  /** Status footer layout. */
  statusMode?: StatusMode;
  /** Whether the status footer shows the active provider. */
  showProvider?: boolean;
  /** Whether quota percentages show remaining or used quota. */
  quotaDisplay?: QuotaDisplay;
}

export type MagpieSettings = Required<Omit<MagpieConfig, "baseUrl" | "apiKey" | "authToken">>;

export type MagpieRuntimeOverrides = Partial<
  Pick<MagpieConfig, "mcpRouter" | "mcpScope" | "skillsRouter" | "skillsMode" | "skillsScope" | "openaiCodex">
>;

type SettingsLocks = Partial<Record<keyof MagpieSettings, string>>;

const RUNTIME_OVERRIDES_KEY = Symbol.for("pi-magpie.runtime-overrides");

function overridesStore(): MagpieRuntimeOverrides {
  const g = globalThis as Record<symbol, MagpieRuntimeOverrides | undefined>;
  if (!g[RUNTIME_OVERRIDES_KEY]) g[RUNTIME_OVERRIDES_KEY] = {};
  return g[RUNTIME_OVERRIDES_KEY]!;
}

export function getRuntimeOverrides(): MagpieRuntimeOverrides {
  return { ...overridesStore() };
}

export function setRuntimeOverrides(patch: MagpieRuntimeOverrides): void {
  const store = overridesStore();
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete store[key as keyof MagpieRuntimeOverrides];
    else (store as Record<string, unknown>)[key] = value;
  }
}

export function clearRuntimeOverrides(): void {
  const store = overridesStore();
  for (const key of Object.keys(store)) {
    delete store[key as keyof MagpieRuntimeOverrides];
  }
}

export function applyRuntimeOverrides(config: MagpieConfig): MagpieConfig {
  return { ...config, ...overridesStore() };
}

const DEFAULT_PORT = 3425;
const LOCAL_KEY_PATTERN = /^local-[0-9a-f]{32,}$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function magpieConfigDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(xdg, "magpie") : join(home, ".config", "magpie");
}

export function normalizeMagpieAddr(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith(":")) return `http://127.0.0.1${trimmed}`;
  if (trimmed.startsWith("0.0.0.0:")) return `http://127.0.0.1${trimmed.slice("0.0.0.0".length)}`;
  if (trimmed.startsWith("[::]:")) return `http://127.0.0.1${trimmed.slice("[::]".length)}`;
  if (trimmed.startsWith(":::")) return `http://127.0.0.1:${trimmed.slice(3)}`;
  return `http://${trimmed}`;
}

async function readJsonObject(path: string, errorLabel: string, strict: boolean): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      if (!strict) return {};
      throw new Error("expected a JSON object");
    }
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || !strict) return {};
    throw new Error(`Invalid ${errorLabel} in ${path}`, { cause: error });
  }
}

async function readLocalKey(magpieDir: string): Promise<string | undefined> {
  try {
    const value = (await readFile(join(magpieDir, "local-key"), "utf8")).trim();
    return LOCAL_KEY_PATTERN.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "1" || normalized === "true" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "off") return false;
  return false;
}

function parseTargetScope(value: unknown): MagpieTargetScope | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto" || normalized === "pi" || normalized === "all") return normalized;
  return undefined;
}

function parseSkillsMode(value: unknown): MagpieSkillsMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "router" || normalized === "direct") return normalized;
  return undefined;
}

function parseStatusMode(value: unknown): StatusMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "adaptive" || normalized === "compact" || normalized === "minimal" || normalized === "bar" || normalized === "classic") {
    return normalized;
  }
  return undefined;
}

function parseQuotaDisplay(value: unknown): QuotaDisplay | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "remaining" || normalized === "used") return normalized;
  return undefined;
}

function parseFileBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function normalizeBaseUrl(raw: string): { baseUrl: string; hostname: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new Error(`Invalid Magpie URL "${raw}"`, { cause: error });
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("MAGPIE_URL must be an HTTP(S) base URL without credentials, query or fragment");
  }
  const stripped = raw.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
  return { baseUrl: stripped, hostname: url.hostname };
}

/**
 * Load extension settings read-only.
 * Precedence: env > project `.pi/magpie.json` > global `<agentDir>/extensions/magpie.json` > Magpie settings.json > defaults.
 * Never creates or modifies any files.
 */
export async function loadConfig(
  cwd = process.cwd(),
  agentDir = getAgentDir(),
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<MagpieConfig> {
  const { input, values } = await readPreferences(cwd, agentDir, env);

  const magpieDir = magpieConfigDir(env, home);
  const magpieSettings = await readJsonObject(join(magpieDir, "settings.json"), "magpie app settings", false);
  const portValue = magpieSettings.port;
  const validPort = typeof portValue === "number" && Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535
    ? portValue
    : DEFAULT_PORT;

  const envUrl = env.MAGPIE_URL ?? env.MAGPIE_GW_URL ?? normalizeMagpieAddr(env.MAGPIE_ADDR);
  const rawBaseUrl = envUrl ?? (input.baseUrl === undefined ? `http://127.0.0.1:${validPort}` : input.baseUrl);
  const rawApiKey = env.MAGPIE_API_KEY ?? env.MAGPIE_KEY ?? input.apiKey;

  if (typeof rawBaseUrl !== "string" || (rawApiKey != null && typeof rawApiKey !== "string")) {
    throw new Error("magpie baseUrl and apiKey must be strings");
  }

  const { baseUrl, hostname } = normalizeBaseUrl(rawBaseUrl);
  const apiKey = rawApiKey?.trim() || undefined;

  let localKey: string | undefined;
  if (!apiKey && isLoopbackHostname(hostname) && magpieSettings.localKey === true) {
    localKey = await readLocalKey(magpieDir);
  }
  const authToken = apiKey ?? (localKey ? `${localKey}-pi` : "magpie-pi");

  return { baseUrl, apiKey, authToken, ...values };
}

// One allowlist drives startup, the settings panel's source labels and disk writes.
type Preference<T> = {
  fallback: T;
  parse: (raw: unknown) => T | undefined;
  env?: string;
};
const preferences: { [K in keyof MagpieSettings]: Preference<MagpieSettings[K]> } = {
  usageStatus: { fallback: true, parse: parseFileBool },
  statusMode: { fallback: "adaptive", parse: parseStatusMode },
  showProvider: { fallback: true, parse: parseFileBool },
  quotaDisplay: { fallback: "remaining", parse: parseQuotaDisplay },
  quotaWarnings: { fallback: true, parse: parseFileBool },
  openaiCodex: { fallback: true, parse: parseFileBool, env: "MAGPIE_OPENAI_CODEX" },
  mcpRouter: { fallback: true, parse: parseFileBool, env: "MAGPIE_MCP" },
  mcpScope: { fallback: "auto", parse: parseTargetScope, env: "MAGPIE_MCP_SCOPE" },
  skillsRouter: { fallback: true, parse: parseFileBool, env: "MAGPIE_SKILLS" },
  skillsMode: { fallback: "router", parse: parseSkillsMode, env: "MAGPIE_SKILLS_MODE" },
  skillsScope: { fallback: "auto", parse: parseTargetScope, env: "MAGPIE_SKILLS_SCOPE" },
};
const SETTINGS_KEYS = Object.keys(preferences) as (keyof MagpieSettings)[];

async function readPreferences(cwd: string, agentDir: string, env: NodeJS.ProcessEnv) {
  const global = await readJsonObject(join(agentDir, "extensions", "magpie.json"), "magpie settings", true);
  const project = await readJsonObject(join(cwd, ".pi", "magpie.json"), "magpie settings", true);
  const locked: SettingsLocks = {};
  const values = {} as MagpieSettings;
  function resolve<K extends keyof MagpieSettings>(key: K) {
    const { fallback, parse, env: variable } = preferences[key];
    const raw = variable ? env[variable] : undefined;
    const fromEnv = parse(typeof fallback === "boolean" ? parseBoolEnv(raw) : raw);
    const fromProject = parse(project[key]);
    if (fromEnv !== undefined) locked[key] = variable;
    else if (fromProject !== undefined) locked[key] = ".pi/magpie.json";
    values[key] = fromEnv ?? fromProject ?? parse(global[key]) ?? fallback;
  }
  SETTINGS_KEYS.forEach(resolve);
  return { input: { ...global, ...project }, values, locked };
}

/** The panel receives only editable preference fields and the sources of locked rows. */
export async function loadSettings(
  cwd: string,
  agentDir = getAgentDir(),
  env: NodeJS.ProcessEnv = process.env,
) {
  const { values, locked } = await readPreferences(cwd, agentDir, env);
  return { values, locked };
}

/** Persist non-secret settings to the global config without touching unknown or credential fields. */
export async function saveSettings(
  patch: Partial<MagpieSettings>,
  agentDir = getAgentDir(),
): Promise<void> {
  const updates: Record<string, unknown> = {};
  for (const key of SETTINGS_KEYS) {
    const value = preferences[key].parse(patch[key]);
    if (value !== undefined) updates[key] = value;
  }
  if (Object.keys(updates).length === 0) return;

  const dir = join(agentDir, "extensions");
  const path = join(dir, "magpie.json");
  const existing = await readJsonObject(path, "magpie settings", true);
  const next = { ...existing, ...updates };

  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.magpie.json.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}
