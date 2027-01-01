import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  setRuntimeOverrides,
  type MagpieConfig,
  type MagpieSkillsMode,
  type MagpieTargetScope,
} from "../config.js";
import type { MagpieCarriedSkill, MagpieLibraryBundle } from "../types/magpie.js";
import type { MagpieClient } from "./client.js";

export const ROUTER_SKILL_NAME = "magpie-skills";
const ROUTER_DESC_MAX = 1024;
const MAX_SKILL_NAME_LEN = 64;
const ROUTER_DESC_HEAD = "The user's skills. Read this before any task one of them may fit, to find the skill and read its SKILL.md: ";

export interface ParsedSkillMeta {
  name?: string;
  description?: string;
  disableModelInvocation: boolean;
  userInvocable: boolean;
  argumentHint?: string;
}

interface SkillRouterCache {
  etag?: string;
  bundle: MagpieLibraryBundle;
}

interface PreparedSkill {
  skill: MagpieCarriedSkill;
  slug: string;
  meta: ParsedSkillMeta;
  direct: boolean;
  hasCode: boolean;
  description: string;
}

export interface SkillRouterStatus {
  enabled: boolean;
  mode: MagpieSkillsMode;
  scope: MagpieTargetScope;
  dir?: string;
  totalSkills: number;
  routedCount: number;
  directCount: number;
  stubCount: number;
  skippedCollisions: string[];
  unnamedCount: number;
  etag?: string;
  lastError?: string;
  source?: "network" | "304" | "cache" | "disabled";
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Dependency-free parser for SKILL.md YAML frontmatter.
 * Supports plain scalars, single/double-quoted strings, and `>` / `|` block scalars.
 */
export function parseSkillFrontmatter(raw: string): ParsedSkillMeta {
  const meta: ParsedSkillMeta = {
    disableModelInvocation: false,
    userInvocable: true,
  };
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return meta;
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx < 0) return meta;
  const afterEnd = normalized[endIdx + 4];
  if (afterEnd !== undefined && afterEnd !== "\n") return meta;

  const lines = normalized.slice(4, endIdx).split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      i++;
      continue;
    }
    const key = match[1]!.toLowerCase();
    const rest = match[2] ?? "";
    let value: string;

    if (/^[>|][-+]?\s*$/.test(rest)) {
      const folded = rest.trim().startsWith(">");
      const blockLines: string[] = [];
      let j = i + 1;
      let blockIndent: number | undefined;
      while (j < lines.length) {
        const next = lines[j]!;
        if (next.trim() === "") {
          blockLines.push("");
          j++;
          continue;
        }
        const indent = next.search(/\S/);
        if (indent <= 0) break;
        if (blockIndent === undefined) blockIndent = indent;
        blockLines.push(next.slice(Math.min(indent, blockIndent)));
        j++;
      }
      value = folded ? blockLines.join(" ") : blockLines.join("\n");
      i = j;
    } else {
      const continuation: string[] = [rest];
      let j = i + 1;
      if (!rest.startsWith('"') && !rest.startsWith("'")) {
        while (j < lines.length) {
          const next = lines[j]!;
          if (next.trim() === "") break;
          const indent = next.search(/\S/);
          if (indent <= 0) break;
          continuation.push(next.trim());
          j++;
        }
      }
      value = continuation.length > 1 ? continuation.join(" ") : unquoteYamlScalar(rest);
      i = j;
    }

    if (key === "name") {
      const name = value.trim();
      if (name) meta.name = name;
    } else if (key === "description") {
      const desc = collapseSpaces(value);
      if (desc) meta.description = desc;
    } else if (key === "disable-model-invocation") {
      meta.disableModelInvocation = value.trim().toLowerCase() === "true";
    } else if (key === "user-invocable") {
      if (value.trim().toLowerCase() === "false") meta.userInvocable = false;
    } else if (key === "argument-hint") {
      const hint = collapseSpaces(value);
      if (hint) meta.argumentHint = hint;
    }
  }

  return meta;
}

export function baseAgentId(id: string): string {
  return id.split("@", 1)[0]!.split("#", 1)[0]!.toLowerCase();
}

