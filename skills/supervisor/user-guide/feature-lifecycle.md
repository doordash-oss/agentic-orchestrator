# Feature Lifecycle

A feature is Agentic Orchestrator’s durable unit of work. It owns isolated git worktrees, one or more runs, phase artifacts, and server-authorized actions. The runtime owns lifecycle state; the Electron app displays refreshed snapshots and never invents a transition locally.

## Pipeline Profiles

| Profile | Phase sequence | Intended depth |
|---------|----------------|----------------|
| **Medium** | Roadmap and phase planning → Implement → Final Review → Publish | Small, well-understood work |
| **Large** | Inquire → Research → Design → roadmap loop → Final Review → Publish | Most complex features |
| **Moonshot** | Same sequence as Large, with per-phase review after each successful implementation iteration | High-risk or ambiguous work |

You choose the profile on the creation wizard's **Depth** step. The **Contract** step then lets you change the review stops, models, risk, planning questions, and exit criteria for that feature. Defaults come from **Settings → Workspace defaults**, which are stored in `config.yaml`.

## Phases

### Inquire

Clarifies intent and records structured questions and answers, probing the feature's exit criteria along the way. It reads just enough of the target repositories, including their instruction files such as `AGENTS.md`, to ask grounded questions. `defaults.inquireness` controls how frequently eligible planning questions are surfaced by the workflow engine.

### Research

Investigates relevant code paths, existing patterns, and constraints, then writes findings for later phases, including a short "Conventions and Verification" section: the conventions each investigated area follows and the commands that verify changes there.

### Pick a look

A step between Research and Design, on Large and Moonshot, for features with a new app, new main screens or a redesign. Agentic Orchestrator makes three mockups of the main screens (options A, B and C) from a one-page brief, then pauses in `LookNeedsReview` until you decide:

- **Use this look** picks an option, with optional notes. It becomes the approved look, and the design, plans, implementation, reviews and fixes all follow it. Your notes win over the picture.
- **Make another round** asks for new mockups, with optional notes such as "B, but warmer".
- **Continue without a look** skips the step.

This decision is never answered automatically.

Inquire records whether a look is needed in the `# Pick a look` section of its questions file, as `**Needed:** yes` or `no`. You can change it at the Inquiry Review gate. It is `no` when there is no UI, when the feature only makes small additions to existing screens, or when you already attached a mockup. The step does not run when its checkpoint is off, on Medium, or on refactor and review-feedback passes.

After a rewind to Design, the last finished round is waiting for you again: keep the same option, choose another or ask for another round. A rewind to Plan or later keeps the approved look. A rewind to Research or earlier drops it.

### Design

Compares implementation approaches and records a chosen direction with its trade-offs, distilling the exit criteria into the design's `## Acceptance Criteria` section — the acceptance authority that downstream phases judge against. With an approved look or an attached mockup, the design refers to it for appearance and describes behaviour, states and the screens it doesn't show.

### Plan

Planning has two levels:

1. a strategic roadmap divided into vertical phases (on design-less pipelines such as Medium, the roadmap distills the exit criteria into its `## Overall Exit Criteria` section); and
2. a tactical plan for each roadmap phase: tasks with acceptance criteria, each tagged with the repository it belongs to (`**Repo:**`), a `**Frontend:**` metadata field, and one prose `## Verification` section saying which commands to run and what to look at.

On Large and Moonshot, separate reviewers check each plan in parallel before any code is written. If one requests changes, the plan is revised and checked again. Medium skips them.

| Reviewer | Checks | Runs on |
|----------|--------|---------|
| Architecture | Pattern consistency, module boundaries and dependency direction | Roadmaps |
| Structural | Completeness, required sections and executable tasks | Phase plans |
| Scope | Requirement coverage, phase sizing and over-engineering | Roadmaps and phase plans |
| Security | Authentication, injection and data protection | High-risk features |
| Performance | Scalability, query efficiency and resource use | High-risk features |
| Testing | Coverage, edge cases and regression protection | Phase plans of high-risk features |

When a feature adds new main screens with an approved look or attached mockup, the first phase with UI builds all of those screens to match it. One real path works end to end and the rest shows sample data, which later phases replace. A later phase asks you before adding a control to a main screen that the look doesn't show.

### Implement

Executes the approved phase plan in iterations. On every profile the implementer runs the plan's `## Verification` itself before reporting success, and writes free-form handoff notes to `progress.md` for the next session. Nothing parses those notes: whether an iteration succeeds or retries comes from the agent's completion outcome.

For a phase that changes the UI, the implementer takes screenshots of the real app, compares them with the approved look, attached mockup or surrounding app, and fixes what differs. It saves the final ones in the iteration's `screenshots` folder, and asks you how to proceed when it can't take them.

On Moonshot, each successful iteration is followed by a per-phase review that follows the review round rules below; its Functionality/Evidence reviewer runs the plan's verification itself. The handoff question asks whether to continue with guidance, accept and finish the phase, or stop, and stopping parks the feature as `Interrupted` in that phase. Medium and Large have no per-phase review and are verified at Final Review.

### Final Review

