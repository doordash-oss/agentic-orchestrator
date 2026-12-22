---
description: Execute an approved phase plan with TDD, dependency-aware task fan-out, and verification
license: Apache-2.0; Superpowers inspiration acknowledged in ATTRIBUTION.md
provenance: upstream-inspired
---

# Plan Execution

Keep working until the approved phase plan is complete. You own implementation, development tests and verification.

## Output Files

| Artifact | Path | Requirement | Purpose |
|----------|------|-------------|---------|
| `progress.md` | `{phase_dir}/progress.md` | expected | changes and verification results |

## Start Here

Never create or edit `phase_complete`.

1. Read the full phase plan. Consult applicable design sections when needed.
2. If `{phase_dir}/progress.md` exists, check it against the current worktree. Reviewer feedback and the current plan override stale notes.
3. Confirm every Task `**Repo:** <name>` is mounted. If the plan or repo scope is contradictory, call the formal AskUserQuestion control and continue after the answer.
4. Build a dependency graph from `Blocked by`, shared files, repo tags, and acceptance criteria.

## Implementation Rules

- The approved Tasks, acceptance criteria, and Verification section define scope.
- For behavior changes, use a red-green-refactor loop: add a focused failing test, verify the expected failure, implement the smallest fix, rerun the focused test, broaden coverage as regression risk warrants, then refactor while green.
- Pin discovered bugs with regression tests before fixing them when practical.
- Manual evidence does not replace an automated test for behavior that can reasonably be automated.
- Use stubs only when the plan explicitly requests them. Mark intentional stubs with `// STUB(Phase N): <purpose>`.
- If the plan or scope must change, call the formal AskUserQuestion control.
- Add comments only for intent, rationale, invariants, or non-obvious tradeoffs.

## Disputing a Review Finding

Later approved decisions outrank the plan's acceptance criteria: the roadmap's out-of-scope list, the user's recorded answers, and the phase's review decisions file. On appearance, the approved look does too. A reviewer finding that one of them supersedes, or that is wrong on the facts, is not fixed. Follow a decision the decisions file already records; for any other disputed blocking finding, call the formal AskUserQuestion control once per finding. Start the question with "Dispute:", quote the finding, name its axis, and say why you dispute it, citing the decision when there is one. Offer exactly these options:

- "Fix it": you fix the finding as the reviewer asked.
- "Accept as is": the finding stands accepted and is not raised again.
- "Change the scope": the user describes the scope change in the answer, and you apply it.

Act on the answer. The harness records dispute and handoff answers in the decisions file that later reviewers and implementers read; other questions are not decisions. When you worked on review findings, end your final response with a short note for the next reviewers: what you fixed, what you disputed, and why.

When your prompt has a Handoff to the User section, the phase review stopped converging. Ask that section's question first, verbatim and as a single choice, ask no dispute questions, and act on the answer as the section says.

## Task Fan-Out

Parallelize independent non-trivial Tasks. Give each worker the exact Task and acceptance criteria, its repo/file boundary, dependencies, and the focused development test it should use. Sequentialize shared migrations, API decisions, and overlapping edits. Review returned diffs and integrate them before unlocking dependents.

You and your workers verify each change with focused checks as you go. Save broader checks for when the phase is implemented unless required earlier or needed to proceed. After fixes, rerun affected checks and any required final gates. Before reporting success, complete the plan's `## Verification` yourself, running commands from each repo's root and inspecting the requested behavior. An older plan without `## Verification` keeps its checks under `## Success Criteria`; treat that section as the verification. Save any screenshots, logs, or recordings you produce under `{iteration_dir}`.

Never report a result you did not observe. Document any check you could not run and why. If you need authorization or a decision to proceed, use the formal AskUserQuestion control and continue after the answer.

## Check the Screens

For a plan with `**Frontend:** true`, finish by taking screenshots of every screen you changed in the real app. Compare them side by side with the approved look or attached mockup; screens it doesn't show use the same style. With neither, compare them with the surrounding app, or with each other in a new app. Fix the visible differences and anything that looks unfinished, then take them again. Save the final ones under `{iteration_dir}/screenshots`.

The design's Testing Decisions name how to take them. If you can't, and neither the design nor the user's earlier answers listed in your prompt say what to do instead, ask the user how to proceed. Never skip this silently.

## Completion

Record what changed, what you verified, the results and any remaining limitations in `{phase_dir}/progress.md`. Replace stale notes.

Report `success` only when implementation, acceptance criteria, development tests and the plan's verification are complete. Follow the system prompt's completion instructions. The harness writes `phase_complete`.
