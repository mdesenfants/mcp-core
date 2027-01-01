import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, {
  assertPluginUrl,
  assertSafeHttpsUrl,
  buildExternalProxyHeaders,
  requireMcpAccess,
} from "../src/index.js";

describe("assertSafeHttpsUrl", () => {
  it("allows public HTTPS URLs and public IP boundaries", () => {
    const allowed = [
      "https://example.com/.well-known/mcp-plugin.json",
      "https://8.8.8.8/mcp",
      "https://100.63.255.255/mcp",
      "https://100.128.0.1/mcp",
      "https://172.15.255.255/mcp",
      "https://172.32.0.1/mcp",
      "https://[2606:4700:4700::1111]/mcp",
      "https://[::ffff:1.1.1.1]/mcp",
    ];
    for (const url of allowed) {
      assert.doesNotThrow(() => assertSafeHttpsUrl(url), `expected allowed: ${url}`);
    }
  });

  it("blocks non-HTTPS, localhost, .local, .internal, private IPv4, and private/mapped IPv6", () => {
    const blocked = [
      "http://example.com",
      "ftp://example.com",
      "not-a-url",
      "https://localhost/mcp",
      "https://localhost./mcp",
      "https://printer.local/mcp",
      "https://service.internal/mcp",
      "https://0.0.0.0/mcp",
      "https://0.1.2.3/mcp",
      "https://10.0.0.1/mcp",
      "https://100.64.0.1/mcp",
      "https://100.127.255.254/mcp",
      "https://127.0.0.1/mcp",
      "https://169.254.169.254/latest/meta-data/",
      "https://172.16.0.1/mcp",
      "https://172.31.255.254/mcp",
      "https://192.168.1.1/mcp",
      "https://[::]/mcp",
      "https://[::1]/mcp",
      "https://[fc00::1]/mcp",
      "https://[fd00::1]/mcp",
      "https://[fe80::1]/mcp",
      "https://[::ffff:192.168.1.1]/mcp",
      "https://[::ffff:100.64.0.1]/mcp",
      "https://[::ffff:169.254.169.254]/mcp",
      "https://[::ffff:0.0.0.0]/mcp",
    ];
    for (const url of blocked) {
      assert.throws(() => assertSafeHttpsUrl(url), `expected blocked: ${url}`);
    }
  });
});

describe("assertPluginUrl", () => {
  it("delegates to assertSafeHttpsUrl when ALLOW_PRIVATE_PLUGINS is off", () => {
    assert.throws(() => assertPluginUrl("http://192.168.1.10:8080", {}));
    assert.throws(() => assertPluginUrl("https://[fd00::1]/mcp", { ALLOW_PRIVATE_PLUGINS: "false" }));
    assert.throws(() => assertPluginUrl("https://100.64.0.1/mcp", {}));
    assert.doesNotThrow(() => assertPluginUrl("https://plugin.example.com", {}));
  });

  it("allows private http/https plugin URLs when ALLOW_PRIVATE_PLUGINS is true, but still blocks unspecified and link-local", () => {
    const env = { ALLOW_PRIVATE_PLUGINS: "true" };
    const allowed = [
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://192.168.1.50:8787",
      "http://100.64.0.10:8787",
      "http://[::1]:8787",
      "http://[fd00::1]:8787",
      "https://plugin.example.com",
    ];
    for (const url of allowed) {
      assert.doesNotThrow(() => assertPluginUrl(url, env), `expected allowed: ${url}`);
    }

    const blocked = [
      "ftp://192.168.1.50",
      "http://0.0.0.0:8080",
      "http://0.1.2.3:8080",
      "http://[::]:8080",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/mcp",
      "http://[::ffff:169.254.169.254]/mcp",
      "http://[::ffff:0.0.0.0]/mcp",
    ];
    for (const url of blocked) {
      assert.throws(() => assertPluginUrl(url, env), `expected blocked: ${url}`);
    }
  });
});

