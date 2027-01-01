// ============================================================================
// mcp-core (v3.3.0)
// Pluggable, auto-discoverable Cloudflare Workers MCP Core router with:
//   - D1 plugin registry (mcp_plugins + catalog_meta)
//   - Authenticated UI Marketplace (/marketplace) with built-in + custom markets
//   - Machine-readable plugin directory (GET /registry/directory)
//   - Deployment-timestamp (deployed_at) + SHA-256 schema_hash versioning
//   - Constant-time Bearer token & HMAC-SHA256 HttpOnly session cookie auth
//   - Passive X-Plugin-Deployed-At drift detection & background refresh
// ============================================================================

import { DIRECTORY_VERSION, OFFICIAL_PLUGIN_DIRECTORY } from "./directory.js";
import { renderMarketplaceHtml } from "./marketplace.js";

const BOOT_TIME = new Date().toISOString();
const SESSION_COOKIE = "mcp_core_session";
const SESSION_TTL_SEC = 86400 * 7;

function getRouterInfo(env) {
  return {
    name: "mcp-core",
    version: env?.CORE_VERSION || "3.3.0",
    deployed_at: env?.CORE_DEPLOYED_AT || BOOT_TIME,
    protocol: "mcp-pluggable-v1",
  };
}

function isTokenConfigured(env) {
  const t = env?.PLUGIN_REGISTER_TOKEN;
  return Boolean(t && !String(t).startsWith("replace-with-"));
}

function jsonResp(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
  });
}

function jsonRpc(id, body) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), {
    status: 200,
    headers: { "Content-Type": "application/json", "X-MCP-Core": "mcp-core" },
  });
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(message)));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

async function createSessionValue(secret) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const sig = await hmacHex(secret, `mcp-core-session:${exp}`);
  return `${exp}.${sig}`;
}