export function bundleMentionsPi(bundle: MagpieLibraryBundle): boolean {
  if (bundle.skills.some(skill => skill.agents.some(agent => baseAgentId(agent) === "pi"))) {
    return true;
  }
  if (bundle.instructions?.agents?.some(agent => baseAgentId(agent) === "pi")) {
    return true;
  }
  if (bundle.instructions?.sets?.some(set => set.agents?.some(agent => baseAgentId(agent) === "pi"))) {
    return true;
  }
  return false;
}

export function selectSkillsForPi(bundle: MagpieLibraryBundle, scope: MagpieTargetScope): MagpieCarriedSkill[] {
  if (scope === "all") return [...bundle.skills];
  const filterForPi = scope === "pi" || bundleMentionsPi(bundle);
  if (!filterForPi) return [...bundle.skills];
  return bundle.skills.filter(skill =>
    bundle.noAgents ||
    skill.agents.length === 0 ||
    skill.agents.some(agent => baseAgentId(agent) === "pi"),
  );
}

/**
 * Normalize a skill name into a strict Agent Skills slug:
 * lowercase letters, digits, single hyphens, max 64 chars.
 */
export function normalizeSkillSlug(raw: string): string {
  let slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length > MAX_SKILL_NAME_LEN) {
    slug = slug.slice(0, MAX_SKILL_NAME_LEN).replace(/-+$/g, "");
  }
  return slug || "skill";
}

function uniqueSlug(base: string, used: Set<string>): string {
  let candidate = normalizeSkillSlug(base);
  if (candidate === ROUTER_SKILL_NAME) candidate = `${ROUTER_SKILL_NAME}-item`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  for (let n = 2; n < 10_000; n++) {
    const suffix = `-${n}`;
    const trimmed = candidate.slice(0, MAX_SKILL_NAME_LEN - suffix.length).replace(/-+$/g, "") || "skill";
    const next = `${trimmed}${suffix}`;
    if (!used.has(next)) {
      used.add(next);
      return next;
    }
  }
  return `${candidate.slice(0, 56)}-${used.size}`;
}

