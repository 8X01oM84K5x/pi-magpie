# pi-magpie

A first-class [**yetone/magpie**](https://github.com/yetone/magpie) extension for [Pi](https://pi.dev), combining:

- **Zero-`models.json` dynamic catalog** (inspired by `pi-tribios`): registers `magpie` via `pi.registerProvider("magpie", ...)` with live discovery (`GET /v1/models`) and offline catalog persistence. Adding or removing models/providers/routing groups in Magpie updates Pi dynamically without ever editing `models.json`.
- **Native `openai-codex` takeover** (inspired by `pi-tribios`, adapted to Magpie's `/backend-api/codex` internals): transparently routes Pi's built-in `openai-codex` provider through Magpie's Codex account pool (SSE and WebSocket) while keeping Pi's Codex models and stored `auth.json` untouched. Falls back automatically when Magpie is unreachable or has no enabled Codex account.
- **Zero-`mcp.json` MCP routing**: dynamically registers Magpie's Streamable HTTP MCP Hub (`/mcp/magpie/hub/pi`, auto-falling back to `/mcp/magpie/hub` when `/pi` has no servers in isolated/remote environments) via `pi.registerMcpServer("magpie", ...)` with `HubLine` first-turn summary and `toolExposure: { ...: "direct" }` for always-loaded tools. Defers silently when `<agentDir>/mcp.json` or `.pi/mcp.json` already defines `"magpie"`.
- **Zero-mutation Skills routing**: fetches skills from `GET /v1/magpie/library` with `ETag` / `304` caching, materializes Magpie's compact Skill Router layout (`magpie-skills/SKILL.md` <= 1024 chars + hidden `.skills/<name>/...` + `/skill:<name>` `disable-model-invocation: true` stubs + direct/manual skills) inside `$XDG_CACHE_HOME/pi-magpie/skill-router/...` (falling back to `os.tmpdir()`), and exposes it through `resources_discover` without ever touching `<agentDir>/skills`, `~/.agents/skills`, or project directories.
- **Rich quota, credit, balance & reset tracking** (fusing `pi-tribios` + `@henryqw/pi-magpie`): shows `5h`, `weekly`, daily, credit package counts, prepaid balances, Claude extra-usage caps, Codex reset credits, active serving account, routing group fallbacks, and exhausted group states.
- **Single unified `/magpie` command with Tab autocomplete**: no cluttered `/magpie-model`, `/magpie-quota`, or `/magpie-groups` commands.

## Install

```sh
pi install /absolute/path/to/pi-magpie
```

Keep your Magpie gateway running (`magpie serve` or the desktop app; default `http://127.0.0.1:3425`).

> Note: `yetone/magpie` automatically recognizes packages named `pi-magpie` and skips writing a static `providers.magpie` block into `models.json`.

## Model protocols

Pi chooses a request format for each Magpie model. It honors `magpie_prefers` first, then selects from `native_endpoints` when listed. If several endpoints fit or the gateway omits these hints, pi-magpie consults Pi's bundled catalog using the provider and model ID. An unlisted model inherits a provider's API only when all its catalog entries use the same one. Ambiguous routes default to Chat Completions.

This lets Pi send Anthropic Messages, OpenAI Responses, Chat Completions and Gemini requests directly to Magpie. The gateway still receives the original model ID and handles account selection and routing. Discovery sends no inference requests. The selected API and gateway URL are cached together for offline use.

## Unified `/magpie` Command

All interactive features live under one `/magpie` command with multi-level Tab completion:

| Command | Description |
| --- | --- |
| `/magpie` or `/magpie quota [filter]` | Open the scrollable quota dashboard (`r` refresh + recheck off groups, `x` safe confirmed Codex reset, `↑/↓/PgUp/PgDn` scroll, `Esc/q` close). Alias: `/magpie usage`. |
| `/magpie quota refresh [filter]` | Explicitly refresh quota readings from Magpie and recheck exhausted routing groups. |
| `/magpie quota reset [filter]` | Refresh a Codex account, confirm its soonest-expiring reset credit, and redeem it safely. |
| `/magpie model [query]` | Live-refresh the Magpie catalog and switch by exact ID or fuzzy-filtered TUI picker (off groups badged & penalized). |
| `/magpie refresh` | Refresh live model catalog (`+added / -removed`), quota snapshots, MCP router, and skills router. |
| `/magpie groups [recheck]` | Show routing group `on`/`off` states, or send minimal streamed probes to recheck groups. |
| `/magpie codex [status\|on\|off]` | Inspect or dynamically toggle `openai-codex` takeover without `/reload`. |
| `/magpie mcp [status\|on\|off\|reconnect\|pi\|all]` | Inspect, toggle, reconnect, or switch scope (`/mcp/magpie/hub/pi` vs `/mcp/magpie/hub`) for Magpie's MCP router. |
| `/magpie skills [status\|on\|off\|refresh\|router\|direct\|pi\|all]` | Inspect, toggle, refresh, switch mode (`router` vs `direct`), or switch scope (`pi` vs `all`) for Magpie's skills router. |
| `/magpie settings` | Preview the quota footer and edit persistent preferences for footer layout, quota display, warnings, Codex, MCP and skills. |

## Quota footer and settings

Open `/magpie settings`. Use `Tab` and `Shift+Tab` to switch sections, `↑` and `↓` to select a row, and `←`, `→` or `Space` to change its value. The preview uses sample quotas. `Enter` saves changes across all sections. `Esc` discards them.

The **Quota display** row on the Footer page switches between `Remaining` (default) and `Used`. It applies to the footer percentages and circles, the `/magpie quota` dashboard, and the percentage bars and gauges. With the sample quotas, `18%` remaining is shown as `82%` used; the live preview updates as you toggle the row, and stays hidden while Usage status is off.

Colors always follow **remaining** quota, regardless of display mode: at or below `50%` remaining is yellow, and at or below `25%` remaining is red. In `Remaining` mode, filled gauges (circles, footer bars and dashboard bars) indicate quota left; in `Used` mode, the same gauges fill as quota is spent. Quota warnings keep their own independent thresholds and are not changed by this selector.

The `/magpie quota` dashboard shows each percentage window with its reset countdown, for example `5h 23% │ 3h 44m` and `weekly 87% │ 6d 07h` in `Remaining` mode (the same windows read `5h 77% │ 3h 44m` and `weekly 13% │ 6d 07h` in `Used` mode).

The circles `○ ◔ ◑ ◕ ●` show increasing **remaining** quota in `Remaining` mode and increasing **used** quota in `Used` mode. `○` means exhausted and `?` means no reading yet. `5h` and `7d` identify the five-hour and weekly limits. The footer uses Pi's existing `magpie-usage` status slot, so it can share a row with other extensions.

The shorter layouts show one active account. `+2` means two more accounts match, and `⚠ 2` means two additional warnings. Adaptive and minimal modes keep balances and reset credits in `/magpie` when percentage gauges are available.

| Mode | What appears |
| --- | --- |
| `adaptive` (default) | `Claude  5h ◕  7d ●` during normal use. At risk, the affected window adds a percentage. High risk adds a reset countdown when available. |
| `compact` | Circles with exact percentages. |
| `minimal` | Circles without percentages. |
| `bar` | Short horizontal bars with percentages. |
| `classic` | Original text format, such as `Claude 5h:88% weekly:85%`. |

Footer and warning changes apply immediately. Saving routing or skills settings reloads Pi's extensions once when idle. If Pi is busy, run `/reload` after the turn. The existing `/magpie codex`, `/magpie mcp` and `/magpie skills` commands still control the current session.

## Configuration

Priority: environment variables > project `.pi/magpie.json` > global `<agentDir>/extensions/magpie.json` > Magpie's read-only `~/.config/magpie/settings.json` (`port`, `localKey`) > defaults (`http://127.0.0.1:3425`).

Startup and discovery are read-only. Saving in `/magpie settings` writes only changed preferences to `<agentDir>/extensions/magpie.json` and preserves other fields. Settings controlled by the project or environment show their source and are read-only in the panel. The panel never imports credentials from the environment or project.

```sh
export MAGPIE_URL=http://127.0.0.1:3425      # or MAGPIE_GW_URL / MAGPIE_ADDR
export MAGPIE_API_KEY=sk-magpie-...          # optional for loopback; required for LAN or Codex resets
export MAGPIE_OPENAI_CODEX=1                 # 1/true/on (default) or 0/false/off
export MAGPIE_MCP=1                          # 1/true/on (default) or 0/false/off
export MAGPIE_MCP_SCOPE=auto                 # auto (default), pi, or all
export MAGPIE_SKILLS=1                       # 1/true/on (default) or 0/false/off
export MAGPIE_SKILLS_MODE=router             # router (default) or direct
export MAGPIE_SKILLS_SCOPE=auto              # auto (default), pi, or all
```

Or `.pi/magpie.json`:

```json
{
  "baseUrl": "http://127.0.0.1:3425",
  "usageStatus": true,
  "statusMode": "adaptive",
  "showProvider": true,
  "quotaDisplay": "remaining",
  "quotaWarnings": true,
  "openaiCodex": true,
  "mcpRouter": true,
  "mcpScope": "auto",
  "skillsRouter": true,
  "skillsMode": "router",
  "skillsScope": "auto"
}
```

## Native `openai-codex` Takeover

When `openaiCodex` is enabled and Magpie reports an active Codex account (`GET /v1/magpie/accounts`):

- Pi's `openai-codex` provider is overridden to point at `${baseUrl}/backend-api` with an `atob`-safe HS256 JWT placeholder and Magpie's token in `x-api-key`.
- Payload rewriting runs directly inside the provider's `streamSimple` adapter, so bare `openai-codex` model IDs (e.g. `gpt-5.6-luna` and hidden side-call models like `codex-auto-review` used by `@buyong/pi-codex-auto-review`) are rewritten to `${codexProvider}/${model}` even when called via `ctx.modelRegistry.streamSimple()` while the active model is another provider.
- Calls to `codex-auto-review` automatically include `x-openai-subagent: guardian` (when not already set) so Magpie treats them as guardian review side calls rather than overwriting the main thread's model.
- Your existing ChatGPT login in Pi's `auth.json` is never sent to Magpie or modified.

## Development

```sh
npm install
npm run typecheck
npm run lint
npm test
```

## Credits

Combines ideas and patterns from [`pi-tribios`](https://github.com/femiriss/pi-tribios) (derived from `@kaishin/pi-usage`) and [`@henryqw/pi-magpie`](https://pi.dev/packages/@henryqw/pi-magpie) targeting [`yetone/magpie`](https://github.com/yetone/magpie).
