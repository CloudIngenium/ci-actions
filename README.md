# CloudIngenium CI Actions

Public, minimal composite actions used by CloudIngenium repositories of every
visibility. Consumers must pin this repository to a full commit SHA. Payload and
manifest schemas are versioned independently from the Git reference.

All new actions use only the Node.js standard library. The Linux paths use
`bash`; Windows paths use `pwsh`. A Node.js CLI must be available on the runner,
as it is on GitHub-hosted images and CloudIngenium runner baselines.

`wrangler-pinned` is the one action that carries a `package.json` and a
`pnpm-lock.yaml`. They are data: the action installs them under `RUNNER_TEMP` at
run time, and nothing is ever installed into this repository, so the repository
itself stays package-free.

## Local pre-push gate

This package-free repository uses the versioned `.githooks/pre-push`, not the
generic Node installer that requires `package.json`. The gate requires Node >= 24
and gitleaks, resolves `infra-iac/hooks/lib/checks.sh` beside the main ci-actions
clone through Git's common directory, and runs its `pipeline_security`, a real
gitleaks history scan, and then the complete Node contract suite. It announces
`:: scope: full` once its selection matches every `*.test.mjs` in the pushed
commit, and ends with the library's `echo_pass` summary line, which is
REDUCED when a security gate skipped: the fleet execution probe certifies the
hook only from that line. Missing
security, missing tests, failures,
empty test files, skips and TODOs fail closed. No dependencies, transport,
installation or bypass options are added.

`.github/workflows/test.yml` is the authoritative contract selection. The hook
parity test rejects missing, duplicated or unlisted contracts, including hidden
workflow tests. The test runner uses Node's structured results to require a
real passing test in every selected file, rather than accepting an empty file's
automatic success. The separately named local security integration requires
real gitleaks and the canonical security library; it is not part of Node-only
Linux/Windows CI and never silently skips missing prerequisites:

```bash
node .githooks/history-regression.mjs
```

That regression commits a synthetic token only in a merge resolution and then
deletes it, proves the clean-index
scan misses it, then requires history rejection for existing and new branches.
Portable CI contracts test the advertised-ref protocol and scanner failures
with a recording test double; they do not claim to test real secret detection.

Git and the canonical repair wrapper pass advertised refs on stdin unchanged.
Direct validation must supply the same freshly verified identities, not rely
on an upstream fallback. `REMOTE_HEAD` is the exact advertised commit, or forty
zeroes only for a confirmed new remote branch:

```bash
: "${REMOTE_REF:?full verified refs/heads/name required}"
: "${REMOTE_HEAD:?freshly verified remote commit required}"
head=$(git rev-parse --verify HEAD)
printf '%s %s %s %s\n' "$head" "$head" "$REMOTE_REF" "$REMOTE_HEAD" |
  bash .githooks/pre-push
```

The gate rejects empty/TTY input, incomplete input after two seconds, non-HEAD
sources, shallow history, unavailable/non-ancestor bases and duplicate
destinations, and every refusal names its reason on stderr. A force push of
rewritten history (after a rebase or amend) has a non-ancestor base: merge the
remote tip into HEAD, or publish the rewrite as a new branch. Git advertises no
update at all for a push that is already up to date, non-fast-forward, or
holding a stale lease, and none for a `--mirror` push that only deletes
branches. Empty input cannot prove that nothing changes, so the gate refuses
it. Existing
branches scan the exact base-to-HEAD range; new branches scan all reachable
history, including merge resolution diffs. At most 16 updates and 500 total
commits are accepted, with a 60-second
scanner timeout per range. Oversized history fails, never truncates to green.
No remote fetch, tracking-ref guess, lease or permission override is involved.

First-time bootstrap requires independent review and a separate, isolated
publication clone; a linked worktree of the shared checkout is **not** isolated
because it shares the common hooks directory. Use this sequence only in that
publication clone or a worktree belonging to it:

1. Verify the reviewed commit, clean worktree, Node >= 24, gitleaks and the reviewed
   sibling infra-iac security library. Run the gate directly and require success.
2. Inspect `git config --show-origin --get-all core.hooksPath` and the common
   hooks directory. If any hooks path is configured, or `hooks/pre-push` already
   exists (including a broken symlink), stop and preserve the existing setup.