async function verifySessionCookie(request, env) {
  if (!isTokenConfigured(env)) return false;
  const val = getCookie(request, SESSION_COOKIE);
  const [expStr, sig] = val.split(".");
  const exp = Number(expStr);
  if (!exp || !sig || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = await hmacHex(env.PLUGIN_REGISTER_TOKEN, `mcp-core-session:${exp}`);
  return timingSafeEqual(sig, expectedSig);
}

async function isRequestAuthenticated(request, env) {
  if (!isTokenConfigured(env)) return false;
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (match && timingSafeEqual(match[1].trim(), env.PLUGIN_REGISTER_TOKEN)) return true;
  return verifySessionCookie(request, env);
}

async function requireAuth(request, env) {
  if (!isTokenConfigured(env)) {
    return jsonResp(
      { error: "PLUGIN_REGISTER_TOKEN is not configured on mcp-core. Set it as a Worker secret." },
      503
    );
  }
  if (!(await isRequestAuthenticated(request, env))) {
    return jsonResp({ error: "Unauthorized: valid Bearer token or marketplace session required." }, 401);
  }
  return null;
}

// Optional lock for the MCP endpoint. Unset means public, as before.
export function requireMcpAccess(request, env) {
  const rawExpected = env?.MCP_ACCESS_TOKEN;
  const expected = rawExpected == null ? "" : String(rawExpected).trim();
  if (!expected) return null;
  if (expected.startsWith("replace-with-")) {
    return jsonResp({ error: "MCP_ACCESS_TOKEN is still set to a placeholder on mcp-core." }, 503);
  }
  const match = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (match && timingSafeEqual(match[1].trim(), expected)) return null;
  return jsonResp({ error: "Unauthorized: valid MCP access token required." }, 401, { "WWW-Authenticate": "Bearer" });
}

function parseSemver(v) {
  const m = String(v || "0.0.0").match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

function semverGte(actual, minimum) {
  const a = parseSemver(actual);
  const b = parseSemver(minimum);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

function slugify(s) {
  return String(s || "market").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "market";
}

const STRIPPED_PROXY_HEADERS = [
  "cookie",
  "authorization",
  "proxy-authorization",
  "cf-access-jwt-assertion",
  "cf-access-authenticated-user-email",
  "host",
];

export function buildExternalProxyHeaders(sourceHeaders, publicOrigin) {
  const headers = new Headers(sourceHeaders);
  for (const name of STRIPPED_PROXY_HEADERS) headers.delete(name);
  headers.set("X-Forwarded-Origin", publicOrigin);
  return headers;
}

function parseIpv4Octets(hostname) {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function expandIpv6Hextets(hostname) {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return null;
  let addr = hostname.slice(1, -1).toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:192.168.1.1) into two hextets.
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dbl = addr.split("::");
  if (dbl.length > 2) return null;
  const left = dbl[0] ? dbl[0].split(":") : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(":") : [];
  if (dbl.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (dbl.length === 2 && missing < 1) return null;
  const full = dbl.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;

  const hextets = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(parseInt(part, 16));
  }
  return hextets;
}

function isIpv4PrivateOrLocal(octets) {
  const [a, b] = octets;
  return (
    a === 0 ||                               // 0.0.0.0/8 (unspecified/this-network)
    a === 10 ||                              // 10.0.0.0/8 (RFC1918)
    (a === 100 && b >= 64 && b <= 127) ||    // 100.64.0.0/10 (CGNAT)
    a === 127 ||                             // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) ||              // 169.254.0.0/16 (link-local / metadata)
    (a === 172 && b >= 16 && b <= 31) ||     // 172.16.0.0/12 (RFC1918)
    (a === 192 && b === 168)                 // 192.168.0.0/16 (RFC1918)
  );
}

function isIpv4AlwaysBlocked(octets) {
  const [a, b] = octets;
  return (
    a === 0 ||                 // 0.0.0.0/8 (unspecified/this-network)
    (a === 169 && b === 254)   // 169.254.0.0/16 (link-local / cloud metadata)
  );
}

function unwrapMappedIpv4(hextets) {
  if (
    hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
    hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff
  ) {
    return [hextets[6] >> 8, hextets[6] & 0xff, hextets[7] >> 8, hextets[7] & 0xff];
  }
  return null;
}

function isIpv6PrivateOrLocal(hextets) {
  const allZero = hextets.every((x) => x === 0);
  if (allZero) return true; // ::
  const isLoopback = hextets.slice(0, 7).every((x) => x === 0) && hextets[7] === 1;
  if (isLoopback) return true; // ::1
  if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  const mappedV4 = unwrapMappedIpv4(hextets);
  if (mappedV4) return isIpv4PrivateOrLocal(mappedV4);
  return false;
}

function isIpv6AlwaysBlocked(hextets) {
  const allZero = hextets.every((x) => x === 0);
  if (allZero) return true; // ::
  if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  const mappedV4 = unwrapMappedIpv4(hextets);
  if (mappedV4) return isIpv4AlwaysBlocked(mappedV4);
  return false;
}

export function assertSafeHttpsUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || "").trim()); } catch { throw new Error("Invalid URL."); }
  if (u.protocol !== "https:") throw new Error("Only https:// URLs are allowed.");
  const h = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) {
    throw new Error("Private or local network URLs are not allowed.");
  }
  const v4 = parseIpv4Octets(h);
  if (v4 && isIpv4PrivateOrLocal(v4)) {
    throw new Error("Private or local network URLs are not allowed.");
  }
  const v6 = expandIpv6Hextets(h);
  if (v6 && isIpv6PrivateOrLocal(v6)) {
    throw new Error("Private or local network URLs are not allowed.");
  }
  return u.toString();
}

// Plugin URLs only. Self-hosters can opt in to http:// and private addresses with
// ALLOW_PRIVATE_PLUGINS=true. Unspecified (0.0.0.0/8, [::]) and link-local addresses
// (cloud metadata) stay blocked. Marketplace feeds always go through assertSafeHttpsUrl.
export function assertPluginUrl(rawUrl, env) {
  if (env?.ALLOW_PRIVATE_PLUGINS !== "true") return assertSafeHttpsUrl(rawUrl);
  let u;
  try { u = new URL(String(rawUrl || "").trim()); } catch { throw new Error("Invalid URL."); }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("Only http:// and https:// plugin URLs are allowed.");
  }
  const h = u.hostname.toLowerCase().replace(/\.+$/, "");
  const v4 = parseIpv4Octets(h);
  if (v4 && isIpv4AlwaysBlocked(v4)) {
    throw new Error("Unspecified or link-local URLs are not allowed.");
  }
  const v6 = expandIpv6Hextets(h);
  if (v6 && isIpv6AlwaysBlocked(v6)) {
    throw new Error("Unspecified or link-local URLs are not allowed.");
  }
  return u.toString();
}

