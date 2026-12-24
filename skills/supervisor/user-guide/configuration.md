# Configuration

Agentic Orchestrator is configured via a YAML file that controls model selection, pipeline behavior, review gates, and more. This guide covers every configuration option.

## Config File Location

- **Config file**: `~/.agentic-orchestrator/config.yaml` (override: `--config <path>`)
- **State directory**: `~/.agentic-orchestrator/features/` (override: `--state-dir <path>`)
- **Worktrees**: `~/.agentic-orchestrator/worktrees/`

The config file is auto-created on first launch with sensible defaults.

## Model Configuration

The `defaults.models` section assigns a model to each phase role:

```yaml
defaults:
  models:
    inquiry: "sonnet[200K]"
    research: "sonnet[200K]"
    planning: "sonnet[200K]"
    implementation: "sonnet[200K]"
    review: "gpt-5.4[272K]"
    utilities: "sonnet[200K]"
```

| Role             | Built-in default | Used For                                                             |
| ---------------- | ---------------- | -------------------------------------------------------------------- |
| `inquiry`        | `sonnet[200K]`   | Inquire phase                                                        |
| `research`       | `sonnet[200K]`   | Research phase                                                       |
| `planning`       | `sonnet[200K]`   | Pick a look, design, roadmap, and phase plans                        |
| `implementation` | `sonnet[200K]`   | Code implementation and Final Review fixes                           |
| `review`         | `gpt-5.4[272K]`  | Plan review, implementation review, and Final Review                 |
| `utilities`      | `sonnet[200K]`   | No phase today; the Supervisor conversation has its own model picker |

On first launch, Agentico replaces the built-in defaults with a model from the providers that are ready. Every role gets the provider's recommended model: `sonnet[200K]` when only Claude is ready, `gpt-5.4[272K]` when only Codex is, and `codex:gpt-5.4[272K]` when both are. OpenCode recommends no model, so with only OpenCode ready the choice follows advertised price and context size. After first launch, the built-in default applies only to a role missing from the config; a missing `inquiry` uses the `research` model.

To prefer other models, list them in order per role under the top-level `model_recommendations` key (see `docs/model-selection.md`). Models set in `defaults.models` take precedence.

`defaults.effort` sets reasoning effort for the same roles: `auto`, `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`. The default, `auto`, follows the pipeline profile.

## Automatic Bash Review

The desktop app labels this feature **Auto mode**; the reviewer model row is
**Auto mode reviewer**. It uses two workspace keys:

```yaml
defaults:
  automatic_review_enabled: false
  models:
    automatic_review: ""
```

The full names are `defaults.automatic_review_enabled` and
`defaults.models.automatic_review`. The feature is disabled by default. When
the enabled key is absent, as in a legacy config, it remains disabled; a
missing reviewer-model key has the same empty **Automatic** value as a fresh
config. The workspace Models row remains editable while automatic review is
disabled. The enabled flag is read live: turning it on or off applies to
running sessions from their next Bash request. Each session snapshots its
resolved reviewer, so reviewer-model changes apply only to new sessions.

