# AGENTS.md — Contributing, Protocols & Extensions

This guide defines the architecture, wire protocols, security guardrails, and contribution workflow for **`mcp-core`** and all **`mcp-plugin-*`** repositories. Both human contributors and AI coding agents should follow these conventions verbatim.

---

## 1. Architecture Overview

`mcp-core` is a pluggable, auto-discoverable Cloudflare Workers MCP router backed by D1 (`REGISTRY_DB`). Instead of a monolithic multi-Worker deployment, each capability is packaged as an independent 1-click Cloudflare Worker plugin that registers itself with `mcp-core`.

```text
MCP Client / Browser
        │
        ▼
   mcp-core (Cloudflare Worker + D1 REGISTRY_DB)
   ├── POST /mcp                       JSON-RPC 2.0 router + core_catalog / core_directory
   ├── GET  /marketplace               Authenticated UI Marketplace (built-in + custom markets)
   ├── GET  /.well-known/mcp-catalog.json   Live registered plugins & catalog_version
   ├── GET  /registry/directory        Machine-readable official plugin directory
   ├── POST /registry/register         Bearer/session-authenticated plugin registration
   ├── POST /registry/discover         Pull /.well-known/mcp-plugin.json from HTTPS URL
   └── /* (prefix proxy)               Forwards registered http_prefixes to plugin Workers
        │
        ▼ (HTTPS or Service Binding)
   mcp-plugin-* (Standalone 1-click Workers)
   ├── GET  /.well-known/mcp-plugin.json
   ├── POST /mcp
   ├── POST /register
   └── X-Plugin-* response headers (drift detection)
```

---

## 2. Plugin Wire Protocol (`mcp-pluggable-v1`)

Every plugin Worker **must** implement the following contract to work with `mcp-core`:

### 2.1 Discovery Manifest (`GET /.well-known/mcp-plugin.json`)

Must return HTTP `200` JSON with:

```json
{
  "plugin_id": "my-plugin",
  "name": "Human-Readable Plugin Name",
  "version": "1.0.0",
  "deployed_at": "2026-12-27T00:00:00.000Z",
  "min_core_version": "3.0.0",
  "schema_hash": "sha256:<64-hex-chars>",
  "http_prefixes": ["/my-plugin"],
  "tool_prefixes": ["my_plugin_"],
  "mcp_endpoint": "/mcp",
  "health_endpoint": "/my-plugin/health",
  "tools": [
    {
      "name": "my_plugin_action",
      "description": "Concise tool description.",
      "inputSchema": { "type": "object", "properties": {} }
    }
  ]
}
```

- **`deployed_at`**: Stamped at deploy time via `wrangler deploy --var PLUGIN_DEPLOYED_AT:...` (falling back to isolate boot time). Used to detect hotfixes even when `version` is unchanged.
- **`schema_hash`**: SHA-256 over the canonical JSON of `{ plugin_id, version, http_prefixes, tools, health_endpoint }`. `mcp-core` only bumps `catalog_version` when `version`, `deployed_at`, `schema_hash`, or `base_url` changes.
- **`min_core_version`**: Checked by `mcp-core` on registration; incompatible plugins are rejected with HTTP `400`.

### 2.2 Passive Drift Headers

Plugins should attach these headers to HTTP and `/mcp` responses:

- `X-Plugin-Id`: `<plugin_id>`
- `X-Plugin-Version`: `<semver>`
- `X-Plugin-Deployed-At`: `<ISO-8601 timestamp>`
- `X-Plugin-Schema-Hash`: `sha256:<hex>`

When `mcp-core` proxies a request and detects a mismatch in `X-Plugin-Deployed-At` or `X-Plugin-Schema-Hash`, it refreshes `/.well-known/mcp-plugin.json` asynchronously via `ctx.waitUntil(...)` without adding latency to the user's request.

### 2.3 Auto-Registration (`POST /registry/register`)

When a user provides `CORE_ROUTER_URL` and `PLUGIN_REGISTER_TOKEN` during a plugin's 1-click deploy, the plugin:
1. Auto-registers once per Worker isolate on first request via `ctx.waitUntil(...)`.
2. Exposes `POST /register` to trigger registration explicitly.
3. Sends `Authorization: Bearer <PLUGIN_REGISTER_TOKEN>` to `${CORE_ROUTER_URL}/registry/register`.

---

## 3. Custom Marketplace Feed Protocol (`mcp-market-v1`)

`mcp-core` ships with an authenticated UI Marketplace (`/marketplace`) preloaded with the built-in official directory (`src/directory.js`). Users can also import external markets via `POST /registry/markets` or the Marketplace UI.

Any `https://` URL returning JSON in either of these shapes is a valid market feed:

```json
{
  "market_id": "my-team-market",
  "name": "My Team MCP Plugins",
  "description": "Internal tools for our engineering group.",
  "plugins": [
    {
      "plugin_id": "widget-calc",
      "name": "Widget Calculator",
      "category": "engineering",
      "description": "Computes widget tolerances.",
      "repo_url": "https://github.com/org/mcp-plugin-widget-calc",
      "deploy_url": "https://deploy.workers.cloudflare.com/?url=https://github.com/org/mcp-plugin-widget-calc",
      "bindings": ["d1:WIDGET_DB"],
      "optional_env": ["API_KEY"],
      "http_prefixes": ["/widget"],
      "tools": ["widget_calc"]
    }
  ]
}
```

- Another `mcp-core` instance's `GET /registry/directory` output is natively compatible as an importable market feed.
- If `deploy_url` is omitted but `repo_url` is a public GitHub/GitLab URL, `mcp-core` synthesizes `https://deploy.workers.cloudflare.com/?url=<repo_url>`.
- Custom market URLs must use `https://` and cannot target localhost, private IPv4/IPv6 ranges, or link-local metadata endpoints.

---

## 4. Building a New Extension (`mcp-plugin-*`)

### 4.1 Required Repository Layout

```text
mcp-plugin-<name>/
├── wrangler.jsonc          # Worker name, main: "src/index.js", placeholder binding IDs
├── package.json            # "deploy" script stamping PLUGIN_DEPLOYED_AT (+ D1 migrate if stateful)
├── .dev.vars.example       # CORE_ROUTER_URL, PLUGIN_REGISTER_TOKEN, and any plugin secrets
├── migrations/             # Required only if using D1 (0001_<name>.sql)
├── src/
│   ├── index.js            # mcp-core plugin wrapper (manifest, headers, /register)
│   └── worker.js           # Core MCP + HTTP logic (standalone-compatible)
├── README.md               # Deploy to Cloudflare button, tools table, endpoints table
└── LICENSE                 # MIT
```

### 4.2 1-Click Deploy to Cloudflare Rules

1. **Public repo only:** Cloudflare Deploy buttons only work on public GitHub/GitLab repos.
2. **Placeholder IDs in `wrangler.jsonc`:** Use `"database_id": "00000000-0000-0000-0000-000000000000"` for D1 so Cloudflare auto-provisions a fresh database on click.
3. **Auto-migrations:** For D1 plugins, set `"deploy"` in `package.json` to:
   `"wrangler d1 migrations apply <BINDING> --remote && wrangler deploy --var PLUGIN_DEPLOYED_AT:$(node -e \"console.log(new Date().toISOString())\")"`
4. **No cross-Worker Service Bindings in OSS templates:** Use optional `https://` env vars (e.g., `CIRCUIT_SIM_URL`, `JUDGE_URL`) instead of Service Bindings so each plugin deploys independently in 1 click.

---

## 5. Security & Code Quality Guardrails

- **Fail-closed authentication:** Never fall back to unauthenticated access when `PLUGIN_REGISTER_TOKEN` is unset or still set to a placeholder (`replace-with-*`). Return HTTP `503`.
- **Private plugin URLs are opt-in:** Plugin URLs must be public `https://` unless `ALLOW_PRIVATE_PLUGINS=true`, which allows `http://` and private addresses for self-hosted plugins. It never applies to marketplace feeds, and link-local addresses stay blocked.
- **Constant-time verification:** Always use `timingSafeEqual` for Bearer tokens and HMAC-SHA256 session cookies (`HttpOnly; Secure; SameSite=Strict`).
- **No `eval` / `new Function`:** Write recursive-descent parsers for math, JQL, or expression evaluation.
- **Optional MCP lock:** When `MCP_ACCESS_TOKEN` is set, `/mcp` and `/edge/mcp` require it as a Bearer token. It is separate from `PLUGIN_REGISTER_TOKEN`, so MCP clients never hold the admin secret.
- **No personal data or hardcoded domains:** Never commit real emails, private domains, API keys, or personal names in public templates or seed migrations.
- **Standalone compatibility:** Every plugin's `POST /mcp` must handle `initialize`, `ping`, `tools/list`, and `tools/call` cleanly even when not connected to `mcp-core`.

---

## 6. Contribution & PR Checklist

1. Bump `CORE_VERSION` / `PLUGIN_VERSION` in both `wrangler.jsonc` and `package.json` (and `src/index.js` fallback).
2. Add numbered D1 migrations (`migrations/000N_*.sql`) using `IF NOT EXISTS`; never edit applied migrations in place.
3. Keep `src/directory.js` and `README.md` in sync when adding or renaming official plugins.
4. Test locally with `npm run migrate:local && npm run dev`, then verify:
   - `GET /health` returns `status: "ok"`
   - `GET /.well-known/mcp-plugin.json` or `/.well-known/mcp-catalog.json` validates
   - Unauthenticated `POST /registry/*` and `/marketplace/api/*` return `401` (or `503` if token unset).