async function computeSchemaHash(manifest) {
  const canon = JSON.stringify({
    plugin_id: manifest.plugin_id,
    version: manifest.version,
    http_prefixes: manifest.http_prefixes || [],
    tools: manifest.tools || [],
    health_endpoint: manifest.health_endpoint || null,
  });
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canon));
  return "sha256:" + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function getCatalogMeta(env) {
  const row = await env.REGISTRY_DB.prepare(
    "SELECT catalog_version, catalog_updated_at FROM catalog_meta WHERE id = 1"
  ).first();
  return row || { catalog_version: 1, catalog_updated_at: BOOT_TIME };
}

async function listPlugins(env) {
  const res = await env.REGISTRY_DB.prepare("SELECT * FROM mcp_plugins ORDER BY plugin_id ASC").all();
  return (res.results || []).map((r) => ({
    plugin_id: r.plugin_id,
    name: r.name,
    version: r.version,
    deployed_at: r.deployed_at,
    min_core_version: r.min_core_version,
    schema_hash: r.schema_hash,
    transport: r.transport,
    binding_name: r.binding_name,
    base_url: r.base_url,
    mcp_endpoint: r.mcp_endpoint || "/mcp",
    http_prefixes: JSON.parse(r.http_prefixes || "[]"),
    tool_prefixes: JSON.parse(r.tool_prefixes || "[]"),
    tools: JSON.parse(r.tools_json || "[]"),
    health_endpoint: r.health_endpoint,
    status: r.status,
    last_seen_at: r.last_seen_at,
    updated_at: r.updated_at,
  }));
}

