#!/usr/bin/env node

// Reports the GitHub App installation token's core rate-limit bucket to the gh-webhook-listener
// (POST /v1/gh-usage, GitHub Actions OIDC bearer). Plan 2026-11-30-github-bot-no-quede-cuota, D12.
//
// The sample comes from the X-RateLimit-* headers of ONE real REST call made with the App token,
// never from the /rate_limit body: for an installation token that body reported core 15000/15000
// while the bucket was empty (2026-09-24, Knowledge-Hub ci-deployment-full.md).
//
// It never fails the caller's job: every outcome, failures included, ends with exit code 0 and
// one visible ::notice:: or ::warning:: that names what happened and the HTTP status. Neither the
// App token nor the OIDC token is ever printed; both are masked before any request.

import { isDirectExecution } from "../lib/contract.mjs";
import { writeOutputs } from "../lib/github-output.mjs";

export const OIDC_AUDIENCE = "gh-webhook-listener/gh-usage";
export const DEFAULT_LISTENER_URL = "https://gh-hooks.cloudingenium.com";
export const DEFAULT_API_URL = "https://api.github.com";
/** The sample call: lists one repository the installation can reach. 1 core point, no repo permission needed. */
export const SAMPLE_PATH = "/installation/repositories?per_page=1";
export const REQUEST_TIMEOUT_MS = 10_000;
export const WINDOW_SECONDS = 300;

const APP = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_FILE = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_COUNT = 1_000_000;