3. After approval, use an atomic no-clobber filesystem operation to link the
   reviewed `.githooks/pre-push` into that isolated clone's default
   `hooks/pre-push`. For example, Node's `fs.symlinkSync` fails on an existing
   destination; never remove or overwrite it to make setup succeed. Keep the
   reviewed source worktree available while the link is installed.
4. Re-run the installed gate and the normal ship guard. Do not change global,
   shared or common Git configuration, replace any existing gate, or bypass the
   ship guard. Source validation alone does not authorize installation or push.

## CI admission

The action has two deliberately separate modes over the same authenticated
transport:

- `job-acquire` / `job-release` manage a lease after GitHub has created a
  control job. The legacy names `acquire` / `release` remain supported.
- `prequeue-defer` / `prequeue-status` submit or inspect advisory work before
  a GitHub workflow exists. Required checks, merge queue, and deploys must not
  use this mode.

Acquire a bounded lease before starting a build-heavy validation:

```yaml
- name: Admit build-heavy validation
  uses: CloudIngenium/ci-actions/ci-admission@<full-commit-sha>
  with:
    token: ${{ secrets.CI_ADMISSION_TOKEN }}
    kind: heavy_validation
    automation-wave-id: ${{ inputs.automation_wave_id }}
    priority-class: "40"
    slot-weight: "2"
    requested-lane: Build-Fast
```

The action derives an idempotent subject from the current run, attempt, and
job. Its post action releases the lease even when a later step fails or is
cancelled. A denied lease fails before checkout/setup and reports the bounded
retry interval.

Advisory or scheduled job-level callers may set `on-denied: defer`. A valid capacity
denial then returns `granted=false`, `deferred=true`, and the retry interval
without creating a lease or failing the control job. Downstream work must
require `granted == 'true'`; required checks and deploys retain the default
`fail` behavior.

Weighted admission preserves compatibility: omitted values use priority `40`
and weight `1`. Heavy validations may request up to four slots. Required and
deploy work uses priority `100`, human PR and merge queue work `80`, bot work
`40`, and nightly/background work `10`. `requested-lane` is a capability label,
not a runner name. Optional deadlines must be RFC3339 and no more than 24 hours
ahead. Decision, active-slot, and suggested-wait outputs make deferrals
observable without exposing branch or job content.

To avoid creating a GitHub job at all, an upstream producer uses the same
action with `prequeue-defer`. Inputs are event-specific; there is intentionally
no raw JSON, command, or secret payload input:

```yaml
- name: Defer full Skills validation before queue
  id: prequeue
  uses: CloudIngenium/ci-actions/ci-admission@<full-commit-sha>
  with:
    operation: prequeue-defer
    token: ${{ secrets.CI_ADMISSION_TOKEN }}
    event-type: validate-skills-full
    source-digest: sha256:${{ inputs.source_digest }}
    source-sha: ${{ github.sha }}
    scope: nightly
```

Priority, weight, lane, deadline, repository, and payload kind come from the
hash-stamped Knowledge-Hub registry. A caller may repeat those values for
clarity, but the action rejects drift rather than overriding policy. Package
source uses typed immutable blob, digest, package-list, and version-map inputs;
there is no arbitrary JSON payload input.

`prequeue-status` accepts the resulting `dispatch-id` and returns
`dispatch-status`. Producers should enqueue and exit; polling is intended for
recovery and operator tooling, not for holding a runner. The organization
Worker orders pending work by priority, deadline, and creation time, obtains a
weighted lease, and emits `repository_dispatch` only after admission.

For real fan-out control, acquire in a short `Control-Fast` job with
`release-on-post: "false"`, pass the `lease-id` output to the heavy job, and
release it from an `if: always()` step:

```yaml
- if: always() && needs.admission.outputs.lease_id != ''
  uses: CloudIngenium/ci-actions/ci-admission@<full-commit-sha>
  with:
    operation: release
    token: ${{ secrets.CI_ADMISSION_TOKEN }}
    lease-id: ${{ needs.admission.outputs.lease_id }}
```

Bot PR producers pass `kind: bot_pr` and the exact future head ref as
`subject`. Those leases are not released by the post action: the organization
Worker links them to the `pull_request` webhook and counts the PR until it
closes. Workflow callers receive only the dedicated `CI_ADMISSION_TOKEN`, never
the broader gh-hooks query/Copilot token.

### Cloud starter client

