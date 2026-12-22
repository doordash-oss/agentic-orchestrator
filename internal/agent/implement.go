// Copyright 2026 DoorDash, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package agent

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent/prompts"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/observe"
	"github.com/doordash-oss/agentic-orchestrator/internal/permission"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

// ImplementConfig holds configuration for the implementation loop.
type ImplementConfig struct {
	Feature             *feature.Feature
	FeatureStore        FeatureStore // for reading updated help answers
	WorkDir             string
	PlanPath            string // absolute path to the plan artifact; the agent reads it via tool use
	MaxIterations       int
	MaxConsecFails      int
	MaxConsecNoProgress int
	ExitCriteria        string
	Model               string
	ReviewModel         string
	// ResolveSessionConfig reloads the persisted feature configuration when a
	// new provider session is about to start. The currently running session
	// keeps its snapshot; later implementation iterations and review batches
	// receive edits made while the loop is active.
	ResolveSessionConfig func(llm.PhaseRole) (sessionRuntimeConfig, error)
	ArtifactDir          string // base dir for iteration artifacts
	StateDir             string // feature state directory for PID files
	StateRoot            string // features state root; empty derives from StateDir
	RunDir               string // active run directory granted to the agent; empty derives from Feature.ActiveRun

	// AdditionalDirs are extra directories to pass as --add-dir flags to the
	// claude CLI, giving the agent file-system access beyond WorkDir and StateDir.
	// Under the unified phase-implement flow this carries every repo in
	// Feature.Repos beyond the cwd state dir; the per-stage upstream context
	// injection of the legacy per-repo flow is gone.
	AdditionalDirs []string

	// PhaseType is the roadmap phase type ("tracer-bullet", "tdd-fill-in", "collapsed", or "").
	// Used to inject phase-aware review criteria.
	PhaseType string

	// RoadmapPath is the absolute path to the approved roadmap artifact.
	// Included in the review prompt so the reviewer has full context.
	RoadmapPath string

	// DangerouslySkipPermissions enables --dangerously-skip-permissions for
	// interactive sessions, replacing the default --permission-mode flag.
	DangerouslySkipPermissions bool

	// PermissionCache is the shared permission cache for auto-approving
	// previously remembered tool requests. Nil means no caching.
	PermissionCache *permission.Cache

	// CommandRunner runs the git probes that fingerprint worktree progress.
	CommandRunner ports.CommandRunner

	// BuildSession creates CLI command args, env vars, and session opts
	// by routing through the provider registry. In tests, provide a mock
	// function. In production, set to PhaseRunner.BuildSession.
	BuildSession func(BuildSessionOpts) ([]string, []string, *ports.SessionOpts, error)

	// Observer is the observability facade for lifecycle event emission (nil = no-op).
	Observer *observe.Observer

	// RepoName is the repo name for session ID namespacing in multi-repo features.
	RepoName string

	// EffortLevel is the pipeline-driven effort level passed to providers.
	EffortLevel llm.EffortLevel

	// EffectiveEffort is the resolved provider-safe effort level for the
	// implementation agent sessions. When non-empty, it overrides EffortLevel
	// in BuildSessionOpts so the provider command receives the
	// capability-resolved level rather than the raw pipeline level. Empty
	// means no effort resolution was performed (tests, legacy callers) and
	// EffortLevel is used directly.
	EffectiveEffort llm.EffortLevel
	// EffortSource records whether EffectiveEffort was derived from the
	// pipeline (auto) or an explicit user configuration (explicit). Stored on
	// the session and emitted in session.started for tracing.
	EffortSource llm.EffortSource

	// ReviewEffectiveEffort is the resolved Review-role effort for the
	// per-iteration implementation review axes. Review axes select the
	// configured Review model, so their effort is coupled to the Review role
	// rather than the Implementation role. When non-empty, it overrides the
	// implementation effort in the review helper's BuildSessionOpts and is
	// recorded on the session for observability. Empty means no Review effort
	// resolution was performed and the implementation effort is used as
	// fallback.
	ReviewEffectiveEffort llm.EffortLevel
	// ReviewEffortSource records whether ReviewEffectiveEffort was
	// auto-derived or explicitly configured.
	ReviewEffortSource llm.EffortSource

	// SkillsDir is the path to the reconciled skills directory on disk.
	SkillsDir string

	// GuidelinesDir is the path to the reconciled guidelines directory on disk.
	GuidelinesDir string

	// OnReviewingChange is called when the implementation loop enters or exits
	// the review gate. This allows the orchestrator to update per-repo status
	// to "reviewing". The bool parameter is true when entering review, false
	// when exiting.
	OnReviewingChange func(reviewing bool)

	// SessionStartFunc overrides SessionManager.StartSession in tests.
	// When non-nil, called instead of sm.StartSession. Return
	// ports.ErrSessionShuttingDown to exit the loop cleanly.
	SessionStartFunc func(id, featureID string, phase feature.Phase, command []string, workdir string, env []string, opts ...*ports.SessionOpts) (ports.SessionHandle, error)

	// RoundCommitHook, when non-nil, is invoked once per implementation or
	// fix round right after the round's agent session ends (before the
	// review gate). The orchestrator layer owns the actual git commit; the
	// loop only reports the round identity and candidate worktrees. Nil
	// disables per-round commits.
	RoundCommitHook RoundCommitHook

	// RoundCommitRepos maps repo name -> worktree path for the repos a
	// round may have dirtied. Empty derives from Feature.Repos / WorkDir.
	RoundCommitRepos map[string]string

	// AskingClause is the pre-resolved "Asking Questions" prompt section
	// from the implementation model's provider. Set by PhaseRunner
	// before launching the loop.
	AskingClause   string
	CompletionTool string

	// SkipIterationReview, when true, causes the implementation loop to skip
	// the per-iteration review gate on SUCCESS and immediately return
	// "review_passed". Medium and Large profiles set this to true in the
	// single-repo path, relying on the Final Review for quality gating.
	// Multi-repo orchestration keeps per-iteration review enabled.
	SkipIterationReview bool

	// PhaseExitGate, when non-nil, re-verifies mechanical exit facts at every
	// success exit before the loop returns review_passed. Non-empty feedback
	// routes into a fix round like a deterministic regression and counts
	// toward the no-progress and iteration rails. Nil disables the gate.
	PhaseExitGate PhaseExitGate
}

// stateRoot is the features state root helper sessions resolve shared
// directories (worktrees, PID files) from; StateDir is <root>/<featureID>.
func (cfg ImplementConfig) stateRoot() string {
	if cfg.StateRoot != "" {
		return cfg.StateRoot
	}
	return filepath.Dir(cfg.StateDir)
}

// PhaseExitGate reports mechanical phase-exit violations as fix-round
// feedback; "" means all checks passed. The implementation loop invokes it at
// every success exit.
type PhaseExitGate func() string

// phaseExitGateFeedback invokes the config's phase-exit gate, returning the
// trimmed violation feedback ("" when the gate is nil or satisfied).
func phaseExitGateFeedback(cfg ImplementConfig) string {
	if cfg.PhaseExitGate == nil {
		return ""
	}
	return strings.TrimSpace(cfg.PhaseExitGate())
}

// phaseExitGateBlockers derives the open-blocker count fed to the progress
// tracker from gate feedback: the structured finding count, floored at one so
// a violated gate is never mistaken for a clean outcome.
func phaseExitGateBlockers(feedback string) int {
	if n := countBlockingReviewFindings(feedback); n > 0 {
		return n
	}
	return 1
}

// sessionRuntimeConfig is the role-specific configuration snapshot used to
// build one newly-created provider session.
type sessionRuntimeConfig struct {
	Model           string
	EffectiveEffort llm.EffortLevel
	EffortSource    llm.EffortSource
	AskingClause    string
	CompletionTool  string
}

func resolveImplementSessionConfig(cfg ImplementConfig, role llm.PhaseRole) (sessionRuntimeConfig, error) {
	if cfg.ResolveSessionConfig != nil {
		return cfg.ResolveSessionConfig(role)
	}
	if role == llm.PhaseReview {
		return sessionRuntimeConfig{
			Model:           cfg.ReviewModel,
			EffectiveEffort: cfg.ReviewEffectiveEffort,
			EffortSource:    cfg.ReviewEffortSource,
			AskingClause:    cfg.AskingClause,
			CompletionTool:  cfg.CompletionTool,
		}, nil
	}
	return sessionRuntimeConfig{
		Model:           cfg.Model,
		EffectiveEffort: cfg.EffectiveEffort,
		EffortSource:    cfg.EffortSource,
		AskingClause:    cfg.AskingClause,
		CompletionTool:  cfg.CompletionTool,
	}, nil
}

// LoopResult represents the outcome of the full implementation loop.
//
// FinalStatus values:
//   - "review_passed":     iteration emitted SUCCESS and the review gate APPROVED.
//   - "max_iterations":    hit cfg.MaxIterations without a passing review.
//   - "safety_rail":       no-progress / consecutive-failure rail tripped.
//   - "interrupted":       shutdown / feature stopped while running.
type LoopResult struct {
	FinalStatus string
	Iterations  int
	LastError   string
}

