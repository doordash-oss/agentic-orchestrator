# Post-Publish Workflows

When a feature reaches `CodeReady`, `Published`, or `Done`, its page becomes the **delivery summary**. The summary lists what is **Still to deliver**, what was **Delivered**, and the **Completed steps**. The buttons at the top deliver or close out the work. **Follow-up passes** start more work on the same feature. An action that isn't available shows the server's reason.

## Delivery Actions

### Publish

**Publish** opens a pull request for each repository you select. It reads **Publish updates** when the pull requests are already open and only later commits need pushing.

### Merge

**Merge** is for features that aren't set up to publish. It merges the feature branch into each repository's local base branch and marks the feature done, committing uncommitted changes first if you agree. It reads **Merge updates** when only later commits remain. If a merge stops on a conflict or a branch is behind its base, the dialog offers **Start rebase pass**; review the merge again afterwards.

### Mark done

**Mark done** changes only the feature's status to `Done`. It doesn't push, merge, or remove anything, and it asks you to confirm if work is still undelivered.

### Clean up

**Clean up** removes the feature's worktrees. Branches, run history, artifacts, and pull request metadata are kept. Uncommitted changes in a worktree can be lost, so the dialog marks the worktrees that have any and asks you to confirm. It isn't available while work is running.

## Follow-up Passes

A pass is a child feature with its own pipeline. It integrates into the parent's feature branch when it completes. Only one pass runs at a time, and the parent's other actions are locked until it finishes. To abandon a pass, use **Discard pass…**.

### Rebase

**Start rebase pass** starts at once, with no dialog. The pass merges each repository's target branch into any feature branch that is behind it. It merges rather than rebases, so history isn't rewritten. Integration lands on the parent's feature branch as a revertable merge commit. The parent then publishes automatically if configured to, and otherwise returns to `CodeReady`.

If nothing is behind, the app says **Already up to date** and creates no pass.

### Refactor

**Plan refactor** sends the work back through planning and implementation with a new objective. The dialog has three steps: **What**, **Pipeline**, and **Review**.

- Medium starts from planning.
- Large and Moonshot include the earlier inquiry, research, and design work.

The pass keeps the parent's repositories and publish state.

### Review feedback

**Address review feedback** is available once the feature has a pull request. Select the unresolved comments to work on, then launch the pass. It addresses each comment, replies with the outcome, and resolves inline threads.