The `cloudOperation` export in `ci-admission/index.mjs` reuses the same bounded,
authenticated transport for `reserve`, `claim`, and `status`. It is a library
entry point for the authorized starter, not a new workflow mode or controller.
Its intent contains only repository, numeric run/attempt/job IDs, and the exact
admission lease UUID. Resources, prices, funding and target configuration come
from the server's authorized policy and evidence, never caller overrides.

The shared transport reads at most 32 KiB of response bytes before parsing JSON,
including error responses. It cancels oversized or interrupted bodies without
draining them. Its ten-second deadline covers both headers and body; peer
cleanup cannot extend that deadline. Missing or misleading Content-Length does
not change the limit. Valid UTF-8 split across chunks remains supported.

The starter supplies its admission token and per-intent capability in headers.
The client does not publish evidence, record terminal proof, settle funds, or
release a cloud reservation. It never retries a request automatically, follows
redirects, or writes capabilities to action outputs/state. A transport error
during claim is uncertain, not permission to start or release money. Only the
direct winning `claim` response can return start permission; an HTTP 200 alone
is insufficient. The client rejects unknown or missing receipt/configuration
keys, malformed UUIDs or ARM job paths, mismatched job/configuration hashes,
unbounded resources, noncanonical UTC timestamps, future claims, and expired
start windows. It validates `claimed_at`, the exact 30-second `start_before`
window, and a lifecycle of at most 7,200 seconds that includes at least 60
seconds beyond the replica timeout. CPU/memory must be 1/2,048 or 2/4,096 MiB,
with one replica, one completion, and zero retries.

`intent_hash` is SHA-256 of `JSON.stringify([repository, run_id, run_attempt,
job_id])`; lease renewal does not change job identity. `configuration_hash`
is SHA-256 of the recursively key-sorted configuration object's JSON, not of
a JSON-encoded string. These hashes follow the Worker's durable claim contract.
The response is bound to the request sent before awaiting transport, and
expiry is checked after the response body is read. A starter must still journal
its single ARM attempt durably and recheck expiry immediately before that
attempt. A lost response never authorizes fetching or replaying permission.

`status` may preserve a historical `reservation.start_receipt` for recovery,
including expired deadlines, only with `start_permitted: false`. Start
permission at any nested depth in a status or reserve response is rejected;
a readonly receipt cannot be passed off as a new claim. Terminal proof and
financial reconciliation remain independent authenticated publisher operations.

No cloud feature flag, timer, resource, or workload is enabled by publishing
this client. Consumers must use an exact reviewed commit and verify the schema
and disabled-by-default server interface before operational use.

## Detect CI scope

Resolve a bounded three-dot Git diff into canonical changed files, optional
component names, docs-only status, and a fail-open full-validation decision:

```yaml
- id: scope
  uses: CloudIngenium/ci-actions/detect-ci-scope@<full-commit-sha>
  with:
    base-sha: ${{ github.event.pull_request.base.sha }}
    head-sha: ${{ github.event.pull_request.head.sha }}
    component-root: mcp-servers
    full-trigger-paths: |
      packages/core/**
      pnpm-lock.yaml
```

Rules accept only exact paths or directory prefixes. Arbitrary shell and regular
expressions are deliberately unsupported. Missing commits, a failed diff, an
empty diff, or an oversized change set returns `full=true` so callers validate
more, never silently less.

## Runner baseline

Create a bounded toolchain manifest and fail before an expensive job starts when
the runner no longer meets its declared capabilities:

```yaml
- id: baseline
  uses: CloudIngenium/ci-actions/runner-baseline@<full-commit-sha>
  with:
    requirements-json: >-
      {"os":"win32","architecture":"x64","dotnet_sdk":"10.0.302",
       "node_major":24,"powershell_major":7,"git_minimum":"2.40.0",
       "browser":{"name":"edge","minimum":"140.0.0.0"}}

- uses: actions/upload-artifact@<full-commit-sha>
  if: failure() && steps.baseline.outputs['manifest-path'] != ''
  with:
    name: runner-baseline
    path: ${{ steps.baseline.outputs.manifest-path }}
    retention-days: 7
```

Requirements may instead live in a workspace-relative JSON file. Inline
requirements override file values. Outputs include eligibility, drift reasons,
manifest path, and manifest SHA-256. The manifest records OS, architecture,
boot ID, installed SDKs, Node, pnpm, PowerShell, Git, and detected browser
versions. It never edits runner labels or attempts remediation.