// runImplementationLoop manages the iterative agent loop.
// It creates sessions for each iteration, monitors progress, and handles
// the review gate. Returns when SUCCESS+APPROVED, max iterations reached,
// or safety rails triggered.
func runImplementationLoop(cfg ImplementConfig, sm ports.SessionManager) (result *LoopResult, err error) {
	am := newArtifactManager(cfg.ArtifactDir)
	pt := newProgressTracker()
	summaryPath := filepath.Join(cfg.ArtifactDir, "summary.log")
	aggregateLogPath := filepath.Join(cfg.ArtifactDir, "output.txt")

	// Phase-level instrumentation
	featureCtx := observe.SpanContextForFeature(cfg.Feature.ID, cfg.Feature.TraceID, cfg.Feature.Name, cfg.Feature.FeatureSpanID).WithRun(cfg.Feature.ActiveRun)
	phaseCtx := featureCtx.Child()
	phaseStart := time.Now()
	cfg.Observer.PhaseStarted(phaseCtx, "implement")
	defer func() {
		finalStatus := ""
		if result != nil {
			finalStatus = result.FinalStatus
		}
		if (err != nil || finalStatus != finalStatusReviewPassed) && phaseInterruptedByUser(cfg.FeatureStore, cfg.Feature.ID, finalStatus, err) {
			cfg.Observer.PhaseInterrupted(phaseCtx, "implement", time.Since(phaseStart))
			return
		}
		var finalErr error
		if err != nil {
			finalErr = err
		} else if result != nil && result.FinalStatus != finalStatusReviewPassed {
			finalErr = fmt.Errorf("%s", result.FinalStatus)
			if result.LastError != "" {
				finalErr = fmt.Errorf("%s: %s", result.FinalStatus, result.LastError)
			}
		}
		cfg.Observer.PhaseCompleted(phaseCtx, "implement", time.Since(phaseStart), finalErr)
	}()

	// Resume from the latest completed iteration, if any.
	startIter := am.latestIteration()
	var consecutiveFailures int
	var reviewerFeedback string
	// Iteration number of the most recent CHANGES_REQUESTED review. RETRY
	// iterations swap the full feedback for a pointer to this iteration's
	// review-feedback.md (see retryReviewFeedbackReminder).
	var lastChangesRequestedIter int

	// Mid-iteration restart: if the next iteration's dir already has a valid
	// harness completion receipt (but no meta.yaml, otherwise LatestIteration
	// would have advanced past it), the implement phase finished before the
	// prior run was interrupted — likely during the review gate. Skip the
	// implement session and jump straight to the review for that iteration.
	nextIterDir := filepath.Join(cfg.ArtifactDir, fmt.Sprintf("iteration-%02d", startIter+1))
	skipImplement := hasCommittedPhaseOutcome(nextIterDir, feature.PhaseImplement, roleImplementer)

	if startIter > 0 {
		// Recover consecutiveFailures: count trailing iterations that
		// consumed the unified failure budget before restart.
		for j := startIter; j >= 1; j-- {
			iterDir := filepath.Join(cfg.ArtifactDir, fmt.Sprintf("iteration-%02d", j))
			meta, err := am.readMeta(iterDir)
			if err != nil || !isFailureBudgetAgentStatus(meta.AgentStatus) {
				break
			}
			consecutiveFailures++
		}
		// Recover reviewer feedback: walk backwards to find the most recent
		// CHANGES_REQUESTED review. FAILED iterations (e.g. API errors) and
		// RETRY iterations sit between the last review and the restart point
		// and must be skipped. Feedback found beyond a RETRY is recovered as
		// the same pointer reminder the live loop uses, mirroring what the
		// interrupted process would have carried.
		passedRetry := false
		for j := startIter; j >= 1; j-- {
			jDir := filepath.Join(cfg.ArtifactDir, fmt.Sprintf("iteration-%02d", j))
			jMeta, jErr := am.readMeta(jDir)
			if jErr != nil {
				continue
			}
			if jMeta.ReviewStatus == agentStatusChangesRequested {
				lastChangesRequestedIter = j
				if passedRetry {
					reviewerFeedback = retryReviewFeedbackReminder(cfg.ArtifactDir, j)
				} else if data, err := os.ReadFile(filepath.Join(jDir, "review-feedback.md")); err == nil {
					reviewerFeedback = strings.TrimSpace(string(data))
				}
				break
			}
			if jMeta.AgentStatus == "RETRY" {
				passedRetry = true
				continue
			}
			// Stop searching once we hit an iteration that had a successful
			// review (APPROVED) or a non-FAILED agent run — earlier feedback
			// would already have been addressed by that iteration.
			if !isFailureBudgetAgentStatus(jMeta.AgentStatus) {
				break
			}
		}
	}

	// Per-round commit accounting recovered from durable iteration metas so
	// a crash-resumed loop labels rounds identically to the interrupted run.
	roundCommits := newImplementRoundCommitTracker(am, cfg.ArtifactDir, startIter)

	// Moonshot's per-phase review narrows its rounds and hands off to the
	// user when it stops converging; its state is replayed from the metas. A
	// pending handoff is asked again by a fresh session.
	var gate *phaseReviewGate
	// MaxIterations caps the fixes, never a round the review owes: the
	// review of a finished iteration, the round after a stop, and a pending
	// handoff run past it.
	owedRound := false
	if !cfg.SkipIterationReview {
		gate = newPhaseReviewGate(cfg, am, startIter)
		owedRound = skipImplement || gate.stoppedAt == startIter && startIter > 0
	}

	for i := startIter + 1; i <= cfg.MaxIterations || gate.owes(i == startIter+1 && owedRound); i++ {
		iterStart := time.Now()
		iterCtx := phaseCtx.Child()
		cfg.Observer.IterationStarted(iterCtx, i)

		if isFeatureInterrupted(cfg.FeatureStore, cfg.Feature.ID) {
			cfg.Observer.IterationEnded(iterCtx, i, observe.SessionUsage{}, time.Since(iterStart), "interrupted")
			return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
		}

		// Round identity for the per-round commit: a round that starts with
		// pending reviewer feedback is a fix round; the first round of the
		// phase whose session ends semantically is the unlabeled
		// implementation commit. The driving CHANGES_REQUESTED review has
		// already incremented the counter by the time the fix round starts,
		// so the fix number is the counter itself (clamped to 1 for the
		// rare pending-feedback-without-changes-requested-review case).
		roundIsFix := strings.TrimSpace(reviewerFeedback) != ""
		roundFixNumber := roundCommits.changesRequested
		if roundIsFix && roundFixNumber < 1 {
			roundFixNumber = 1
		}
		roundFirstImplement := !roundIsFix && !roundCommits.semanticSessions

		// Update iteration counter so the desktop app dashboard reflects progress
		if cfg.FeatureStore != nil {
			_ = cfg.FeatureStore.Modify(cfg.Feature.ID, func(f *feature.Feature) error {
				f.CurrentIteration = i
				return nil
			})
		}

		var (
			iterDir      string
			sessionID    string
			agentStatus  string
			duration     time.Duration
			cost         sessionCost
			madeProgress bool
			exitCode     int
			sess         ports.SessionHandle
			waitResult   PhaseOutcomeWaitResult
			// The implementer's closing note, kept by the review gate.
			implementerNote string
		)
		if skipImplement || gate.resolvesWithoutSession() {
			// Resume point: implement phase already finished in the prior run,
			// or the user's saved handoff answer needs no session.
			// Skip session creation and jump to the review gate. Cost was
			// already accounted at that run's line ~430, so leave zero here.
			skipImplement = false
			iterDir = filepath.Join(cfg.ArtifactDir, fmt.Sprintf("iteration-%02d", i))
			agentStatus = agentStatusSuccess
		} else {
			sessionConfig, resolveErr := resolveImplementSessionConfig(cfg, llm.PhaseImplementation)
			if resolveErr != nil {
				return nil, fmt.Errorf("resolving session configuration for iteration %d: %w", i, resolveErr)
			}

			// Read help answers from the latest feature state
			helpAnswers := ""
			if cfg.FeatureStore != nil {
				if latestFeature, err := cfg.FeatureStore.Load(cfg.Feature.ID); err == nil {
					helpAnswers = buildHelpAnswers(latestFeature.HelpQueue)
				}
			}

			// Create iteration directory and write prompt
			var createErr error
			iterDir, createErr = am.createIterationDir(i)
			if createErr != nil {
				return nil, fmt.Errorf("creating iteration dir: %w", createErr)
			}
			// Verdicts from an earlier attempt at this iteration saw other code.
			if gate != nil {
				if err := os.RemoveAll(filepath.Join(iterDir, "review")); err != nil {
					return nil, fmt.Errorf("clearing stale review of iteration %d: %w", i, err)
				}
			}
			runDir := cfg.RunDir
			if runDir == "" {
				runNumber := cfg.Feature.ActiveRun
				if runNumber <= 0 {
					runNumber = 1
				}
				runDir = filepath.Join(cfg.StateDir, "runs", feature.RunDirName(runNumber))
			}
			userAnswers := append(userAnswerPaths(runDir), implementAnswerPaths(runDir)...)
			if gate != nil {
				// implementContext already points at the phase's own decisions.
				userAnswers = slices.DeleteFunc(userAnswers, func(p string) bool { return p == gate.decisionsPath() })
			}
			// Build prompt
			prompt := buildImplementPrompt(
				cfg.PlanPath,
				cfg.Feature.DesignArtifactPath(),
				cfg.ExitCriteria,
				reviewerFeedback,
				helpAnswers,
				userAnswers,
				i,
				featureRepoViews(cfg.Feature),
			)
			// Re-inject the approved look and user-attached visual
			// references (mockups, design comps, desired-state
			// screenshots) on every implement iteration. They communicate
			// intent that text-only phase plans can't carry; without this
			// they die at Design.
			prompt = visualContextSections(cfg.Feature, "implementing this iteration") + prompt
			if gate != nil {
				prompt = gate.implementContext() + prompt
			}
			// Remove a stale harness receipt before starting a new root turn.
			removeCompletionReceipt(iterDir)

			// Build the RoleSpec-backed system prompt with the iteration-specific
			// completion protocol and output roots.
			implProtocol := buildImplementSystemPrompt(implementSystemPromptInput{
				IterationDir:   iterDir,
				SkillsDir:      cfg.SkillsDir,
				GuidelinesDir:  cfg.GuidelinesDir,
				AskingClause:   sessionConfig.AskingClause,
				CompletionTool: sessionConfig.CompletionTool,
			})

			// Derive repo name for permission scoping. cfg.RepoName is empty for
			// single-repo features (preserves legacy "session.pid" PID naming), but the
			// permission cache needs the actual repo name to scope rules per-repo.
			permRepoName := cfg.RepoName
			if permRepoName == "" && len(cfg.Feature.Repos) > 0 {
				permRepoName = cfg.Feature.Repos[0].Name
			}

			// Build command + session opts via BuildSession. Only the active run
			// state is granted; the containing feature state directory also holds
			// sealed predecessor runs and must remain orchestrator-private. The opts
			// are kept so a crash-resume attempt can rebuild the same session with
			// ResumeSessionID set.
			dirs := append([]string{runDir}, cfg.AdditionalDirs...)
			implBuildOpts := BuildSessionOpts{
				Role:               roleImplementer,
				Model:              sessionConfig.Model,
				Prompt:             prompt,
				SystemPrompt:       implProtocol,
				AdditionalDirs:     dirs,
				AgentNames:         []string{},
				PIDDir:             cfg.StateDir,
				PermHandler:        permHandlerFor(cfg.DangerouslySkipPermissions, cfg.PermissionCache, permRepoName),
				RepoName:           cfg.RepoName,
				WorkDir:            cfg.WorkDir,
				EffortLevel:        cfg.EffortLevel,
				Phase:              feature.PhaseImplement,
				CompletionProtocol: true,
			}
			if sessionConfig.EffectiveEffort != "" {
				implBuildOpts.EffortLevel = sessionConfig.EffectiveEffort
			}
			command, env, sessOpts, buildErr := cfg.BuildSession(implBuildOpts)
			if buildErr != nil {
				return nil, fmt.Errorf("building session for iteration %d: %w", i, buildErr)
			}
			// Copy the auto-review snapshot from sessOpts into implBuildOpts
			// so crash-resume reuses the original values rather than reading
			// the current (possibly edited) workspace config.
			if sessOpts != nil && sessOpts.AutoReview.Enabled != nil {
				implBuildOpts.AutoReview = sessOpts.AutoReview
			}

			sessOpts = enableTurnContinuation(sessOpts)
			if sessionConfig.EffectiveEffort != "" {
				sessOpts.EffectiveEffort = sessionConfig.EffectiveEffort
				sessOpts.EffortSource = sessionConfig.EffortSource
			}
			writeDebugPrompts(iterDir, sessOpts.DebugSystemPrompt, prompt)
			// Merge iteration-specific fields into session opts
			sessOpts.Iteration = i
			sessOpts.RunNumber = cfg.Feature.ActiveRun
			sessOpts.PermCacheScope = permRepoName
			// Capture provider stderr so silent process deaths are diagnosable.
			sessOpts.StderrPath = filepath.Join(iterDir, "stderr.log")

			// Start session in interactive mode
			if cfg.Feature.CurrentRoadmapPhase > 0 {
				sessionID = fmt.Sprintf("%s-phase-%02d-impl", cfg.Feature.ID, cfg.Feature.CurrentRoadmapPhase)
			} else {
				sessionID = cfg.Feature.ID + "-impl"
			}
			sessionID += fmt.Sprintf("-%02d", i)
			startSession := resolveSessionStartFunc(cfg.SessionStartFunc, sm)
			sess, err = startSession(
				sessionID,
				cfg.Feature.ID,
				feature.PhaseImplement,
				command,
				cfg.WorkDir,
				env,
				sessOpts,
			)
			if err != nil {
				if errors.Is(err, ports.ErrSessionShuttingDown) {
					cfg.Observer.IterationEnded(iterCtx, i, observe.SessionUsage{}, time.Since(iterStart), "interrupted")
					return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
				}
				cfg.Observer.IterationEnded(iterCtx, i, observe.SessionUsage{}, time.Since(iterStart), "error")
				return nil, fmt.Errorf("starting session for iteration %d: %w", i, err)
			}

			// Emit session.started
			implSessionCtx := iterCtx.Child()
			implProvider := ""
			if sessOpts != nil {
				implProvider = sessOpts.ProviderName
			}
			cfg.Observer.SessionStarted(implSessionCtx, "implement", sessionID, implProvider, sessionConfig.Model, cfg.RepoName, string(sessionConfig.EffectiveEffort), string(sessionConfig.EffortSource))
			implTracker := &contextReadTracker{
				SkillsDir:     cfg.SkillsDir,
				GuidelinesDir: cfg.GuidelinesDir,
				Observer:      cfg.Observer,
			}
			implTracker.install(sess, implSessionCtx, "implement", sessionID)

			// Set up log file
			logPath := filepath.Join(iterDir, "response.txt")
			logFile, err := os.Create(logPath)
			if err != nil {
				return nil, fmt.Errorf("creating log file: %w", err)
			}
			sess.SetLogFile(logFile)

			// implWaitOptions builds the wait options for an implement session.
			// Shared between the initial session and a crash-resume attempt so
			// both waits apply the same readiness and handoff behavior.
			implWaitOptions := func(sess ports.SessionHandle, sessionCtx observe.SpanContext, sessionID string) PhaseOutcomeWaitOptions {
				return PhaseOutcomeWaitOptions{
					CommitOutcome: func(intent llm.CompletionIntent) ([]ProtocolViolation, error) {
						_, _, violations, err := CommitPhaseOutcome(CompletionCommitInput{
							Phase:       feature.PhaseImplement,
							Role:        roleImplementer,
							ArtifactDir: iterDir,
							SessionID:   sessionID,
							Intent:      intent,
						})
						return violations, err
					},
					RetryOutcomeAllowed:  true,
					EnableContextHandoff: true,
					OnContextHandoff: func(snap contextSnapshot) {
						cfg.Observer.ContextHandoffTriggered(
							sessionCtx,
							"implement",
							sessionID,
							cfg.RepoName,
							sess.ProviderName(),
							i,
							snap.Pct,
							snap.ThresholdPct,
							snap.TotalTokens,
							snap.WindowTokens,
							snap.BaselineTokens,
						)
					},
				}
			}

			// Wait for a semantic root outcome or session exit. If the provider
			// reports a clean end without an outcome, the iteration records a
			// protocol violation instead of treating transport completion as
			// phase completion.
			// Reads sess and sessionID at call time, so it also covers a crash-resume session.
			endInterruptedSession := func() {
				endedCost := extractSessionCost(sess)
				cfg.Observer.SessionEnded(implSessionCtx, "implement", sessionID, cfg.RepoName, toSessionUsage(endedCost, sess), time.Since(iterStart), observe.ErrSessionInterrupted)
				_ = accumulateSessionCostToFeature(cfg.FeatureStore, cfg.Feature.ID, "implement", endedCost, sessionCostMetadata{
					SessionID:     sessionID,
					ObserverPhase: "implement",
					RepoName:      cfg.RepoName,
					RunNumber:     sessionRunNumber(sess),
				})
			}

			// recordAnswers keeps what the user answered in the session that
			// just ended.
			recordAnswers := func() {
				if gate != nil {
					implementerNote = gate.recordSession(i, iterDir, sess)
				}
				if err := appendQAFile(gate.ordinaryAnswers(sess.QALog()), iterDir); err != nil {
					log.Printf("implement: %v", err)
				}
			}

			waitResult = WaitForPhaseOutcome(sess, implWaitOptions(sess, implSessionCtx, sessionID))
			agentStatus = waitResult.Status
			// Answers are recorded before any interrupt check, so a stop right
			// after the user answers keeps the answer.
			recordAnswers()

			// App shutdown should not serialize an in-flight iteration as FAILED.
			// Leaving the iteration incomplete (no meta.yaml) allows restart to replay
			// the same iteration number instead of incorrectly advancing to the next.
			//
			// Grace period: a bare `sm.IsShuttingDown()` check races against how
			// shutdown signals reach us. When the user presses Ctrl+C, SIGINT
			// propagates through the process group, killing the agent CLI
			// *before* the desktop app unwinds and main.go calls sm.Shutdown(). The
			// session dies, WaitForPhaseOutcome returns FAILED, and this check would
			// run with IsShuttingDown still false — committing a FAILED meta
			// that makes the next run advance to iteration N+1 instead of
			// replaying N. Pausing briefly lets the normal shutdown path land.
			if agentStatus == agentStatusFailed && sm != nil && waitForShutdownIntent(sm, shutdownDetectionGrace) {
				endInterruptedSession()
				return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
			}

			if isFeatureInterrupted(cfg.FeatureStore, cfg.Feature.ID) || stoppedForFeatureInterrupt(sess) {
				endInterruptedSession()
				return &LoopResult{FinalStatus: "interrupted", Iterations: i}, nil
			}

			// Crash resume: the provider process died mid-turn without
			// completing the iteration (a completed one is reclassified
			// SUCCESS by the waiter). For providers that can resume their
			// native session, give the same conversation one fresh process to
			// finish or report state before charging the iteration as FAILED.
			// An explicit terminal error is not a crash: replaying its input
			// can only hide the diagnostic or repeat the same failed request.
			if agentStatus == agentStatusFailed && waitResult.Err == nil &&
				!hasCommittedPhaseOutcome(iterDir, feature.PhaseImplement, roleImplementer) {
				if resumeID := providerSessionID(sess); resumeID != "" {
					// Account the dead session before replacing it.
					deadCost := extractSessionCost(sess)
					cfg.Observer.SessionEnded(implSessionCtx, "implement", sessionID, cfg.RepoName, toSessionUsage(deadCost, sess), time.Since(iterStart), sessionErrFromLogicalAgentStatus(agentStatus, sess))
					_ = accumulateSessionCostToFeature(cfg.FeatureStore, cfg.Feature.ID, "implement", deadCost, sessionCostMetadata{
						SessionID:     sessionID,
						ObserverPhase: "implement",
						RepoName:      cfg.RepoName,
						RunNumber:     sessionRunNumber(sess),
					})
					appendIterationLog(aggregateLogPath, i, sess.MessageLog().Text())

					resumeSessionID := sessionID + "-resume"
					resumeSess, resumeOpts, resumeErr := startCrashResumeSession(cfg, sm, implBuildOpts, resumeID, resumeSessionID, i, iterDir, permRepoName)
					if resumeErr == nil {
						sess, sessOpts = resumeSess, resumeOpts
						sessionID = resumeSessionID
						implSessionCtx = iterCtx.Child()
						cfg.Observer.SessionStarted(implSessionCtx, "implement", sessionID, sessOpts.ProviderName, sessionConfig.Model, cfg.RepoName, string(sessionConfig.EffectiveEffort), string(sessionConfig.EffortSource))
						implTracker.install(sess, implSessionCtx, "implement", sessionID)

						waitResult = WaitForPhaseOutcome(sess, implWaitOptions(sess, implSessionCtx, sessionID))
						agentStatus = waitResult.Status
						recordAnswers()
						if agentStatus == agentStatusFailed && sm != nil && waitForShutdownIntent(sm, shutdownDetectionGrace) {
							endInterruptedSession()
							return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
						}
						if isFeatureInterrupted(cfg.FeatureStore, cfg.Feature.ID) || stoppedForFeatureInterrupt(sess) {
							endInterruptedSession()
							return &LoopResult{FinalStatus: "interrupted", Iterations: i}, nil
						}
					}
				}
			}

			duration = time.Since(iterStart)

			// Read cost from session's ResultMessage
			cost = extractSessionCost(sess)
			cfg.Observer.SessionEnded(implSessionCtx, "implement", sessionID, cfg.RepoName, toSessionUsage(cost, sess), time.Since(iterStart), sessionErrFromLogicalAgentStatus(agentStatus, sess))
			emitLargeCodexCommandOutputEvents(cfg.Observer, implSessionCtx, "implement", sessionID, cfg.RepoName, sess.ProviderName(), i, logPath)

			// Read output from message log
			output := sess.MessageLog().Text()

			// Append iteration output to aggregate log so the desktop app log viewer works
			appendIterationLog(aggregateLogPath, i, output)

			// Build iteration metadata from the logical agent result, not
			// the process status after Stop(). Multi-turn providers such as
			// Codex can report SUCCESS and then exit non-zero during
			// intentional cleanup.
			exitCode = exitCodeFromAgentStatus(agentStatus)
		}

		meta := iterationMeta{
			Iteration:    i,
			StartedAt:    iterStart,
			Duration:     duration,
			ExitCode:     exitCode,
			AgentStatus:  agentStatus,
			MadeProgress: madeProgress,
			CostUSD:      cost.TotalCostUSD,
			Context:      iterationContextMeta(sess, waitResult.Handoff),
		}

		// Per-round commit: fire as soon as the round's session has fully
		// ended (including any crash-resume replacement session) and ended
		// with a semantic outcome. The skipImplement resume branch also
		// lands here with agentStatus=SUCCESS, absorbing a crashed round's
		// uncommitted changes into its own commit. FAILED and
		// protocol-violation rounds do not commit; their partial work is
		// absorbed by the next round, mirroring the crash-recovery policy.
		// An accepted handoff ends the round whatever the session's outcome,
		// so its edits commit and reach the review the gate may still owe.
		if asked := gatePending(gate); asked != nil && asked.choice() == handoffAccept {
			agentStatus, waitResult.Err = agentStatusSuccess, nil
		}
		if agentStatus == agentStatusSuccess {
			roundCommits.semanticSessions = true
			if cfg.RoundCommitHook != nil {
				input := RoundCommitInput{
					FeatureID:            cfg.Feature.ID,
					PhaseNumber:          cfg.Feature.CurrentRoadmapPhase,
					TotalPhases:          cfg.Feature.TotalRoadmapPhases,
					PhaseType:            cfg.Feature.RoadmapPhaseType,
					Iteration:            i,
					Kind:                 RoundCommitImplement,
					FixNumber:            roundFixNumber,
					FirstImplementCommit: roundFirstImplement,
					Repos:                implementRoundCommitRepos(cfg),
				}
				if roundIsFix {
					input.Kind = RoundCommitFix
					input.FirstImplementCommit = false
				}
				if err := cfg.RoundCommitHook(input); err != nil {
					// The session reached semantic completion; persist its
					// iteration record before failing the phase so the
					// durable history (and the meta-scan round trackers on
					// resume) matches what the live run produced. The review
					// gate never runs, so ReviewStatus stays empty.
					_ = am.writeMeta(iterDir, meta)
					_ = am.writeSummary(summaryPath, meta)
					cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "round_commit_error")
					return nil, fmt.Errorf("committing implementation round %d: %w", i, err)
				}
			}
		}

		// Accumulate iteration cost into the latest active timing key rather
		// than the initial config snapshot, which may be stale after phase
		// transitions such as plan -> implement.
		_ = accumulateSessionCostToFeature(cfg.FeatureStore, cfg.Feature.ID, "implement", cost, sessionCostMetadata{
			SessionID:     sessionID,
			ObserverPhase: "implement",
			RepoName:      cfg.RepoName,
			RunNumber:     sessionRunNumber(sess),
		})

		// A pending handoff is settled by the user's answer, whatever the
		// asking session's outcome; without one it stays pending.
		if asked := gatePending(gate); asked != nil {
			switch choice := asked.choice(); {
			case choice == handoffAccept && !gate.changedSinceReview():
				gate.resolveHandoff(handoffAccept)
				meta.Handoff = reviewHandoffAccepted
			case choice == handoffStop:
				gate.resolveHandoff(handoffStop)
				meta.Handoff = reviewHandoffStopped
				meta.ReviewStatus = reviewChangesRequested.String()
				carryOpenFindings(iterDir, gate.openFindings(reviewerFeedback))
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), finalStatusStopped)
				return &LoopResult{FinalStatus: finalStatusStopped, Iterations: i, LastError: asked.Reason}, nil
			// Accepted code that changed since the last review is reviewed
			// first, as after guidance.
			case choice == handoffAccept, choice == handoffContinue && agentStatus == agentStatusSuccess && waitResult.Err == nil:
				gate.resolveHandoff(handoffContinue)
				meta.Handoff = reviewHandoffContinued
			default:
				meta.ReviewStatus = reviewChangesRequested.String()
				carryOpenFindings(iterDir, gate.openFindings(reviewerFeedback))
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), finalStatusStopped)
				return &LoopResult{FinalStatus: finalStatusStopped, Iterations: i, LastError: gate.parkReason(asked, agentStatus, waitResult.Err)}, nil
			}
		}

		// Handle based on agent status
		if waitResult.Err != nil {
			_ = am.writeMeta(iterDir, meta)
			_ = am.writeSummary(summaryPath, meta)
			cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), agentStatus)
			return nil, fmt.Errorf("waiting for implementer outcome: %w", waitResult.Err)
		}
		if agentStatus == agentStatusProtocolViolation {
			violations := waitResult.ProtocolViolations
			if len(violations) == 0 {
				violations = completionIntentViolations(rootCompletionIntent(sess), nil)
			}
			lastErr := formatProtocolViolationError(roleImplementer, iterDir, violations)
			if done := recordProtocolViolationIteration(am, summaryPath, iterDir, aggregateLogPath, &meta, i, cfg, iterCtx, cost, iterStart, violations, lastErr, &consecutiveFailures, &reviewerFeedback, roundCommits); done != nil {
				return done, nil
			}
			continue
		}

		if agentStatus == agentStatusSuccess {
			// RETRY: skip the review gate entirely; the committed outcome
			// says the iteration is intentionally partial. The next loop
			// iteration starts fresh from the progress notes (no reviewer
			// feedback — RETRY is not a rejection).
			if committedRetry(iterDir) {
				madeProgress = pt.observeRetryOutcome(worktreeStateFingerprint(context.Background(), cfg.CommandRunner, implementWorktreePaths(cfg)))
				meta.ReviewStatus = "skipped_retry"
				meta.AgentStatus = "RETRY"
				meta.MadeProgress = madeProgress
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				consecutiveFailures = 0
				// Don't re-inject the full feedback (the RETRY iteration may
				// have partially addressed it), but don't drop it either —
				// the progress notes are not guaranteed to carry every
				// finding. Point the next iteration at the on-disk feedback
				// so it re-verifies what remains.
				reviewerFeedback = retryReviewFeedbackReminder(cfg.ArtifactDir, lastChangesRequestedIter)
				if pt.consecutiveNoProgress() >= cfg.MaxConsecNoProgress {
					cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "retry")
					return &LoopResult{
						FinalStatus: "safety_rail",
						Iterations:  i,
						LastError:   fmt.Sprintf("no progress for %d consecutive iterations", pt.consecutiveNoProgress()),
					}, nil
				}
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "retry")
				continue
			}

			// Phase-exit gate: mechanical exit facts re-verified at every
			// success exit before the loop returns review_passed. Violations
			// route back to the implementer as a fix round; nil result means
			// the gate passed.
			gateFixRound := func(gateFeedback string) *LoopResult {
				meta.MadeProgress = observeVerifiedImplementationOutcome(pt, phaseExitGateBlockers(gateFeedback), cfg)
				meta.ReviewStatus = reviewChangesRequested.String()
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				consecutiveFailures = 0
				reviewerFeedback = gateFeedback
				roundCommits.changesRequested++
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "phase_exit_gate")
				if pt.consecutiveNoProgress() >= cfg.MaxConsecNoProgress {
					return &LoopResult{
						FinalStatus: "safety_rail",
						Iterations:  i,
						LastError:   fmt.Sprintf("no progress for %d consecutive iterations", pt.consecutiveNoProgress()),
					}
				}
				return nil
			}

			// Fall through: SUCCESS — run the review gate.
			if cfg.SkipIterationReview {
				// Medium/Large: skip per-iteration review, rely on Final Review.
				if gateFeedback := phaseExitGateFeedback(cfg); gateFeedback != "" {
					if rail := gateFixRound(gateFeedback); rail != nil {
						return rail, nil
					}
					continue
				}
				meta.MadeProgress = observeVerifiedImplementationOutcome(pt, 0, cfg)
				meta.ReviewStatus = reviewStatusSkipped
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				consecutiveFailures = 0
				return &LoopResult{
					FinalStatus: finalStatusReviewPassed,
					Iterations:  i,
				}, nil
			}

			// A fix iteration that changed nothing and recorded no decision
			// would only repeat the open findings: ask the user instead.
			if gate.awaitingFix() && !gate.decided() && !gate.changedSinceReview() {
				findings := gate.openFindings(reviewerFeedback)
				h := reviewHandoff{
					Reason:    fmt.Sprintf("Fix iteration %d made no code changes, so another review round would repeat the same findings.", i),
					Findings:  findings,
					FixerNote: implementerNote,
				}
				if err := gate.raiseHandoff(i, iterDir, h); err != nil {
					return nil, err
				}
				carryOpenFindings(iterDir, findings)
				meta.Handoff = reviewHandoffAsked
				meta.ReviewStatus = reviewChangesRequested.String()
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				consecutiveFailures = 0
				lastChangesRequestedIter = i
				roundCommits.changesRequested++
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "review_handoff")
				continue
			}

			// Moonshot: run per-iteration review gate.
			//
			// Before starting, re-check interruption state. The implement
			// session may have finished right as a shutdown was initiated;
			// starting a review session at that point wastes tokens and
			// races the shutdown, with the review typically coming back as
			// FAILED — which used to get serialized into meta.yaml and
			// advance the restart cursor to N+1. Re-check here and exit
			// cleanly instead. The harness receipt from the implement phase
			// stays on disk, so restart will route through the skipImplement
			// branch above and resume the review for
			// iteration N — exactly the expected behavior.
			if sm != nil && sm.IsShuttingDown() {
				return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
			}
			if isFeatureInterrupted(cfg.FeatureStore, cfg.Feature.ID) {
				return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
			}

			setReviewingGate(cfg, true)
			if cfg.OnReviewingChange != nil {
				cfg.OnReviewingChange(true)
			}

			// Run review gate with observability context
			reviewCtx := iterCtx.Child()
			cfg.Observer.ReviewStarted(reviewCtx, i)
			reviewStart := time.Now()
			reviewSessionConfig, resolveErr := resolveImplementSessionConfig(cfg, llm.PhaseReview)
			if resolveErr != nil {
				return nil, fmt.Errorf("resolving review session configuration for iteration %d: %w", i, resolveErr)
			}
			reviewCfg := cfg
			reviewCfg.ReviewModel = reviewSessionConfig.Model
			reviewCfg.ReviewEffectiveEffort = reviewSessionConfig.EffectiveEffort
			reviewCfg.ReviewEffortSource = reviewSessionConfig.EffortSource
			reviewCfg.AskingClause = reviewSessionConfig.AskingClause
			reviewCfg.CompletionTool = reviewSessionConfig.CompletionTool
			reviewState := currentRepoState(gate.repos)
			codeChanged := gate.changedSinceReview()
			reviewStatus, feedback, verdicts, reviewErr := runReviewGate(reviewCfg, sm, i, iterDir, reviewCtx, gate, reviewState, codeChanged)
			cfg.Observer.ReviewCompleted(reviewCtx, i, reviewStatus.String(), time.Since(reviewStart))

			// Clear the reviewing flag
			setReviewingGate(cfg, false)
			if cfg.OnReviewingChange != nil {
				cfg.OnReviewingChange(false)
			}

			// App shutdown during review must NOT serialize iteration-N's
			// meta.yaml as FAILED (same rationale as the implement-phase
			// shutdown check above). Without this, restart would see
			// iteration-N as "complete with review failed" and advance to
			// N+1, even though the review never ran to completion. Leaving
			// meta.yaml unwritten lets LatestIteration stop at N-1 and the
			// skipImplement check above find the harness receipt, routing
			// restart back to iteration N for review only.
			// Uses the same grace-period detection as the implement path.
			if (reviewErr != nil || reviewStatus == reviewFailed) && sm != nil && waitForShutdownIntent(sm, shutdownDetectionGrace) {
				return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
			}
			if isFeatureInterrupted(cfg.FeatureStore, cfg.Feature.ID) {
				return &LoopResult{FinalStatus: "interrupted", Iterations: i - 1}, nil
			}

			if reviewErr != nil {
				if isProtocolViolationError(reviewErr) && !isProviderUsageLimitError(reviewErr) {
					consecutiveFailures++
					if strings.TrimSpace(feedback) == "" {
						feedback = fmt.Sprintf("Review helper protocol violation: %v", reviewErr)
					}
					reviewerFeedback = feedback
					lastChangesRequestedIter = i
					roundCommits.changesRequested++
					meta.AgentStatus = agentStatusProtocolViolation
					meta.ReviewStatus = reviewChangesRequested.String()
					_ = am.writeMeta(iterDir, meta)
					_ = am.writeSummary(summaryPath, meta)
					cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), BoundedHelperStatusProtocolViolation)
					if consecutiveFailures >= cfg.MaxConsecFails {
						return &LoopResult{
							FinalStatus: BoundedHelperStatusProtocolViolation,
							Iterations:  i,
							LastError:   reviewErr.Error(),
						}, nil
					}
					continue
				}
				// The review never produced a verdict (helper/API failure) —
				// that is not reviewer feedback, and dispatching it to the
				// implementer would burn an iteration on unactionable text.
				// Leave meta.yaml unwritten: the completion receipt stays on
				// disk, so on resume LatestIteration stops at i-1 and the
				// skipImplement branch re-runs the review for this iteration.
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "review_error")
				return &LoopResult{
					FinalStatus: "review_error",
					Iterations:  i - 1,
					LastError:   fmt.Sprintf("review did not complete: %v; resume to re-run the review for iteration %d", reviewErr, i),
				}, nil
			}

			gate.recordReview(i, verdicts, reviewState, codeChanged)
			meta.AxisVerdicts, meta.ReviewHeads, meta.ReviewDirt, meta.CodeChanged = verdicts, reviewState.Heads, reviewState.Dirt, codeChanged

			switch reviewStatus {
			case ReviewApproved:
				// Phase-exit gate: an approving review does not override
				// violated mechanical exit facts.
				// An approving review does not override violated mechanical
				// exit facts.
				if gateFeedback := phaseExitGateFeedback(cfg); gateFeedback != "" {
					if rail := gateFixRound(gateFeedback); rail != nil {
						return rail, nil
					}
					continue
				}
				meta.MadeProgress = observeVerifiedImplementationOutcome(pt, 0, cfg)
				meta.ReviewStatus = reviewStatus.String()
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				consecutiveFailures = 0
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), finalStatusReviewPassed)
				return &LoopResult{
					FinalStatus: finalStatusReviewPassed,
					Iterations:  i,
				}, nil
			case reviewChangesRequested:
				meta.MadeProgress = observeVerifiedImplementationOutcome(pt, countBlockingReviewFindings(feedback), cfg)
				meta.ReviewStatus = reviewStatus.String()
				// An axis that keeps requesting changes hands off to the user;
				// the next implement session asks. The no-progress rail, when
				// it trips in the same round, still wins.
				railTripped := pt.consecutiveNoProgress() >= cfg.MaxConsecNoProgress
				if axis, stalled := gate.history.stalledAxis(gate.axes); stalled && !railTripped {
					h := reviewHandoff{
						Reason:    fmt.Sprintf("The %s axis requested changes in %d consecutive rounds.", axis.Name, axisStallLimit),
						Findings:  feedback,
						FixerNote: gate.latestNote(i),
					}
					if err := gate.raiseHandoff(i, iterDir, h); err != nil {
						return nil, err
					}
					meta.Handoff = reviewHandoffAsked
				}
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				consecutiveFailures = 0
				reviewerFeedback = feedback
				lastChangesRequestedIter = i
				roundCommits.changesRequested++
				// Check no-progress safety rail
				if railTripped {
					cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "changes_requested")
					return &LoopResult{
						FinalStatus: "safety_rail",
						Iterations:  i,
						LastError:   fmt.Sprintf("no progress for %d consecutive iterations", pt.consecutiveNoProgress()),
					}, nil
				}
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "changes_requested")
				continue
			default:
				meta.MadeProgress = pt.observeUnverifiedOutcome()
				meta.ReviewStatus = reviewStatus.String()
				_ = am.writeMeta(iterDir, meta)
				_ = am.writeSummary(summaryPath, meta)
				consecutiveFailures = 0
				reviewerFeedback = "Review produced no clear result. Please verify your changes."
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), "review_unclear")
				continue
			}
		} else {
			// Agent exited with error (API_ERROR or failure).
			// Preserve reviewerFeedback so the next iteration still sees
			// unaddressed review findings from the last successful review.
			consecutiveFailures++

			meta.AgentStatus = "FAILED"
			_ = am.writeMeta(iterDir, meta)
			_ = am.writeSummary(summaryPath, meta)

			// Check consecutive failure safety rail
			if consecutiveFailures >= cfg.MaxConsecFails {
				cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), agentStatus)
				return &LoopResult{
					FinalStatus: "safety_rail",
					Iterations:  i,
					LastError:   fmt.Sprintf("%d consecutive agent failures", consecutiveFailures),
				}, nil
			}
			cfg.Observer.IterationEnded(iterCtx, i, toSessionUsage(cost), time.Since(iterStart), agentStatus)
		}
	}

	return &LoopResult{
		FinalStatus: "max_iterations",
		Iterations:  cfg.MaxIterations,
		LastError:   "reached maximum iteration count",
	}, nil
}