/** Escapes a workflow-command message (`%`, CR, LF), so a detail can never start a new command. */
export function escapeCommandData(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** A response detail fit for the log: one line, bounded, with every known secret removed. */
export function cleanDetail(value, secrets = []) {
  let text = String(value ?? "").replace(/\s+/g, " ").trim();
  for (const secret of secrets) if (secret) text = text.split(secret).join("***");
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** The payload claims of a compact JWT, unverified (the listener verifies it). Null when unreadable. */
export function jwtClaims(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;
  try {
    const value = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The one host the listener accepts from this run: `ci:<repository>/<workflow file>`, lowercase,
 * from the top-level workflow_ref (`owner/repo/.github/workflows/<file>@<ref>`). The OIDC claims
 * are what the listener checks, so they win; GITHUB_REPOSITORY / GITHUB_WORKFLOW_REF are the
 * same values when the token cannot be decoded. Null when neither yields a valid host.
 */
export function deriveHost(claims, env) {
  const candidates = [
    [claims?.repository, claims?.workflow_ref],
    [env.GITHUB_REPOSITORY, env.GITHUB_WORKFLOW_REF],
  ];
  for (const [repository, workflowRef] of candidates) {
    if (typeof repository !== "string" || !REPOSITORY.test(repository) || typeof workflowRef !== "string") continue;
    const prefix = `${repository}/.github/workflows/`;
    if (!workflowRef.startsWith(prefix)) continue;
    const workflow = workflowRef.slice(prefix.length).split("@")[0];
    if (!WORKFLOW_FILE.test(workflow)) continue;
    return `ci:${repository}/${workflow}`.toLowerCase();
  }
  return null;
}

function header(response, name) {
  const value = response.headers.get(name);
  return value === null ? null : value.trim();
}

function exactInt(value) {
  return value !== null && /^\d{1,10}$/.test(value) ? Number(value) : null;
}

/**
 * The core bucket from a REST response's X-RateLimit-* headers, or `{ error }` when the headers
 * are missing, not the core resource, or out of range. A 403 that carries them still counts:
 * an empty bucket is exactly the reading the listener needs.
 */
export function sampleFromHeaders(response, observedAt) {
  const resource = header(response, "x-ratelimit-resource");
  if (resource !== null && resource !== "core") return { error: `rate-limit resource is ${resource}, not core` };
  const remaining = exactInt(header(response, "x-ratelimit-remaining"));
  const limit = exactInt(header(response, "x-ratelimit-limit"));
  const reset = exactInt(header(response, "x-ratelimit-reset"));
  if (remaining === null || limit === null || reset === null) return { error: "X-RateLimit-* headers missing" };
  if (limit < 1 || limit > MAX_COUNT || remaining > MAX_COUNT) return { error: "X-RateLimit-* headers out of range" };
  if (reset < observedAt - 60 || reset > observedAt + 2 * 3600) return { error: "X-RateLimit-Reset out of range" };
  return { core_remaining: remaining, core_limit: Math.max(limit, remaining), core_reset: reset };
}

/**
 * The v1 push: one bucket sample, no attributed rows, no quota_403 (OIDC senders may post neither).
 * The window is the station pushers' 5-minute epoch window, closed at the observation
 * (window_end = observed_at + 1): the listener refuses a window_end past its clock + 300 s, so a
 * full window would fail whenever the runner clock runs ahead at a window boundary.
 */
export function buildPush({ host, app, sample, observedAt }) {
  const windowStart = Math.floor(observedAt / WINDOW_SECONDS) * WINDOW_SECONDS;
  return {
    v: 1,
    host,
    window_start: windowStart,
    window_end: observedAt + 1,
    rows: [],
    buckets: [{
      app,
      core_remaining: sample.core_remaining,
      core_limit: sample.core_limit,
      core_reset: sample.core_reset,
      graphql_remaining: null,
      observed_at: observedAt,
    }],
  };
}

async function timedFetch(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function describeError(error, timeoutMs) {
  if (error?.name === "AbortError") return `timed out after ${timeoutMs / 1000} s`;
  return cleanDetail(error?.cause?.code || error?.message || error?.name || "network error");
}

async function readDetail(response, secrets) {
  try {
    const text = (await response.text()).slice(0, 4096);
    try {
      const json = JSON.parse(text);
      return cleanDetail([json?.error, json?.detail, json?.message].filter(Boolean).join(": ") || text, secrets);
    } catch {
      return cleanDetail(text, secrets);
    }
  } catch {
    return "";
  }
}

/**
 * A token-bearing base URL, checked before any token leaves the runner: HTTPS, no userinfo, no
 * query, no fragment, and an origin from `allowed` (a trailing slash is tolerated). Returns the
 * normalized base (origin + path, no trailing slash) or `{ error }`; the error never echoes more
 * than 40 characters of the value. Same pattern as ci-admission's validateEndpoint().
 */
export function pinnedBaseUrl(name, raw, allowed) {
  const shown = `"${String(raw).slice(0, 40)}${String(raw).length > 40 ? "…" : ""}"`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: `${name} ${shown} is not a URL` };
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    return { error: `${name} ${shown} must be an HTTPS URL without credentials, query or fragment` };
  }
  const trusted = allowed.filter(Boolean).map((value) => {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  }).filter((value) => value?.protocol === "https:");
  const path = url.pathname.replace(/\/+$/, "");
  const match = trusted.find((value) => value.origin === url.origin && value.pathname.replace(/\/+$/, "") === path);
  if (!match) {
    return { error: `${name} ${shown} must be one of ${trusted.map((value) => value.origin + value.pathname.replace(/\/+$/, "")).join(", ")}` };
  }
  return { url: `${url.origin}${path}` };
}

/**
 * The whole report. Never throws and never rejects: returns `{ outcome, httpStatus, sample? }`
 * after writing exactly one ::notice:: or ::warning:: line (plus the masks) through `log`.
 */
export async function report({ env = process.env, fetchImpl = globalThis.fetch, log = console.log, now = () => Date.now(), timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const token = String(env.INPUT_APP_TOKEN ?? "").trim();
  const secrets = [token];
  const finish = (level, outcome, message, extra = {}) => {
    log(`::${level}::gh-usage-report: ${escapeCommandData(cleanDetail(message, secrets))}`);
    return { outcome, httpStatus: extra.httpStatus ?? "", sample: extra.sample ?? null };
  };
  try {
    if (token) log(`::add-mask::${token}`);
    if (!token) return finish("warning", "no_token", "app-token is empty; nothing reported (HTTP status: none)");

    const app = String(env.INPUT_APP ?? "").trim() || "primary";
    if (!APP.test(app)) return finish("warning", "invalid_input", `app label "${app.slice(0, 40)}" must match ${APP}; nothing reported (HTTP status: none)`);
    // Both URLs receive a bearer token, so both are pinned before any request (CWE-918 class):
    // the listener to its one origin, the API to api.github.com or this runner's GITHUB_API_URL.
    const listenerCheck = pinnedBaseUrl("listener-url", String(env.INPUT_LISTENER_URL ?? "").trim() || DEFAULT_LISTENER_URL, [DEFAULT_LISTENER_URL]);
    if (listenerCheck.error) return finish("warning", "invalid_input", `${listenerCheck.error}; nothing reported (HTTP status: none)`);
    const apiCheck = pinnedBaseUrl("api-url", String(env.INPUT_API_URL ?? "").trim() || DEFAULT_API_URL,
      [DEFAULT_API_URL, String(env.GITHUB_API_URL ?? "").trim()]);
    if (apiCheck.error) return finish("warning", "invalid_input", `${apiCheck.error}; nothing reported (HTTP status: none)`);
    const listener = listenerCheck.url;
    const apiUrl = apiCheck.url;

    // Checked before the sample call, so a job without the permission spends nothing.
    const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    if (requestToken) {
      log(`::add-mask::${requestToken}`);
      secrets.push(requestToken);
    }
    if (!requestUrl || !requestToken) {
      const missing = [!requestUrl && "ACTIONS_ID_TOKEN_REQUEST_URL", !requestToken && "ACTIONS_ID_TOKEN_REQUEST_TOKEN"].filter(Boolean).join(" and ");
      return finish("warning", "no_oidc_permission",
        `${missing} not set: the calling job needs "permissions: id-token: write"; nothing reported (HTTP status: none)`);
    }

    // 1. The sample: one real REST call with the App token.
    let sampleResponse;
    const observedAt = Math.floor(now() / 1000);
    try {
      sampleResponse = await timedFetch(fetchImpl, `${apiUrl}${SAMPLE_PATH}`, {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "cloudingenium-ci-actions-gh-usage-report",
          "x-github-api-version": "2022-11-28",
        },
      }, timeoutMs);
    } catch (error) {
      return finish("warning", "sample_failed", `sample call GET ${SAMPLE_PATH} failed: ${describeError(error, timeoutMs)} (HTTP status: none)`);
    }
    const sampleStatus = sampleResponse.status;
    try {
      await sampleResponse.body?.cancel();
    } catch {
      // The headers are all that is needed; an unread body is not an error.
    }
    const sample = sampleFromHeaders(sampleResponse, observedAt);
    if (sample.error) {
      return finish("warning", "sample_failed", `sample call GET ${SAMPLE_PATH} answered HTTP ${sampleStatus}: ${sample.error}; nothing reported`, { httpStatus: sampleStatus });
    }
    const reading = `core ${sample.core_remaining}/${sample.core_limit}, resets ${new Date(sample.core_reset * 1000).toISOString()}`;

    // 2. The OIDC token for the listener's audience.
    let oidcToken;
    try {
      const url = new URL(requestUrl);
      url.searchParams.set("audience", OIDC_AUDIENCE);
      const response = await timedFetch(fetchImpl, url.toString(), {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${requestToken}` },
      }, timeoutMs);
      if (!response.ok) {
        return finish("warning", "oidc_failed", `OIDC token request answered HTTP ${response.status}: ${await readDetail(response, secrets)}; ${reading} not reported`, { httpStatus: response.status, sample });
      }
      const body = await response.json();
      oidcToken = typeof body?.value === "string" ? body.value.trim() : "";
    } catch (error) {
      return finish("warning", "oidc_failed", `OIDC token request failed: ${describeError(error, timeoutMs)} (HTTP status: none); ${reading} not reported`, { sample });
    }
    if (!oidcToken) return finish("warning", "oidc_failed", `OIDC token response had no value (HTTP status: 200); ${reading} not reported`, { httpStatus: 200, sample });
    log(`::add-mask::${oidcToken}`);
    secrets.push(oidcToken);

    const host = deriveHost(jwtClaims(oidcToken), env);
    if (!host) {
      return finish("warning", "no_host", `cannot derive ci:<repository>/<workflow file> from workflow_ref (HTTP status: none); ${reading} not reported`, { sample });
    }

    // 3. The push.
    const body = JSON.stringify(buildPush({ host, app, sample, observedAt }));
    let pushResponse;
    try {
      pushResponse = await timedFetch(fetchImpl, `${listener}/v1/gh-usage`, {
        method: "POST",
        headers: { authorization: `Bearer ${oidcToken}`, "content-type": "application/json" },
        body,
      }, timeoutMs);
    } catch (error) {
      return finish("warning", "post_failed", `POST /v1/gh-usage as ${host} failed: ${describeError(error, timeoutMs)} (HTTP status: none); ${reading} not reported`, { sample });
    }
    const status = pushResponse.status;
    if (status >= 200 && status < 300) {
      try {
        await pushResponse.body?.cancel();
      } catch {
        // Accepted; the body is not needed.
      }
      return finish("notice", "reported", `reported ${app} ${reading} as ${host} (HTTP ${status})`, { httpStatus: status, sample });
    }
    const detail = await readDetail(pushResponse, secrets);
    if (status === 401) {
      // The listener's CI OIDC switch (GH_USAGE_CI_OIDC) is off by default: expected, not a fault.
      return finish("notice", "not_enabled",
        `listener answered HTTP 401${detail ? ` (${detail})` : ""}: CI OIDC reporting is not enabled on the listener (GH_USAGE_CI_OIDC) or the token was refused; ${app} ${reading} not stored`,
        { httpStatus: status, sample });
    }
    return finish("warning", "post_rejected", `POST /v1/gh-usage as ${host} answered HTTP ${status}${detail ? `: ${detail}` : ""}; ${app} ${reading} not stored`, { httpStatus: status, sample });
  } catch (error) {
    return finish("warning", "internal_error", `unexpected error: ${describeError(error, timeoutMs)} (HTTP status: none)`);
  }
}

if (isDirectExecution(import.meta.url)) {
  const result = await report();
  try {
    await writeOutputs(process.env.GITHUB_OUTPUT, {
      outcome: result.outcome,
      "http-status": result.httpStatus,
      "core-remaining": result.sample?.core_remaining ?? "",
      "core-limit": result.sample?.core_limit ?? "",
      "core-reset": result.sample?.core_reset ?? "",
    });
  } catch (error) {
    console.log(`::warning::gh-usage-report: could not write step outputs: ${escapeCommandData(cleanDetail(error?.message))}`);
  }
  process.exitCode = 0;
}