## Resolve exact workflow job context

GitHub does not expose the numeric workflow job ID as a default environment
variable. Resolve it once per job before emitting exact phase telemetry:

```yaml
permissions:
  actions: read
  contents: read

steps:
  - id: job-context
    uses: CloudIngenium/ci-actions/resolve-job-context@<full-commit-sha>
    with:
      github-token: ${{ github.token }}
```

The action matches the unique in-progress job assigned to `RUNNER_NAME`, caches
the result under `RUNNER_TEMP`, and exports `GITHUB_JOB_ID`, `CI_JOB_ID`, and
`CI_TRACE_ID` for later steps. Zero or multiple candidates produce
`correlation-quality=unavailable`; the action never substitutes a workflow job
key or runner name for the numeric identity. It is a shell-independent Node
action and therefore has the same execution contract on Linux and Windows.

## Emit CI phase v4

Write a validated phase event to `RUNNER_TEMP` and optionally append it to a
local NDJSON spool:

```yaml
- id: phase
  uses: CloudIngenium/ci-actions/emit-ci-phase@<full-commit-sha>
  with:
    phase: "dotnet_restore"
    sequence: "2"
    status: "success"
    started-at: ${{ steps.timer.outputs.started_at }}
    completed-at: ${{ steps.timer.outputs.completed_at }}
    duration-ms: ${{ steps.timer.outputs.duration_ms }}
    job-id: ${{ inputs.job-id }}
    fingerprint-version: "1"
    pool-mapping-version: "3"
    policy-version: "local-first-shadow-v4"
    collector-mode: "hook"
    selected-lane: "windows-build-fast"
    source-manifest-sha256: ${{ vars.CI_CONTROL_V4_MANIFEST_SHA256 }}
    metadata-json: >-
      {"cache_state":"warm","lock_hash":"abc123","artifact_bytes":1048576}
    append-ndjson-path: "ci-telemetry/phases.ndjson"
```

`payload-path` is the exact Knowledge-Hub `ci_phase` v4 object: canonical
identity, version set, timestamps, correlation, sequence, lane, and collector
mode. The action derives stable trace/span IDs when they are omitted. The
numeric workflow job ID and SHA-256 of the generated KH contract manifest are
required because neither may be guessed.

Arbitrary metadata is not allowed by the canonical schema. It is redacted and
retained only in `envelope-path`, where `raw_event.event_type` explicitly names
the legacy `ci_phase_summary` signal and provenance binds the canonical payload
to the KH manifest and phase schema. The optional NDJSON spool contains only
canonical events.

The action accepts RFC 3339 timestamps and integer milliseconds only. It bounds
keys, depth, strings, total payload size, and output paths. Secret-shaped keys,
GitHub tokens, bearer tokens, private keys, embedded URL credentials, and SAS
query values are redacted before disk or output. Send the resulting file with a
separate trusted ingest step; this action performs no network request.

Writes are fail-open against a foreign-owned telemetry directory. On a persistent
self-hosted runner, `RUNNER_TEMP/ci-telemetry` can survive from another user's
job; when a write there fails with `EACCES` or `EPERM` (and only then), the
emitter retries once in a fresh job-owned `RUNNER_TEMP/ci-telemetry-<job>-XXXXXX`
directory, keeps the file names, and prints one `::warning::` naming the original
directory, its owner, and the fallback. Read `payload-path`, `envelope-path`, and
`append-path` from the outputs rather than assuming the configured location.
`emit-cache-observation` behaves the same way for its `payload-path`.

Dynamic release scripts can reuse the same validator without constructing a
second payload format. Run `setup-ci-phase-emitter` once after
`resolve-job-context`; it exports the SHA-pinned Node entrypoint and contract
versions as `CI_PHASE_EMITTER`, `CI_CONTROL_V4_MANIFEST_SHA256`,
`CI_FINGERPRINT_VERSION`, `CI_POOL_MAPPING_VERSION`, `CI_POLICY_VERSION`, and
`CI_SELECTED_LANE`. It also exports the action runner's managed Node runtime as
`CI_NODE_EXECUTABLE` and adds its directory to subsequent steps' `PATH`, so
deploy runners do not need a separate Node installation. Product scripts invoke
that entrypoint with the same arguments documented above and append canonical
events under `RUNNER_TEMP`.

## Exact .NET and persistent NuGet

