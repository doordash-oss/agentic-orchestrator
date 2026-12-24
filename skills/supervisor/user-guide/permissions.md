# Permissions

Agentic Orchestrator mediates provider tool use through session handlers and cached permission rules.

## Answering a Request

A permission request appears in the **Attention inbox** (the bell in the toolbar) and on the feature's page. Choose **Allow once** or **Deny**. **Allow and remember**, under **More options**, also saves a rule for similar commands.

If **Auto mode** is off and would have handled the pending Bash command, **More options** also shows **Also turn on auto mode**. It says whether the command would have run on its own or gone to the reviewer model. Choose **This feature only** or **All features**, then select **Allow and turn on auto mode**. This allows the pending command once and turns automatic review on for that scope. Running sessions apply the change from their next Bash request.

## Auto mode settings

In **Settings → Workspace defaults → Behavior → Auto mode**, choose **Disabled**,
**Enabled** (permission reviewer), or the red **Dangerously Skip Permissions** option.
The same choices are available in a feature's **More actions → Edit configuration**;
**Workspace default** inherits the workspace setting.

Selecting **Dangerously Skip Permissions** opens a confirmation explaining the scope
and risks. Choose **Confirm skip permissions**, then **Save changes**. Cancel or Escape
leaves the previous setting unchanged. The harness approves subsequent permission
requests directly, including non-shell tools, without consulting permission reviewers
or cached rules. Changes apply to running sessions' next requests; already pending
requests still need an answer. Questions and structural session guards remain active.
Explicit feature choices override the workspace default.

## Runtime Permission Types

### Automatically handled

Session policy can approve categories such as:

- read-only tools, including Read, Glob, Grep, WebSearch, WebFetch, and LSP;
- file edits during implementation phases;
- delegated agent work; and
- read-only git commands such as `git status`, `git diff`, `git log`, and `git show`.

When the optional Automatic Bash review feature (**Auto mode** in the app) is enabled, an unresolved canonical Bash request first checks a
deterministic fast path. Curated
build/test commands auto-approve without a model. Every other reviewable
command reaches one model review—including dangerous commands such as
`rm -rf`, `sudo`, and `curl | sh`—and an exact `ALLOW` continues
automatically. `DEFER` or any failure requires a compatible permission client.
Automatic review creates no durable permission rule.

### Approval required

A shell command not covered by session policy or a cached rule requires an answer. Common examples include:

- builds (`go build`, `npm run build`, `make`);
- tests (`go test`, `npm test`, `pytest`);
- git writes (`git push`, `git commit`, `git checkout`); and
- package management (`npm install`, `go mod tidy`).

Whether a particular request pauses depends on the provider adapter, active phase policy, and matching cached rules.

## Default Cached Rules

Agentic Orchestrator bootstraps global allow rules for common read-only shell commands:

| Category | Commands |
|----------|----------|
| File inspection | `ls`, `pwd`, `cat`, `head`, `tail`, `wc` |
| Search | `grep`, `rg` |
| File metadata | `stat`, `file`, `find`, `du` |
| Git read-only | `git status`, `git diff`, `git log`, `git show` |

Each default is a wildcard pattern such as `Bash(ls *)`. On launch, missing defaults are appended and existing user rules are preserved. Identical `tool_pattern` and `effect` pairs are deduplicated.

## Pattern Inference

When an **Allow and remember** decision is available, the runtime infers a bounded wildcard pattern from the command. It unwraps the shell input, uses the last command in a chain, removes piped suffixes, tokenizes the command, and retains a recognized subcommand when useful.

| Command | Inferred pattern |
|---------|------------------|
| `npm test --coverage` | `Bash(npm test *)` |
| `go build ./...` | `Bash(go build *)` |
| `ls -la /tmp` | `Bash(ls *)` |
| `touch /tmp/build-note.txt` | `Bash(touch *)` |
| `cd /path && make build` | `Bash(make build *)` |
| `git push origin main` | `Bash(git push *)` |

## Permission Cache

Rules are stored as JSON with deny-wins precedence:

| Scope | File | Applies to |
|-------|------|------------|
| Global | `~/.agentic-orchestrator/permissions/global.json` | All repositories |
| Per-repo | `~/.agentic-orchestrator/permissions/<repoName>.json` | One repository |

```json
{
  "rules": [
    {"tool_pattern": "Bash(npm test *)", "effect": "allow"},
    {"tool_pattern": "Bash(rm *)", "effect": "deny"}
  ]
}
```

Deny rules are checked first, so a matching deny is not overridden by a broader allow. Cache updates use atomic temporary-file replacement.

## Repository Settings Import

When a feature is created, Agentic Orchestrator imports permission patterns from `.claude/settings.json` and `.claude/settings.local.json` in its repositories:

- `allow` patterns become repository-scoped allow rules;
- `deny` patterns become repository-scoped deny rules; and
- Claude CLI colon wildcards such as `Bash(go:*)` are normalized to `Bash(go *)`.

Imported rules are deduplicated against the existing cache.

## OpenCode tool mediation

OpenCode tool requests use the same Agentico permission layer as Claude and Codex. An ACP `session/request_permission` request is classified by tool kind and mapped to surfaces such as `Bash`, `Write`, `WebFetch`, `WebSearch`, or `AskUserQuestion`. Unknown permission kinds are not silently allowed.

Agentico supplies OpenCode with a managed per-session config under the state directory through `OPENCODE_CONFIG` and `OPENCODE_CONFIG_CONTENT`. It never edits the global OpenCode configuration. The managed config bounds execute, edit, write, fetch, search, task, question, and read access to the session’s mounted roots.

The Supervisor conversation on OpenCode keeps your own OpenCode configuration and adds only a minimal permission overlay (see [Supervisor conversation on OpenCode](configuration.md#opencode)). Requests from the primary session arrive as `session/request_permission`. Requests and questions raised by OpenCode sub-agents arrive through the sub-agent permission bridge and are tagged “Sub-agent” on the inline card and in the inbox. You answer both the same way.

## `--dangerously-skip-permissions`

Starting a foreground server with `--dangerously-skip-permissions` auto-approves gated tool surfaces:

```bash
agentico server --dangerously-skip-permissions
```

OpenCode’s question surface still pauses for you so `AskUserQuestion` retains the same semantics as Claude and Codex. Read-only mounts remain non-writable.

This flag removes a significant safety boundary. Use it only for trusted repositories, prompts, dependencies, and provider sessions.

## Evaluation Order

For each tool request, the runtime evaluates:

1. the session handler’s phase-specific policy;
2. global and per-repository cached rules, with deny winning; and
3. the deterministic Bash fast path, when automatic review is enabled;
4. one bounded automatic model review for other valid commands; and
5. a user decision through a compatible permission client if no earlier step allows the request.

Automatic review never overrides earlier decisions, stores no durable
permission rule, and is not command sandboxing. Its enabled state is resolved
live from the feature override and the workspace default on every deferred
Bash request. Valid commands receive up to
two model attempts sharing one overall one-minute timeout. Only transient
launch, handshake, transport, rate-limit, and server failures receive the
single retry. Two consecutive timeouts start a 30-second cooldown with a
half-open retry; two consecutive provider or protocol failures disable the
model path for the session. If no reviewer is available, deterministic
approvals still fast-path while other requests proceed to the compatible
permission client. You answer step 5 in the attention inbox or on the feature's
page.

See
[Configuration — Automatic Bash Review](configuration.md#automatic-bash-review)
for the guardrail, reviewer, lifecycle, and evidence contract.
