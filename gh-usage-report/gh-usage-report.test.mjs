import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { tmpFixture } from "../lib/tmp-fixture.mjs";
import {
  OIDC_AUDIENCE,
  SAMPLE_PATH,
  buildPush,
  cleanDetail,
  deriveHost,
  escapeCommandData,
  jwtClaims,
  report,
  sampleFromHeaders,
} from "./gh-usage-report.mjs";

const NOW_MS = Date.UTC(2026, 10, 30, 18, 2, 30);
const NOW_S = NOW_MS / 1000;
const APP_TOKEN = "fake-app-installation-token-for-tests";
const REQUEST_TOKEN = "fake-oidc-request-token-for-tests";

function fakeJwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", kid: "k1" })}.${part(claims)}.c2lnbmF0dXJl`;
}

const CLAIMS = {
  repository: "CloudIngenium/Knowledge-Hub",
  workflow_ref: "CloudIngenium/Knowledge-Hub/.github/workflows/node-ci.yml@refs/heads/main",
};
const OIDC_TOKEN = fakeJwt(CLAIMS);

const LISTENER = "https://gh-hooks.cloudingenium.com";
const API = "https://api.github.com";

const BASE_ENV = {
  INPUT_APP_TOKEN: APP_TOKEN,
  INPUT_APP: "primary",
  INPUT_LISTENER_URL: `${LISTENER}/`,
  INPUT_API_URL: API,
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
  GITHUB_REPOSITORY: "CloudIngenium/Knowledge-Hub",
  GITHUB_WORKFLOW_REF: "CloudIngenium/Knowledge-Hub/.github/workflows/node-ci.yml@refs/heads/main",
};

function rateHeaders({ remaining = "9876", limit = "15000", reset = String(NOW_S + 1800), resource = "core" } = {}) {
  const headers = { "x-ratelimit-remaining": remaining, "x-ratelimit-limit": limit, "x-ratelimit-reset": reset };
  if (resource !== null) headers["x-ratelimit-resource"] = resource;
  return headers;
}