Prefer an already installed exact SDK and use runner-local NuGet stores:

```yaml
- id: dotnet
  uses: CloudIngenium/ci-actions/setup-dotnet-nuget@<full-commit-sha>
  with:
    sdk-version: "10.0.302"
    global-json-file: "global.json"
    sdk-setup-mode: "system-first"
    cache-namespace: "zap-${{ hashFiles('**/packages.lock.json') }}"
    restore-enabled: "true"
    restore-path: "Zap.CI.slnx"
    locked-mode: "true"
    restore-profile: "normal"
```

`global.json#sdk.version` is mandatory and must be exact; an explicit
`sdk-version` is an assertion and must match it. This keeps later `dotnet`
commands pinned when they run from the global.json boundary. For nested
boundaries, use the `sdk-context-directory` output as `working-directory`.
`system-first` skips download when the exact SDK already exists, while `setup`
always invokes the SHA-pinned `actions/setup-dotnet`.

The default cache root is below `RUNNER_TOOL_CACHE` and persists on self-hosted
runners. `NUGET_PACKAGES` and `NUGET_HTTP_CACHE_PATH` are exported separately.
Diagnostic restore captures output, redacts credentials, and caps the log at
2 MiB; normal restore streams minimal output. Restore emits a
`nuget_restore_summary` raw event using the independent
`schemas.cloudingenium.com/ci-actions/nuget-restore-summary/v1` schema and millisecond
units. It does not claim to implement an unrelated KH event schema.

## Release manifest v1

Hash a release tree after publish and before artifact upload:

```yaml
- id: manifest
  uses: CloudIngenium/ci-actions/release-manifest@<full-commit-sha>
  with:
    root: "artifacts/release"
    artifact-name: "zap-win-x64"
    release-sha: ${{ github.sha }}
    metadata-json: >-
      {"runtime":"win-x64","migration_bundle":true,"manifest_kind":"staging"}
    max-files: "20000"
```

The action produces `release-manifest.json` and
`release-manifest.json.sha256`. Entries are sorted and contain normalized
relative paths, byte counts, and SHA-256 hashes. Metadata, file count, path
length, and total manifest size are bounded. Absolute paths, traversal,
symlinks, special files, unsafe artifact names, and malformed release digests
fail closed. The action excludes its own manifest and hash from the file list.
This artifact contract uses `schema_version: 1` and
`schema_id: https://schemas.cloudingenium.com/ci-actions/release-manifest/v1`;
it deliberately omits `contract_version` because it is not a KH CI event.

## Native package source v2

Shared-package publishers use `package-source-v2` only after publication,
registry verification, tarball or `.nupkg` validation, SBOM generation,
attestation, and an external canary have completed:

```yaml
- id: package-source
  uses: CloudIngenium/ci-actions/package-source-v2@<full-commit-sha>
  with:
    catalog-path: standards/generated/package-source.json
    source-path: standards/generated/package-source.json
    source-blob-sha: ${{ steps.source-blob.outputs.sha }}
    package-names-json: ${{ steps.release-set.outputs.names-json }}
    release-evidence-path: ${{ runner.temp }}/release-evidence.json
```

The action has no network side effects. It validates the five required evidence
classes, package ownership and maturity, exact source provenance, and stable
adoption rules, then emits a canonical `cloudingenium.package-source/v2`
record plus byte and content digests. The publisher stores that record as an
immutable Git blob and transports only typed coordinates through
`ci-admission`; Knowledge-Hub re-verifies the blob, registry, and evidence
before it can create consumer work.

`ci-admission` accepts the native record coordinates as one all-or-nothing
group. Omitting the whole group remains supported only for the temporary v1
reader window; partial or mutable coordinates fail closed.

## Ranged artifact download canary

Use this action only as an explicit transport experiment after the producing
workflow has uploaded one immutable artifact:

```yaml
- uses: CloudIngenium/ci-actions/download-ranged-artifact@<full-commit-sha>
  with:
    repository: ${{ github.repository }}
    run-id: ${{ github.run_id }}
    artifact-name: deploy-main-${{ github.sha }}
    destination: ${{ runner.temp }}/release
    github-token: ${{ github.token }}
    range-count: "4"
```

