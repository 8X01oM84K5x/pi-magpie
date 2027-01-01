import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setRuntimeOverrides, type MagpieConfig, type MagpieTargetScope } from "../config.js";
import type { MagpieMcpProbe } from "../types/magpie.js";
import type { MagpieClient } from "./client.js";

export const MAGPIE_MCP_SERVER_NAME = "magpie";
const MAGPIE_MCP_TIMEOUT_SECONDS = 60;

interface McpExtensionApiLike {
  registerMcpServer?: (name: string, config: Record<string, unknown>) => void;
  unregisterMcpServer?: (name: string) => void;
}

export function supportsMcpRegistration(pi: ExtensionAPI): boolean {
  const candidate = pi as unknown as McpExtensionApiLike;
  return typeof candidate.registerMcpServer === "function" && typeof candidate.unregisterMcpServer === "function";
}

function mcpNamespace(name: string): string {
  return name.toLowerCase().replace(/-/g, "_");
}

function isServerDefinition(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.url === "string" || typeof entry.command === "string" || typeof entry.type === "string";
}

async function readMcpServersFile(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const servers = (parsed as Record<string, unknown>).mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return undefined;
    return servers as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Read-only check for an existing `"magpie"` MCP server defined in global `<agentDir>/mcp.json`
 * or project `<cwd>/.pi/mcp.json`. Never creates or modifies either file.
 */
export async function findConfiguredMagpieMcp(
  cwd = process.cwd(),
  agentDir = getAgentDir(),
): Promise<string | undefined> {
  const globalPath = join(agentDir, "mcp.json");
  const globalServers = await readMcpServersFile(globalPath);
  const globalKey = globalServers
    ? Object.keys(globalServers).find(name => mcpNamespace(name) === MAGPIE_MCP_SERVER_NAME && isServerDefinition(globalServers[name]))
    : undefined;

  const projectPath = join(cwd, ".pi", "mcp.json");
  const projectServers = await readMcpServersFile(projectPath);
  const projectKey = projectServers
    ? Object.keys(projectServers).find(name => mcpNamespace(name) === MAGPIE_MCP_SERVER_NAME && isServerDefinition(projectServers[name]))
    : undefined;

  if (projectKey) return projectPath;
  if (globalKey) return globalPath;
  return undefined;
}

function probeHasServers(probe: MagpieMcpProbe): boolean {
  if (probe.hubOff) return false;
  if ((probe.toolCount ?? 0) > 0) return true;
  return Boolean(probe.summaryLine?.startsWith("Tools of "));
}

export class McpRouterController {
  enabled: boolean;
  scope: MagpieTargetScope;
  registered = false;
  unsupported = false;
  overriddenByFile: string | undefined;
  activeProbe: MagpieMcpProbe | undefined;
  lastError: string | undefined;
  inactiveReason: string | undefined;

  private readonly agentDir: string;
  private cwd: string;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly client: MagpieClient,
    config: MagpieConfig,
    options: { agentDir?: string; cwd?: string } = {},
  ) {
    this.enabled = config.mcpRouter;
    this.scope = config.mcpScope;
    this.agentDir = options.agentDir ?? getAgentDir();
    this.cwd = options.cwd ?? process.cwd();
    this.unsupported = !supportsMcpRegistration(pi);
  }

  private unregisterIfNeeded(): void {
    if (!this.registered || !supportsMcpRegistration(this.pi)) {
      this.registered = false;
      return;
    }
    try {
      (this.pi as unknown as Required<McpExtensionApiLike>).unregisterMcpServer(MAGPIE_MCP_SERVER_NAME);
    } catch {
      // Ignore unregister errors on teardown.
    }
    this.registered = false;
  }

  async sync(options: { force?: boolean; cwd?: string } = {}): Promise<void> {
    if (options.cwd) this.cwd = options.cwd;
    this.lastError = undefined;
    this.inactiveReason = undefined;
    this.overriddenByFile = undefined;

    if (!supportsMcpRegistration(this.pi)) {
      this.unsupported = true;
      this.inactiveReason = "Current Pi version does not support pi.registerMcpServer() (requires Pi 0.99+/1.x).";
      return;
    }
    this.unsupported = false;

    if (!this.enabled) {
      this.unregisterIfNeeded();
      this.activeProbe = undefined;
      this.inactiveReason = "disabled";
      return;
    }

    const configuredPath = await findConfiguredMagpieMcp(this.cwd, this.agentDir);
    if (configuredPath && !options.force) {
      this.unregisterIfNeeded();
      this.activeProbe = undefined;
      this.overriddenByFile = configuredPath;
      return;
    }

    if (process.env.PI_OFFLINE !== undefined) {
      this.inactiveReason = "PI_OFFLINE is set";
      return;
    }

    const info = await this.client.info();
    if (!options.force && !info?.mcp_hub) {
      this.unregisterIfNeeded();
      this.activeProbe = undefined;
      this.inactiveReason = info
        ? "Magpie MCP router is off or has no servers"
        : "Magpie gateway unreachable";
      return;
    }

    let probe: MagpieMcpProbe;
    try {
      if (this.scope === "pi" || this.scope === "all") {
        probe = await this.client.probeMcpHub(this.scope);
      } else {
        const piProbe = await this.client.probeMcpHub("pi");
        if (probeHasServers(piProbe) || !info?.mcp_hub) {
          probe = piProbe;
        } else {
          const allProbe = await this.client.probeMcpHub("all");
          probe = probeHasServers(allProbe) ? allProbe : piProbe;
        }
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      if (!options.force) {
        this.unregisterIfNeeded();
        this.activeProbe = undefined;
      }
      return;
    }

    if (probe.hubOff && !options.force) {
      this.unregisterIfNeeded();
      this.activeProbe = probe;
      this.inactiveReason = "Magpie MCP hub is off";
      return;
    }

    const toolExposure: Record<string, "direct"> = {};
    for (const tool of probe.directTools) {
      toolExposure[tool] = "direct";
    }

    const serverConfig: Record<string, unknown> = {
      url: probe.url,
      headers: { Authorization: `Bearer ${this.client.config.authToken}` },
      timeout: MAGPIE_MCP_TIMEOUT_SECONDS,
      ...(probe.summaryLine ? { description: probe.summaryLine } : {}),
      ...(probe.directTools.length ? { toolExposure } : {}),
    };

    const api = this.pi as unknown as Required<McpExtensionApiLike>;
    if (options.force && this.registered) {
      api.unregisterMcpServer(MAGPIE_MCP_SERVER_NAME);
      this.registered = false;
    }
    api.registerMcpServer(MAGPIE_MCP_SERVER_NAME, serverConfig);
    this.registered = true;
    this.activeProbe = probe;
    this.overriddenByFile = configuredPath;
  }

  async setEnabled(enabled: boolean, cwd?: string): Promise<string> {
    this.enabled = enabled;
    setRuntimeOverrides({ mcpRouter: enabled });
    await this.sync({ force: enabled, cwd });
    if (!enabled) return "Magpie MCP router disabled for this session.";
    if (this.unsupported) return `Cannot enable Magpie MCP router: ${this.inactiveReason}`;
    if (this.lastError) return `Failed to enable Magpie MCP router: ${this.lastError}`;
    if (!this.registered) return `Magpie MCP router enabled, but inactive (${this.inactiveReason ?? "not connected"}).`;
    return this.formatStatus();
  }

  async setScope(scope: MagpieTargetScope, cwd?: string): Promise<string> {
    this.enabled = true;
    this.scope = scope;
    setRuntimeOverrides({ mcpRouter: true, mcpScope: scope });
    await this.sync({ force: true, cwd });
    if (this.lastError) return `Failed to switch MCP router scope to ${scope}: ${this.lastError}`;
    return this.formatStatus();
  }

  async reconnect(cwd?: string): Promise<string> {
    if (!this.enabled) {
      return "Magpie MCP router is disabled. Run /magpie mcp on to enable it.";
    }
    await this.sync({ force: true, cwd });
    if (this.lastError) return `Magpie MCP router reconnect failed: ${this.lastError}`;
    return this.formatStatus();
  }

  summary(): string {
    if (this.unsupported) return "unsupported";
    if (!this.enabled) return "off";
    if (this.overriddenByFile && !this.registered) return "mcp.json";
    if (this.registered && this.activeProbe) {
      const count = this.activeProbe.toolsKnown && this.activeProbe.toolCount !== undefined
        ? `${this.activeProbe.toolCount} tools`
        : "connected";
      return `${this.activeProbe.scope} (${count})`;
    }
    if (this.lastError) return "error";
    return "inactive";
  }

  formatStatus(): string {
    const lines: string[] = [];
    if (this.unsupported) {
      return `Magpie MCP router: unsupported (${this.inactiveReason ?? "pi.registerMcpServer unavailable"})`;
    }
    if (!this.enabled) {
      return `Magpie MCP router: disabled (scope: ${this.scope})`;
    }
    if (this.overriddenByFile && !this.registered) {
      return `Magpie MCP router: deferred to existing "magpie" entry in ${this.overriddenByFile}`;
    }
    if (this.registered && this.activeProbe) {
      const toolsInfo = this.activeProbe.toolsKnown && this.activeProbe.toolCount !== undefined
        ? `${this.activeProbe.toolCount} tool${this.activeProbe.toolCount === 1 ? "" : "s"}`
        : "tools pending";
      lines.push(`Magpie MCP router: registered (${this.activeProbe.scope} mode, configured scope: ${this.scope})`);
      lines.push(`Endpoint: ${this.activeProbe.url}`);
      lines.push(`Status: ${toolsInfo}${this.activeProbe.directTools.length ? `, direct: ${this.activeProbe.directTools.join(", ")}` : ""}`);
      if (this.activeProbe.summaryLine) lines.push(`Summary: ${this.activeProbe.summaryLine}`);
      if (this.overriddenByFile) {
        lines.push(`Note: ${this.overriddenByFile} also defines "magpie" and takes precedence in Pi.`);
      }
      return lines.join("\n");
    }
    if (this.lastError) {
      return `Magpie MCP router: error (${this.lastError})`;
    }
    return `Magpie MCP router: inactive (${this.inactiveReason ?? "not connected"}, scope: ${this.scope})`;
  }
}