/** An injectable fetch: routes by URL prefix, records every call. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    for (const [prefix, handler] of Object.entries(routes)) {
      if (url.startsWith(prefix)) return handler(url, init);
    }
    throw new Error(`unrouted ${url}`);
  };
  return { impl, calls };
}

const okRoutes = (overrides = {}) => ({
  [API]:() => new Response("[]", { status: 200, headers: rateHeaders() }),
  "https://oidc.test": () => Response.json({ value: OIDC_TOKEN }),
  [LISTENER]:() => Response.json({ ok: true }, { status: 200 }),
  ...overrides,
});

async function run(env, routes, extra = {}) {
  const lines = [];
  const { impl, calls } = fakeFetch(routes);
  const result = await report({ env, fetchImpl: impl, log: (line) => lines.push(line), now: () => NOW_MS, ...extra });
  const visible = lines.filter((line) => !line.startsWith("::add-mask::"));
  return { result, lines, visible, calls };
}

function assertNoSecrets(lines) {
  for (const line of lines.filter((l) => !l.startsWith("::add-mask::"))) {
    for (const secret of [APP_TOKEN, REQUEST_TOKEN, OIDC_TOKEN]) assert.ok(!line.includes(secret), `secret leaked in: ${line}`);
  }
}

test("reports the header sample as ci:<repo>/<workflow> with the OIDC bearer", async () => {
  const { result, lines, visible, calls } = await run(BASE_ENV, okRoutes());
  assert.equal(result.outcome, "reported");
  assert.equal(result.httpStatus, 200);
  assert.equal(calls.length, 3);

  const [sample, oidc, post] = calls;
  assert.equal(sample.url, `${API}${SAMPLE_PATH}`);
  assert.equal(sample.init.method, "GET");
  assert.equal(sample.init.headers.authorization, `Bearer ${APP_TOKEN}`);

  const oidcUrl = new URL(oidc.url);
  assert.equal(oidcUrl.searchParams.get("audience"), OIDC_AUDIENCE);
  assert.equal(oidcUrl.searchParams.get("api-version"), "2.0");
  assert.equal(oidc.init.headers.authorization, `Bearer ${REQUEST_TOKEN}`);

  assert.equal(post.url, `${LISTENER}/v1/gh-usage`);
  assert.equal(post.init.method, "POST");
  assert.equal(post.init.headers.authorization, `Bearer ${OIDC_TOKEN}`);
  const body = JSON.parse(post.init.body);
  assert.deepEqual(Object.keys(body), ["v", "host", "window_start", "window_end", "rows", "buckets"]);
  assert.equal(body.host, "ci:cloudingenium/knowledge-hub/node-ci.yml");
  assert.deepEqual(body.rows, []);
  assert.equal(body.quota_403, undefined);
  assert.equal(body.window_start % 300, 0);
  assert.equal(body.window_end, NOW_S + 1);
  assert.ok(body.window_start <= NOW_S && body.window_end - body.window_start <= 300);
  assert.deepEqual(body.buckets, [{
    app: "primary", core_remaining: 9876, core_limit: 15000, core_reset: NOW_S + 1800, graphql_remaining: null, observed_at: NOW_S,
  }]);

  // All three secrets are masked before anything else is printed; exactly one visible line.
  assert.deepEqual(lines.slice(0, 2), [`::add-mask::${APP_TOKEN}`, `::add-mask::${REQUEST_TOKEN}`]);
  assert.ok(lines.includes(`::add-mask::${OIDC_TOKEN}`));
  assert.equal(visible.length, 1);
  assert.match(visible[0], /^::notice::gh-usage-report: reported primary core 9876\/15000/);
  assert.match(visible[0], /HTTP 200/);
  assertNoSecrets(lines);
});

test("a listener 401 (server switch off) is a notice, never a failure", async () => {
  const { result, visible, lines } = await run(BASE_ENV, okRoutes({
    [LISTENER]:() => Response.json({ error: "unauthorized" }, { status: 401 }),
  }));
  assert.equal(result.outcome, "not_enabled");
  assert.equal(result.httpStatus, 401);
  assert.equal(visible.length, 1);
  assert.match(visible[0], /^::notice::.*HTTP 401.*GH_USAGE_CI_OIDC/);
  assertNoSecrets(lines);
});

test("missing OIDC request env warns about id-token: write and spends no API call", async () => {
  for (const key of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
    const env = { ...BASE_ENV, [key]: "" };
    const { result, visible, calls } = await run(env, okRoutes());
    assert.equal(result.outcome, "no_oidc_permission");
    assert.equal(calls.length, 0);
    assert.equal(visible.length, 1);
    assert.match(visible[0], new RegExp(`^::warning::.*${key}.*id-token: write`));
  }
});

test("an empty app token or an invalid app label warns and calls nothing", async () => {
  const empty = await run({ ...BASE_ENV, INPUT_APP_TOKEN: "  " }, okRoutes());
  assert.equal(empty.result.outcome, "no_token");
  assert.equal(empty.calls.length, 0);
  assert.match(empty.visible[0], /^::warning::.*app-token is empty/);

  const bad = await run({ ...BASE_ENV, INPUT_APP: "Bad Label" }, okRoutes());
  assert.equal(bad.result.outcome, "invalid_input");
  assert.equal(bad.calls.length, 0);
});

test("a listener-url other than the pinned HTTPS origin is refused before any request", async () => {
  const cases = [
    ["http://gh-hooks.cloudingenium.com", /listener-url .*must be an HTTPS URL without credentials, query or fragment/],
    ["https://evil.example", /listener-url "https:\/\/evil\.example" must be one of https:\/\/gh-hooks\.cloudingenium\.com/],
    ["https://gh-hooks.cloudingenium.com.evil.example", /must be one of/],
    ["https://gh-hooks.cloudingenium.com/other", /must be one of/],
    ["https://user:pass@gh-hooks.cloudingenium.com", /must be an HTTPS URL without credentials/],
    ["https://gh-hooks.cloudingenium.com?x=1", /without credentials, query or fragment/],
    ["https://gh-hooks.cloudingenium.com/?", /without credentials, query or fragment/],
    ["https://gh-hooks.cloudingenium.com#frag", /without credentials, query or fragment/],
    ["not a url", /listener-url "not a url" is not a URL/],
  ];
  for (const [value, pattern] of cases) {
    const { result, visible, calls, lines } = await run({ ...BASE_ENV, INPUT_LISTENER_URL: value }, okRoutes());
    assert.equal(result.outcome, "invalid_input", value);
    assert.equal(result.httpStatus, "");
    assert.equal(calls.length, 0, `no request for ${value}`);
    assert.equal(visible.length, 1);
    assert.match(visible[0], /^::warning::gh-usage-report: listener-url /);
    assert.match(visible[0], pattern);
    assert.match(visible[0], /nothing reported \(HTTP status: none\)/);
    assertNoSecrets(lines);
  }
  // The echoed value is bounded to 40 characters.
  const long = await run({ ...BASE_ENV, INPUT_LISTENER_URL: `https://${"a".repeat(300)}.example` }, okRoutes());
  assert.equal(long.calls.length, 0);
  assert.doesNotMatch(long.visible[0], /a{41}/);
});

test("an api-url other than api.github.com or the runner's GITHUB_API_URL is refused before the token is used", async () => {
  const cases = [
    "http://api.github.com",
    "https://evil.example",
    "https://api.github.com.evil.example",
    "https://x-access-token:abc@api.github.com",
    "https://api.github.com/?per_page=1",
    "https://api.github.com#x",
  ];
  for (const value of cases) {
    const { result, visible, calls, lines } = await run({ ...BASE_ENV, INPUT_API_URL: value }, okRoutes());
    assert.equal(result.outcome, "invalid_input", value);
    assert.equal(calls.length, 0, `no request for ${value}`);
    assert.equal(visible.length, 1);
    assert.match(visible[0], /^::warning::gh-usage-report: api-url .*nothing reported \(HTTP status: none\)/);
    assertNoSecrets(lines);
  }
  // An http GITHUB_API_URL does not make an http api-url acceptable.
  const httpRunner = await run({ ...BASE_ENV, INPUT_API_URL: "http://ghes.test/api/v3", GITHUB_API_URL: "http://ghes.test/api/v3" }, okRoutes());
  assert.equal(httpRunner.result.outcome, "invalid_input");
  assert.equal(httpRunner.calls.length, 0);
});

test("the runner's own GITHUB_API_URL (the action's default) is accepted for the sample call", async () => {
  const ghes = "https://ghes.test/api/v3";
  const env = { ...BASE_ENV, INPUT_API_URL: `${ghes}/`, GITHUB_API_URL: ghes };
  const { result, calls } = await run(env, okRoutes({ [ghes]: () => new Response("[]", { status: 200, headers: rateHeaders() }) }));
  assert.equal(result.outcome, "reported");
  assert.equal(calls[0].url, `${ghes}${SAMPLE_PATH}`);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${APP_TOKEN}`);
  assert.equal(calls[2].url, `${LISTENER}/v1/gh-usage`);

  // Empty inputs fall back to the defaults, which are accepted.
  const defaults = await run({ ...BASE_ENV, INPUT_API_URL: "", INPUT_LISTENER_URL: "" }, okRoutes());
  assert.equal(defaults.result.outcome, "reported");
  assert.deepEqual(defaults.calls.map((c) => c.url.split("?")[0]),
    [`${API}/installation/repositories`, "https://oidc.test/token", `${LISTENER}/v1/gh-usage`]);
});

test("the app label defaults to primary and an overflow label is carried", async () => {
  const fallback = await run({ ...BASE_ENV, INPUT_APP: "" }, okRoutes());
  assert.equal(JSON.parse(fallback.calls[2].init.body).buckets[0].app, "primary");
  const overflow = await run({ ...BASE_ENV, INPUT_APP: "overflow" }, okRoutes());
  assert.equal(JSON.parse(overflow.calls[2].init.body).buckets[0].app, "overflow");
});

test("a 403 that carries the headers still reports the empty bucket", async () => {
  const { result, calls } = await run(BASE_ENV, okRoutes({
    [API]:() => new Response("{}", { status: 403, headers: rateHeaders({ remaining: "0" }) }),
  }));
  assert.equal(result.outcome, "reported");
  assert.equal(JSON.parse(calls[2].init.body).buckets[0].core_remaining, 0);
});

test("a sample without usable headers warns with its HTTP status and posts nothing", async () => {
  const cases = [
    [() => new Response("{}", { status: 401 }), /HTTP 401: X-RateLimit-\* headers missing/],
    [() => new Response("{}", { status: 200, headers: rateHeaders({ resource: "search" }) }), /HTTP 200: rate-limit resource is search/],
    [() => new Response("{}", { status: 200, headers: rateHeaders({ reset: String(NOW_S + 3 * 3600) }) }), /Reset out of range/],
  ];
  for (const [handler, pattern] of cases) {
    const { result, visible, calls } = await run(BASE_ENV, okRoutes({ [API]:handler }));
    assert.equal(result.outcome, "sample_failed");
    assert.equal(calls.length, 1);
    assert.equal(visible.length, 1);
    assert.match(visible[0], /^::warning::/);
    assert.match(visible[0], pattern);
  }
});

test("network failures and timeouts on each call warn and end the report", async () => {
  const refuse = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
  const sample = await run(BASE_ENV, okRoutes({ [API]:refuse }));
  assert.equal(sample.result.outcome, "sample_failed");
  assert.match(sample.visible[0], /^::warning::.*ECONNREFUSED.*HTTP status: none/);

  const oidc = await run(BASE_ENV, okRoutes({ "https://oidc.test": refuse }));
  assert.equal(oidc.result.outcome, "oidc_failed");
  assert.equal(oidc.calls.length, 2);

  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
  const timeout = await run(BASE_ENV, okRoutes({ [LISTENER]:hang }), { timeoutMs: 20 });
  assert.equal(timeout.result.outcome, "post_failed");
  assert.match(timeout.visible[0], /^::warning::.*timed out after 0\.02 s.*HTTP status: none/);
  assert.equal(timeout.calls.length, 3, "no retry");
});

test("OIDC errors and listener rejections warn with status and a redacted detail", async () => {
  const oidc403 = await run(BASE_ENV, okRoutes({
    "https://oidc.test": () => Response.json({ message: `denied for ${REQUEST_TOKEN}` }, { status: 403 }),
  }));
  assert.equal(oidc403.result.outcome, "oidc_failed");
  assert.match(oidc403.visible[0], /^::warning::.*OIDC token request answered HTTP 403: denied for \*\*\*/);
  assertNoSecrets(oidc403.lines);

  const noValue = await run(BASE_ENV, okRoutes({ "https://oidc.test": () => Response.json({}) }));
  assert.equal(noValue.result.outcome, "oidc_failed");

  const mismatch = await run(BASE_ENV, okRoutes({
    [LISTENER]:() => Response.json({ error: "ci_host_mismatch", detail: "this token may report only as ci:x/y/z.yml" }, { status: 403 }),
  }));
  assert.equal(mismatch.result.outcome, "post_rejected");
  assert.equal(mismatch.result.httpStatus, 403);
  assert.match(mismatch.visible[0], /^::warning::.*HTTP 403: ci_host_mismatch: this token may report only/);

  const unavailable = await run(BASE_ENV, okRoutes({ [LISTENER]:() => new Response("oops\n::error::x", { status: 503 }) }));
  assert.equal(unavailable.result.outcome, "post_rejected");
  assert.equal(unavailable.visible.length, 1);
  assert.doesNotMatch(unavailable.visible[0], /\n/);
});