The action resolves one exact, unexpired artifact, follows only a signed GitHub
artifact host, requires byte-range support, downloads 2-8 bounded ranges in
parallel, and verifies the Actions API SHA-256 digest before extraction. It
uses the runner-bundled Node action runtime, so the target machine does not
need a separate `node` installation. It does not retry, fall back, or log the
signed URL. Keep the normal
`actions/download-artifact` path as the default until at least five equivalent
measurements show a 60-second or 30% improvement with zero retries.

## Set up Node and pnpm

```yaml
- uses: CloudIngenium/ci-actions/setup-node-pnpm@<full-commit-sha>
  with:
    node-version: "26"
    job-id: ${{ steps.job-context.outputs.job-id }}
    source-manifest-sha256: ${{ vars.CI_CONTROL_V4_MANIFEST_SHA256 }}
```

The action installs Node first, resolves the exact stable pnpm version from the
root `package.json#packageManager`, then installs it with npm into a job-scoped
directory under `RUNNER_TEMP`. `pnpm-version` remains available as an explicit
override, and `package-manager-file` selects a nested installation boundary.
When no declaration exists, the action falls back to pnpm 11.28.8, the pnpm 11
floor in Knowledge-Hub `config/platform-catalog.json` (`packageManagerFloors`);
npm marks 11.13.0, the old fallback, as a broken release. It never uses
Corepack or `pnpm/action-setup`, and it never shares the pnpm CLI between jobs.

The store is always set explicitly. When the runner host declares a shared store
it prunes itself, the action uses it: `PNPM_STORE_DIR` on the credential-free k3s
agents (infra-iac, JC D374) or `pnpm_config_store_dir` on CI-SP-01's runners (JC
D375), `PNPM_STORE_DIR` first. The directory must be absolute, exist, be writable,
be owned by the runner user and be writable by no group or other account; a
declared store that fails any of these is ignored with a `pnpm store` warning in
the job, and the job gets the per-job store. A warm store downloads nothing again,
and each private `@cloudingenium` tarball it skips is one GitHub Packages does not
bill as data transfer. `setup-node-pnpm/select-store.sh` makes the choice, and the
job log prints it as `pnpm store: <kind> (<dir>)`.

The trust boundary is the host, not this check. pnpm rehashes a store file whose
bytes changed, but it trusts the store's own index, so a job that can write a
shared store can plant an entry the next job on that host takes. Only
credential-free runners declare one; a runner that holds secrets must never carry
`PNPM_STORE_DIR` or `pnpm_config_store_dir` in its environment. A caller on any
other runner that exports either variable for its own reasons now gets that
directory as its store, if it passes the checks.

A per-job store starts empty, so its initial cache class is provably `cold`. A
host-shared store's state per lockfile is not measured here, so it reports
`unknown`. When an exact numeric job ID and the generated
Knowledge-Hub manifest digest are supplied, it writes a canonical
`cache_observation` below `RUNNER_TEMP/ci-telemetry`; otherwise telemetry is
reported as `not_requested` rather than guessed. The cache key is derived from
the lockfile plus exact Node and pnpm versions. Workflows using another cache
mechanism should emit that mechanism's measured hit separately with
`emit-cache-observation`.

## Pinned wrangler

A workflow that runs the caller's own `node_modules/.bin/wrangler` with a
Cloudflare token in scope hands that token to whatever binary the caller's
repository resolves. `wrangler-pinned` installs a wrangler the action owns:

```yaml
- id: wrangler
  uses: CloudIngenium/ci-actions/wrangler-pinned@<full-commit-sha>
- name: Apply
  shell: bash
  env:
    WRANGLER_BIN: ${{ steps.wrangler.outputs['wrangler-bin'] }}
  run: node "$WRANGLER_BIN" --version
```

Outputs: `wrangler-bin` (absolute path of `node_modules/wrangler/bin/wrangler.js`),
`wrangler-dir` (the install directory) and `wrangler-version` (asserted equal to
the pin). The only input, `dir`, defaults to `RUNNER_TEMP/d1-wrangler`; it must
resolve strictly under `RUNNER_TEMP`, never inside or around `GITHUB_WORKSPACE`
(no path segment may end in `.` or a space, which Windows would trim),
and is deleted and recreated on every run.

- `package.json` pins `wrangler` exactly (`4.172.1`), a deliberate exception to
  the caret default: this is a binary that receives a token, so every version
  change is reviewed. `pnpm-lock.yaml` was generated with pnpm 12.16.1 against
  `https://registry.npmjs.org/` (`pnpm install --lockfile-only --ignore-scripts`). Both are checked against SHA-256 constants in
  `wrangler-pinned.mjs` before and after they are staged, and
  `.gitattributes` keeps them byte-exact on Windows checkouts.