// crashResumeMessageFragment is the stable fragment tests and log scans match
// on; keep crashResumeMessage in sync with it.
const crashResumeMessageFragment = "process terminated unexpectedly mid-turn"

// crashResumeMessage is the prompt for a crash-resume session. The resumed
// conversation already carries the full iteration context; this only explains
// the process boundary and re-anchors the completion protocol.
const crashResumeMessage = "Your previous process terminated unexpectedly mid-turn; this session resumes that conversation. " +
	"Reassess the repository and your artifacts: if the iteration's work is already complete, write any missing " +
	"required artifacts, run the artifact preflight if your instructions include one, and request completion using the phase's declared protocol; otherwise update progress " +
	"and continue from where you left off."

// providerSessionID returns the provider-native session identifier for a
// session handle, "" when the handle does not expose one. SessionID is not
// part of ports.SessionView, so it is probed as an optional interface.
func providerSessionID(sess ports.SessionView) string {
	if p, ok := sess.(interface{ SessionID() string }); ok {
		return p.SessionID()
	}
	return ""
}

// startCrashResumeSession starts a fresh provider process that resumes the
// provider-native session resumeID after the previous process died mid-turn.
// The iteration's response.txt is opened in append mode so the dead session's
// streamed output is preserved.
func startCrashResumeSession(cfg ImplementConfig, sm ports.SessionManager, buildOpts BuildSessionOpts, resumeID, sessionID string, iteration int, iterDir, permScope string) (ports.SessionHandle, *ports.SessionOpts, error) {
	buildOpts.ResumeSessionID = resumeID
	buildOpts.Prompt = crashResumeMessage
	command, env, sessOpts, err := cfg.BuildSession(buildOpts)
	if err != nil {
		return nil, nil, fmt.Errorf("building crash-resume session: %w", err)
	}
	sessOpts = enableTurnContinuation(sessOpts)
	if cfg.EffectiveEffort != "" {
		sessOpts.EffectiveEffort = cfg.EffectiveEffort
		sessOpts.EffortSource = cfg.EffortSource
	}
	sessOpts.Iteration = iteration
	sessOpts.RunNumber = cfg.Feature.ActiveRun
	sessOpts.PermCacheScope = permScope
	sessOpts.StderrPath = filepath.Join(iterDir, "stderr-resume.log")

	startSession := resolveSessionStartFunc(cfg.SessionStartFunc, sm)
	sess, err := startSession(sessionID, cfg.Feature.ID, feature.PhaseImplement, command, cfg.WorkDir, env, sessOpts)
	if err != nil {
		return nil, nil, fmt.Errorf("starting crash-resume session: %w", err)
	}
	if logFile, logErr := os.OpenFile(filepath.Join(iterDir, "response.txt"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); logErr == nil {
		sess.SetLogFile(logFile)
	}
	return sess, sessOpts, nil
}

func formatProtocolViolationError(role Role, iterDir string, violations []ProtocolViolation) string {
	reason := joinProtocolViolations(violations)
	if strings.TrimSpace(reason) == "" {
		reason = "root outcome or required artifacts were invalid"
	}
	return fmt.Sprintf("protocol violation: %s @ %s: %s", role, iterDir, reason)
}

func formatContractViolationFeedback(role Role, violations []ProtocolViolation) string {
	var b strings.Builder
	for _, v := range violations {
		fmt.Fprintf(&b, "- **Critical**: %s: %s\n", v.Artifact, v.Reason)
	}
	return formatStructuredReviewFeedback(
		fmt.Sprintf("Implementation Review — %s contract violation", role),
		strings.TrimSpace(b.String()),
		"",
		reviewChangesRequested,
	)
}

// harnessVerdictPrefix tags the harness's own verdict for a turn in the
// transcript. The provider's [result] line carries only its own subtype, so a
// rejected turn otherwise reads as a success.
const harnessVerdictPrefix = "[harness] "

// appendHarnessVerdict records the rejection next to the provider transcript,
// in both the iteration response log and the aggregate log.
func appendHarnessVerdict(iterDir, aggregateLogPath string, violations []ProtocolViolation) {
	reason := joinProtocolViolations(violations)
	if strings.TrimSpace(reason) == "" {
		reason = "root outcome or required artifacts were invalid"
	}
	line := fmt.Sprintf("%s%s: %s\n", harnessVerdictPrefix, agentStatusProtocolViolation, reason)
	paths := []string{filepath.Join(iterDir, "response.txt")}
	if strings.TrimSpace(aggregateLogPath) != "" {
		paths = append(paths, aggregateLogPath)
	}
	for _, path := range paths {
		f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			continue
		}
		_, _ = f.WriteString(line)
		_ = f.Close()
	}
}