async function listCustomMarkets(env) {
  try {
    const res = await env.REGISTRY_DB.prepare("SELECT * FROM mcp_markets ORDER BY name ASC").all();
    return (res.results || []).map((r) => ({
      market_id: r.market_id,
      name: r.name,
      url: r.url,
      description: r.description || "",
      enabled: Boolean(r.enabled),
      last_synced_at: r.last_synced_at,
      last_error: r.last_error,
      plugins: JSON.parse(r.plugins_json || "[]"),
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
  } catch {
    return [];
  }
}

function normalizeMarketPlugins(rawPlugins, marketId, marketName) {
  if (!Array.isArray(rawPlugins)) throw new Error("Market feed must contain a 'plugins' array.");
  return rawPlugins.slice(0, 100).map((p, idx) => {
    const pluginId = slugify(p?.plugin_id || p?.id || p?.name || `plugin-${idx + 1}`);
    const repoUrl = typeof p?.repo_url === "string" && /^https:\/\//i.test(p.repo_url) ? p.repo_url : null;
    let deployUrl = typeof p?.deploy_url === "string" && /^https:\/\//i.test(p.deploy_url) ? p.deploy_url : null;
    if (!deployUrl && repoUrl && /^https:\/\/(github|gitlab)\.com\//i.test(repoUrl)) {
      deployUrl = "https://deploy.workers.cloudflare.com/?url=" + repoUrl;
    }
    return {
      plugin_id: pluginId,
      name: String(p?.name || pluginId).slice(0, 120),
      category: String(p?.category || "community").toLowerCase().slice(0, 40),
      description: String(p?.description || "").slice(0, 400),
      repo_url: repoUrl,
      deploy_url: deployUrl,
      bindings: Array.isArray(p?.bindings) ? p.bindings.map(String).slice(0, 12) : [],
      optional_env: Array.isArray(p?.optional_env) ? p.optional_env.map(String).slice(0, 12) : [],
      http_prefixes: Array.isArray(p?.http_prefixes) ? p.http_prefixes.map(String).slice(0, 8) : [],
      tools: Array.isArray(p?.tools) ? p.tools.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean).slice(0, 20) : [],
      market_id: marketId,
      market_name: marketName,
    };
  });
}

async function importOrSyncMarket(env, { url, name, market_id }) {
  const safeUrl = assertSafeHttpsUrl(url);
  const resp = await fetch(safeUrl, { headers: { Accept: "application/json" }, redirect: "manual" });
  if (!resp.ok) throw new Error(`Market fetch failed (HTTP ${resp.status}) at ${safeUrl}`);
  const data = await resp.json();
  const rawPlugins = Array.isArray(data) ? data : data?.plugins;
  const resolvedName = String(name || data?.name || new URL(safeUrl).hostname).slice(0, 100);
  const resolvedId = slugify(market_id || data?.market_id || resolvedName);
  if (resolvedId === "official") throw new Error("market_id 'official' is reserved for the built-in directory.");
  const description = String(data?.description || "").slice(0, 300);
  const plugins = normalizeMarketPlugins(rawPlugins, resolvedId, resolvedName);
  const now = new Date().toISOString();

  await env.REGISTRY_DB.prepare(`
    INSERT INTO mcp_markets (
      market_id, name, url, description, enabled, last_synced_at, last_error, plugins_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, ?, NULL, ?, ?, ?)
    ON CONFLICT(market_id) DO UPDATE SET
      name = excluded.name,
      url = excluded.url,
      description = excluded.description,
      last_synced_at = excluded.last_synced_at,
      last_error = NULL,
      plugins_json = excluded.plugins_json,
      updated_at = excluded.updated_at
  `).bind(resolvedId, resolvedName, safeUrl, description, now, JSON.stringify(plugins), now, now).run();

  return { market_id: resolvedId, name: resolvedName, url: safeUrl, plugin_count: plugins.length, last_synced_at: now };
}

async function buildMarketplaceOverview(env, categoryFilter = null) {
  const [meta, installed, customMarkets] = await Promise.all([
    getCatalogMeta(env),
    listPlugins(env),
    listCustomMarkets(env),
  ]);
  const byId = new Map(installed.map((p) => [p.plugin_id, p]));
  const officialPlugins = OFFICIAL_PLUGIN_DIRECTORY.map((p) => ({
    ...p,
    market_id: "official",
    market_name: "Official Directory",
  }));

  const allMarkets = [
    {
      market_id: "official",
      name: "Official Directory",
      url: "built-in (src/directory.js)",
      description: "Bundled official 1-click Cloudflare Worker MCP plugins.",
      builtin: true,
      plugin_count: officialPlugins.length,
      last_synced_at: null,
      last_error: null,
    },
    ...customMarkets.map((m) => ({
      market_id: m.market_id,
      name: m.name,
      url: m.url,
      description: m.description,
      builtin: false,
      plugin_count: m.plugins.length,
      last_synced_at: m.last_synced_at,
      last_error: m.last_error,
    })),
  ];

  const cat = categoryFilter ? String(categoryFilter).trim().toLowerCase() : null;
  const combined = [...officialPlugins, ...customMarkets.flatMap((m) => m.plugins)]
    .filter((p) => !cat || p.category === cat)
    .map((p) => {
      const live = byId.get(p.plugin_id);
      return {
        ...p,
        installed: Boolean(live),
        installed_version: live?.version || null,
        installed_deployed_at: live?.deployed_at || null,
        installed_status: live?.status || null,
      };
    });

  return {
    directory_version: DIRECTORY_VERSION,
    catalog_version: meta.catalog_version,
    core_repo: "https://github.com/mdesenfants/mcp-core",
    total_plugins: combined.length,
    installed_count: installed.length,
    categories: [...new Set(combined.map((p) => p.category))].sort(),
    markets: allMarkets,
    installed,
    plugins: combined,
  };
}

async function buildDirectoryPayload(env, categoryFilter = null, includeMarkets = false) {
  if (includeMarkets) return buildMarketplaceOverview(env, categoryFilter);
  const installed = await listPlugins(env);
  const byId = new Map(installed.map((p) => [p.plugin_id, p]));
  const cat = categoryFilter ? String(categoryFilter).trim().toLowerCase() : null;
  const plugins = OFFICIAL_PLUGIN_DIRECTORY
    .filter((p) => !cat || p.category === cat)
    .map((p) => {
      const live = byId.get(p.plugin_id);
      return {
        ...p,
        installed: Boolean(live),
        installed_version: live?.version || null,
        installed_deployed_at: live?.deployed_at || null,
        installed_status: live?.status || null,
      };
    });
  return {
    directory_version: DIRECTORY_VERSION,
    core_repo: "https://github.com/mdesenfants/mcp-core",
    total_plugins: plugins.length,
    installed_count: plugins.filter((p) => p.installed).length,
    categories: [...new Set(OFFICIAL_PLUGIN_DIRECTORY.map((p) => p.category))].sort(),
    plugins,
  };
}

async function upsertPlugin(env, manifest) {
  const coreVer = getRouterInfo(env).version;
  const minCore = String(manifest.min_core_version || "3.0.0");
  if (!semverGte(coreVer, minCore)) {
    throw new Error(`Plugin '${manifest.plugin_id}' requires mcp-core >= ${minCore} (current: ${coreVer}).`);
  }

  const transport = manifest.transport || "https";
  let baseUrl = manifest.base_url ? String(manifest.base_url).replace(/\/+$/, "") : null;
  if (transport === "https") {
    baseUrl = assertPluginUrl(baseUrl, env).replace(/\/+$/, "");
  }

  const now = new Date().toISOString();
  const schemaHash = String(manifest.schema_hash || (await computeSchemaHash(manifest)));
  const existing = await env.REGISTRY_DB.prepare(
    "SELECT version, deployed_at, schema_hash, base_url FROM mcp_plugins WHERE plugin_id = ?"
  ).bind(manifest.plugin_id).first();

  const changed = !existing
    || existing.version !== String(manifest.version)
    || existing.deployed_at !== String(manifest.deployed_at)
    || existing.schema_hash !== schemaHash
    || existing.base_url !== baseUrl;

  await env.REGISTRY_DB.prepare(`
    INSERT INTO mcp_plugins (
      plugin_id, name, version, deployed_at, min_core_version, schema_hash,
      transport, binding_name, base_url, mcp_endpoint, http_prefixes, tool_prefixes,
      tools_json, health_endpoint, status, last_seen_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'healthy', ?, ?)
    ON CONFLICT(plugin_id) DO UPDATE SET
      name = excluded.name,
      version = excluded.version,
      deployed_at = excluded.deployed_at,
      min_core_version = excluded.min_core_version,
      schema_hash = excluded.schema_hash,
      transport = excluded.transport,
      binding_name = excluded.binding_name,
      base_url = excluded.base_url,
      mcp_endpoint = excluded.mcp_endpoint,
      http_prefixes = excluded.http_prefixes,
      tool_prefixes = excluded.tool_prefixes,
      tools_json = excluded.tools_json,
      health_endpoint = excluded.health_endpoint,
      status = 'healthy',
      last_seen_at = excluded.last_seen_at,
      updated_at = CASE WHEN ? THEN excluded.updated_at ELSE mcp_plugins.updated_at END
  `).bind(
    String(manifest.plugin_id),
    String(manifest.name || manifest.plugin_id),
    String(manifest.version),
    String(manifest.deployed_at),
    minCore,
    schemaHash,
    transport,
    manifest.binding_name || null,
    baseUrl,
    String(manifest.mcp_endpoint || "/mcp"),
    JSON.stringify(Array.isArray(manifest.http_prefixes) ? manifest.http_prefixes : []),
    JSON.stringify(Array.isArray(manifest.tool_prefixes) ? manifest.tool_prefixes : []),
    JSON.stringify(Array.isArray(manifest.tools) ? manifest.tools : []),
    manifest.health_endpoint || null,
    now,
    now,
    changed ? 1 : 0
  ).run();

  if (changed) {
    await env.REGISTRY_DB.prepare(
      "UPDATE catalog_meta SET catalog_version = catalog_version + 1, catalog_updated_at = ? WHERE id = 1"
    ).bind(now).run();
  }
  const meta = await getCatalogMeta(env);
  return { changed, plugin_id: manifest.plugin_id, version: manifest.version, deployed_at: manifest.deployed_at, catalog_version: meta.catalog_version };
}

async function discoverHttpsPlugin(env, rawUrl) {
  const base = assertPluginUrl(rawUrl, env).replace(/\/+$/, "");
  const resp = await fetch(base + "/.well-known/mcp-plugin.json", { redirect: "manual" });
  if (!resp.ok) throw new Error(`Discovery failed (${resp.status}) at ${base}/.well-known/mcp-plugin.json`);
  const manifest = await resp.json();
  if (!manifest?.plugin_id || !manifest?.version || !manifest?.deployed_at) {
    throw new Error("Plugin manifest missing required fields (plugin_id, version, deployed_at).");
  }
  return upsertPlugin(env, { ...manifest, transport: "https", base_url: base });
}

async function checkPassiveDrift(env, plugin, resp) {
  if (!resp || !plugin?.base_url) return;
  const deployedAt = resp.headers.get("X-Plugin-Deployed-At");
  const schemaHash = resp.headers.get("X-Plugin-Schema-Hash");
  if (!deployedAt && !schemaHash) return;
  try {
    if ((deployedAt && deployedAt !== plugin.deployed_at) || (schemaHash && schemaHash !== plugin.schema_hash)) {
      await discoverHttpsPlugin(env, plugin.base_url);
    } else {
      await env.REGISTRY_DB.prepare(
        "UPDATE mcp_plugins SET last_seen_at = ? WHERE plugin_id = ?"
      ).bind(new Date().toISOString(), plugin.plugin_id).run();
    }
  } catch {}
}

const CORE_TOOLS = [
  {
    name: "core_catalog",
    description: "Inspect mcp-core version, catalog_version, and all auto-discovered plugins currently registered in D1 with their semver, deployed_at timestamps, and schema hashes.",
    annotations: { title: "Inspect MCP Core Plugin Catalog", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "core_directory",
    description: "Browse the machine-readable directory of official and imported marketplace plugins (with repo URLs, Deploy to Cloudflare links, required bindings, and live installed status).",
    annotations: { title: "Browse MCP Plugin Directory", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional filter: engineering, utilities, math, logic, data, quant, dashboard, stateful, ai, integrations, community." },
        include_markets: { type: "boolean", default: true, description: "Include plugins from imported custom markets." },
      },
    },
  },
];

async function handleMcpPost(request, env, ctx) {
  const publicOrigin = new URL(request.url).origin;
  let rpc;
  try { rpc = await request.json(); } catch {
    return jsonRpc(null, { error: { code: -32700, message: "Invalid JSON-RPC payload" } });
  }
  const { id, method, params } = rpc;

  if (method && method.startsWith("notifications/")) return new Response(null, { status: 202 });
  if (method === "ping") return jsonRpc(id, { result: {} });

  if (method === "initialize") {
    const meta = await getCatalogMeta(env);
    return jsonRpc(id, {
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { ...getRouterInfo(env), catalog_version: meta.catalog_version },
        instructions: "mcp-core routes MCP tools and HTTP UIs across registered Cloudflare Worker plugins. Call core_catalog to inspect installed plugins or core_directory to browse available 1-click plugins.",
      },
    });
  }

  if (method === "tools/list") {
    const plugins = await listPlugins(env);
    const tools = [...CORE_TOOLS];
    for (const p of plugins) {
      if (p.status !== "healthy") continue;
      for (const t of p.tools) {
        if (t && typeof t === "object" && t.name) tools.push(t);
      }
    }
    return jsonRpc(id, { result: { tools } });
  }

  if (method === "tools/call") {
    const toolName = params?.name || "";
    if (toolName === "core_catalog") {
      const [meta, plugins] = await Promise.all([getCatalogMeta(env), listPlugins(env)]);
      return jsonRpc(id, {
        result: { content: [{ type: "text", text: JSON.stringify({ router: getRouterInfo(env), ...meta, plugins }, null, 2) }] },
      });
    }
    if (toolName === "core_directory") {
      const payload = await buildDirectoryPayload(env, params?.arguments?.category, params?.arguments?.include_markets !== false);
      return jsonRpc(id, {
        result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] },
      });
    }

    const plugins = await listPlugins(env);
    const owner = plugins.find(
      (p) => p.status === "healthy" && (
        p.tools.some((t) => (typeof t === "object" ? t.name === toolName : t === toolName)) ||
        p.tool_prefixes.some((pre) => toolName.startsWith(pre))
      )
    );
    if (!owner) {
      return jsonRpc(id, { error: { code: -32601, message: "Unknown tool: " + toolName } });
    }

    const targetUrl = owner.base_url + (owner.mcp_endpoint || "/mcp");
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-Origin": publicOrigin },
      body: JSON.stringify(rpc),
    });
    if (ctx?.waitUntil) ctx.waitUntil(checkPassiveDrift(env, owner, resp));
    return new Response(resp.body, {
      status: resp.status,
      headers: { "Content-Type": "application/json", "X-MCP-Plugin": owner.plugin_id },
    });
  }

  return jsonRpc(id, { error: { code: -32601, message: "Unsupported method: " + method } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // Authenticated UI Marketplace
    if (pathname === "/" || pathname === "/marketplace" || pathname === "/marketplace/") {
      const authConfigured = isTokenConfigured(env);
      const authenticated = authConfigured ? await isRequestAuthenticated(request, env) : false;
      const html = renderMarketplaceHtml({
        authenticated,
        authConfigured,
        coreVersion: getRouterInfo(env).version,
        coreOrigin: url.origin,
      });
      return new Response(html, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    if (pathname === "/marketplace/login" && request.method === "POST") {
      if (!isTokenConfigured(env)) {
        return jsonResp({ error: "PLUGIN_REGISTER_TOKEN is not configured on mcp-core." }, 503);
      }
      try {
        const body = await request.json();
        if (!timingSafeEqual(body?.token, env.PLUGIN_REGISTER_TOKEN)) {
          return jsonResp({ error: "Invalid PLUGIN_REGISTER_TOKEN." }, 401);
        }
        const cookieVal = await createSessionValue(env.PLUGIN_REGISTER_TOKEN);
        const secure = url.protocol === "https:" ? "; Secure" : "";
        return jsonResp(
          { status: "authenticated" },
          200,
          { "Set-Cookie": `${SESSION_COOKIE}=${encodeURIComponent(cookieVal)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_SEC}${secure}` }
        );
      } catch {
        return jsonResp({ error: "Invalid JSON payload." }, 400);
      }
    }

    if (pathname === "/marketplace/logout" && request.method === "POST") {
      const secure = url.protocol === "https:" ? "; Secure" : "";
      return jsonResp(
        { status: "signed_out" },
        200,
        { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}` }
      );
    }

    if (pathname === "/marketplace/api/overview" && request.method === "GET") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      return jsonResp(await buildMarketplaceOverview(env, url.searchParams.get("category")));
    }

    if (pathname === "/health" || pathname === "/edge/health") {
      const [meta, plugins, markets] = await Promise.all([
        getCatalogMeta(env),
        listPlugins(env),
        listCustomMarkets(env),
      ]);
      return jsonResp({
        status: "ok",
        router: getRouterInfo(env),
        catalog_version: meta.catalog_version,
        catalog_updated_at: meta.catalog_updated_at,
        registered_plugins: plugins.length,
        available_directory_plugins: OFFICIAL_PLUGIN_DIRECTORY.length,
        custom_markets: markets.length,
        auth_configured: isTokenConfigured(env),
        endpoints: {
          marketplace: url.origin + "/marketplace",
          mcp: url.origin + "/mcp",
          catalog: url.origin + "/.well-known/mcp-catalog.json",
          directory: url.origin + "/registry/directory",
          markets: url.origin + "/registry/markets",
          register: url.origin + "/registry/register",
          discover: url.origin + "/registry/discover",
        },
      });
    }

    if (pathname === "/.well-known/mcp-catalog.json" || pathname === "/registry/catalog") {
      const [meta, plugins] = await Promise.all([getCatalogMeta(env), listPlugins(env)]);
      return jsonResp({
        router: getRouterInfo(env),
        catalog_version: meta.catalog_version,
        catalog_updated_at: meta.catalog_updated_at,
        registered_plugins: plugins.length,
        plugins,
      });
    }

    if (pathname === "/registry/directory" || pathname === "/.well-known/mcp-directory.json") {
      const includeMarkets = url.searchParams.get("include_markets") === "true";
      const payload = await buildDirectoryPayload(env, url.searchParams.get("category"), includeMarkets);
      return jsonResp(payload);
    }

    // Custom Market Management (Authenticated)
    if (pathname === "/registry/markets" && request.method === "GET") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      const overview = await buildMarketplaceOverview(env);
      return jsonResp({ markets: overview.markets });
    }

    if (pathname === "/registry/markets" && request.method === "POST") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      try {
        const body = await request.json();
        const res = await importOrSyncMarket(env, body || {});
        return jsonResp({ status: "imported", ...res });
      } catch (err) {
        return jsonResp({ error: err.message }, 400);
      }
    }

    const syncMatch = pathname.match(/^\/registry\/markets\/([^/]+)\/sync$/);
    if (syncMatch && request.method === "POST") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      const marketId = decodeURIComponent(syncMatch[1]);
      const row = await env.REGISTRY_DB.prepare("SELECT * FROM mcp_markets WHERE market_id = ?").bind(marketId).first();
      if (!row) return jsonResp({ error: "Market not found: " + marketId }, 404);
      try {
        const res = await importOrSyncMarket(env, { url: row.url, name: row.name, market_id: row.market_id });
        return jsonResp({ status: "synced", ...res });
      } catch (err) {
        await env.REGISTRY_DB.prepare("UPDATE mcp_markets SET last_error = ?, updated_at = ? WHERE market_id = ?")
          .bind(err.message.slice(0, 240), new Date().toISOString(), marketId).run();
        return jsonResp({ error: err.message }, 502);
      }
    }

    const delMktMatch = pathname.match(/^\/registry\/markets\/([^/]+)$/);
    if (delMktMatch && request.method === "DELETE") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      const marketId = decodeURIComponent(delMktMatch[1]);
      if (marketId === "official") return jsonResp({ error: "Cannot delete built-in official market." }, 400);
      const r = await env.REGISTRY_DB.prepare("DELETE FROM mcp_markets WHERE market_id = ?").bind(marketId).run();
      return jsonResp({ status: "deleted", market_id: marketId, changes: r.meta?.changes || 0 });
    }

    if (pathname === "/registry/register" && request.method === "POST") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      try {
        const body = await request.json();
        if (!body?.plugin_id || !body?.version || !body?.deployed_at) {
          return jsonResp({ error: "plugin_id, version, and deployed_at are required." }, 400);
        }
        const res = await upsertPlugin(env, body);
        return jsonResp({ status: "registered", ...res });
      } catch (err) {
        return jsonResp({ error: err.message }, 400);
      }
    }

    if (pathname === "/registry/discover" && request.method === "POST") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      try {
        const body = await request.json().catch(() => ({}));
        if (body?.url) {
          const res = await discoverHttpsPlugin(env, body.url);
          return jsonResp({ status: "discovered", ...res });
        }
        const plugins = await listPlugins(env);
        const results = [];
        for (const p of plugins) {
          if (p.base_url) {
            try { results.push(await discoverHttpsPlugin(env, p.base_url)); }
            catch (e) { results.push({ plugin_id: p.plugin_id, error: e.message }); }
          }
        }
        const meta = await getCatalogMeta(env);
        return jsonResp({ status: "refreshed", catalog_version: meta.catalog_version, results });
      } catch (err) {
        return jsonResp({ error: err.message }, 400);
      }
    }

    if (pathname.startsWith("/registry/plugins/") && request.method === "DELETE") {
      const authErr = await requireAuth(request, env);
      if (authErr) return authErr;
      const pluginId = decodeURIComponent(pathname.slice("/registry/plugins/".length)).trim();
      if (!pluginId) return jsonResp({ error: "Missing plugin_id." }, 400);
      const now = new Date().toISOString();
      await env.REGISTRY_DB.batch([
        env.REGISTRY_DB.prepare("DELETE FROM mcp_plugins WHERE plugin_id = ?").bind(pluginId),
        env.REGISTRY_DB.prepare("UPDATE catalog_meta SET catalog_version = catalog_version + 1, catalog_updated_at = ? WHERE id = 1").bind(now),
      ]);
      const meta = await getCatalogMeta(env);
      return jsonResp({ status: "deleted", plugin_id: pluginId, catalog_version: meta.catalog_version });
    }

    if (pathname === "/mcp" || pathname === "/edge/mcp") {
      const accessErr = requireMcpAccess(request, env);
      if (accessErr) return accessErr;
      if (request.method === "POST") return handleMcpPost(request, env, ctx);
      return new Response("Method Not Allowed", { status: 405 });
    }

    const plugins = await listPlugins(env);
    for (const p of plugins) {
      if (p.status !== "healthy" || !p.base_url) continue;
      if (p.http_prefixes.some((pre) => pathname === pre || pathname.startsWith(pre.endsWith("/") ? pre : pre + "/"))) {
        const target = new URL(pathname + url.search, p.base_url);
        const isExternalHttps = p.transport === "https";
        let headers;
        if (isExternalHttps) {
          headers = buildExternalProxyHeaders(request.headers, url.origin);
        } else {
          headers = new Headers(request.headers);
          headers.set("X-Forwarded-Origin", url.origin);
        }
        const fetchInit = { method: request.method, headers, body: request.body };
        if (isExternalHttps) fetchInit.redirect = "manual";
        const resp = await fetch(new Request(target.toString(), fetchInit));
        if (ctx?.waitUntil) ctx.waitUntil(checkPassiveDrift(env, p, resp));
        return resp;
      }
    }

    return jsonResp({
      error: "Not Found",
      marketplace: url.origin + "/marketplace",
      catalog: url.origin + "/.well-known/mcp-catalog.json",
      directory: url.origin + "/registry/directory",
    }, 404);
  },
};