Each feature can override the workspace setting with **Auto mode** in its
configuration (`automatic_review_mode`: `default`, `enabled`, `disabled`, or
`dangerously_skip_permissions`).
A Bash permission prompt that automatic review would have handled also offers
to turn it on; see [Answering a Request](permissions.md#answering-a-request).

Automatic selection uses the fixed provider order Claude → OpenCode → Codex
and chooses the first eligible provider's preferred cheap model. A
provider-qualified explicit selection uses only the named provider and
canonical model; a bare selection must resolve uniquely. Neither form
substitutes another model or cascades to another provider. If the selection is
unavailable, deterministic fast-path commands can still run automatically
while all other commands use the normal human permission flow.

### Policy and guardrail boundary

Automatic review runs only for an unresolved canonical Bash request after the
existing permission policy genuinely defers. It never overrides an existing
allow, deny, or error, a remembered permission rule, skip-permissions
behavior, a safe-create decision, or a specialized restricted policy.

The deterministic guardrail is a fast path, not reviewer eligibility
filtering. It parses every visible chain and pipeline segment and approves the
command immediately only when every segment matches the curated policy.
Curated direct development families include test, lint/check, build/compile,
format, generation, documentation, benchmark, and static-analysis commands,
with command-specific flag and path rules. Project runners such as Make, Just,
Task, Bazel, Gradle, Maven, and package scripts require an explicit
conventional development target. Target names are split on `-`, `_`, and `:`;
a prohibited target component such as `install`, `deploy`, `clean`, `watch`,
`run`, or `push` prevents deterministic approval.

Strictly read-only source-control commands may fast-path. Descriptor-only
routing such as `2>&1` or `1>&2`, and stdout/stderr redirection to `/dev/null`,
are recognized. Ambiguous shell syntax, nested execution or substitution,
sensitive paths, direct networking, package mutation, non-read-only source
control, direct scripts or interpreters, unrecognized writes, prohibited task
targets, and other guardrail misses are not hard-denied: when reviewable, they
reach the model. This explicitly includes dangerous commands such as `rm -rf`,
`sudo`, and `curl | sh`; an exact model `ALLOW` auto-approves execution.

Automatic review does not sandbox commands and does not guarantee command
safety. The deterministic layer is only a velocity optimization. For
everything else, the reviewer model's judgment is the boundary before the
human, and that reviewer is a fallible, promptable component. Repo-controlled
build and test code is trusted-by-design: a fast-pathed command such as
`make test` or `go generate` may execute Makefiles, `package.json` scripts,
`//go:generate` directives, or `conftest.py`. Enable automatic review only
when that tradeoff is acceptable.

### Reviewer and lifecycle contract

The reviewer receives only the canonical tool name, command, working
directory, and declared writable roots. Interpolated prompt fields are
control-sanitized and enclosed as nonce-delimited untrusted data; the original
byte-exact command remains unchanged for caching and execution. The reviewer
runs through the selected provider's native zero-tool mode, with no session
persistence or user/project customization, at low effort, within a one-minute
deadline. The response must be the exact case-sensitive `ALLOW` or `DEFER`
token. A transient provider failure or a successful response with an invalid
decision token gets one fresh attempt with the same provider and model, sharing
the original deadline. Invalid decision text adds an explicit format reminder;
the raw response is discarded. There are at most two attempts total, with no
provider cascade. Protocol/stream parsing failures, refusals, and unexpected
interactions are not retried. `DEFER`, timeout, exhausted retries, terminal
provider failures, and cancellation return to the ordinary human prompt.

Exact `ALLOW` and `DEFER` decisions use a byte-exact session-only cache.
Long-tail requests are serialized within the session, and a model cache hit
launches no new reviewer process or side effect. Deterministic fast paths skip
this mutex and cache entirely. Two consecutive timeouts start a 30-second
cooldown; after it expires, one half-open attempt either restores review or
starts another cooldown. Cancellation does not count against reviewer health.
Two consecutive provider, protocol, malformed-response, or
unexpected-interaction failures mark only the reviewer unavailable for the
rest of that session. During either breaker state, long-tail requests return
immediately to the human prompt while build/test fast paths remain available.
Nothing is reused across sessions, and automatic approval creates no durable
permission rule, remembered cache entry, or permission audit record.

### Transparency and operational evidence

Every deterministic approval appends
`Auto-approved Bash (fast path): <summary>`. Only a fresh leading model
`ALLOW` appends `Auto-approved Bash: <summary>`. Both summaries collapse
whitespace, strip unsafe controls, apply the permission-audit secret redaction
vocabulary, stay valid UTF-8, and keep the complete line at most 200 bytes
including `...` when truncated. Live preview, active attach, completed-session
attach history, transcript reads, and session-output streaming preserve the
same text and message-log position.

Every deterministic approval emits one bounded operator event with outcome
`fast_path`, zero duration, and empty provider/model fields. Every actual model
attempt emits one bounded operator event with original feature/session
context, reviewer identity, total duration, cumulative process-launch,
first-output, and review-completion timings, redacted command summary, and an
outcome of `allow`, `defer`, `timeout`, `malformed_response`, `provider_error`,
`unexpected_interaction`, or `canceled`. Approval events also record whether
status persistence succeeded. Unreviewable commands, non-Bash requests,
existing decisions, disabled paths, and model session-cache hits emit neither
per-request status nor an automatic-review event. If automatic review is
enabled but no reviewer is available, Agentico emits one session-build status
and one `automatic_review.unavailable` operator event with the reason;
fast-path approvals continue. A timeout cooldown emits an
`automatic_review.unavailable` event each time it begins; a permanent
session-level breaker emits one final event and then stays silent for later
model requests. Status-delivery and observer failures are best-effort
side-effect failures: they never change the permission decision or cause a
retry.

Model names can use canonical context-window IDs (e.g., `opus[1M]`) or provider prefixes (e.g., `claude:opus[1M]`, `codex:gpt-5.4[272K]`, `opencode:anthropic/claude-sonnet-4-5`). Bare aliases such as `opus` are still accepted and resolved against the registry, which merges each provider's hardcoded catalog (see `internal/llm/claude`, `internal/llm/codex`, and `internal/llm/opencode`). Configured model names are canonicalized at startup so the on-disk config reflects the registry's canonical spelling.

### OpenCode model IDs

An OpenCode selection can take three forms, and they resolve differently:

- **`opencode:<provider>/<model>` prefix** — always routes to OpenCode. The value after the prefix is OpenCode's own backend id in `<provider>/<model>` form, for example `opencode:anthropic/claude-sonnet-4-5`, `opencode:openai/gpt-5`, or `opencode:ollama/llama3.1` for a local model. The prefix works even for a backend id Agentico does not pre-list, passing it straight through to OpenCode.
- **bare slash-form backend id** — a value such as `anthropic/claude-sonnet-4-5` with no `opencode:` prefix resolves to OpenCode when it matches OpenCode's catalog, because OpenCode's ids are the only slash-form ids in the registry. This is the form Agentico persists for the provider-neutral per-phase defaults when OpenCode is the only ready provider, so an OpenCode model **can** become a default without an explicit prefix.
- **plain alias** — a bare alias such as `opus`, `sonnet`, or `gpt-5.4` (no slash) resolves to its owning native provider (Claude or Codex) and never to OpenCode; OpenCode contributes only slash-form ids to the registry.

When a ready OpenCode CLI is detected, Agentico discovers its live model catalog with `opencode models --verbose` and contributes those entries to the runtime model catalogue; if discovery fails it falls back to a small built-in OpenCode catalog. Context-window suffixes such as `[200K]` are Agentico selection metadata and are stripped before the native backend id is handed to OpenCode. When OpenCode does not report pricing for a model (for example a local Ollama model), Agentico records that session at zero cost rather than guessing — the run still completes; only the cost roll-up shows `$0.00`.

Use `agentico server --refresh-models` when a provider CLI shows new models but Agentico still shows an older catalog. Refresh runs live discovery for all ready providers, updates the version-keyed cache on success, and falls back to the previous cache with a warning if discovery fails.

See [Provider Selection](#provider-selection) for installing, authenticating, and troubleshooting OpenCode.

## Provider Selection

Agentic Orchestrator needs at least one authenticated provider CLI. Claude, Codex, and OpenCode are co-equal: each phase's default is the best available model for that role across every detected provider, and you can override any phase per the table above.

| Provider | CLI        | Minimum version | Authenticate                               | Readiness check      |
| -------- | ---------- | --------------- | ------------------------------------------ | -------------------- |
| Claude   | `claude`   | 2.1.81          | `claude auth login` or `ANTHROPIC_API_KEY` | `claude auth status` |
| Codex    | `codex`    | 0.153.2         | `codex login`                              | `codex login status` |
| OpenCode | `opencode` | 1.17.9          | `opencode auth login`                      | `opencode models`    |

Restrict the orchestrator to the CLIs you actually have with `--providers <list>` (e.g. `--providers claude,codex,opencode` or `--providers opencode`). With no flag, every installed and ready provider is registered.

### Custom CLI binary

Each provider invokes a default executable name (`claude`, `codex`, `opencode`). Override the binary Agentico launches with the `providers.<name>.cli` setting — useful when the CLI is installed under a different name or wrapped by a launcher script:

```yaml
providers:
  claude:
    cli: fcc-claude
  codex:
    cli: /opt/tools/bin/codex
```

The value can be a bare name resolved on `PATH` or an absolute path. It applies everywhere Agentico shells out to that provider — CLI detection, authentication/readiness checks, version checks, model discovery, and session launch — so the custom binary must be on `PATH` (or given as an absolute path) and behave like the provider CLI it replaces. When unset, the built-in default name is used, so existing configs are unaffected.

### OpenCode

Install OpenCode from [opencode.ai](https://opencode.ai) (`curl -fsSL https://opencode.ai/install | bash`) and authenticate a backend provider with `opencode auth login`. OpenCode is a router in front of a backend model (Anthropic, OpenAI, Google, a local Ollama model, and so on); Agentico selects it with the explicit `opencode:<backend/model>` prefix or a bare slash-form backend id, as documented under [Model Configuration](#opencode-model-ids).

Startup gates OpenCode on three checks before it can route a session: the `opencode` CLI is on `PATH`, its version is at least `1.17.9` (the minimum Agentico enforces for the ACP surface it uses), and `opencode models` reports at least one model (which only happens once a backend provider is authenticated). A provider that fails any check is filtered out with a one-line startup notice and the run continues on whatever else is ready; if OpenCode is the only selected provider and it fails, startup stops with that provider-specific remedy.

**Managed-session isolation.** Every OpenCode session runs against an Agentico-owned config generated under the state directory, passed via `OPENCODE_CONFIG`/`OPENCODE_CONFIG_CONTENT`. Agentico never writes into your global OpenCode configuration: the managed config pins the backend model, the role instructions, the permission map, and noninteractive runtime settings (no transcript sharing, no auto-update), while still merging your global provider credentials so authentication keeps working.

**Supervisor conversation on OpenCode.** The Supervisor conversation does not use managed-session isolation. When you pick an OpenCode model in the Supervisor chip, Agentico starts one `opencode acp` process that keeps your own OpenCode environment, including your plugins, skills, project config and MCP servers. Agentico layers a minimal overlay on top through `OPENCODE_CONFIG_CONTENT` alone. The overlay sets the model, the supervisor instructions file and `autoupdate: false`. It sets `bash`, `edit`, `external_directory`, `task`, `skill` and `question` to ask and `read`, `webfetch` and `websearch` to allow, overriding your values for exactly those keys. It also gives the built-in `general` and `explore` sub-agents `task: deny`, so delegation stays one level deep. No `OPENCODE_CONFIG` file, pure flag or isolation variable is set, and `share` is left to you. Organization-managed OpenCode policy still applies: managed deny rules keep precedence over the overlay. Feature-phase sessions keep the isolated managed config described above.

**Sub-agent permission bridge.** OpenCode's ACP surface does not forward permission requests raised inside sub-agent (child) sessions. For the Supervisor only, Agentico therefore starts OpenCode's embedded HTTP server on a private loopback port, protected by a random per-launch password. The adapter follows that server's event stream. A sub-agent's shell, skill or external-directory request, and every question from the primary session or a sub-agent, reaches the Supervisor transcript and the attention inbox like any other request, tagged "Sub-agent" when a sub-agent raised it. Your answer is posted back over HTTP, and an answer given elsewhere (for example in another OpenCode client) resolves the request. If that server cannot be reached with its credentials when the process starts, the launch fails with Retry. The question tool is enabled with `OPENCODE_ENABLE_QUESTION_TOOL`, so OpenCode can ask you questions just as Claude and Codex do. The model can change between messages without a relaunch.

**History after a restart.** OpenCode does not resume a native session. When the Supervisor relaunches with history, the status line reads "Rebuilding history for OpenCode…". Agentico then delivers the earlier conversation to the new session as one `noReply` context message before your next message, so no model reply is produced for it. The seed is capped at half the model's context window, and the oldest whole turns are dropped first with a note saying how many were omitted.

### Troubleshooting providers

| Symptom                                          | Cause                                                            | Fix                                                                                                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Provider opencode CLI was not found`            | OpenCode is not installed                                        | `curl -fsSL https://opencode.ai/install \| bash`, then relaunch                                                                                                 |
| `opencode … below the minimum supported version` | Installed OpenCode is older than `1.17.9`                        | Upgrade OpenCode, then relaunch                                                                                                                                 |
| `Provider opencode is not configured`            | No backend provider authenticated                                | `opencode auth login`, confirm with `opencode models`                                                                                                           |
| OpenCode models missing from runtime defaults    | Live catalog discovery failed                                    | Agentico falls back to a small built-in OpenCode catalog; rerun `opencode models --verbose` to debug, or configure the explicit `opencode:<backend/model>` form |
| OpenCode session cost shows `$0.00`              | OpenCode reported no pricing for that model (e.g. a local model) | Expected — the run still completes; only the cost roll-up is zero                                                                                               |

## Pipeline Configuration

`defaults.pipeline` sets the default pipeline profile for new features. Valid values: `medium`, `large`, `moonshot`. Default: `large`. See [Feature Lifecycle](feature-lifecycle.md) for details on what each profile includes.

## Checkpoint Configuration

Checkpoints are review gates that pause the pipeline between phases for human review:

```yaml
defaults:
  checkpoints:
    inquiry_review: true
    research_review: true
    pick_look: true
    design_review: true
    roadmap_review: true
    phase_plan_review: true
    manual_publish: true
```

| Checkpoint          | Gates Before         | Default |
| ------------------- | -------------------- | ------- |
| `inquiry_review`    | Research phase       | `true`  |
| `research_review`   | Design phase         | `true`  |
| `pick_look`         | Design phase         | `true`  |
| `design_review`     | Plan phase           | `true`  |
| `roadmap_review`    | Phase planning       | `true`  |
| `phase_plan_review` | Implementation phase | `true`  |
| `manual_publish`    | Publish step         | `true`  |

When a feature is created, these defaults are projected through the selected pipeline profile (see [Feature Lifecycle — Checkpoints](feature-lifecycle.md#checkpoints)). The creation wizard's **Contract** step changes them for one feature. To change the defaults, use **Settings → Workspace defaults** or edit `config.yaml`.

Omitted checkpoint fields in `defaults.checkpoints` or repo `pipeline_gates` default to `true` when the checkpoint is compatible with the selected pipeline. Config saves write all checkpoint fields explicitly. The same map accepts `draft_publish` (default `false`), which opens pull requests as drafts.

`pick_look` turns on the Pick a look step for Large and Moonshot features. It runs only when Inquire finds that the work is a new app, new main screens or a redesign: three mockups of the main screens are made before Design, and the feature waits until you pick one, ask for another round or continue without a look. Set it to `false` to always go straight to Design. It is never used on Medium or on refactor, rebase and review-feedback children. Features created by older versions keep running without it.

The runtime honors `phase_plan_review: true` with `roadmap_review: false`, although the usual configuration keeps Phase Plan Review subordinate to Roadmap Review.

## Iteration Limits

| Field                         | Default | Description                                     |
| ----------------------------- | ------- | ----------------------------------------------- |
| `max_iterations`              | `10`    | Maximum iterations per phase before failing     |
| `max_consecutive_failures`    | `3`     | Consecutive failures before aborting a phase    |
| `max_consecutive_no_progress` | `3`     | Consecutive no-progress signals before aborting |
| `max_phase_plan_iterations`   | `10`    | Maximum iterations for plan creation/validation |

## Inquireness

`defaults.inquireness` controls how often the harness surfaces planning questions to you. Valid values: `none` (hide eligible confidence-qualified answers unless manual input is required), `medium` (surface key planning questions), `high` (surface more planning questions). Default: `high`. The creation wizard calls this setting **Planning questions**.

Supported [grill-me] planning phases may include multiple-choice answers with confidence scores. When an answer meets the current inquireness threshold, the harness accepts it for the session and records it in `qa-answers.md` with an auto-picked confidence annotation.

## Exit Criteria

```yaml
defaults:
  exit_criteria: |
    - Feature fully implemented per plan
    - Unit tests added/updated as needed
    - Integration tests added/updated as needed
    - Code formatted per project standards
    - Relevant tests pass
    - No linting errors
```

A markdown checklist seeding the intent-shaping stages: Inquire probes it, and the design distills it into its `## Acceptance Criteria` section (on the Medium pipeline, the roadmap distills it into `## Overall Exit Criteria`). Downstream implementers, validators, and reviewers judge against the distilled section — raw exit criteria are inlined in implementation prompts only while no distilled artifact exists. Customize this to match your project's quality standards.

## Workspace Roots

```yaml
workspace_roots:
  - /Users/you/Projects
  - /Users/you/Work
```

Directories scanned for git repositories at startup. Discovered repositories appear on the **Repositories** step of the **New feature** wizard, where **Browse for folder** can also add a root. You can add and remove roots in **Settings → Workspace roots**, which refreshes discovery immediately. On a remote server, its administrator manages the roots.

## Repository Configuration

```yaml
repos:
  my-project:
    path: /Users/you/Projects/my-project
    pipeline_gates:
      moonshot:
        inquiry_review: true
        research_review: true
        pick_look: true
        design_review: true
        roadmap_review: true
        phase_plan_review: true
        manual_publish: true
```

Named repositories with optional per-pipeline checkpoint overrides. Repositories are registered when selected during feature creation.

The `pipeline_gates` map is keyed by pipeline profile name and overrides the default checkpoints for that profile when creating features in this repo.

## Pipeline Preferences

`defaults.pipeline_preferences` stores model, effort, and inquireness preferences by pipeline profile. The creation wizard's **Contract** step overrides them for one feature.

## Notifications

The runtime configuration retains one notification preference:

| Field                              | Description                                                        |
| ---------------------------------- | ------------------------------------------------------------------ |
| `notifications.mute_feature_input` | Suppresses notifications when an agent is waiting for manual input |

In the app, this is **Input alerts** in **Settings → Workspace defaults**, and each feature can override it. **Settings → Notifications → Show details in notifications** adds the request type, feature name, and detail to system notifications.

## Observability

```yaml
observability:
  events: true
  otel_enabled: false
  otel_endpoint: ""
  otel_insecure: false
  otel_service_name: agentico
  otel_metrics_disabled: false
  otel_metrics_endpoint: ""
  otel_metrics_temporality: cumulative
```

| Field                      | Default        | Description                                                     |
| -------------------------- | -------------- | --------------------------------------------------------------- |
| `events`                   | `true`         | Enable JSONL event recording per feature                        |
| `otel_enabled`             | `false`        | Enable OTel traces, durable wide events, and fleet metrics      |
| `otel_endpoint`            | `""`           | OTLP endpoint for traces and metrics; does not enable telemetry |
| `otel_insecure`            | `false`        | Allow insecure OTLP connections                                 |
| `otel_service_name`        | `"agentico"`   | Service name for every OTel signal                              |
| `otel_metrics_disabled`    | `false`        | Export traces and wide events only, no metrics                  |
| `otel_metrics_endpoint`    | `""`           | OTLP endpoint for metrics; empty uses `otel_endpoint`           |
| `otel_metrics_temporality` | `"cumulative"` | `cumulative` or `delta`; delta-only gateways need `delta`       |

When `otel_endpoint` is empty, standard common and per-signal OTel environment
settings are honored. `OTEL_METRIC_EXPORT_INTERVAL` controls the metric export
interval in milliseconds. If the metrics collector answers that it does not
implement OTLP metrics, as trace-only gateways do, Agentico logs one line and
stops exporting metrics until restart. Local JSONL and OTel may be enabled
independently.
See `docs/observability.md` for metric schemas, privacy constraints, and the
durable outbox contract.

## Server (`server`)

Startup-only settings for the headless server. They are read once at launch
and are not part of the runtime-config REST surface.

```yaml
server:
  name: build-box
  updates:
    policy: auto
    window: "02:00-05:00"
```

| Field                    | Default     | Description                                                                                                                        |
| ------------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `name`                   | `""`        | Server display name. Precedence: `--name` flag > `server.name` > generated name persisted in the runtime directory (max 64 chars). |
| `updates.policy`         | `notify`    | `off`, `notify`, or `auto`. Precedence: `--updates` flag > `AGENTICO_UPDATES` > `server.updates.policy`.                           |
| `updates.check_interval` | `6h`        | Time between release checks, as a Go duration such as `30m`.                                                                       |
| `updates.window`         | `""`        | Local time range, `HH:MM-HH:MM`, in which an automatic install may start. It can cross midnight. Empty means any time.             |
| `updates.channel`        | `stable`    | Release channel. Only `stable` is supported.                                                                                       |
| `updates.strategy`       | `quiesce`   | `idle` or `quiesce`. Both wait until the server is idle in this release.                                                           |

`off` disables release checks and installs. `notify` checks for releases but installs one only when asked. `auto` also installs each newer release once the server is idle, and never stops work to do it. An invalid value stops the server from starting.

## Launch Flags

Plain `agentico` starts or focuses the installed Electron desktop app. Launch flags configure the explicit `agentico server [flags]` foreground REST runtime for headless automation. The packaged desktop app launches and supervises its matched bundled runtime automatically.

By default the server is reachable only from its own machine. A `--listen` host other than `127.0.0.1`, `localhost`, or `[::1]`, including the wildcards `0.0.0.0` and `[::]`, exposes it on the network over plain HTTP. Startup then prints a security notice and a connection string containing the bearer token; anyone who has that string has full access. Use one only on a trusted network or VPN, and an SSH tunnel anywhere else. A port alone, such as `8080` or `:8080`, stays on `127.0.0.1`.

| Flag                             | Description                                                                                         | Default                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `--config <path>`                | Config file path                                                                                    | `~/.agentic-orchestrator/config.yaml` |
| `--state-dir <path>`             | State directory path                                                                                | `~/.agentic-orchestrator/features`    |
| `--providers <list>`             | Comma-separated provider list (e.g., `claude,codex,opencode`)                                       | all detected                          |
| `--refresh-models`               | Refresh provider model catalogs before the server becomes ready                                     | `false`                               |
| `--listen [host:]port`           | Bind address. Any host other than loopback exposes the server on the network, as described above    | ephemeral `127.0.0.1` port            |
| `--name <name>`                  | Server display name (max 64 chars; overrides `server.name` config and the persisted generated name) | generated, persisted per runtime dir  |
| `--updates <policy>`             | Release update policy: `off`, `notify`, or `auto` (see [Server](#server-server))                    | `notify`                              |
| `--dangerously-skip-permissions` | Skip all permission prompts                                                                         | `false`                               |
| `--help`, `-h`                   | Print usage                                                                                         | -                                     |
| `--version`, `-v`                | Print version                                                                                       | -                                     |

## State Directory Layout

```
~/.agentic-orchestrator/
  config.yaml              # Main configuration
  features/<id>/           # Per-feature state (feature.yaml, phase output dirs)
  worktrees/<slug>/        # Isolated git worktrees per feature
  skills/                  # Reconciled skill definitions
  guidelines/              # Reconciled guideline definitions
  permissions/             # Permission cache (global.json, per-repo JSON)
  agentico.log             # Runtime log output
```

`knowledge-base/`, `overlays/`, and `child-kb/` directories that older versions created in `~/.agentic-orchestrator/` are not used or cleaned up by Agentico; you can delete them by hand.

## Allow remote verification

Use this feature setting when the approved plan requires CI on a different
platform. The default is off. Enabling it pins the GitHub.com owner and
repository of each configured origin, with no remote operation. Enable it
only on trusted repositories. GitHub runs workflows present in the snapshot,
so review push triggers, permissions, available secrets, visibility and
runner budgets first. Workflows must avoid deployment and release actions.

1. Confirm each local clone has one GitHub.com origin for fetch and push.
   The server needs Git and an authenticated GitHub CLI with permission to
   push the workflow and source. Use an explicit workflow trigger such as
   `on: { push: { branches: ['verification/**'] } }`. Use read-only workflow
   permissions where possible and upload redacted test artifacts.
2. In the feature configuration turn on **Allow remote verification**. The
   corresponding API setting is `current.allow_remote_verification`. It
   stays local to the top-level feature and cannot change during paired edits.
   Changes take effect for new sessions. Disabling blocks further requests in
   open sessions. To change the approved origin, first disable and then
   explicitly opt in to the new destination.
3. When the plan calls for it, an implementer, final review fixer or QA
   session runs `"$AGENTICO_BIN" verify-remote <repo>`, using the local
   repository name. The session asks the orchestrator to push an isolated
   snapshot to `verification/<feature-id>`. This command is unavailable
   outside an authorized live session. Direct remote writes remain prohibited.
4. Use the returned `repository`, `branch`, `sha` and `tree` to identify the
   exact workflow run. Inspect it with `gh run list -R OWNER/REPO --event push
   --branch BRANCH --commit SHA`, `gh run view RUN_ID -R OWNER/REPO` and
   `gh run download RUN_ID -R OWNER/REPO --dir EVIDENCE_DIR`. Review logs
   and artifacts in the permitted evidence directory. Missing runs, failed
   checks and mismatched revisions cannot establish verification.

### Monitor verification in progress

Use `"$AGENTICO_BIN" verification-status <repo> <run-id>` during an enabled
session. The read-only command checks the pinned origin, verification branch
and snapshot identity. Compare its SHA, tree and workflow with the expected
run. It lists active steps, their start times, the first unsuccessful step
per job and available artifact names. If the result is truncated, inspect
the remaining jobs and artifacts with the GitHub CLI. A missing update
alone cannot distinguish slow work from a stalled process.

Give long stages distinct workflow step names. Stream sanitized test
names and durations, track elapsed time since real progress, and enforce
inactivity limits calibrated to each stage. Upload small, uniquely named
checkpoints after each stage, including failures. Count them against the
artifact budget. Investigate failures as they appear while independent jobs
finish. Checkpoints aid diagnosis only. Keep final evidence separate and
require the full suite on the same verified snapshot.

### Superseded verification runs

Use workflow-level concurrency in each verification workflow. The workflow
ref includes the workflow file and the branch. Other features and workflows
remain independent. Keep `strategy.fail-fast: false` on a matrix when you want
diagnostics from every job on the same snapshot.

```yaml
on:
  push:
    branches: ['verification/**']
concurrency:
  group: ${{ github.workflow_ref }}
  cancel-in-progress: true
```

For older runs outside this group, an authorized session can request
`"$AGENTICO_BIN" cancel-verification <repo> <run-id>`. The server checks the
origin, feature branch ancestry, push metadata and a newer run of the same workflow
at the branch tip. Only an active original attempt on an older snapshot is
eligible. Use the numeric run ID, never a job ID. The receipt identifies the
older snapshot and reports the requested run ID in `cancellation_requested`.
Confirm the final state with `gh run view`. There is no force cancellation or
permission to cancel directly. A cancelled run cannot verify the new tree.
Both the CLI and server must support cancellation. The server’s GitHub CLI
needs Actions write access to request cancellation. Workflow tokens can
retain read-only permissions.

Snapshots include current files and non-ignored additions. Inspect the tree
for private data before requesting verification. The helper skips known
credentials, signing keys and local agent files by name, which cannot detect
all sensitive content. Submodules are unsupported. Snapshots have separate
history from the worktree and default branch. Repeating a check creates a
new commit, even when the tree is unchanged. The verification branch remains
on the remote. Normal publishing, merge and release policies are unchanged.