func recordProtocolViolationIteration(
	am *artifactManager,
	summaryPath string,
	iterDir string,
	aggregateLogPath string,
	meta *iterationMeta,
	iteration int,
	cfg ImplementConfig,
	iterCtx observe.SpanContext,
	cost sessionCost,
	iterStart time.Time,
	violations []ProtocolViolation,
	lastErr string,
	consecutiveFailures *int,
	reviewerFeedback *string,
	roundCommits *implementRoundCommitTracker,
) *LoopResult {
	*consecutiveFailures = *consecutiveFailures + 1
	feedback := formatContractViolationFeedback(roleImplementer, violations)
	_ = os.WriteFile(filepath.Join(iterDir, "review-feedback.md"), []byte(feedback), 0o644)
	appendHarnessVerdict(iterDir, aggregateLogPath, violations)
	meta.AgentStatus = "PROTOCOL_VIOLATION"
	meta.ReviewStatus = agentStatusChangesRequested
	_ = am.writeMeta(iterDir, *meta)
	_ = am.writeSummary(summaryPath, *meta)
	*reviewerFeedback = feedback
	// The persisted CHANGES_REQUESTED review status drives the next round's
	// fix-round labeling; keep the live counter in lockstep so a crash
	// resume (which counts metas) labels rounds identically.
	roundCommits.changesRequested++
	cfg.Observer.IterationEnded(iterCtx, iteration, toSessionUsage(cost), time.Since(iterStart), BoundedHelperStatusProtocolViolation)
	if *consecutiveFailures >= cfg.MaxConsecFails {
		return &LoopResult{FinalStatus: BoundedHelperStatusProtocolViolation, Iterations: iteration, LastError: lastErr}
	}
	return nil
}