test("deriveHost follows the top-level workflow_ref, claims first, env as fallback", () => {
  assert.equal(deriveHost(CLAIMS, {}), "ci:cloudingenium/knowledge-hub/node-ci.yml");
  assert.equal(deriveHost(null, BASE_ENV), "ci:cloudingenium/knowledge-hub/node-ci.yml");
  // A reusable workflow's job_workflow_ref is not used: workflow_ref names the caller's file.
  assert.equal(deriveHost({ ...CLAIMS, job_workflow_ref: "CloudIngenium/ci-actions/.github/workflows/x.yml@main" }, {}),
    "ci:cloudingenium/knowledge-hub/node-ci.yml");
  assert.equal(deriveHost({ repository: "CloudIngenium/a", workflow_ref: "CloudIngenium/b/.github/workflows/x.yml@main" }, {}), null);
  assert.equal(deriveHost({ repository: "CloudIngenium/a", workflow_ref: "CloudIngenium/a/.github/workflows/sub/x.yml@main" }, {}), null);
  assert.equal(deriveHost({}, {}), null);
});

test("helpers: claims decode, header sample bounds, push shape, command escaping", () => {
  assert.deepEqual(jwtClaims(OIDC_TOKEN), CLAIMS);
  assert.equal(jwtClaims("not-a-jwt"), null);
  const response = new Response(null, { headers: rateHeaders({ remaining: "20", limit: "10", resource: null }) });
  assert.deepEqual(sampleFromHeaders(response, NOW_S), { core_remaining: 20, core_limit: 20, core_reset: NOW_S + 1800 });
  const push = buildPush({ host: "ci:a/b/c.yml", app: "primary", sample: { core_remaining: 1, core_limit: 2, core_reset: NOW_S }, observedAt: NOW_S });
  assert.equal(push.window_start, Math.floor(NOW_S / 300) * 300);
  assert.equal(escapeCommandData("a%b\r\nc"), "a%25b%0D%0Ac");
  assert.equal(cleanDetail(`x ${APP_TOKEN} y`, [APP_TOKEN]), "x *** y");
  assert.equal(cleanDetail("z".repeat(500)).length, 201);
});

