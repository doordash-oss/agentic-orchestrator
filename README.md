<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="desktop/build/icon-dark.svg">
  <img src="desktop/build/icon-light.svg" width="96" alt="">
</picture>

# Agentic Orchestrator

**Describe a feature. Make the decisions. Review the pull request.**

</div>

Agentic Orchestrator (Agentico for short) is a desktop app that runs your coding agents through a whole feature. They ask what you mean, research the code, design and plan the change, build it, then test and review each other's work. You step in for the decisions and get a pull request at the end.

It uses the agents you already have: Claude Code, Codex or OpenCode.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/demo-dark.gif">
  <img src="docs/images/demo-light.gif" alt="A trip planner feature in Agentico: a one-sentence request, a question with three possible answers, three mockups to choose from, code being written, and two published pull requests.">
</picture>

## Ask your agent to install it

Paste this into Claude Code, Codex or OpenCode:

```text
Install Agentico on this computer. Follow the steps in
https://raw.githubusercontent.com/doordash-oss/agentic-orchestrator/main/docs/install.md
```

Your agent checks what you already have, tells you what it will add, and opens the app when it's done. It works on macOS and Linux.

<details>
<summary>I'd rather do it myself</summary>

<br>

On macOS:

```bash
brew install --cask doordash-oss/agentic-orchestrator/agentico-desktop
```

On Linux, download the AppImage or deb from [Releases](https://github.com/doordash-oss/agentic-orchestrator/releases/latest).

You also need `git`, the [GitHub CLI](https://cli.github.com) and at least one of the three agents, all signed in. The [install guide](docs/install.md) has the minimum versions.

</details>

When the app opens, tell the Supervisor what you want to build. It sets up the work, and it can answer questions about Agentico along the way.

## How a feature gets built

|              | Your agents                                                                | You                   |
| ------------ | -------------------------------------------------------------------------- | --------------------- |
| **Inquire**  | Read your code, then ask about what the request leaves open                | Answer                |
| **Research** | Find the code, patterns and test commands that matter                      | Check the findings    |
| **Look**     | Mock up any new screens in three different directions                      | Pick one              |
| **Design**   | Compare approaches and recommend one                                       | Approve or push back  |
| **Plan**     | Split the work into phases, then have other agents challenge the plan      | Approve or push back  |
| **Build**    | Work through the phases, testing as they go                                | Do something else     |
| **Review**   | Use the product, run the full test suite, review the diff and fix problems | Settle disagreements  |
| **Publish**  | Open a pull request in each repository                                     | Review and merge      |

You choose which steps stop for your approval. For a small change, pick **Medium** and go straight to planning. When the stakes are high, **Moonshot** adds a review after every phase. The table shows **Large**, the default.

## Why not one long chat?

- **Nothing depends on a chat's memory.** Each step starts fresh from written documents: your answers, the research, the design and the plan. You can read them, edit them, or rewind to an earlier step.
- **Agents don't grade their own work.** Reviewers run in separate sessions, and each step can use a different model. Codex can review what Claude wrote.
- **Features don't collide.** Each one gets its own branch and worktree in every repository it touches. Run several at once and keep working in your own checkout.
- **It keeps going without you.** If a feature hits a Claude or Codex usage limit, it resumes when the limit resets. Run the server on [another machine](docs/desktop/remote-servers.md) and you can close your laptop.

Agentico is built with Agentico. Its [Supervisor](https://github.com/doordash-oss/agentic-orchestrator/pull/206), [repository setup](https://github.com/doordash-oss/agentic-orchestrator/pull/166) and [error handling](https://github.com/doordash-oss/agentic-orchestrator/pull/149) are all pull requests it published.

## Go further

- [User guide](skills/supervisor/user-guide/index.md): the full lifecycle, configuration and everything after publishing
- [Permissions](skills/supervisor/user-guide/permissions.md): what agents can do without asking you
- [Models](docs/model-selection.md): which model runs each step
- [Server API](docs/api.md): drive Agentico from your own scripts
- [Contributing](CONTRIBUTING.md): bug reports and pull requests are welcome

[Apache 2.0](LICENSE.txt) · [Third-party notices](NOTICE.txt)