// retryReviewFeedbackReminder builds the reviewer-feedback text carried into
// iterations that follow a RETRY. Re-injecting the full CHANGES_REQUESTED
// feedback every iteration is wasteful — some findings may already be
// addressed — but dropping it entirely trusts the progress notes to have
// captured every finding, which is not guaranteed.
// Instead, point the implementer at the on-disk feedback so it re-reads and
// re-verifies what remains in its own context. Returns "" when no reviewed
// iteration precedes the RETRY or its feedback file is gone.
func retryReviewFeedbackReminder(artifactDir string, reviewedIter int) string {
	if reviewedIter <= 0 {
		return ""
	}
	path := filepath.Join(artifactDir, fmt.Sprintf("iteration-%02d", reviewedIter), "review-feedback.md")
	if _, err := os.Stat(path); err != nil {
		return ""
	}
	return fmt.Sprintf("The iteration %d review requested changes, and the intervening RETRY iteration(s) may not have addressed every finding. Re-read the full feedback at %s and verify each finding against the current tree; the progress notes alone are not authoritative for what remains. Do not declare SUCCESS while any finding is unaddressed.", reviewedIter, path)
}

// committedRetry reports whether the iteration's committed outcome asks
// for another pass.
func committedRetry(iterDir string) bool {
	receipt, err := readCompletionReceipt(iterDir)
	return err == nil && receipt.Status == llm.CompletionIntentRetry
}

func observeVerifiedImplementationOutcome(pt *progressTracker, blockers int, cfg ImplementConfig) bool {
	worktreeFP := worktreeStateFingerprint(context.Background(), cfg.CommandRunner, implementWorktreePaths(cfg))
	return pt.observeVerifiedOutcomeWithWorktree(blockers, worktreeFP)
}

// implementWorktreePaths returns the repo paths whose git state evidences
// implementation progress: each feature repo's edit surface (repoEditPath),
// falling back to the session work dir for repo-less configurations.
func implementWorktreePaths(cfg ImplementConfig) []string {
	if cfg.Feature != nil && len(cfg.Feature.Repos) > 0 {
		paths := make([]string, 0, len(cfg.Feature.Repos))
		for _, r := range cfg.Feature.Repos {
			if p := repoEditPath(r); p != "" {
				paths = append(paths, p)
			}
		}
		return paths
	}
	if cfg.WorkDir != "" {
		return []string{cfg.WorkDir}
	}
	return nil
}

func isFailureBudgetAgentStatus(status string) bool {
	return status == agentStatusFailed || status == agentStatusProtocolViolation
}

func exitCodeFromAgentStatus(status string) int {
	if status == agentStatusSuccess {
		return 0
	}
	return 1
}

func sessionErrFromLogicalAgentStatus(status string, sess ports.SessionView) error {
	switch status {
	case agentStatusSuccess:
		return nil
	case agentStatusProtocolViolation:
		return sessionErrFromAgentStatus(status)
	}
	if err := sessionErrFromStatus(sess); err != nil {
		return err
	}
	return sessionErrFromAgentStatus(status)
}

// runReviewGate runs the iteration's planned review round against the
// iteration. When it approves while earlier approvals predate later changes,
// those axes confirm once in a second round. The reviewers inspect the
// repository and iteration artifacts with their own tools rather than
// receiving the diff inline. The returned verdicts cover every axis that ran.
func runReviewGate(cfg ImplementConfig, sm ports.SessionManager, iteration int, iterDir string, reviewCtx observe.SpanContext, gate *phaseReviewGate, state repoState, changed bool) (reviewStatus, string, map[string]string, error) {
	plan := gate.plan(state)
	if len(plan) == 0 {
		return ReviewApproved, formatStructuredReviewFeedback("Implementation Review", "", "", ReviewApproved), nil, nil
	}
	reviewDir := filepath.Join(iterDir, "review")
	if err := os.MkdirAll(reviewDir, 0o755); err != nil {
		return reviewFailed, "", nil, fmt.Errorf("creating review helper directory: %w", err)
	}
	removeCompletionReceipt(reviewDir)

	parentFeedbackPath := filepath.Join(iterDir, "review-feedback.md")
	reviewStatus, feedback, verdicts, err := runImplementationReviewAxes(cfg, sm, iteration, iterDir, reviewDir, reviewCtx, gate.reviewInput(iteration, plan))
	if err == nil && reviewStatus == ReviewApproved {
		if confirm := gate.confirmPlan(iteration, verdicts, state, changed); len(confirm) > 0 {
			confirmDir := filepath.Join(reviewDir, confirmRoundDir)
			if mkErr := os.MkdirAll(confirmDir, 0o755); mkErr != nil {
				return reviewFailed, "", nil, fmt.Errorf("creating confirmation review directory: %w", mkErr)
			}
			var confirmVerdicts map[string]string
			reviewStatus, feedback, confirmVerdicts, err = runImplementationReviewAxes(cfg, sm, iteration, iterDir, confirmDir, reviewCtx, gate.reviewInput(iteration, confirm))
			for slug, verdict := range confirmVerdicts {
				verdicts[slug] = verdict
			}
		}
	}
	if strings.TrimSpace(feedback) != "" {
		_ = os.WriteFile(parentFeedbackPath, []byte(feedback), 0o644)
	}
	if err != nil {
		return reviewStatus, feedback, nil, fmt.Errorf("running review gate: %w", err)
	}
	return reviewStatus, feedback, verdicts, nil
}

// buildImplementPrompt constructs the per-call prompt for an implementation
// iteration. Role-internal artifact paths, resource catalogs, and static
// verification discovery live in the RoleSpec-backed system prompt and
// skills/implement/SKILL.md.
func buildImplementPrompt(planPath, designPath, exitCriteria, feedback, helpAnswers string, userAnswers []string, iteration int, repos []prompts.RepoView) string {
	return prompts.MustRender(prompts.TemplateImplementUser, implementUserInput{
		PlanPath:           planPath,
		DesignArtifactPath: designPath,
		Repos:              repos,
		ExitCriteria:       exitCriteria,
		Feedback:           feedback,
		HelpAnswers:        helpAnswers,
		UserAnswerPaths:    userAnswers,
		Iteration:          iteration,
	})
}

// buildHelpAnswers formats answered help requests into a string for the prompt.
func buildHelpAnswers(queue []feature.HelpRequest) string {
	var answers []string
	for _, h := range queue {
		if !h.Pending && h.Answer != "" {
			answers = append(answers, fmt.Sprintf("Q: %s\nA: %s", h.Question, h.Answer))
		}
	}
	return strings.Join(answers, "\n\n")
}

// maxAutoResumeAttempts caps how many consecutive CLI-truncated results
// we auto-resume before treating the turn as a protocol violation.
const maxAutoResumeAttempts = 3

// autoResumeMessage is the user-facing continuation sent to the session
// when the CLI truncated an invocation mid-work. It reminds the agent of
// the completion protocol so a genuinely-finished agent can exit cleanly.
const autoResumeMessage = `Continue where you left off. If the task is complete, validate any required artifacts and finish with the agentico-outcome tag specified in your instructions.`

func autoResumeMessageForSession(sess ports.SessionView) string {
	if phaseCompletionRequests(sess) != nil {
		return "Continue where you left off. Validate any required artifacts before calling `" + llm.CompletePhaseToolName +
			"` with an outcome allowed by your role contract. Ask any unresolved user question through `" + llm.AskUserToolName + "` and wait for the answer."
	}
	return autoResumeMessage
}

// backgroundTaskPollInterval is how often the waiter re-checks a session that
// ended its turn while background subagents were still running. Declared as
// var (not const) so tests can override it.
var backgroundTaskPollInterval = 2 * time.Second

// backgroundTaskQuietGrace is how long a session whose background tasks have
// all finished may stay quiet (no stdout) before the waiter concludes the CLI
// did not re-invoke the agent on its own and sends the auto-resume
// continuation.
var backgroundTaskQuietGrace = 15 * time.Second

// atomicDuration is a race-safe duration knob. Tests overwrite these
// package-level pacing values, and a background goroutine from an earlier
// test can still be inside WaitForPhaseOutcome reading one when the next
// test writes it, so unsynchronized plain vars are a data race under
// -race even though production never mutates them.
type atomicDuration struct{ v atomic.Int64 }

func newAtomicDuration(d time.Duration) *atomicDuration {
	var a atomicDuration
	a.v.Store(int64(d))
	return &a
}

func (d *atomicDuration) get() time.Duration { return time.Duration(d.v.Load()) }

// backgroundTaskStallGrace is how long live background tasks may stay silent
// (no novel stdout, which carries all task activity). With the root outcome
// already present, the waiter then stops the session — killing runaway
// monitors with the process group — and commits the outcome. Without an
// outcome, the parked root gets a check-in nudge instead. Var for tests.
var backgroundTaskStallGrace = newAtomicDuration(10 * time.Minute)

// backgroundTaskDeferralCeiling bounds a single parked wait for background
// tasks even while they keep producing output. With an outcome present it is
// the cleanup deadline; without one it only triggers a check-in nudge, so the
// root periodically looks at long-running work.
var backgroundTaskDeferralCeiling = newAtomicDuration(25 * time.Minute)

// backgroundTaskCheckInBudget is the backstop for a parked root without an
// outcome: the number of consecutive check-ins it may receive while no
// background task finishes. A check-in that goes unanswered, or is answered by
// another park, still counts; a finished task resets the count. Once spent,
// the next due check-in becomes a protocol violation instead. Three check-ins
// allow ~100 minutes of chatty tasks (four ceilings) or ~40 minutes of silent
// ones (four stall graces) without a single task finishing. Var for tests.
var backgroundTaskCheckInBudget = func() *atomic.Int64 {
	var v atomic.Int64
	v.Store(3)
	return &v
}()

// A yield parks the root while background tasks run. Root assistant output
// after that Result ends the parked turn. Keep the prior wait record for
// cleanup if the active turn emits an outcome while tasks are still running.
type backgroundTaskWait struct {
	first, latest time.Time
	seq           uint64
}

func (w *backgroundTaskWait) yield(sess ports.SessionView, now time.Time) {
	seq, _ := resultSequence(sess)
	if !w.first.IsZero() && seq <= w.seq {
		return
	}
	if w.first.IsZero() || (w.resumed(sess) && !rootCompletionIntent(sess).Found) {
		w.first = now
	}
	w.latest, w.seq = now, seq
}

func rootOutputAfterResult(sess ports.SessionView, seq uint64) bool {
	output, ok := sess.(ports.RootOutputSequencer)
	return ok && seq != 0 && output.RootOutputResultSeq() >= seq
}

func (w backgroundTaskWait) resumed(sess ports.SessionView) bool {
	return rootOutputAfterResult(sess, w.seq)
}

// The Result can reach the waiter after the root has already restarted and
// the background task count has fallen to zero.
func resumedAfterEndTurn(sess ports.SessionView, result *llm.ResultMessage) bool {
	if result == nil || result.StopReason != "end_turn" {
		return false
	}
	seq, _ := resultSequence(sess)
	return rootOutputAfterResult(sess, seq)
}

// Let the status path classify any newer Result before enforcing a prior
// yield's deadline or sending its fallback continuation.
func (w backgroundTaskWait) superseded(sess ports.SessionView) bool {
	seq, _ := resultSequence(sess)
	return seq > w.seq
}

func (w backgroundTaskWait) expired(now time.Time, hasOutcome bool) bool {
	limit := backgroundTaskDeferralCeiling.get()
	// Keep the original cleanup deadline once an outcome exists. Even a
	// loop that yields new results cannot buy more than one extra window.
	if hasOutcome {
		return now.Sub(w.first) >= limit
	}
	return now.Sub(w.latest) >= limit || now.Sub(w.first) >= 2*limit
}

// backgroundTaskCheckIns tracks the check-in nudges sent to a root that
// parked without an outcome while its background tasks were live. It spans
// parked waits: a nudge ends one wait (the root's reply counts as resumed) and
// a later park starts a fresh one, but the count only resets when a task
// finishes.
type backgroundTaskCheckIns struct {
	sent     int64
	finished int
	at       time.Time
}

// checkIn sends the parked root a check-in once its live tasks have been
// silent for the stall grace, or once the deferral ceiling has passed even if
// they are still producing output. Timing restarts after each check-in, so an
// unanswered one is repeated rather than resent every poll. It reports
// exhausted when the budget is spent (or the message cannot be delivered) and
// the waiter should record a protocol violation.
func (c *backgroundTaskCheckIns) checkIn(sess ports.SessionView, w backgroundTaskWait, now time.Time, silent time.Duration) (exhausted bool) {
	if finished := finishedBackgroundTasks(sess); finished > c.finished {
		c.finished, c.sent = finished, 0
	}
	ceiling, stall := backgroundTaskDeferralCeiling.get(), backgroundTaskStallGrace.get()
	// Silence before the park or before the last check-in does not count:
	// both are root activity the tasks' silence is measured against.
	sinceCheckIn := now.Sub(c.at)
	quiet := silent >= stall && now.Sub(w.latest) >= stall && sinceCheckIn >= stall
	if !(w.expired(now, false) && sinceCheckIn >= ceiling) && !quiet {
		return false
	}
	if c.sent >= backgroundTaskCheckInBudget.Load() {
		return true
	}
	c.sent++
	c.at = now
	return sess.SendUserMessage(backgroundTaskCheckInMessage(sess, w, now, silent >= stall)) != nil
}