describe("requireMcpAccess", () => {
  const makeReq = (auth) =>
    new Request("https://core.example.com/mcp", {
      method: "POST",
      headers: auth ? { Authorization: auth } : {},
    });

  it("allows requests when MCP_ACCESS_TOKEN is unset or empty", () => {
    assert.equal(requireMcpAccess(makeReq(), {}), null);
    assert.equal(requireMcpAccess(makeReq(), { MCP_ACCESS_TOKEN: "" }), null);
  });

  it("allows requests when MCP_ACCESS_TOKEN is whitespace-only", () => {
    assert.equal(requireMcpAccess(makeReq(), { MCP_ACCESS_TOKEN: "   \t\n  " }), null);
  });

  it("returns 503 when MCP_ACCESS_TOKEN is a placeholder", () => {
    const resp = requireMcpAccess(makeReq("Bearer replace-with-secret"), {
      MCP_ACCESS_TOKEN: "replace-with-secret",
    });
    assert.equal(resp.status, 503);
  });

  it("returns 401 when token is missing or wrong", () => {
    const r1 = requireMcpAccess(makeReq(), { MCP_ACCESS_TOKEN: "top-secret" });
    assert.equal(r1.status, 401);
    assert.equal(r1.headers.get("WWW-Authenticate"), "Bearer");

    const r2 = requireMcpAccess(makeReq("Bearer wrong"), { MCP_ACCESS_TOKEN: "top-secret" });
    assert.equal(r2.status, 401);
  });

  it("allows requests when token matches (including trimmed secret)", () => {
    assert.equal(
      requireMcpAccess(makeReq("Bearer top-secret"), { MCP_ACCESS_TOKEN: "top-secret" }),
      null
    );
    assert.equal(
      requireMcpAccess(makeReq("Bearer top-secret"), { MCP_ACCESS_TOKEN: "  top-secret  " }),
      null
    );
  });
});

describe("external https proxy header stripping", () => {
  it("strips sensitive headers and sets X-Forwarded-Origin", () => {
    const source = new Headers({
      cookie: "mcp_core_session=secret",
      authorization: "Bearer admin-token",
      "proxy-authorization": "Basic abc",
      "cf-access-jwt-assertion": "jwt.value",
      "cf-access-authenticated-user-email": "admin@example.com",
      host: "core.example.com",
      accept: "text/html",
      "user-agent": "test-agent",
    });

    const filtered = buildExternalProxyHeaders(source, "https://core.example.com");
    assert.equal(filtered.get("cookie"), null);
    assert.equal(filtered.get("authorization"), null);
    assert.equal(filtered.get("proxy-authorization"), null);
    assert.equal(filtered.get("cf-access-jwt-assertion"), null);
    assert.equal(filtered.get("cf-access-authenticated-user-email"), null);
    assert.equal(filtered.get("host"), null);
    assert.equal(filtered.get("accept"), "text/html");
    assert.equal(filtered.get("user-agent"), "test-agent");
    assert.equal(filtered.get("x-forwarded-origin"), "https://core.example.com");
  });

  it("strips headers and disables blind redirects in worker.fetch for external https plugin pages", async () => {
    const origFetch = globalThis.fetch;
    let capturedReq = null;
    let capturedRedirect = null;
    globalThis.fetch = async (input, init) => {
      capturedReq = input instanceof Request ? input : new Request(input, init);
      capturedRedirect = input instanceof Request ? input.redirect : init?.redirect;
      return new Response("ok", { status: 200 });
    };

    const env = {
      REGISTRY_DB: {
        prepare() {
          return {
            async all() {
              return {
                results: [
                  {
                    plugin_id: "ext-plugin",
                    name: "External Plugin",
                    version: "1.0.0",
                    deployed_at: "2027-01-01T00:00:00Z",
                    min_core_version: "3.0.0",
                    schema_hash: "sha256:abc",
                    transport: "https",
                    binding_name: null,
                    base_url: "https://plugin.example.com",
                    mcp_endpoint: "/mcp",
                    http_prefixes: JSON.stringify(["/ext"]),
                    tool_prefixes: JSON.stringify([]),
                    tools_json: JSON.stringify([]),
                    health_endpoint: "/health",
                    status: "healthy",
                    last_seen_at: "2027-01-01T00:00:00Z",
                    updated_at: "2027-01-01T00:00:00Z",
                  },
                ],
              };
            },
          };
        },
      },
    };

    try {
      const req = new Request("https://core.example.com/ext/page?foo=bar", {
        headers: {
          Cookie: "mcp_core_session=super-secret",
          Authorization: "Bearer super-secret",
          "Proxy-Authorization": "Basic secret",
          "Cf-Access-Jwt-Assertion": "secret.jwt",
          "Cf-Access-Authenticated-User-Email": "admin@example.com",
          Accept: "text/html",
        },
      });
      const resp = await worker.fetch(req, env, {});
      assert.equal(resp.status, 200);
      assert.equal(capturedReq.url, "https://plugin.example.com/ext/page?foo=bar");
      assert.equal(capturedRedirect, "manual");
      assert.equal(capturedReq.headers.get("cookie"), null);
      assert.equal(capturedReq.headers.get("authorization"), null);
      assert.equal(capturedReq.headers.get("proxy-authorization"), null);
      assert.equal(capturedReq.headers.get("cf-access-jwt-assertion"), null);
      assert.equal(capturedReq.headers.get("cf-access-authenticated-user-email"), null);
      assert.equal(capturedReq.headers.get("host"), null);
      assert.equal(capturedReq.headers.get("accept"), "text/html");
      assert.equal(capturedReq.headers.get("x-forwarded-origin"), "https://core.example.com");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