export function truncateUtf16(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  if (maxUnits <= 1) return text.slice(0, Math.max(0, maxUnits));
  const target = maxUnits - 1;
  let end = target;
  // Avoid cutting inside a UTF-16 surrogate pair.
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

function firstSentenceRunes(desc: string): string[] {
  const runes = [...desc];
  for (let i = 1; i < runes.length; i++) {
    const ch = runes[i]!;
    const next = runes[i + 1];
    const isEnd =
      "。;；\n".includes(ch) ||
      (".!?".includes(ch) && (next === undefined || /\s/.test(next)));
    if (isEnd) return runes.slice(0, i);
  }
  return runes;
}

function cutRunes(runes: string[], max: number): string {
  if (runes.length <= max) return runes.join("");
  return `${runes.slice(0, max).join("").trim()}…`;
}

/**
 * Port of Magpie's `routerDesc` (internal/library/skill_router.go).
 * Guarantees `description.length <= 1024` UTF-16 code units.
 */
export function buildRouterDescription(entries: Array<{ name: string; description: string }>): {
  description: string;
  unnamed: number;
} {
  const names = entries.map(entry => entry.name);
  const firsts = entries.map(entry => firstSentenceRunes(entry.description));

  for (let n = 80; n >= 0; n--) {
    const parts = names.map((name, i) => {
      if (n === 0) return name;
      const summary = cutRunes(firsts[i]!, n);
      return summary ? `${name} (${summary})` : name;
    });
    const candidate = `${ROUTER_DESC_HEAD}${parts.join("; ")}.`;
    if (candidate.length <= ROUTER_DESC_MAX) {
      return { description: candidate, unnamed: 0 };
    }
  }

  const more = (kept: number): string =>
    kept === 0
      ? `${names.length} skills, each listed in this skill's SKILL.md.`
      : `, and ${names.length - kept} more, each listed in this skill's SKILL.md.`;

  let fit = 0;
  let len = ROUTER_DESC_HEAD.length;
  for (let k = 0; k < names.length; k++) {
    if (k > 0) len += 2; // ", "
    len += names[k]!.length;
    if (len + more(k + 1).length > ROUTER_DESC_MAX) break;
    fit = k + 1;
  }

  return {
    description: `${ROUTER_DESC_HEAD}${names.slice(0, fit).join(", ")}${more(fit)}`,
    unnamed: names.length - fit,
  };
}

export function buildRouterSkillMarkdown(
  routerName: string,
  entries: Array<{ name: string; description: string; skillMdPath: string; hasCode: boolean }>,
): { content: string; unnamed: number } {
  const { description, unnamed } = buildRouterDescription(entries);
  const lines: string[] = [
    "---",
    `name: ${routerName}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    "# The user's skills",
    "",
    "Each skill below is a folder of instructions, and often scripts or templates, for one kind of task. " +
      "When a task matches a skill's description, read that skill's SKILL.md at the exact path given before you start (it is there, so don't search for it), and follow it. " +
      "A file or script a skill names is in that skill's own folder, beside its SKILL.md.",
    "",
  ];
  if (entries.some(entry => entry.hasCode)) {
    lines.push(
      "A skill marked with code has a code.js: magpie's MCP router runs it in its run_code tool as `skills.<name>(args)` (- as _), calling the router's tools, in one step. Its SKILL.md says which args it takes.",
      "",
    );
  }
  for (const entry of entries) {
    lines.push(`## ${entry.name}`, "");
    if (entry.description) lines.push(entry.description, "");
    lines.push(`SKILL.md: \`${entry.skillMdPath}\``, "");
    if (entry.hasCode) {
      lines.push(`With code: \`skills.${entry.name.replace(/-/g, "_")}(args)\` in run_code`, "");
    }
  }
  return { content: `${lines.join("\n")}\n`, unnamed };
}

export function buildSlashStubMarkdown(
  slug: string,
  description: string,
  argumentHint: string | undefined,
  targetSkillMdPath: string,
): string {
  const safeDesc = truncateUtf16(collapseSpaces(description) || slug, ROUTER_DESC_MAX);
  const lines = [
    "---",
    `name: ${slug}`,
    `description: ${JSON.stringify(safeDesc)}`,
  ];
  if (argumentHint) lines.push(`argument-hint: ${JSON.stringify(collapseSpaces(argumentHint))}`);
  lines.push("disable-model-invocation: true", "---", "");
  lines.push(
    `The user called up the skill ${slug}. Its instructions are in its SKILL.md at \`${targetSkillMdPath}\`: ` +
      "read that file now, before anything else (it is there, so don't search for it), and follow it for this task. " +
      "A file or script it names is in that skill's own folder, beside its SKILL.md.",
  );
  return `${lines.join("\n")}\n`;
}

function isValidRelativeSkillFile(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\")) return false;
  const cleaned = posix.normalize(relPath);
  if (cleaned !== relPath || cleaned === "." || cleaned === ".." || cleaned.startsWith("../")) return false;
  if (posix.basename(cleaned) === ".magpie-pulled") return false;
  return true;
}

function isSafeDirName(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && !name.startsWith(".") && !name.includes("/") && !name.includes("\\");
}

function isValidPiSkillName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_SKILL_NAME_LEN && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);
}

function ensureValidDirectSkillMarkdown(raw: string, slug: string, fallbackDesc: string): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const meta = parseSkillFrontmatter(normalized);
  const needsNameFix = !meta.name || !isValidPiSkillName(meta.name);
  const desc = collapseSpaces(meta.description || fallbackDesc || slug);
  const safeDesc = truncateUtf16(desc, ROUTER_DESC_MAX);
  const needsDescFix = !meta.description || meta.description.length > ROUTER_DESC_MAX;
  if (!needsNameFix && !needsDescFix) return raw;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx >= 0 && (normalized[endIdx + 4] === undefined || normalized[endIdx + 4] === "\n")) {
      const body = normalized.slice(endIdx + 4).replace(/^\n+/, "");
      const frontLines = [
        "---",
        `name: ${needsNameFix ? slug : meta.name}`,
        `description: ${JSON.stringify(safeDesc)}`,
      ];
      if (meta.argumentHint) frontLines.push(`argument-hint: ${JSON.stringify(meta.argumentHint)}`);
      if (meta.disableModelInvocation) frontLines.push("disable-model-invocation: true");
      if (!meta.userInvocable) frontLines.push("user-invocable: false");
      frontLines.push("---", "");
      return `${frontLines.join("\n")}\n${body}`;
    }
  }
  return `---\nname: ${slug}\ndescription: ${JSON.stringify(safeDesc)}\n---\n\n${raw}`;
}

