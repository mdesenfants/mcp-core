# mcp-core

A pluggable MCP router on Cloudflare Workers built for **bring-your-own-tools**. Start with a D1 registry, an authenticated `/marketplace` UI, and a 1-click deploy flow. Add your own Cloudflare Worker plugins—or import a custom JSON marketplace—without rewriting the router.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-core)

## Bring Your Own Tools

Do not wait for upstream maintainers to ship the exact tool you need. Any Worker that serves `/.well-known/mcp-plugin.json` can register with `mcp-core` using a Bearer token. It can expose its own MCP tools and web routes. It also advertises a `schema_hash` and `deployed_at` timestamp so the router notices code changes.

You can also point `/marketplace` at your own `mcp-market-v1` JSON feed. That lets you bundle internal tools, team presets, or private forks.

## Why Next-Token Prediction Is Not Enough

Large language models are good at guessing plausible wording. They are not good at running exact systems. Tokenizers chop numbers, IDs, and words into pieces that do not match math or spelling. A model can drop a carry, miss a letter inside a token, or invent a plausible-looking UUID.

Models also have no durable memory of what ran five minutes ago. They cannot tell if a teammate just changed an API field. For wiring diagrams, 3D parts, saw cuts, budgets, schedules, and shared notes, guessing the next word is a liability. `mcp-core` hands that work to small programs that compute, check, and store results directly.

## What You Get Out of the Box

- **1-click setup:** Creates the `mcp-core-registry` D1 database. Runs `migrations/0001_registry.sql` and `migrations/0002_markets.sql`. Asks for `PLUGIN_REGISTER_TOKEN`.
- **Marketplace UI (`/marketplace`):** Uses `PLUGIN_REGISTER_TOKEN` to set an `HttpOnly` HMAC-signed cookie. Lets you browse plugins, open 1-click deploy links, register Worker URLs, and import custom feeds.
- **Drift checks:** Reads `X-Plugin-Deployed-At` and `X-Plugin-Schema-Hash` headers. Refreshes manifests in the background and bumps `catalog_version`.
- **Directory & MCP tools:** `GET /registry/directory`, `core_directory`, and `core_catalog` report what is available and what is installed.
- **Extension guide:** See [`AGENTS.md`](./AGENTS.md) for the manifest format, market schema, and security rules.

## Quickstart

1. Click **Deploy to Cloudflare** above.
2. Enter a random `PLUGIN_REGISTER_TOKEN` (for example, `openssl rand -hex 24`).
3. Open `https://<your-core>.workers.dev/marketplace` and sign in.
4. Deploy a plugin below, or add a Worker URL under **Add Plugin**.

---

## Plugin Directory

Each plugin can run standalone or register with `mcp-core`.

### Stateless Compute, Engineering & Logic