test("action.yml: composite, required token, documented defaults, never fails the job", () => {
  const action = readFileSync(new URL("./action.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(action, /\nruns:\n  using: composite\n/);
  assert.match(action, /  app-token:\n    description: [^\n]+\n    required: true\n/);
  assert.match(action, /  listener-url:\n(?:    [^\n]+\n)*    default: "https:\/\/gh-hooks\.cloudingenium\.com"\n/);
  assert.match(action, /  app:\n(?:    [^\n]+\n)*    default: "primary"\n/);
  assert.match(action, /node "\$GITHUB_ACTION_PATH\/gh-usage-report\.mjs" \|\|\n/);
  assert.match(action, /\n        exit 0\n/);
  const scripts = [...action.matchAll(/      run: \|\n((?:        [^\n]*\n|\n)+)/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  for (const script of scripts) assert.doesNotMatch(script, /\$\{\{/, "no input or secret is interpolated into a script");
  assert.equal((action.match(/INPUT_APP_TOKEN: \$\{\{ inputs\.app-token \}\}/g) ?? []).length, 2, "the token goes through env");
});

test("end to end: the script as a subprocess refuses http endpoints, sends nothing and exits 0", async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
      if (req.url.startsWith("/api/installation/repositories")) {
        res.writeHead(200, { ...rateHeaders({ reset: String(Math.floor(Date.now() / 1000) + 600) }), "content-type": "application/json" });
        res.end("[]");
      } else if (req.url.startsWith("/oidc")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ value: OIDC_TOKEN }));
      } else {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = tmpFixture("gh-usage-report");
  const outputPath = path.join(dir, "github-output.txt");
  const script = fileURLToPath(new URL("./gh-usage-report.mjs", import.meta.url));

  const child = spawn(process.execPath, [script], {
    env: {
      PATH: process.env.PATH,
      ...BASE_ENV,
      INPUT_API_URL: `${origin}/api`,
      INPUT_LISTENER_URL: origin,
      ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/oidc?api-version=2.0`,
      GITHUB_OUTPUT: outputPath,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on("close", resolve));

  // The stub listens on plain http, so the pins refuse it: no token ever reaches it. The
  // in-process tests above cover the full happy path through the injectable fetch.
  assert.equal(code, 0, stderr);
  assert.deepEqual(seen, [], "no request reaches an http endpoint");
  const visible = stdout.split("\n").filter((line) => line && !line.startsWith("::add-mask::"));
  assert.equal(visible.length, 1, stdout);
  assert.match(visible[0], /^::warning::gh-usage-report: listener-url .*HTTPS.*nothing reported \(HTTP status: none\)/);
  assertNoSecrets(stdout.split("\n"));
  const outputs = readFileSync(outputPath, "utf8");
  assert.match(outputs, /^outcome=invalid_input$/m);
  assert.match(outputs, /^http-status=$/m);
  assert.match(outputs, /^core-remaining=$/m);
});