Reviews the completed implementation and cycles through fixes until it passes or reaches its limits. QA runs the product and the full test suites before approval. If a reviewer fails during Final Review, the server can retry that reviewer alone while the code and review inputs remain unchanged. A round needs a verdict from every scheduled reviewer.

Final Review and Moonshot's per-phase review share these rules.

- The first round runs every reviewer over the full diff.
- Later rounds rerun only the reviewers that requested changes, scoped to their open findings and what changed since.
- An earlier approval is confirmed once if code changed after it.
- Reviewers work independently. The fixer or phase implementer can ask you to resolve a dispute. Your recorded decisions override conflicting design criteria in later reviews.
- If a fix changes nothing, the loop asks whether to continue with guidance, accept the reviewed code or stop. Choose the explicit acceptance option to proceed to Publish or finish the phase. Stopping parks the feature as `Interrupted`. Resuming re-enters the same review.

Final Review also asks for guidance when the same reviewer reports the same unresolved finding in three consecutive completed reviews. Moonshot's per-phase review asks when the same reviewer requests changes three rounds in a row.

### Publish

Commits and prepares publishable branches and, when configured, creates pull requests with the `gh` CLI. Multi-repository features cross-reference their pull requests.

## Runtime States

The main path is:

```text
Created → Inquiring → Researching → Designing → Planning
    → Implementing → ReviewPassed → FinalReviewing → CodeReady → Published → Done
```

Frequently seen states include:

| State | Meaning |
|-------|---------|
| `SettingUpWorktrees` | Durable setup of the feature's worktrees is queued or running |
| `Created` | Durable setup is complete; orchestration has not started |
| `Inquiring` | Inquiry is running |
| `InquireReady` | Inquiry completed and the next phase is eligible |
| `Researching` | Research is running |
| `LookNeedsReview` | Three mockups are ready and wait for you to pick a look |
| `Designing` | Design is running, or the mockups for Pick a look are being made |
| `DesignReady` | Design completed and planning is eligible |
| `PlanReady` | A roadmap or phase plan is needed |
| `Planning` | Planning is running |
| `ImplementReady` | An approved plan is ready for implementation |
| `Implementing` | Implementation is running, including Moonshot's per-phase review |
| `ReviewPassed` | Implementation finished for every repository; Final Review runs next, and the feature returns here after it passes |
| `FinalReviewing` | Final Review is running |
| `CodeReady` | Code is ready for publishing |
| `Published` | Publishing produced the expected remote result |
| `Done` | The feature is complete |
| `Failed` | A phase exhausted its allowed recovery path |
| `Interrupted` | Work was stopped, a review handoff was answered with stop, or its session ended unexpectedly |

Review checkpoints can also pause the runtime in states such as `PromptNeedsReview`, `InquiryNeedsReview`, `ResearchNeedsReview`, `DesignNeedsReview`, and `PlanNeedsReview`.

### Features saved by older versions

State saved by older versions still loads. A feature that was paused waiting for user input, or that was building a knowledge base, loads as `Interrupted` and resumes normally; a feature that was building a knowledge base resumes at Inquire. Older features still show a Knowledge Base entry in their history.

## Electron Lifecycle Controls

The sidebar groups features by what they need:

- **Needs you** — failed, waiting for an answer or review, or paused.
- **Running** — agents are working, or a follow-up pass is.
- **Ready & past** — ready to start, code ready, published, or done.

Select a feature to open its page. The main actions are buttons at the top, and the rest are under **More actions** (⋯). An action that isn't available shows the server's reason.

- **Run setup** or **Retry setup** runs durable setup tasks.
- **Start** begins a ready feature.
- **Stop** interrupts active work after you confirm.
- **Resume** continues interrupted work where it stopped.
- **Retry** repeats the step that failed.
- **Restart** runs the current phase again, after you confirm.
- **Rewind** seals the current run and starts a new one from an earlier phase. Choose the phase, review what changes, then type `REWIND` to confirm. **Advanced** offers a pipeline upgrade.
- **Edit configuration…** changes the feature's models, behavior, and gates.
- **Delete** removes the feature and its passes.

To resume or retry several features at once, open **Recovery** and use **Bulk resume / retry**.

See [Start and Watch Work](getting-started.md#start-and-watch-work) for the tabs on a feature's page and [Post-Publish Workflows](post-publish.md) for delivery and follow-up passes.

## Checkpoints

Checkpoint defaults are runtime configuration:

| Checkpoint | Gates before |
|------------|--------------|
| Inquiry Review | Research |
| Research Review | Design |
| Pick a look | Design |
| Design Review | Plan |
| Roadmap Review | Phase planning |
| Phase Plan Review | Implementation |
| Manual Publish | Publish |

A feature waiting for a review moves to **Needs you** in the sidebar. Open its **Review doc** tab to read and edit the document. **Save draft** keeps your edits, **Iterate** sends the document back for another pass, and **Approve** continues the run. The look has its own **Pick a look** tab.

Manual Publish works differently: the feature rests at `CodeReady` under **Ready & past**, and you publish it from the [delivery summary](post-publish.md).

## Timing and Cost

The runtime records phase timing and accumulated provider cost in feature state. The inspector on the feature's page shows both under **This run**, as **Total elapsed** and **Total cost**.