- pnpm is not taken from `PATH` and not from the caller's `packageManager`:
  `setup-node-pnpm` resolves it from the caller, and any `PATH` entry an
  earlier step wrote is caller-influenced. pnpm 12 is a native executable
  published per platform as `@pnpm/exe.<os>-<arch>`; the `pnpm` package is a
  wrapper whose tarball hash does not cover the binary it runs (an optional
  dependency, or a download on first use). So the action runs the npm that
  ships beside the running `node`, packs the host's `@pnpm/exe.<os>-<arch>@12.16.1`
  from npmjs, checks the tarball against that platform's SHA-512 constant,
  unpacks it inside the install directory and runs the binary directly.
  Pinned platforms: linux-x64, linux-arm64, win32-x64, win32-arm64,
  darwin-x64, darwin-arm64; any other host (musl Linux included) is refused.
  Node >= 22.13 is required, and the `node` on `PATH` must be a
  full distribution with npm beside it, as `actions/setup-node` installs. The
  runner's own bundled node is not one on Windows, and `setup-ci-phase-emitter`
  puts that node first on `PATH`, so run `actions/setup-node` again after it.
- npm and pnpm run with an allowlisted environment only: `HOME`, `XDG_*`,
  `TMPDIR` and the npm user and global config point into the install directory
  (the configs are empty files), the registry is npmjs, and no scoped registry,
  auth token, `NODE_OPTIONS`, `npm_config_*` or `PNPM_CONFIG_*` from the job
  passes through. Proxy variables do.
- The install is `pnpm install --frozen-lockfile --ignore-scripts
  --ignore-pnpmfile --ignore-workspace`. pnpm looks for `pnpm-workspace.yaml`
  and `.pnpmfile.cjs` in parent directories, and `RUNNER_TEMP` is a parent:
  without the last two flags a planted `RUNNER_TEMP/pnpm-workspace.yaml` naming
  a pnpmfile ran caller code during the install (measured on pnpm 11.13.0;
  pnpm 12.16.1 with both flags ignores the planted files).
- Run it before any caller-controlled code executes in the job. A step that
  already ran caller code could have replaced `node` itself.
- wrangler loads `.env` and `.env.local` from its working directory into its own
  environment (variables the process already has win). A caller's `.env` can
  therefore set `CLOUDFLARE_API_BASE_URL` or a proxy. Pass `--env-file` with an
  empty file, or set those variables explicitly, when the token is in scope.

There is deliberately no Dependabot npm entry for this directory
(`.github/dependabot.yml` is generated and covers GitHub Actions only). A
wrangler bump is two reviewed PRs: regenerate the lockfile and constants here,
then move the caller's SHA pin to that commit.

## Emit exact cache evidence

Use `emit-cache-observation` after resolving the numeric job context. It accepts
only a content-addressed SHA-256 key and measured `warm`, `cold`, or `unknown`
state. Warm implies `hit=true`, cold implies `hit=false`, and unknown remains
null. The action writes a bounded canonical event and performs no network
request; runner hooks forward it through the existing telemetry spool.

## Clean stale Git locks

Persistent self-hosted runners can retain a Git lock after a cancelled or
interrupted checkout. Run this action immediately before `actions/checkout`:

```yaml
- uses: CloudIngenium/ci-actions/clean-stale-git-locks@<full-commit-sha>
- uses: actions/checkout@<full-commit-sha>
```

Only lock files older than five minutes are eligible. A lock reported as open
by `lsof` or Linux `fuser` is preserved. The action does not reset the working
tree, remove untracked files, or touch Git objects.

## Report GitHub App quota