async function isRegularFileFollowingSymlink(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectoryFollowingSymlink(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function scanSkillDirNames(dir: string, names: Set<string>, includeRootFiles: boolean): Promise<void> {
  if (!(await isDirectoryFollowingSymlink(dir))) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  const skillMd = join(dir, "SKILL.md");
  if (entries.some(e => e.name === "SKILL.md") && await isRegularFileFollowingSymlink(skillMd)) {
    try {
      const raw = await readFile(skillMd, "utf8");
      const meta = parseSkillFrontmatter(raw);
      if (meta.description) names.add(meta.name || dir.split(/[\\/]/).pop() || "");
    } catch { /* skip unreadable */ }
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(dir, entry.name);
    if (await isDirectoryFollowingSymlink(fullPath)) {
      await scanSkillDirNames(fullPath, names, false);
    } else if (includeRootFiles && entry.name.endsWith(".md") && await isRegularFileFollowingSymlink(fullPath)) {
      try {
        const raw = await readFile(fullPath, "utf8");
        const meta = parseSkillFrontmatter(raw);
        if (meta.description) {
          names.add(meta.name || entry.name.slice(0, -3));
        }
      } catch { /* skip unreadable */ }
    }
  }
}

/**
 * Scan standard Pi & Agent skill directories read-only to avoid name collisions
 * (for example when Magpie desktop already synced skills or `magpie-skills` locally).
 * Broken symlinks are ignored, matching Pi's `loadSkillsFromDir`.
 */
export async function discoverExistingLocalSkillNames(
  cwd = process.cwd(),
  agentDir = getAgentDir(),
  home = homedir(),
): Promise<Set<string>> {
  const names = new Set<string>();
  const dirs = new Set<string>([
    join(agentDir, "skills"),
    join(home, ".agents", "skills"),
    resolve(cwd, ".pi", "skills"),
  ]);

  let current = resolve(cwd);
  while (true) {
    dirs.add(join(current, ".agents", "skills"));
    try {
      await stat(join(current, ".git"));
      break;
    } catch {
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  for (const dir of dirs) {
    await scanSkillDirNames(dir, names, true);
  }
  return names;
}

export async function resolveSkillRouterBaseDir(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<string> {
  const cacheRoot = env.XDG_CACHE_HOME?.trim() || join(home, ".cache");
  const primary = join(cacheRoot, "pi-magpie", "skill-router");
  try {
    await mkdir(primary, { recursive: true });
    return primary;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EROFS" || code === "EPERM") {
      const fallback = join(tmpdir(), "pi-magpie", "skill-router");
      await mkdir(fallback, { recursive: true });
      return fallback;
    }
    throw error;
  }
}

async function writeSkillFiles(targetDir: string, skill: MagpieCarriedSkill, skillMdOverride?: string): Promise<void> {
  const execSet = new Set(skill.exec ?? []);
  await mkdir(targetDir, { recursive: true });
  for (const [relPath, b64] of Object.entries(skill.files)) {
    if (!isValidRelativeSkillFile(relPath)) continue;
    const dest = join(targetDir, ...relPath.split("/"));
    await mkdir(dirname(dest), { recursive: true });
    if (relPath === "SKILL.md" && skillMdOverride !== undefined) {
      await writeFile(dest, skillMdOverride, "utf8");
    } else {
      await writeFile(dest, Buffer.from(b64, "base64"));
    }
    if (execSet.has(relPath)) {
      await chmod(dest, 0o755);
    }
  }
}

function getSkillMarkdown(skill: MagpieCarriedSkill): string | undefined {
  const b64 = skill.files["SKILL.md"];
  if (b64 === undefined) return undefined;
  return Buffer.from(b64, "base64").toString("utf8");
}

function instanceHash(baseUrl: string, agentDir: string, cwd: string): string {
  return createHash("sha256")
    .update(`${baseUrl}\0${agentDir}\0${cwd}`)
    .digest("hex")
    .slice(0, 12);
}

export class SkillRouterController {
  enabled: boolean;
  mode: MagpieSkillsMode;
  scope: MagpieTargetScope;

  private readonly agentDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly baseDirOverride?: string;
  private lastSignature: string | undefined;
  private status: SkillRouterStatus;

  constructor(
    private readonly client: MagpieClient,
    config: MagpieConfig,
    options: { agentDir?: string; env?: NodeJS.ProcessEnv; home?: string; baseDir?: string } = {},
  ) {
    this.enabled = config.skillsRouter;
    this.mode = config.skillsMode;
    this.scope = config.skillsScope;
    this.agentDir = options.agentDir ?? getAgentDir();
    this.env = options.env ?? process.env;
    this.home = options.home ?? homedir();
    this.baseDirOverride = options.baseDir;
    this.status = {
      enabled: this.enabled,
      mode: this.mode,
      scope: this.scope,
      totalSkills: 0,
      routedCount: 0,
      directCount: 0,
      stubCount: 0,
      skippedCollisions: [],
      unnamedCount: 0,
    };
  }

  private async paths(cwd: string): Promise<{ instanceDir: string; skillsDir: string; cacheFile: string }> {
    const baseDir = this.baseDirOverride ?? await resolveSkillRouterBaseDir(this.env, this.home);
    const instanceDir = join(baseDir, instanceHash(this.client.config.baseUrl, this.agentDir, resolve(cwd)));
    return {
      instanceDir,
      skillsDir: join(instanceDir, "skills"),
      cacheFile: join(instanceDir, "cache.json"),
    };
  }

  private async readCache(cacheFile: string): Promise<SkillRouterCache | undefined> {
    try {
      const parsed = JSON.parse(await readFile(cacheFile, "utf8")) as SkillRouterCache;
      if (parsed && typeof parsed === "object" && parsed.bundle && Array.isArray(parsed.bundle.skills)) {
        return parsed;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async writeCache(cacheFile: string, cache: SkillRouterCache): Promise<void> {
    await mkdir(dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, JSON.stringify(cache), "utf8");
  }

  invalidateCache(): void {
    this.status.etag = undefined;
    this.lastSignature = undefined;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    this.status.enabled = enabled;
    setRuntimeOverrides({ skillsRouter: enabled });
  }

  async setMode(mode: MagpieSkillsMode): Promise<void> {
    this.enabled = true;
    this.mode = mode;
    this.status.enabled = true;
    this.status.mode = mode;
    setRuntimeOverrides({ skillsRouter: true, skillsMode: mode });
  }

  async setScope(scope: MagpieTargetScope): Promise<void> {
    this.enabled = true;
    this.scope = scope;
    this.status.enabled = true;
    this.status.scope = scope;
    setRuntimeOverrides({ skillsRouter: true, skillsScope: scope });
  }

  getStatus(): SkillRouterStatus {
    return { ...this.status, skippedCollisions: [...this.status.skippedCollisions] };
  }

  summary(): string {
    if (!this.enabled) return "off";
    if (this.status.lastError && this.status.totalSkills === 0) return "error";
    if (this.status.totalSkills === 0) return "0 skills";
    if (this.mode === "router") {
      return `${this.status.routedCount} routed, ${this.status.directCount} direct`;
    }
    return `${this.status.directCount} direct`;
  }

  formatStatus(): string {
    if (!this.enabled) {
      return `Magpie skills router: disabled (mode: ${this.mode}, scope: ${this.scope})`;
    }
    const lines = [
      `Magpie skills router: enabled (mode: ${this.mode}, scope: ${this.scope}, source: ${this.status.source ?? "none"})`,
      `Skills: ${this.status.totalSkills} loaded (${this.status.routedCount} routed via ${ROUTER_SKILL_NAME}, ${this.status.directCount} direct, ${this.status.stubCount} slash stubs)`,
    ];
    if (this.status.dir) lines.push(`Cache dir: ${this.status.dir}`);
    if (this.status.skippedCollisions.length) {
      lines.push(`Skipped (already local): ${this.status.skippedCollisions.join(", ")}`);
    }
    if (this.status.unnamedCount > 0) {
      lines.push(`Note: ${this.status.unnamedCount} skill(s) exceeded the 1024-char router description and remain listed inside ${ROUTER_SKILL_NAME}/SKILL.md.`);
    }
    if (this.status.lastError) {
      lines.push(`Last error: ${this.status.lastError}`);
    }
    return lines.join("\n");
  }

  private async materialize(
    skillsDir: string,
    bundle: MagpieLibraryBundle,
    cwd: string,
  ): Promise<{
    totalSkills: number;
    routedCount: number;
    directCount: number;
    stubCount: number;
    skippedCollisions: string[];
    unnamedCount: number;
    signature: string;
  }> {
    await mkdir(skillsDir, { recursive: true });
    const existingLocal = await discoverExistingLocalSkillNames(cwd, this.agentDir, this.home);
    const selected = selectSkillsForPi(bundle, this.scope);

    const usedSlugs = new Set<string>();
    const prepared: PreparedSkill[] = [];
    for (const skill of selected) {
      const skillMd = getSkillMarkdown(skill);
      if (skillMd === undefined) continue;
      const meta = parseSkillFrontmatter(skillMd);
      const slug = uniqueSlug(skill.called || meta.name || skill.name, usedSlugs);
      const direct = this.mode === "direct" || skill.router === "direct" || meta.disableModelInvocation;
      const hasCode = Object.prototype.hasOwnProperty.call(skill.files, "code.js");
      const description = collapseSpaces(meta.description || skill.note || skill.name);
      prepared.push({ skill, slug, meta, direct, hasCode, description });
    }

    const skippedCollisions: string[] = [];
    const directItems: PreparedSkill[] = [];
    const routedItems: PreparedSkill[] = [];

    for (const item of prepared) {
      if (item.direct) {
        if (existingLocal.has(item.slug) || (item.meta.name && existingLocal.has(item.meta.name))) {
          skippedCollisions.push(item.slug);
          continue;
        }
        directItems.push(item);
      } else {
        routedItems.push(item);
      }
    }

    const keepTopLevel = new Set<string>();
    let routedCount = 0;
    let stubCount = 0;
    let unnamedCount = 0;

    // 1. Direct skills (either mode="direct", router="direct", or disable-model-invocation: true)
    for (const item of directItems) {
      const dest = join(skillsDir, item.slug);
      await rm(dest, { recursive: true, force: true });
      const rawMd = getSkillMarkdown(item.skill)!;
      const fixedMd = ensureValidDirectSkillMarkdown(rawMd, item.slug, item.description);
      await writeSkillFiles(dest, item.skill, fixedMd);
      keepTopLevel.add(item.slug);
    }

    // 2. Routed skills inside magpie-skills/.skills/<safeDir>/... + optional /skill:<slug> stubs
    if (routedItems.length > 0) {
      if (existingLocal.has(ROUTER_SKILL_NAME)) {
        skippedCollisions.push(ROUTER_SKILL_NAME);
      } else {
        const routerDir = join(skillsDir, ROUTER_SKILL_NAME);
        const hiddenDir = join(routerDir, ".skills");
        await rm(routerDir, { recursive: true, force: true });
        await mkdir(hiddenDir, { recursive: true });
        keepTopLevel.add(ROUTER_SKILL_NAME);

        const routerEntries: Array<{ name: string; description: string; skillMdPath: string; hasCode: boolean }> = [];
        for (const item of routedItems) {
          const dirName = isSafeDirName(item.skill.name) ? item.skill.name : item.slug;
          const skillDir = join(hiddenDir, dirName);
          await writeSkillFiles(skillDir, item.skill);
          const skillMdPath = join(skillDir, "SKILL.md");
          routerEntries.push({
            name: item.skill.name,
            description: item.description,
            skillMdPath,
            hasCode: item.hasCode,
          });
          routedCount++;

          if (item.meta.userInvocable && !existingLocal.has(item.slug) && !keepTopLevel.has(item.slug)) {
            const stubDir = join(skillsDir, item.slug);
            await rm(stubDir, { recursive: true, force: true });
            await mkdir(stubDir, { recursive: true });
            const stubMd = buildSlashStubMarkdown(item.slug, item.description, item.meta.argumentHint, skillMdPath);
            await writeFile(join(stubDir, "SKILL.md"), stubMd, "utf8");
            keepTopLevel.add(item.slug);
            stubCount++;
          } else if (existingLocal.has(item.slug)) {
            skippedCollisions.push(item.slug);
          }
        }

        const { content, unnamed } = buildRouterSkillMarkdown(ROUTER_SKILL_NAME, routerEntries);
        await writeFile(join(routerDir, "SKILL.md"), content, "utf8");
        unnamedCount = unnamed;
      }
    }

    // Remove stale top-level directories no longer produced by this sync.
    try {
      const existing = await readdir(skillsDir);
      for (const name of existing) {
        if (!keepTopLevel.has(name)) {
          await rm(join(skillsDir, name), { recursive: true, force: true });
        }
      }
    } catch { /* ignore cleanup error */ }

    const totalSkills = routedCount + directItems.length;
    const signature = createHash("sha256")
      .update(JSON.stringify({
        mode: this.mode,
        scope: this.scope,
        routed: routedItems.map(item => [item.skill.name, item.slug, Object.keys(item.skill.files).length]),
        direct: directItems.map(item => [item.skill.name, item.slug, Object.keys(item.skill.files).length]),
        skippedCollisions,
        filesHash: createHash("sha256").update(JSON.stringify(bundle.skills.map(s => [s.name, s.router, s.files]))).digest("hex"),
      }))
      .digest("hex");

    return {
      totalSkills,
      routedCount,
      directCount: directItems.length,
      stubCount,
      skippedCollisions,
      unnamedCount,
      signature,
    };
  }

  /**
   * Synchronize skills from Magpie (with ETag/304 caching) and return the materialized
   * cache directory path to hand to Pi via `resources_discover`, or undefined when disabled/empty.
   * Never writes inside `<agentDir>`, `~/.agents`, or `<cwd>`.
   */
  async discover(cwd = process.cwd(), options: { force?: boolean } = {}): Promise<string | undefined> {
    const result = await this.sync(cwd, options);
    return result.dir;
  }

  async sync(cwd = process.cwd(), options: { force?: boolean } = {}): Promise<{ dir?: string; changed: boolean }> {
    const prevSignature = this.lastSignature;
    const { skillsDir, cacheFile } = await this.paths(cwd);

    if (!this.enabled) {
      this.status = {
        enabled: false,
        mode: this.mode,
        scope: this.scope,
        totalSkills: 0,
        routedCount: 0,
        directCount: 0,
        stubCount: 0,
        skippedCollisions: [],
        unnamedCount: 0,
        source: "disabled",
      };
      this.lastSignature = undefined;
      return { dir: undefined, changed: prevSignature !== undefined };
    }

    const cached = await this.readCache(cacheFile);
    let bundle: MagpieLibraryBundle | undefined;
    let etag: string | undefined = options.force ? undefined : cached?.etag;
    let source: SkillRouterStatus["source"] = "cache";
    let lastError: string | undefined;

    if (process.env.PI_OFFLINE === undefined) {
      try {
        const response = await this.client.library(etag);
        if (response.notModified) {
          bundle = cached?.bundle;
          etag = response.etag ?? etag;
          source = "304";
        } else {
          bundle = response.bundle;
          etag = response.etag;
          source = "network";
          await this.writeCache(cacheFile, { etag, bundle });
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (cached?.bundle) {
          bundle = cached.bundle;
          etag = cached.etag;
          source = "cache";
        }
      }
    } else if (cached?.bundle) {
      bundle = cached.bundle;
      etag = cached.etag;
      source = "cache";
    }

    if (!bundle) {
      this.status = {
        enabled: true,
        mode: this.mode,
        scope: this.scope,
        totalSkills: 0,
        routedCount: 0,
        directCount: 0,
        stubCount: 0,
        skippedCollisions: [],
        unnamedCount: 0,
        etag,
        lastError,
        source,
      };
      this.lastSignature = undefined;
      return { dir: undefined, changed: prevSignature !== undefined };
    }

    const materialized = await this.materialize(skillsDir, bundle, cwd);
    this.lastSignature = materialized.signature;
    const dir = materialized.totalSkills > 0 ? skillsDir : undefined;

    this.status = {
      enabled: true,
      mode: this.mode,
      scope: this.scope,
      dir,
      totalSkills: materialized.totalSkills,
      routedCount: materialized.routedCount,
      directCount: materialized.directCount,
      stubCount: materialized.stubCount,
      skippedCollisions: materialized.skippedCollisions,
      unnamedCount: materialized.unnamedCount,
      etag,
      lastError,
      source,
    };

    return { dir, changed: prevSignature !== materialized.signature };
  }
}
