# Getting Started with Agentic Orchestrator

Agentic Orchestrator is an Electron desktop application for supervising the **Inquire → Research → Design → Plan → Implement → Review → Publish** lifecycle. It runs AI agent sessions in isolated git worktrees so multiple features can progress without sharing branches or state.

The desktop app is the primary interface. `agentico` is the local server and administration CLI; running `agentico` with no subcommand launches or focuses the installed desktop app, which starts and supervises its matched bundled server. Use `agentico server` only for an explicit foreground loopback server.

## Prerequisites

- **At least one provider CLI** — Claude, Codex, and OpenCode are co-equal backends; one ready provider is enough:
  - **`claude` CLI >= 2.1.81** — authenticate with `claude auth login`
  - **`codex` CLI >= 0.116.0** — authenticate with `codex login`
  - **`opencode` CLI >= 1.17.9** — authenticate with `opencode auth login`
- **`gh` CLI** — used when the Publish phase creates pull requests
- **git** — used for branches and worktrees
- **Go 1.25+** — required only to build the server CLI from source

## Installation

Install the desktop package for your platform from the project’s GitHub Releases page, then open **Agentico**. The desktop package contains the matched `agentico` server.

For headless use or development, install the standalone server CLI:

```bash
go install github.com/doordash-oss/agentic-orchestrator/cmd/agentico@latest
```

To build from source:

```bash
git clone https://github.com/doordash-oss/agentic-orchestrator.git
cd agentic-orchestrator
go build -o bin/agentico ./cmd/agentico
```

Run `agentico server` only when you want a foreground server. See [Configuration](configuration.md#launch-flags) for its flags.

## First Desktop Launch

Until a provider is ready, the app opens on **Set up Agentico**, which has three steps:

1. **Providers** — connect at least one provider. Each row says what is missing and gives the command that fixes it. Select **Copy**, run the command in a terminal on the machine that runs the server, then select **Check again**. The app never handles provider credentials.
2. **Models** — the server confirms that your providers offer usable models.
3. **Ready** — names anything else that blocks the server, such as an invalid configuration.

Select **Set up later** to go straight to the app. Setup doesn't ask for a folder or repository; you choose those when you create a feature.

After setup, the app opens on the **Supervisor** page. If a provider is ready but something else is not, that page shows a setup banner; see [Finishing setup later](supervisor-conversation.md#finishing-setup-later). Agentico creates runtime data under `~/.agentic-orchestrator/`.

The sidebar keeps **Supervisor** at the top and lists features in three groups: **Needs you**, **Running**, and **Ready & past**.

## Create a Feature

Select **New feature** (Cmd/Ctrl+N). The wizard has four steps:

1. **Repositories** — select one or more repositories. If yours isn't listed, use **Browse for folder** (on a remote server, enter **Folder path on the server**), **Create a repository…**, or **Clone a repository…**. Under **Local source**, choose whether work starts from **Default branches** or **Current branches**.
2. **Describe** — enter a **Name** and an optional **Description**. Type `@` to reference repository files, and paste or drop images and files to attach them.
3. **Depth** — choose Medium, Large, or Moonshot. See [Pipeline Profiles](feature-lifecycle.md#pipeline-profiles).
4. **Contract** — check the run summary and change the review stops, models, risk, planning questions, or exit criteria.

The wizard starts from the server's **Workspace defaults**. What you change here applies only to this feature.

**Start immediately** is on by default, so the last button reads **Create and start**. Turn it off to create the feature and start it yourself later. Either way, the feature's page opens and setup runs. If setup fails, **Retry setup** continues the same feature and re-runs only unfinished setup tasks.

## Start and Watch Work

A feature you didn't start immediately shows **Ready to start** once setup completes. Select **Start**.

The phase rail at the top of the feature's page shows how far the run has got. Below it are four tabs:

| Tab | Shows |
|-----|-------|
| **Live** | What the agents are doing, as a **Conversation** or a **Signal trace** |
| **Changes** | The code changes so far |
| **Review doc** | The document waiting for your review; named **Pick a look** when mockups are waiting |
| **Files** | Run artifacts and logs |

**Signal trace** folds routine activity into groups. Select **source** beside an entry, or a line inside a group, to open its **Validated source** record.

Questions and permission requests appear on the feature's page and in the **Attention inbox**, the bell in the toolbar.

Cmd/Ctrl+K opens the command palette, and Cmd/Ctrl+/ lists the keyboard shortcuts.

## Stop Work

Select **Stop** on the feature's page. The dialog names the run and phase and lists the live sessions it would interrupt.

- **Keep running** or Escape closes the dialog without changing the feature.
- **Stop feature** interrupts the sessions. Their transcripts stay readable.

Use **Resume** to continue where the work stopped. **Restart** and **Rewind** are under **More actions** (⋯). See [Feature Lifecycle](feature-lifecycle.md#electron-lifecycle-controls).

## State Directory

Fresh installs use:

```text
~/.agentic-orchestrator/
  config.yaml              # Runtime configuration
  features/<id>/           # Feature state and run artifacts
  worktrees/<slug>/        # Isolated feature worktrees
  skills/                  # Reconciled skill definitions
  guidelines/              # Reconciled guideline definitions
  permissions/             # Cached permission rules
  agentico.log             # Runtime log output
```

`knowledge-base/`, `overlays/`, and `child-kb/` directories left there by older versions are not used and can be deleted by hand.

## Next Steps

- Learn the engine states and the currently exposed controls in [Feature Lifecycle](feature-lifecycle.md).
- Review the runtime schema in [Configuration](configuration.md).
- Understand current permission behavior in [Permissions](permissions.md).
- Review [Verification](verification.md) before contributing source changes.