`gh-usage-report` reports the core rate-limit bucket of a GitHub App
installation token to the gh-webhook-listener (`POST /v1/gh-usage`), so a
drained bucket seen from CI shows up beside the stations' readings. It
authenticates with the job's GitHub Actions OIDC token, so no shared secret is
involved. The calling job needs `id-token: write`:

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - id: app-token
    uses: actions/create-github-app-token@<full-commit-sha>
    with:
      app-id: ${{ vars.APP_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
  - uses: CloudIngenium/ci-actions/gh-usage-report@<full-commit-sha>
    with:
      app-token: ${{ steps.app-token.outputs.token }}
      # app: overflow        # bucket label; default primary
      # listener-url: ...    # default https://gh-hooks.cloudingenium.com
```

Both URLs receive a bearer token, so both are pinned before any request.
`listener-url` must be `https://gh-hooks.cloudingenium.com` (a trailing slash
is tolerated); `api-url` must be HTTPS and either `https://api.github.com` or
the runner's own `GITHUB_API_URL` (what the default `${{ github.api_url }}`
expands to). Plain http, another origin or path, credentials, a query or a
fragment end the step with outcome `invalid_input` and a `::warning::` that
names the input, before the App token or the OIDC token is sent anywhere.

What it does, in order:

1. Masks the App token and the OIDC request token. Without
   `ACTIONS_ID_TOKEN_REQUEST_URL`/`_TOKEN` (no `id-token: write`) it warns and
   stops before any API call.
2. **Costs one REST call** on the App's core bucket:
   `GET /installation/repositories?per_page=1`, and reads `X-RateLimit-Remaining`,
   `-Limit`, `-Reset` and `-Resource` from its headers. It never reads the
   `/rate_limit` body, which reported core 15000/15000 for an installation
   token whose bucket was empty (2026-09-24). A 403 that still carries the
   headers is reported as the empty bucket it is.
3. Requests an OIDC token with audience `gh-webhook-listener/gh-usage` (free).
4. Posts one v1 push: `host` = `ci:<repository>/<workflow file>` lowercased,
   from the top-level `workflow_ref` (the listener derives the same host from
   the token and refuses any other with 403), `rows: []`, and one `buckets[]`
   sample `{app, core_remaining, core_limit, core_reset,
   graphql_remaining: null, observed_at}`. It sends no attributed rows and no
   `quota_403`: the listener refuses both from an OIDC sender.

The listener accepts OIDC only while its Worker variable `GH_USAGE_CI_OIDC` is
`"true"`; it is off by default. Until it is turned on, the post answers 401 and
the step ends with a `::notice::` saying the reading was not stored.

The step never fails the job. Every outcome ends with exit code 0 and one
`::notice::` (reported, or switch off) or `::warning::` (any failure) that names
the HTTP status. Each request has a 10-second timeout and is never retried.
Outputs: `outcome`, `http-status`, `core-remaining`, `core-limit`,
`core-reset`; none carries a secret.

## Reusable Socket security workflow

Repositories of any visibility can call the public reusable workflow while
keeping their Socket token in the caller:

```yaml
jobs:
  socket:
    uses: CloudIngenium/ci-actions/.github/workflows/socket-security.yml@<full-commit-sha>
    with:
      blocking: true
    secrets: inherit
```

The default runner is the short administration lane and Node 24 is configured
before the CLI runs. The Socket CLI version is an exact stable release, mutable
npm cache state is isolated below `RUNNER_TEMP`, and callers may override the
runner or version only with explicit inputs. Keep the workflow pinned to a full
commit SHA; use the organization security gate to promote a newer CLI version.

## Reusable Dependabot auto-merge workflow

Repositories of any visibility can call the public reusable workflow from a
minimal `pull_request_target` caller:

```yaml
name: Dependabot Auto-Merge
on:
  pull_request_target:
permissions:
  contents: write
  pull-requests: write
jobs:
  dependabot-auto-merge:
    uses: CloudIngenium/ci-actions/.github/workflows/dependabot-auto-merge.yml@<full-commit-sha>
```

The reusable job runs only for `dependabot[bot]` pull requests. It reads
Dependabot's SHA-pinned metadata action, optionally approves the PR when the
caller permits workflow approvals, and arms patch/minor updates for squash
auto-merge. Major updates remain unapproved and unarmed. The default
`Admin-Batch` lane keeps this metadata-only operation out of the build pool;
callers may supply an explicit runner-label JSON array when necessary.

## Security and compatibility

- The repository contains no credentials or organization-private configuration.
- Upstream actions are pinned to full commit SHAs.
- Reusable workflows receive credentials only from the caller.
- User-provided paths are rooted and traversal-checked before access.
- JSON contracts are bounded and reject unsupported fields or types.
- Generated files use deterministic ordering and SHA-256 attestations.
- Consumers provide package credentials through their own job-scoped secrets.
- Actions do not alter labels, runner services, live deployments, or caller files.