// finishedBackgroundTasks counts delegated tasks that reached a terminal state.
func finishedBackgroundTasks(sess ports.SessionView) int {
	if sess == nil {
		return 0
	}
	finished := 0
	for _, activity := range sess.TaskActivities() {
		if !activity.IsRunning() {
			finished++
		}
	}
	return finished
}

// backgroundTaskCheckInMessage asks a parked root to look at its background
// tasks and decide: keep waiting, stop a stuck task, or finish.
func backgroundTaskCheckInMessage(sess ports.SessionView, w backgroundTaskWait, now time.Time, silent bool) string {
	started := w.first
	for _, activity := range sess.TaskActivities() {
		if activity.IsRunning() && !activity.StartedAt.IsZero() && activity.StartedAt.Before(started) {
			started = activity.StartedAt
		}
	}
	state := "are still running"
	if silent {
		state = "have produced no new output for " + checkInMinutes(backgroundTaskStallGrace.get())
	}
	finish := "finish with the agentico-outcome tag specified in your instructions"
	if phaseCompletionRequests(sess) != nil {
		finish = "finish by calling `" + llm.CompletePhaseToolName + "` with an outcome allowed by your role contract"
	}
	return fmt.Sprintf("Check-in: your background tasks have been running for %s and %s. Check on them now. If they are making progress, end your turn to keep waiting; stop any task that is stuck; if you already have what you need, %s.",
		checkInMinutes(now.Sub(started)), state, finish)
}

func checkInMinutes(d time.Duration) string {
	if d < time.Minute {
		return "under a minute"
	}
	if d < 2*time.Minute {
		return "1 minute"
	}
	return fmt.Sprintf("%d minutes", int(d/time.Minute))
}

// phaseOutcomeReclassifyInterval paces the fallback re-classification tick:
// a session whose terminal Result status was coalesced away or mis-delivered
// would otherwise wait forever, since Done never fires for multi-turn
// keep-alive sessions. Var for tests.
var phaseOutcomeReclassifyInterval = newAtomicDuration(45 * time.Second)

// novelActivitySilence returns a clock of how long the session has produced
// no novel output. LastStdoutAt is refreshed by any line, so a task that polls
// forever would reset every grace window; a window counts as silent unless
// stdout is recent *and* its content changed. Not safe for concurrent use.
func novelActivitySilence(sess ports.SessionView) func() time.Duration {
	activityDigest := sessionActivityDigest(sess)
	lastNovelActivity := time.Now()
	return func() time.Duration {
		if digest := sessionActivityDigest(sess); digest != activityDigest {
			activityDigest = digest
			lastNovelActivity = time.Now()
		}
		return max(time.Since(sess.LastStdoutAt()), time.Since(lastNovelActivity))
	}
}

// liveBackgroundTaskCounter is the optional session capability that reports
// running background subagents. Provider sessions that do not track them
// (or test doubles that predate the capability) simply never defer.
// liveBackgroundTasks returns the session's running background-subagent count.
func liveBackgroundTasks(sess ports.SessionView) int {
	if sess == nil {
		return 0
	}
	return sess.LiveBackgroundTaskCount()
}

func rootCompletionIntent(sess ports.SessionView) llm.CompletionIntent {
	if sess == nil {
		return llm.CompletionIntent{}
	}
	return sess.RootCompletionIntent()
}

func hasPendingRootQuestion(sess ports.SessionView) bool {
	return sess != nil && sess.HasPendingRootAskUserQuestion()
}

// rootOutcomeSignal returns the session's semantic-outcome notification
// channel, or nil for sessions without the capability — a nil channel simply
// makes the waiter's outcome arm dormant.
func rootOutcomeSignal(sess ports.SessionView) <-chan struct{} {
	if notifier, ok := sess.(ports.RootOutcomeNotifier); ok {
		return notifier.RootOutcomeCh()
	}
	return nil
}

func clearRootCompletionIntent(sess ports.SessionView) {
	if resetter, ok := sess.(ports.RootOutcomeResetter); ok {
		resetter.ClearRootCompletionIntent()
	}
}

func resultSequence(sess ports.SessionView) (uint64, bool) {
	if sequencer, ok := sess.(ports.ResultSequencer); ok {
		return sequencer.ResultSeq(), true
	}
	return 0, false
}

// activityDigestWindow is how many trailing message-log records feed the
// novelty digest. Comfortably larger than a poll loop's repeat cycle.
const activityDigestWindow = 8

// sessionActivityDigest fingerprints the distinct content of the session's
// recent message-log tail. A task loop printing the same output forever leaves
// it unchanged, so repetition counts as silence even though every line
// refreshes LastStdoutAt.
func sessionActivityDigest(sess ports.SessionView) string {
	if sess == nil {
		return ""
	}
	msgLog := sess.MessageLog()
	if msgLog == nil {
		return ""
	}
	texts := make([]string, 0, activityDigestWindow)
	for _, msg := range msgLog.LastN(activityDigestWindow) {
		if text := strings.TrimSpace(messageContentText(msg)); text != "" {
			texts = append(texts, text)
		}
	}
	slices.Sort(texts)
	texts = slices.Compact(texts)
	sum := sha256.New()
	for _, text := range texts {
		sum.Write([]byte(text))
		sum.Write([]byte{0})
	}
	return string(sum.Sum(nil))
}

// messageContentText renders the content of one log record for the novelty
// digest: timestamps and counters are deliberately excluded so identical output
// digests identically.
func messageContentText(msg llm.SDKMessage) string {
	var b strings.Builder
	blocks := [][]llm.ContentBlock{}
	if msg.Assistant != nil {
		blocks = append(blocks, msg.Assistant.Message.Content)
	}
	if msg.User != nil {
		blocks = append(blocks, msg.User.Message.Content)
	}
	for _, content := range blocks {
		for _, block := range content {
			switch {
			case block.IsText():
				b.WriteString(block.Text)
			case block.IsThinking():
				b.WriteString(block.Thinking)
			case block.IsToolUse():
				b.WriteString(block.Name)
				b.Write(block.Input)
			case block.IsToolResult():
				b.Write(block.Content)
			}
			b.WriteByte('\n')
		}
	}
	if msg.ToolProgress != nil {
		b.WriteString(msg.ToolProgress.ToolName)
		b.WriteString(msg.ToolProgress.Data)
	}
	return b.String()
}

func completionIntentViolations(intent llm.CompletionIntent, expectedArtifacts []string) []ProtocolViolation {
	if intent.Error != "" {
		return []ProtocolViolation{{Artifact: "agentico-outcome", Reason: intent.Error}}
	}
	if len(expectedArtifacts) == 0 {
		return []ProtocolViolation{{
			Artifact: "agentico-outcome",
			Reason:   "root agent ended the turn without exactly one structured completion outcome",
		}}
	}
	violations := make([]ProtocolViolation, 0, len(expectedArtifacts)+1)
	for _, artifact := range expectedArtifacts {
		if strings.TrimSpace(artifact) == "" {
			continue
		}
		violations = append(violations, ProtocolViolation{
			Artifact: artifact,
			Reason:   "required artifact was not committed by a valid root outcome",
		})
	}
	return append(violations, ProtocolViolation{
		Artifact: "agentico-outcome",
		Reason:   "root agent ended the turn without exactly one structured completion outcome",
	})
}

func protocolViolationArtifacts(violations []ProtocolViolation) []string {
	seen := make(map[string]struct{}, len(violations))
	artifacts := make([]string, 0, len(violations))
	for _, violation := range violations {
		artifact := strings.TrimSpace(violation.Artifact)
		if artifact == "" {
			continue
		}
		if _, ok := seen[artifact]; ok {
			continue
		}
		seen[artifact] = struct{}{}
		artifacts = append(artifacts, artifact)
	}
	return artifacts
}

// maxFinishOrViolateNudges caps how many times a session that ended its turn
// without a valid root outcome is nudged to finish on the same live session
// before the turn is counted as a protocol violation.
const maxFinishOrViolateNudges = 2

// finishOrViolateNudgeFragment is a stable substring present in every
// finish-or-violate nudge. Tests match on it to detect the nudge without
// coupling to the full prompt wording.
const finishOrViolateNudgeFragment = "do not re-investigate"

// formatFinishOrViolateNudge builds the single-purpose continuation sent when a
// session ended its turn without a committable root outcome.
func formatFinishOrViolateNudge(missing []string) string {
	if len(missing) == 0 {
		return `You ended your turn without a valid completion outcome. Finish any required artifacts, run the artifact preflight if your instructions include one, then emit the agentico-outcome tag specified in your instructions. Do not start new work, ` + finishOrViolateNudgeFragment + ", and use AskUserQuestion only if the task is genuinely blocked on the user."
	}
	return fmt.Sprintf(`You ended your turn without a committable completion outcome. Still invalid or missing: %s. Fix only those artifacts, rerun the artifact preflight if your instructions include one, then emit the agentico-outcome tag specified in your instructions. Do not start new work, %s, and use AskUserQuestion only if the task is genuinely blocked on the user.`,
		strings.Join(missing, ", "), finishOrViolateNudgeFragment)
}

// decideFinishOrViolate sends one bounded completion-protocol nudge to the
// same live session after a clean provider turn that carried no committable
// root outcome.
func decideFinishOrViolate(sess ports.SessionView, disposition llm.TurnDisposition, nudges *int, missing []string) bool {
	if disposition != llm.TurnProtocolViolation || phaseCompletionRequests(sess) != nil {
		return false
	}
	return sendCompletionNudge(sess, nudges, formatFinishOrViolateNudge(missing))
}

// sendCompletionNudge delivers one completion-protocol correction to the live
// session, bounded by the shared finish-or-violate budget.
func sendCompletionNudge(sess ports.SessionView, nudges *int, message string) bool {
	if *nudges >= maxFinishOrViolateNudges {
		return false
	}
	*nudges++
	if err := sess.SendUserMessage(message); err != nil {
		return false
	}
	return true
}

// A correction preserves the rejection reasons and the current completion
// instructions, including any explicit context handoff.
func formatCommitViolationNudge(violations []ProtocolViolation, retryAllowed bool) string {
	var reasons strings.Builder
	for _, violation := range violations {
		artifact := strings.TrimSpace(violation.Artifact)
		if artifact == "" {
			artifact = "agentico-outcome"
		}
		fmt.Fprintf(&reasons, "- %s: %s\n", artifact, violation.Reason)
	}
	outcome := "the agentico-outcome tag specified in your instructions"
	roleNote := ""
	if !retryAllowed {
		outcome = `one <agentico-outcome>{"status":"success"}</agentico-outcome> tag`
		roleNote = ` "retry" is not a valid outcome for your role: record requested changes or findings in your role's artifacts (for reviewers, the feedback verdict), then emit success to complete your assignment.`
	}
	return fmt.Sprintf(`Your completion outcome was rejected:
%s
Fix only what is listed, rerun the artifact preflight if your instructions include one, then emit %s.%s Do not start new work, %s, and use AskUserQuestion only if the task is genuinely blocked on the user.`,
		strings.TrimRight(reasons.String(), "\n"), outcome, roleNote, finishOrViolateNudgeFragment)
}

const (
	agentStatusSuccess           = "SUCCESS"
	agentStatusFailed            = "FAILED"
	agentStatusAPIError          = "API_ERROR"
	agentStatusProtocolViolation = "PROTOCOL_VIOLATION"
	agentStatusChangesRequested  = "CHANGES_REQUESTED"
	agentStatusApproved          = "APPROVED"
)

// minContextHandoffWindowTokens disables the implementation wind-down nudge
// for smaller context windows. Those models benefit less from a proactive
// handoff because the prompt itself consumes meaningful remaining context.
const minContextHandoffWindowTokens = 1_000_000

// defaultContextHandoffThresholdPct is the context-window utilization
// (percent) at which WaitForPhaseOutcome nudges the agent to wrap up cleanly for
// providers without a provider-specific override. The default is chosen well
// below the Claude CLI's auto-compact trigger (~85%) so the agent has headroom
// to write a handoff and emit a structured retry outcome before the CLI would
// otherwise compact and lose working memory.
const defaultContextHandoffThresholdPct = 60

const largeCommandOutputThresholdChars = 20_000

// contextHandoffPollInterval is how often the implementation waiter samples
// session.ContextPercentage() to decide whether to send the handoff message.
// Declared as var (not const) so tests can override it without a flag plumb.
var contextHandoffPollInterval = 2 * time.Second

// contextHandoffMessageBody is the instruction template injected when the
// session's context utilization first crosses its provider-specific threshold.
// A fresh iteration will pick up from the updated progress notes with a
// clean context, so the agent should stop taking new work, leave a good
// handoff, and end with the retry outcome so the harness skips the review
// gate and routes straight to the next iteration.
const contextHandoffMessageBody = `Wind this iteration down now so the next iteration can resume with a fresh context; the outer loop will spawn a new session that reads your progress notes.

Do this, in order:

1. Do NOT start new implementation work or new substantial tool calls.
2. Update progress.md with short notes a fresh session can pick up from: what was done, what is left, and anything surprising.
3. %s so the harness skips review and starts the next iteration with no reviewer feedback. Do not create or edit ` + "`" + `phase_complete` + "`" + `; the harness writes the receipt after validation.`