| Plugin | What It Does | Everyday Example | 1-Click Deploy |
| :--- | :--- | :--- | :---: |
| **[mcp-plugin-circuit-sim](https://github.com/mdesenfants/mcp-plugin-circuit-sim)** | Breadboard DC solver for MOSFETs, relays, diodes, pots, and GPIO | Checks if a relay coil overheats a switch or sags voltage. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-circuit-sim) |
| **[mcp-plugin-qr](https://github.com/mdesenfants/mcp-plugin-qr)** | QR generator for links, Wi-Fi, and vCards (SVG and PNG) | Prints a lobby Wi-Fi sign that scans with a logo in the center. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-qr) |
| **[mcp-plugin-3d](https://github.com/mdesenfants/mcp-plugin-3d)** | Parametric 3D CSG builder in mm with WebGL and STL/OBJ export | Sizes a replacement bushing and estimates filament weight first. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-3d) |
| **[mcp-plugin-calc](https://github.com/mdesenfants/mcp-plugin-calc)** | Math checks, unit conversions, ratio scaling, cron dates, hashes | Scales a dough recipe or checks the next weekly report time. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-calc) |
| **[mcp-plugin-math](https://github.com/mdesenfants/mcp-plugin-math)** | Derivatives, linear algebra, root/integral/ODE solvers, stats | Finds a cost curve's slope or solves a budget system. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-math) |
| **[mcp-plugin-prolog](https://github.com/mdesenfants/mcp-plugin-prolog)** | Logic rule engine with unification, cuts, lists, and traces | Checks who is certified to sign off on a given jobsite. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-prolog) |
| **[mcp-plugin-table](https://github.com/mdesenfants/mcp-plugin-table)** | CSV, Markdown, and JSON profiling, filters, pivots, correlations | Flags a weird invoice spike or totals sales by region. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-table) |
| **[mcp-plugin-decision](https://github.com/mdesenfants/mcp-plugin-decision)** | Weighted scoring, TOPSIS, Pareto checks, AHP, Monte Carlo | Stress-tests a bid when steel, labor, and permits swing. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-decision) |
| **[mcp-plugin-markov](https://github.com/mdesenfants/mcp-plugin-markov)** | Markov chain steady states, simulations, fitting, HMMs | Estimates how often a lift cycles between busy, idle, and service. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-markov) |
| **[mcp-plugin-logic](https://github.com/mdesenfants/mcp-plugin-logic)** | SAT checks, constraint solvers, FSM checks, regex/schema diffs | Catches impossible shift rules or dead ends in approvals. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-logic) |
| **[mcp-plugin-quant](https://github.com/mdesenfants/mcp-plugin-quant)** | LP, 2-player games, Bayes updates, loans/runway, queues, A/B | Sizes service techs so wait times stay under ten minutes. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-quant) |
| **[mcp-plugin-maker](https://github.com/mdesenfants/mcp-plugin-maker)** | 1D/2D cut lists with SVG, wire drop, solar, grades, heat/pipes | Lays out sheet cuts with kerf or checks long cable voltage drop. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-maker) |
| **[mcp-plugin-data](https://github.com/mdesenfants/mcp-plugin-data)** | Shortest paths, time-series checks, diffs, text stats, SQL | Finds the fastest stop order or compares two config files. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-data) |

### Stateful, AI & Dashboard Plugins

| Plugin | What It Does | Everyday Example | 1-Click Deploy |
| :--- | :--- | :--- | :---: |
| **[mcp-plugin-allowance-kiosk](https://github.com/mdesenfants/mcp-plugin-allowance-kiosk)** | Monochrome allowance page with queued payouts and YAML export | Lets kids request payouts without changing balances early. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-allowance-kiosk) |
| **[mcp-plugin-sim](https://github.com/mdesenfants/mcp-plugin-sim)** | Dice odds, generators, tokens/TOTP, WBS, stock, Brier logs | Tracks spare parts, game rolls, and forecast accuracy. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-sim) |
| **[mcp-plugin-oaf](https://github.com/mdesenfants/mcp-plugin-oaf)** | JSON sheet and entity-graph store with queries and patches | Updates character HP or rooms without clobbering other fields. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-oaf) |
| **[mcp-plugin-memory](https://github.com/mdesenfants/mcp-plugin-memory)** | Searchable notes, lists, and linked facts with decay | Remembers a building's filter size and flags old notes. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-memory) |
| **[mcp-plugin-plane](https://github.com/mdesenfants/mcp-plugin-plane)** | Plane issue facade with cached states and an edit log | Updates ticket statuses safely with an audit trail. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-plane) |
| **[mcp-plugin-judge](https://github.com/mdesenfants/mcp-plugin-judge)** | Structured triage, typed checks, ranking, rerank, telemetry | Sorts messy inbox items and ranks proposals with less bias. | [![Deploy](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-judge) |

> Heavy runs—like 3D booleans in `mcp-plugin-3d` or 20,000 Monte Carlo trials in `mcp-plugin-decision`—fit Workers Paid better than the free CPU limit.

---

## Core Endpoints

| Endpoint | Auth | Purpose |
| :--- | :---: | :--- |
| `GET /` · `GET /marketplace` | Session Cookie | Marketplace UI for browsing, deploying, connecting, and importing |
| `POST /marketplace/login` · `/logout` | Token / Cookie | Exchanges `PLUGIN_REGISTER_TOKEN` for an `HttpOnly` cookie |
| `POST /mcp` | Public, or Bearer if `MCP_ACCESS_TOKEN` is set | MCP JSON-RPC 2.0 (`core_catalog`, `core_directory`, plugin tools) |
| `GET /.well-known/mcp-catalog.json` | Public | Registered plugins and `catalog_version` |
| `GET /registry/directory` | Public | JSON plugin list (`?category=`, `?include_markets=true`) |
| `GET /POST /registry/markets` | Bearer / Session | List or import `mcp-market-v1` feeds (`https://` only) |
| `POST /registry/markets/:id/sync` | Bearer / Session | Refresh a custom market feed in D1 |
| `DELETE /registry/markets/:id` | Bearer / Session | Remove a custom market |
| `POST /registry/register` · `/discover` | Bearer / Session | Register a manifest or fetch `/.well-known/mcp-plugin.json` |
| `DELETE /registry/plugins/:id` | Bearer / Session | Unregister a plugin and bump `catalog_version` |