type contextSnapshot struct {
	Pct            int
	ThresholdPct   int
	TotalTokens    int
	WindowTokens   int
	BaselineTokens int
}

// PhaseOutcomeWaitOptions configures the provider-neutral autonomous-turn
// completion boundary.
type PhaseOutcomeWaitOptions struct {
	// CommitOutcome validates a root intent against the phase contract and
	// writes the harness-owned completion receipt. A nil callback is a
	// protocol error for a completed autonomous turn.
	CommitOutcome func(llm.CompletionIntent) ([]ProtocolViolation, error)
	// RetryOutcomeAllowed mirrors the role's AllowsRetry so a
	// commit-rejection nudge preserves explicit handoff instructions.
	RetryOutcomeAllowed bool
	// EnableContextHandoff arms the context-utilization wind-down nudge.
	// The handoff message references the implement progress notes, so
	// only Implementation-phase sessions should set this true. Plan,
	// roadmap, and final-review sessions produce different
	// artifacts and have heavy required-reading loads that would trip the
	// threshold before they could write any output.
	EnableContextHandoff bool
	OnContextHandoff     func(contextSnapshot)
	// ContextHandoffPollHook is a test hook for observing ticker progress
	// without sleeping. Production callers leave it nil.
	ContextHandoffPollHook func()
	// MissingArtifacts names the completion artifacts the session must produce.
	// It seeds the bounded protocol-nudge text before contract validation can
	// report more precise violations.
	MissingArtifacts []string
	// Ctx bounds the wait. When it ends, a present committable outcome is
	// committed and anything else fails the turn instead of waiting forever.
	// Nil leaves the wait unbounded.
	Ctx context.Context
}

// PhaseOutcomeWaitResult reports the semantic result of an autonomous root
// turn, including any completion-contract failure.
type PhaseOutcomeWaitResult struct {
	Status             string
	Handoff            contextSnapshot
	ProtocolViolations []ProtocolViolation
	Err                error
}

func contextTotalTokens(usage *llm.Usage) int {
	if usage == nil {
		return 0
	}
	if usage.ContextTotalTokens > 0 {
		return usage.ContextTotalTokens
	}
	return usage.InputTokens + usage.CacheCreationInputTokens + usage.CacheReadInputTokens
}

func currentContextSnapshot(sess ports.SessionView, thresholdPct int) contextSnapshot {
	if sess == nil {
		return contextSnapshot{Pct: -1, ThresholdPct: thresholdPct}
	}
	usage := sess.LatestUsage()
	snap := contextSnapshot{
		Pct:          sess.ContextPercentage(),
		ThresholdPct: thresholdPct,
	}
	if usage != nil {
		snap.TotalTokens = contextTotalTokens(usage)
		snap.WindowTokens = usage.ContextWindow
		snap.BaselineTokens = usage.ContextBaseline
	}
	return snap
}

func contextHandoffMessageForSession(sess ports.SessionView, snap contextSnapshot) string {
	completion := "End with exactly `" + `<agentico-outcome>{"status":"retry","summary":"context handoff"}</agentico-outcome>` + "`"
	if phaseCompletionRequests(sess) != nil {
		completion = "Call `" + llm.CompletePhaseToolName + "` with `" + `{"status":"retry","summary":"context handoff"}` + "`"
	}
	return fmt.Sprintf("Your context window is ~%d%% full, above Agentic's %d%% handoff threshold.\n\n%s",
		snap.Pct, snap.ThresholdPct, fmt.Sprintf(contextHandoffMessageBody, completion))
}

func iterationContextMeta(sess ports.SessionView, handoff contextSnapshot) *contextMeta {
	if sess == nil {
		return nil
	}
	threshold := defaultContextHandoffThresholdPct
	final := currentContextSnapshot(sess, threshold)
	if final.Pct < 0 || final.WindowTokens == 0 {
		return nil
	}
	meta := &contextMeta{
		Provider:       sess.ProviderName(),
		ThresholdPct:   threshold,
		FinalPct:       final.Pct,
		TotalTokens:    final.TotalTokens,
		WindowTokens:   final.WindowTokens,
		BaselineTokens: final.BaselineTokens,
	}
	if handoff.Pct >= threshold {
		meta.HandoffTriggered = true
		meta.HandoffPct = handoff.Pct
		meta.HandoffTotalTokens = handoff.TotalTokens
	}
	return meta
}

func enableTurnContinuation(sessOpts *ports.SessionOpts) *ports.SessionOpts {
	if sessOpts == nil {
		sessOpts = &ports.SessionOpts{}
	}
	sessOpts.KeepAliveOnTurnResult = true
	return sessOpts
}

// WaitForPhaseOutcome waits for a provider turn, classifies the root-owned
// semantic outcome, and invokes the harness commit boundary. Provider process
// completion, AskUserQuestion, delegated-task liveness, and phase completion are
// deliberately independent signals. A clean commit also clears the session's
// unanswered-question flag.
func WaitForPhaseOutcome(sess ports.SessionHandle, opts PhaseOutcomeWaitOptions) PhaseOutcomeWaitResult {
	if commit := opts.CommitOutcome; commit != nil {
		opts.CommitOutcome = func(intent llm.CompletionIntent) ([]ProtocolViolation, error) {
			violations, err := commit(intent)
			if err == nil && len(violations) == 0 {
				sess.SetHasUnansweredQuestion(false)
			}
			return violations, err
		}
	}

	// Counts consecutive auto-resumes triggered by CLI truncation. Resets
	// whenever we observe a non-truncated result, so each fresh stall has
	// its own retry budget.
	autoResumeAttempts := 0

	// Counts bounded completion-protocol nudges sent after a clean provider
	// turn carried no committable root outcome.
	finishOrViolateNudges := 0
	// Violations from the last rejected complete_phase call. Structured
	// sessions carry no prose intent, so a turn ending after a rejection
	// must report these instead of a generic missing-outcome violation.
	var pendingCommitViolations []ProtocolViolation

	// Periodically sample the session's context-window utilization and, on
	// first crossing of the provider-specific threshold, nudge the agent to
	// wrap up cleanly. Sending once is enough — the outer loop will restart
	// a fresh iteration from the updated progress notes.
	//
	// Gated on EnableContextHandoff: only Implementation-phase sessions
	// arm the nudge. When disabled, handoffSent starts true so the ticker
	// case is a no-op for plan, roadmap, and final-review.
	var handoffC <-chan time.Time
	var handoffTicker *time.Ticker
	if opts.EnableContextHandoff {
		handoffTicker = time.NewTicker(contextHandoffPollInterval)
		handoffC = handoffTicker.C
		defer handoffTicker.Stop()
	}
	handoffSent := false
	handoff := contextSnapshot{
		Pct:          -1,
		ThresholdPct: defaultContextHandoffThresholdPct,
	}

	// A provider can wake the root on task completion without a harness nudge.
	var taskWait backgroundTaskWait
	var checkIns backgroundTaskCheckIns
	bgTicker := time.NewTicker(backgroundTaskPollInterval)
	defer bgTicker.Stop()

	silence := novelActivitySilence(sess)

	// Fallback wake-up: Done never fires for multi-turn keep-alive sessions
	// and a StatusCh delivery can be lost, so re-derive the status from the
	// terminal Result. classifiedSeq keeps the tick idempotent with the
	// normal paths — a result handleStatus already saw is never re-classified,
	// so no commit or nudge is ever duplicated.
	reclassifyTicker := time.NewTicker(phaseOutcomeReclassifyInterval.get())
	defer reclassifyTicker.Stop()
	var classifiedResult *llm.ResultMessage
	var classifiedSeq uint64

	// A commit adjudicated from the outcome signal happens before the
	// provider's terminal Result for that turn arrives. Remember which Result
	// that is so it is never adjudicated a second time — re-nudging a session
	// that is already correcting would burn the nudge budget for nothing.
	var adjudicatedSeq uint64
	adjudicatedNextResult := false
	markAdjudicatedAhead := func() {
		if seq, ok := resultSequence(sess); ok {
			adjudicatedSeq = seq + 1
			return
		}
		adjudicatedNextResult = true
	}
	alreadyAdjudicated := func() bool {
		if adjudicatedNextResult {
			adjudicatedNextResult = false
			return true
		}
		if adjudicatedSeq == 0 {
			return false
		}
		seq, ok := resultSequence(sess)
		if !ok || seq < adjudicatedSeq {
			return false
		}
		hit := seq == adjudicatedSeq
		adjudicatedSeq = 0
		return hit
	}

	commitIntent := func(intent llm.CompletionIntent, sessionDone bool) (PhaseOutcomeWaitResult, bool) {
		if opts.CommitOutcome == nil {
			violations := []ProtocolViolation{{
				Artifact: "agentico-outcome",
				Reason:   "harness completion committer is not configured",
			}}
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{
				Status:             agentStatusProtocolViolation,
				Handoff:            handoff,
				ProtocolViolations: violations,
			}, true
		}
		violations, err := opts.CommitOutcome(intent)
		if err != nil {
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{Status: agentStatusFailed, Handoff: handoff, Err: err}, true
		}
		if len(violations) == 0 {
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{Status: agentStatusSuccess, Handoff: handoff}, true
		}
		if !sessionDone &&
			sendCompletionNudge(sess, &finishOrViolateNudges,
				formatCommitViolationNudge(violations, opts.RetryOutcomeAllowed)) {
			// The rejected outcome must not be re-offered by the correction
			// turn's bookkeeping; only a freshly emitted one may commit.
			clearRootCompletionIntent(sess)
			return PhaseOutcomeWaitResult{}, false
		}
		_ = sess.Stop()
		return PhaseOutcomeWaitResult{
			Status:             agentStatusProtocolViolation,
			Handoff:            handoff,
			ProtocolViolations: violations,
		}, true
	}

	handleStatus := func(status string, sessionDone bool) (PhaseOutcomeWaitResult, bool) {
		classifiedResult = sess.Cost()
		if seq, ok := resultSequence(sess); ok {
			classifiedSeq = seq
		}
		if !sessionDone && status == agentStatusSuccess && alreadyAdjudicated() {
			return PhaseOutcomeWaitResult{}, false
		}
		if status == agentStatusAPIError || (classifiedResult != nil && classifiedResult.IsError) {
			// A Result is terminal for this turn, even when the provider's
			// multi-turn transport stays alive. Waiting for process exit here
			// strands interactive phase sessions in WaitingHelp indefinitely.
			detail := "provider returned a terminal error"
			if classifiedResult != nil && strings.TrimSpace(classifiedResult.Result) != "" {
				detail = strings.TrimSpace(classifiedResult.Result)
			}
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{Status: agentStatusFailed, Handoff: handoff, Err: errors.New(detail)}, true
		}
		if status != agentStatusSuccess {
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{Status: status, Handoff: handoff}, true
		}

		intent := rootCompletionIntent(sess)
		disposition := llm.ClassifyTurn(llm.TurnSignals{
			Result:              classifiedResult,
			RootIntent:          intent,
			RootQuestionPending: hasPendingRootQuestion(sess),
			TasksRunning:        liveBackgroundTasks(sess) > 0 || (!sessionDone && !intent.Found && resumedAfterEndTurn(sess, classifiedResult)),
		})
		switch disposition {
		case llm.TurnAwaitingUser:
			taskWait = backgroundTaskWait{}
			if sessionDone {
				return PhaseOutcomeWaitResult{
					Status:  agentStatusFailed,
					Handoff: handoff,
					Err:     errors.New("root agent requested user input after the provider session exited"),
				}, true
			}
			return PhaseOutcomeWaitResult{}, false

		case llm.TurnAwaitingTasks:
			if sessionDone {
				return PhaseOutcomeWaitResult{
					Status:  agentStatusProtocolViolation,
					Handoff: handoff,
					ProtocolViolations: []ProtocolViolation{{
						Artifact: "agentico-outcome",
						Reason:   "provider session exited while delegated tasks were still running",
					}},
				}, true
			}
			taskWait.yield(sess, time.Now())
			return PhaseOutcomeWaitResult{}, false

		case llm.TurnTruncated:
			taskWait = backgroundTaskWait{}
			if autoResumeAttempts < maxAutoResumeAttempts {
				autoResumeAttempts++
				if err := sess.SendUserMessage(autoResumeMessageForSession(sess)); err == nil {
					return PhaseOutcomeWaitResult{}, false
				}
			}
			violations := []ProtocolViolation{{
				Artifact: "agentico-outcome",
				Reason:   "provider repeatedly truncated the root turn before a completion outcome",
			}}
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{
				Status:             agentStatusProtocolViolation,
				Handoff:            handoff,
				ProtocolViolations: violations,
			}, true

		case llm.TurnCommitSuccess, llm.TurnCommitRetry:
			taskWait = backgroundTaskWait{}
			autoResumeAttempts = 0
			return commitIntent(intent, sessionDone)

		case llm.TurnProtocolViolation:
			taskWait = backgroundTaskWait{}
			autoResumeAttempts = 0
			violations := completionIntentViolations(intent, opts.MissingArtifacts)
			if len(pendingCommitViolations) > 0 {
				violations = pendingCommitViolations
			}
			if !sessionDone && decideFinishOrViolate(sess, disposition, &finishOrViolateNudges, protocolViolationArtifacts(violations)) {
				clearRootCompletionIntent(sess)
				return PhaseOutcomeWaitResult{}, false
			}
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{
				Status:             agentStatusProtocolViolation,
				Handoff:            handoff,
				ProtocolViolations: violations,
			}, true

		case llm.TurnRefused:
			violations := []ProtocolViolation{{
				Artifact: "agentico-outcome",
				Reason:   "root model refused the phase assignment",
			}}
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{
				Status:             agentStatusProtocolViolation,
				Handoff:            handoff,
				ProtocolViolations: violations,
			}, true

		case llm.TurnErrored:
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{Status: agentStatusFailed, Handoff: handoff}, true

		default:
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{
				Status:  agentStatusFailed,
				Handoff: handoff,
				Err:     errors.New("provider ended without a classifiable root turn"),
			}, true
		}
	}

	doneCh := sess.Done()
	outcomeC := rootOutcomeSignal(sess)
	completionC := phaseCompletionRequests(sess)
	var ctxDone <-chan struct{}
	if opts.Ctx != nil {
		ctxDone = opts.Ctx.Done()
	}
	for {
		select {
		case request := <-completionC:
			resolution, err := resolvePhaseCompletion(sess, request, opts.CommitOutcome)
			if err != nil {
				_ = sess.Stop()
				return PhaseOutcomeWaitResult{Status: agentStatusFailed, Handoff: handoff, Err: err}
			}
			if resolution.Accepted {
				_ = sess.Stop()
				return PhaseOutcomeWaitResult{Status: agentStatusSuccess, Handoff: handoff}
			}
			if resolution.Deferred {
				continue
			}
			pendingCommitViolations = resolution.Violations
			finishOrViolateNudges++
			if finishOrViolateNudges > maxFinishOrViolateNudges {
				_ = sess.Stop()
				return PhaseOutcomeWaitResult{Status: agentStatusProtocolViolation, Handoff: handoff, ProtocolViolations: resolution.Violations}
			}

		case <-ctxDone:
			_ = sess.Stop()
			if intent := rootCompletionIntent(sess); intent.Valid() && !hasPendingRootQuestion(sess) {
				if result, done := commitIntent(intent, true); done {
					return result
				}
			}
			return PhaseOutcomeWaitResult{Status: agentStatusFailed, Handoff: handoff, Err: opts.Ctx.Err()}

		case <-handoffC:
			if opts.ContextHandoffPollHook != nil {
				opts.ContextHandoffPollHook()
			}
			if handoffSent {
				continue
			}
			threshold := defaultContextHandoffThresholdPct
			snap := currentContextSnapshot(sess, threshold)
			if snap.WindowTokens < minContextHandoffWindowTokens {
				continue
			}
			if snap.Pct < threshold {
				continue
			}
			if err := sess.SendUserMessage(contextHandoffMessageForSession(sess, snap)); err == nil {
				handoffSent = true
				handoff = snap
				if opts.OnContextHandoff != nil {
					opts.OnContextHandoff(snap)
				}
			}
			// On send error, leave handoffSent=false so a later tick retries.

		case <-bgTicker.C:
			if taskWait.first.IsZero() || taskWait.superseded(sess) {
				continue
			}
			intent := rootCompletionIntent(sess)
			if !intent.Found && taskWait.resumed(sess) {
				continue
			}
			if liveBackgroundTasks(sess) > 0 {
				// With a root outcome present, tasks that produced no novel
				// output for the stall grace are a runaway monitor, not
				// pending work, and the absolute ceiling covers the chatty
				// case, where output keeps arriving but says nothing new.
				// Stop kills the process group, taking the monitors with it;
				// the outcome is committed as normal.
				if intent.Found {
					ceilingExpired := taskWait.expired(time.Now(), true)
					if !hasPendingRootQuestion(sess) &&
						(ceilingExpired || silence() >= backgroundTaskStallGrace.get()) {
						_ = sess.Stop()
						if result, done := commitIntent(intent, true); done {
							return result
						}
						continue
					}
					if !ceilingExpired {
						continue
					}
				} else if !checkIns.checkIn(sess, taskWait, time.Now(), silence()) {
					// Without an outcome the tasks may be real work: never
					// stop them on a timer. Once they go quiet, or the ceiling
					// passes, ask the root to check on them; its reply ends
					// this wait. Only a spent check-in budget fails the turn.
					continue
				}
				_ = sess.Stop()
				return PhaseOutcomeWaitResult{
					Status:  agentStatusProtocolViolation,
					Handoff: handoff,
					ProtocolViolations: []ProtocolViolation{{
						Artifact: "agentico-outcome",
						Reason:   "delegated tasks exceeded the deferral ceiling without a completion outcome",
					}},
				}
			}
			quiet := silence()
			// All tasks finished but no new result arrived: the CLI did not
			// re-invoke the agent on its own. Resume it explicitly, reusing
			// the truncation budget so a session that keeps yielding without
			// finishing still converges to a violation.
			if quiet < backgroundTaskQuietGrace {
				continue
			}
			taskWait = backgroundTaskWait{}
			if autoResumeAttempts < maxAutoResumeAttempts {
				autoResumeAttempts++
				if err := sess.SendUserMessage(autoResumeMessageForSession(sess)); err == nil {
					continue
				}
			}
			_ = sess.Stop()
			return PhaseOutcomeWaitResult{
				Status:  agentStatusProtocolViolation,
				Handoff: handoff,
				ProtocolViolations: []ProtocolViolation{{
					Artifact: "agentico-outcome",
					Reason:   "delegated tasks completed but the root agent did not resume with a completion outcome",
				}},
			}

		case <-outcomeC:
			// A committable outcome is the semantic end of the turn; the
			// provider's terminal Result can trail it by minutes. Commit on
			// the outcome itself, but leave any unclassified Result to the
			// Result-driven paths so truncation and error dispositions keep
			// precedence.
			if cost := sess.Cost(); cost != nil && cost != classifiedResult {
				continue
			}
			intent := rootCompletionIntent(sess)
			if !intent.Valid() || hasPendingRootQuestion(sess) || liveBackgroundTasks(sess) > 0 {
				continue
			}
			taskWait = backgroundTaskWait{}
			if result, done := commitIntent(intent, false); done {
				return result
			}
			markAdjudicatedAhead()

		case <-reclassifyTicker.C:
			cost := sess.Cost()
			if cost == nil {
				continue
			}
			if seq, ok := resultSequence(sess); ok {
				if seq <= classifiedSeq {
					continue
				}
			} else if cost == classifiedResult {
				continue
			}
			if result, done := handleStatus(statusFromResult(cost), false); done {
				return result
			}

		case <-doneCh:
			// Session exited — drain StatusCh for any pending status
			select {
			case status := <-sess.StatusCh():
				if result, done := handleStatus(status, true); done {
					return result
				}
				// A truncated SUCCESS drained after Done() still gets the
				// same auto-resume behavior as the StatusCh branch. The
				// done channel is already closed, so disable this select
				// case while waiting for the resumed turn's next status.
				doneCh = nil
				continue
			default:
			}
			// The session message log and cost are updated before the
			// status channel is signaled. Under load, Done can still win
			// this select before the status send is observed. Preserve the
			// terminal result classification instead of demoting the turn
			// to a generic failure.
			if cost := sess.Cost(); cost != nil {
				if result, done := handleStatus(statusFromResult(cost), true); done {
					return result
				}
				doneCh = nil
				continue
			}
			// A provider process exit is transport state, not a semantic
			// completion signal. Without a Result there is nothing to commit.
			return PhaseOutcomeWaitResult{Status: agentStatusFailed, Handoff: handoff}

		case status := <-sess.StatusCh():
			if result, done := handleStatus(status, false); done {
				return result
			}
			// The turn is awaiting input/tasks or was nudged to continue.
			// Keep waiting for the next terminal result.
			continue
		}
	}
}

func statusFromResult(result *llm.ResultMessage) string {
	switch {
	case result.Subtype == "error":
		return agentStatusAPIError
	case result.IsSuccess():
		return agentStatusSuccess
	default:
		return agentStatusFailed
	}
}

// appendIterationLog appends a single iteration's output to the aggregate log
// at the well-known path that the desktop app log viewer reads.
func appendIterationLog(path string, iteration int, output string) {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer func() { _ = f.Close() }()
	_, _ = fmt.Fprintf(f, "\n=== Iteration %d ===\n\n", iteration)
	_, _ = f.WriteString(output)
}

func emitLargeCodexCommandOutputEvents(obs *observe.Observer, sc observe.SpanContext, phase, sessionID, repoName, provider string, iteration int, responsePath string) {
	if obs == nil || !strings.EqualFold(provider, "codex") || responsePath == "" {
		return
	}
	f, err := os.Open(responsePath)
	if err != nil {
		return
	}
	defer func() { _ = f.Close() }()

	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 1024*1024), 50*1024*1024)
	for scanner.Scan() {
		event, ok := parseLargeCodexCommandOutput(scanner.Bytes(), largeCommandOutputThresholdChars)
		if !ok {
			continue
		}
		obs.ContextLargeOutput(sc, phase, sessionID, repoName, provider, iteration,
			event.Command, event.OutputChars, largeCommandOutputThresholdChars, event.ExitCode, event.DurationMs)
	}
}

type largeCodexCommandOutput struct {
	Command     string
	OutputChars int
	ExitCode    *int
	DurationMs  *int64
}

func parseLargeCodexCommandOutput(line []byte, threshold int) (largeCodexCommandOutput, bool) {
	var raw struct {
		Method string `json:"method"`
		Params struct {
			Item struct {
				Type             string `json:"type"`
				Command          string `json:"command"`
				AggregatedOutput string `json:"aggregatedOutput"`
				ExitCode         *int   `json:"exitCode"`
				DurationMs       *int64 `json:"durationMs"`
			} `json:"item"`
		} `json:"params"`
	}
	if err := json.Unmarshal(line, &raw); err != nil {
		return largeCodexCommandOutput{}, false
	}
	if raw.Method != "item/completed" || raw.Params.Item.Type != "commandExecution" {
		return largeCodexCommandOutput{}, false
	}
	outputChars := len([]rune(raw.Params.Item.AggregatedOutput))
	if outputChars < threshold {
		return largeCodexCommandOutput{}, false
	}
	return largeCodexCommandOutput{
		Command:     raw.Params.Item.Command,
		OutputChars: outputChars,
		ExitCode:    raw.Params.Item.ExitCode,
		DurationMs:  raw.Params.Item.DurationMs,
	}, true
}

// setReviewingGate persists the ReviewingGate flag on the feature so the
// desktop app dashboard can reflect that the review gate is currently running.
func setReviewingGate(cfg ImplementConfig, reviewing bool) {
	if cfg.FeatureStore == nil {
		return
	}
	_ = cfg.FeatureStore.Modify(cfg.Feature.ID, func(f *feature.Feature) error {
		f.ReviewingGate = reviewing
		return nil
	})
}

// shutdownDetectionGrace bounds how long waitForShutdownIntent will wait for
// sm.IsShuttingDown() to flip true after a session died. When the user presses
// Ctrl+C, SIGINT hits the agent CLI child first (via the process group) and
// the session's Done() channel fires before desktop app has unwound and main.go
// has called sm.Shutdown(). A short wait here absorbs that race; anything
// longer would delay real agent failures (API errors, auth expiry, etc.).
// 500ms is empirically enough for the desktop/server shutdown path to call
// sm.Shutdown().
const shutdownDetectionGrace = 500 * time.Millisecond

// shutdownChecker is the narrow interface waitForShutdownIntent needs; any
// type with an IsShuttingDown() bool method satisfies it, which lets tests
// exercise the grace-period logic without implementing the full
// ports.SessionManager surface. Real callers pass a *session.Manager, which
// satisfies this trivially because ports.SessionManager already requires
// IsShuttingDown().
type shutdownChecker interface {
	IsShuttingDown() bool
}

// waitForShutdownIntent returns true if sm signals shutdown within grace,
// polling every 25ms. Returns false immediately when sm is nil, and as soon
// as the deadline passes without shutdown. This lets callers distinguish
// "session died because we're shutting down" from "session died for a real
// reason" without writing a premature FAILED state for the former.
func waitForShutdownIntent(sm shutdownChecker, grace time.Duration) bool {
	if sm == nil {
		return false
	}
	if sm.IsShuttingDown() {
		return true
	}
	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
		if sm.IsShuttingDown() {
			return true
		}
	}
	return false
}

// verificationContext returns a context that cancels once the feature is
// interrupted or failed. The caller must call cancel.
func verificationContext(store FeatureStore, featureID string) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	if store == nil {
		return ctx, cancel
	}
	go func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if isFeatureInterrupted(store, featureID) {
					cancel()
					return
				}
			}
		}
	}()
	return ctx, cancel
}

// phaseInterruptedByUser reports whether a phase loop that did not succeed
// ended because the user paused, stopped or rewound the feature. A feature
// failed elsewhere also ends the loop as "interrupted"; that stays a failure.
func phaseInterruptedByUser(store FeatureStore, featureID, finalStatus string, err error) bool {
	var status feature.Status
	if store != nil {
		if f, loadErr := store.Load(featureID); loadErr == nil {
			status = f.Status
		}
	}
	if status == feature.StatusFailed {
		return false
	}
	switch finalStatus {
	case "interrupted", finalStatusStopped:
		return true
	}
	if errors.Is(err, observe.ErrSessionInterrupted) || errors.Is(err, context.Canceled) || errors.Is(err, errPlanLoopSuperseded) {
		return true
	}
	return status == feature.StatusInterrupted
}

// isFeatureInterrupted checks the feature store to determine if the feature
// has been stopped by the user. Loops call this before starting new sessions
// to avoid zombie iterations after the user presses 's' to stop.
func isFeatureInterrupted(store FeatureStore, featureID string) bool {
	if store == nil {
		return false
	}
	f, err := store.Load(featureID)
	if err != nil {
		return false
	}
	return f.Status == feature.StatusInterrupted || f.Status == feature.StatusFailed
}
