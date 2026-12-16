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
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/observe"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

// errHelperReturnedErrorResult is the sentinel behind "helper returned an
// error result": the CLI process ran and reported a
// provider/API-level error result rather than a truncated or completed turn.
// Wrapped with %w so callers can retry on it via errors.Is without matching
// error text.
var errHelperReturnedErrorResult = errors.New("helper returned an error result")

// errHelperEndedWithoutResult marks a helper process that exited before the
// CLI produced any result, which is how a provider refusing to start a turn
// (capacity, transport) surfaces. Retryable like an error result.
var errHelperEndedWithoutResult = errors.New("helper ended without a result")

// isHelperInfrastructureError reports whether err is a provider or transport
// failure of the helper itself rather than a verdict or a protocol violation.
func isHelperInfrastructureError(err error) bool {
	if isProviderUsageLimitError(err) {
		return false
	}
	if err == nil || isProtocolViolationError(err) {
		return false
	}
	return errors.Is(err, errHelperReturnedErrorResult) || errors.Is(err, errHelperEndedWithoutResult)
}

const (
	boundedHelperStatusCompleted          = "completed"
	boundedHelperStatusTimedOut           = "timed_out"
	boundedHelperStatusAskedUser          = "asked_user"
	boundedHelperStatusPermissionRequired = "permission_required"
	boundedHelperStatusFailed             = "failed"
	boundedHelperStatusEmptyOutput        = "empty_output"
	BoundedHelperStatusProtocolViolation  = "protocol_violation"
	boundedHelperStatusInterrupted        = "interrupted"
)

// boundedHelperConfig configures a single-turn interactive helper run.
type boundedHelperConfig struct {
	SessionID      string
	FeatureID      string
	Phase          feature.Phase
	Label          string
	ObserverPhase  string
	Model          string
	Prompt         string
	SystemPrompt   string
	ResponsePath   string
	WorkDir        string
	RepoName       string
	AdditionalDirs []string
	WritableRoots  []string
	LogPath        string
	Timeout        time.Duration
	EffortLevel    llm.EffortLevel
	// EffectiveEffort, when non-empty, overrides EffortLevel in BuildSessionOpts
	// and is recorded on the session for observability.
	EffectiveEffort llm.EffortLevel
	EffortSource    llm.EffortSource
	PermHandler     ports.PermissionHandler
	RequireOutput   bool
	// CompletionDir opts this helper into root-outcome validation and a
	// harness-owned completion receipt. Empty preserves ordinary one-shot
	// bounded-helper behavior.
	CompletionDir string
	ContractPhase feature.Phase
	ContractRole  Role
	ParentSpanCtx observe.SpanContext
}

// boundedHelperResult captures the output and terminal state of a bounded helper run.
type boundedHelperResult struct {
	Output string
	Status string
	Result *llm.ResultMessage
	Usage  llm.Usage
}

// boundedHelperDisallowedTools lists tools whose semantics require a harness
// that bounded helpers don't have: no one re-invokes a helper on a scheduled
// wakeup, so a helper that yields on one is stranded mid-turn.
var boundedHelperDisallowedTools = []string{"ScheduleWakeup"}

// boundedHelperEffortLevel returns the effort level to pass to BuildSessionOpts:
// the resolved effective effort when set, otherwise the pipeline-driven level.
func boundedHelperEffortLevel(cfg boundedHelperConfig) llm.EffortLevel {
	if cfg.EffectiveEffort != "" {
		return cfg.EffectiveEffort
	}
	return cfg.EffortLevel
}

// runBoundedHelper runs a single-turn interactive helper session.
func (pr *PhaseRunner) runBoundedHelper(ctx context.Context, cfg boundedHelperConfig) (*boundedHelperResult, error) {
	if cfg.SessionID == "" {
		return nil, fmt.Errorf("running bounded helper: missing session id")
	}
	if cfg.Model == "" {
		return nil, fmt.Errorf("running bounded helper: missing model")
	}
	if cfg.WorkDir == "" {
		return nil, fmt.Errorf("running bounded helper: missing work dir")
	}

	if cfg.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, cfg.Timeout)
		defer cancel()
	}

	pidDir := pr.StateDir
	if cfg.FeatureID != "" {
		pidDir = filepath.Join(pr.StateDir, cfg.FeatureID)
	}

	cmd, env, sessOpts, err := pr.BuildSession(BuildSessionOpts{
		Model:              cfg.Model,
		Prompt:             cfg.Prompt,
		SystemPrompt:       cfg.SystemPrompt,
		DisallowedTools:    boundedHelperDisallowedTools,
		AdditionalDirs:     cfg.AdditionalDirs,
		WritableRoots:      cfg.WritableRoots,
		PIDDir:             pidDir,
		PermHandler:        cfg.PermHandler,
		RepoName:           cfg.RepoName,
		WorkDir:            cfg.WorkDir,
		LogPath:            cfg.LogPath,
		EffortLevel:        boundedHelperEffortLevel(cfg),
		AgentNames:         []string{},
		Phase:              cfg.Phase,
		CompletionProtocol: cfg.CompletionDir != "",
	})
	if err != nil {
		return nil, fmt.Errorf("running bounded helper: building session: %w", err)
	}
	if cfg.EffectiveEffort != "" {
		if sessOpts == nil {
			sessOpts = &ports.SessionOpts{}
		}
		sessOpts.EffectiveEffort = cfg.EffectiveEffort
		sessOpts.EffortSource = cfg.EffortSource
	}
	return pr.runBoundedHelperSession(ctx, boundedHelperRunConfig{
		sessionID:     cfg.SessionID,
		featureID:     cfg.FeatureID,
		phase:         cfg.Phase,
		label:         cfg.Label,
		observerPhase: cfg.ObserverPhase,
		model:         cfg.Model,
		responsePath:  cfg.ResponsePath,
		repoName:      cfg.RepoName,
		workDir:       cfg.WorkDir,
		command:       cmd,
		env:           env,
		sessOpts:      sessOpts,
		requireOutput: cfg.RequireOutput,
		completionDir: cfg.CompletionDir,
		contractPhase: cfg.ContractPhase,
		contractRole:  cfg.ContractRole,
		parentSpanCtx: cfg.ParentSpanCtx,
	})
}

type boundedHelperRunConfig struct {
	sessionID     string
	featureID     string
	phase         feature.Phase
	label         string
	observerPhase string
	model         string
	responsePath  string
	repoName      string
	workDir       string
	command       []string
	env           []string
	sessOpts      *ports.SessionOpts
	requireOutput bool
	completionDir string
	contractPhase feature.Phase
	contractRole  Role
	parentSpanCtx observe.SpanContext
	// onRetry, when set, is told about each failed attempt that will be
	// retried, so live surfaces can show the helper as retrying.
	onRetry func(nextAttempt int, err error)
}

func (pr *PhaseRunner) runBoundedHelperSession(ctx context.Context, cfg boundedHelperRunConfig) (*boundedHelperResult, error) {
	label := cfg.label
	if label == "" {
		label = "bounded helper"
	}
	// Stamp the run number so helper sessions appear in run-scoped session
	// lists (the desktop live preview filters on it).
	if cfg.sessOpts == nil {
		cfg.sessOpts = &ports.SessionOpts{}
	}
	if cfg.sessOpts.RunNumber == 0 {
		cfg.sessOpts.RunNumber = cfg.parentSpanCtx.RunNumber
	}
	if cfg.completionDir != "" {
		// A helper using semantic completion may end its turn while its
		// background Task subagents are still running, expecting the CLI to
		// re-invoke it when they complete. Keep the CLI up after such a
		// result so the deferral in the statusCh arm has a live session to
		// wait on (mirrors the implementation loop's waiter).
		cfg.sessOpts = enableTurnContinuation(cfg.sessOpts)
	}
	baseSessionID := cfg.sessionID
	for sessionAttempt := 1; ; sessionAttempt++ {
		cfg.sessionID = retrySessionID(baseSessionID, sessionAttempt)
		if sessionAttempt > 1 && cfg.completionDir != "" {
			removeCompletionReceipt(cfg.completionDir)
		}
		result, err, retryable := pr.runBoundedHelperSessionOnce(ctx, cfg, label)
		if retryable && sessionAttempt < retryableInfrastructureSessionMaxAttempts {
			// A stop between attempts must never relaunch the helper.
			if pr.helperInterrupted(ctx, cfg.featureID) {
				if result != nil {
					result.Status = boundedHelperStatusInterrupted
				}
				return result, fmt.Errorf("running %s: %w", label, errHelperInterrupted)
			}
			if cfg.onRetry != nil {
				cfg.onRetry(sessionAttempt+1, err)
			}
			if !waitBeforeHelperRetry(ctx, sessionAttempt) {
				if !pr.helperInterrupted(ctx, cfg.featureID) {
					return result, err
				}
				if result != nil {
					result.Status = boundedHelperStatusInterrupted
				}
				return result, fmt.Errorf("running %s: %w", label, errHelperInterrupted)
			}
			continue
		}
		return result, err
	}
}

// helperRetryBaseDelay spaces helper relaunches; jitter keeps helpers that
// failed together from relaunching together.
const helperRetryBaseDelay = 250 * time.Millisecond

// waitBeforeHelperRetry sleeps a jittered delay that grows with the attempt,
// returning false if ctx is cancelled first.
func waitBeforeHelperRetry(ctx context.Context, attempt int) bool {
	delay := time.Duration(attempt) * (helperRetryBaseDelay + rand.N(3*helperRetryBaseDelay))
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// helperInterrupted reports whether the helper's run was cancelled or its
// feature was stopped. Deadline expiry is a timeout, not an interruption.
func (pr *PhaseRunner) helperInterrupted(ctx context.Context, featureID string) bool {
	if errors.Is(ctx.Err(), context.Canceled) {
		return true
	}
	return featureID != "" && isFeatureInterrupted(pr.FeatureStore, featureID)
}

func (pr *PhaseRunner) runBoundedHelperSessionOnce(ctx context.Context, cfg boundedHelperRunConfig, label string) (*boundedHelperResult, error, bool) {
	if cfg.sessOpts != nil {
		archiveExistingLog(cfg.sessOpts.LogPath)
	}
	sess, err := pr.SessionManager.StartSession(cfg.sessionID, cfg.featureID, cfg.phase, cfg.command, cfg.workDir, cfg.env, cfg.sessOpts)
	if err != nil {
		err = fmt.Errorf("running %s: starting session: %w", label, err)
		switch classifyStartSessionError(err) {
		case providerFailureHard:
			// The provider CLI cannot boot or its endpoint is unreachable:
			// fail fast instead of relaunching into the same failure.
			return nil, newProviderUnavailableError("", err), false
		case providerFailureTransient:
			// A handshake timeout is a provider slow to boot; retry it like a
			// session that started and failed.
			if pr.helperInterrupted(ctx, cfg.featureID) {
				return nil, fmt.Errorf("running %s: %w", label, errHelperInterrupted), false
			}
			return nil, err, true
		}
		return nil, err, false
	}

	sessionCtx := observe.SpanContext{}
	sessionStart := time.Now()
	observerPhase := cfg.observerPhase
	if observerPhase == "" {
		observerPhase = label
	}
	if pr.Observer != nil {
		if cfg.parentSpanCtx.TraceID != "" || cfg.parentSpanCtx.SpanID != "" || cfg.parentSpanCtx.FeatureID != "" {
			sessionCtx = cfg.parentSpanCtx.Child()
		} else {
			featureCtx := observe.SpanContextForFeature(cfg.featureID, "", "", "")
			sessionCtx = featureCtx.Child()
		}
		providerName := ""
		effort := ""
		effortSource := ""
		if cfg.sessOpts != nil {
			providerName = cfg.sessOpts.ProviderName
			effort = string(cfg.sessOpts.EffectiveEffort)
			effortSource = string(cfg.sessOpts.EffortSource)
		}
		pr.Observer.SessionStarted(sessionCtx, observerPhase, cfg.sessionID, providerName, cfg.model, cfg.repoName, effort, effortSource)
		pr.installContextReadTracker(sess, sessionCtx, observerPhase, cfg.sessionID)
		pr.installSubagentProgressTracker(sess, sessionCtx, observerPhase, cfg.sessionID)
	}

	// endedInterrupted records that the session was stopped by an interrupt
	// so session.ended reports "interrupted", not "ok" or "error".
	endedInterrupted := false
	defer func() {
		cost := extractSessionCost(sess)
		_ = accumulateSessionCostToFeature(pr.FeatureStore, cfg.featureID, observerPhase, cost, sessionCostMetadata{
			SessionID:     cfg.sessionID,
			ObserverPhase: observerPhase,
			RepoName:      cfg.repoName,
			RunNumber:     sessionRunNumber(sess),
		})
		if pr.Observer != nil {
			endErr := sessionErrFromStatus(sess)
			if endedInterrupted || stoppedForFeatureInterrupt(sess) {
				endErr = errHelperInterrupted
			}
			pr.Observer.SessionEnded(sessionCtx, observerPhase, cfg.sessionID, cfg.repoName, toSessionUsage(cost, sess), time.Since(sessionStart), endErr)
		}
		_ = sess.Stop()
		sess.Wait()
	}()

	attachCh := sess.AttachCh()
	statusCh := sess.StatusCh()
	completionC := phaseCompletionRequests(sess)
	if registrar, ok := sess.(ports.AttachConsumerRegistrar); ok {
		unregister := registrar.RegisterAttachConsumer()
		defer unregister()
	}

	// Counts semantic-completion nudges for this invocation.
	finishOrViolateNudges := 0
	// Commit violations already delivered as a correction nudge. A nudge
	// clears the session's parsed intent, so if the process dies before it
	// can answer, the final report must restore these instead of degrading
	// to a generic missing-outcome violation.
	var pendingCommitViolations []ProtocolViolation
	finish := func(result *boundedHelperResult, err error) (*boundedHelperResult, error, bool) {
		if err != nil && len(pendingCommitViolations) > 0 &&
			isMissingOutcomeViolationError(err) {
			result.Status = BoundedHelperStatusProtocolViolation
			err = newProtocolViolationError(cfg.contractRole, cfg.completionDir, pendingCommitViolations)
		}
		if err == nil {
			return result, nil, false
		}
		// A stopped feature kills its sessions with the same footprint as an
		// infrastructure failure; record it as interrupted, never retry it.
		if pr.helperInterrupted(ctx, cfg.featureID) {
			endedInterrupted = true
			if result != nil {
				result.Status = boundedHelperStatusInterrupted
			}
			return result, fmt.Errorf("running %s: %w", label, errHelperInterrupted), false
		}
		if quotaErr := helperUsageLimitError(sess, result, err); quotaErr != nil {
			return result, quotaErr, false
		}
		if result != nil && result.Status == boundedHelperStatusFailed &&
			classifyProviderFailure(providerFailureText(sess, result, err)) == providerFailureHard {
			return result, newProviderUnavailableError(providerFailureDetail(sess, result), err), false
		}
		retryable := result != nil &&
			result.Status == boundedHelperStatusFailed &&
			(isRetryableInfrastructureSessionFailure(sess, extractSessionCost(sess), time.Since(sessionStart)) ||
				errors.Is(err, errHelperReturnedErrorResult) ||
				errors.Is(err, errHelperEndedWithoutResult) ||
				isRetryableProviderNetworkFailure(result.Output, err))
		return result, err, retryable
	}

	// A provider can wake the root on task completion without a harness nudge.
	var taskWait backgroundTaskWait
	var checkIns backgroundTaskCheckIns
	silence := novelActivitySilence(sess)
	autoResumeAttempts := 0
	bgTicker := time.NewTicker(backgroundTaskPollInterval)
	defer bgTicker.Stop()

	for {
		select {
		case request := <-completionC:
			resolution, err := resolvePhaseCompletion(sess, request, func(intent llm.CompletionIntent) ([]ProtocolViolation, error) {
				if cfg.requireOutput && strings.TrimSpace(readSessionOutput(cfg.responsePath, sess)) == "" {
					return []ProtocolViolation{{Artifact: "output", Reason: "helper completed without output"}}, nil
				}
				_, _, violations, err := CommitPhaseOutcome(CompletionCommitInput{
					Phase: cfg.contractPhase, Role: cfg.contractRole, ArtifactDir: cfg.completionDir, SessionID: sess.ID(), Intent: intent,
				})
				return violations, err
			})
			if err != nil {
				return finish(boundedHelperSnapshot(cfg.responsePath, sess, boundedHelperStatusFailed), err)
			}
			if resolution.Accepted {
				return finish(boundedHelperSnapshot(cfg.responsePath, sess, boundedHelperStatusCompleted), nil)
			}
			if resolution.Deferred {
				continue
			}
			pendingCommitViolations = resolution.Violations
			finishOrViolateNudges++
			if finishOrViolateNudges > maxFinishOrViolateNudges {
				return finish(boundedHelperSnapshot(cfg.responsePath, sess, BoundedHelperStatusProtocolViolation), newProtocolViolationError(cfg.contractRole, cfg.completionDir, resolution.Violations))
			}

		case <-ctx.Done():
			result := boundedHelperSnapshot(cfg.responsePath, sess, boundedHelperStatusTimedOut)
			return finish(result, fmt.Errorf("running %s: %w", label, ctx.Err()))

		case <-bgTicker.C:
			if taskWait.first.IsZero() || taskWait.superseded(sess) {
				continue
			}
			intent := rootCompletionIntent(sess)
			if !intent.Found && taskWait.resumed(sess) {
				continue
			}
			if liveBackgroundTasks(sess) > 0 {
				// Same rules as the implementation waiter: with an outcome, a
				// never-true poll loop must not hold a finished helper open;
				// without one, the parked root gets bounded check-ins instead
				// of a timer that kills working tasks.
				if intent.Found {
					ceilingExpired := taskWait.expired(time.Now(), true)
					if !hasPendingRootQuestion(sess) &&
						(ceilingExpired || silence() >= backgroundTaskStallGrace.get()) {
						// Stop kills the process group, taking the tasks with it.
						stopped := tasksStoppedSession{SessionHandle: sess, result: sess.Cost()}
						_ = sess.Stop()
						result, err := finalizeBoundedHelperResult(cfg.responsePath, stopped, label, cfg.requireOutput, cfg.completionDir, cfg.contractPhase, cfg.contractRole)
						return finish(result, err)
					}
					if !ceilingExpired {
						continue
					}
				} else if !checkIns.checkIn(sess, taskWait, time.Now(), silence()) {
					continue
				}
				_ = sess.Stop()
				result := boundedHelperSnapshot(cfg.responsePath, sess, BoundedHelperStatusProtocolViolation)
				return finish(result, newProtocolViolationError(cfg.contractRole, cfg.completionDir, []ProtocolViolation{{
					Artifact: "agentico-outcome",
					Reason:   "delegated tasks exceeded the deferral ceiling without a completion outcome",
				}}))
			}
			quiet := time.Since(sess.LastStdoutAt())
			// All tasks finished but no new result arrived: the CLI did not
			// re-invoke the agent on its own. Resume it explicitly, bounded so
			// a session that keeps yielding without finishing still converges.
			if quiet < backgroundTaskQuietGrace {
				continue
			}
			taskWait = backgroundTaskWait{}
			if autoResumeAttempts < maxAutoResumeAttempts {
				autoResumeAttempts++
				if err := sess.SendUserMessage(boundedHelperResumeMessage(sess)); err == nil {
					continue
				}
			}
			result, err := finalizeBoundedHelperResult(cfg.responsePath, sess, label, cfg.requireOutput, cfg.completionDir, cfg.contractPhase, cfg.contractRole)
			return finish(result, err)

		case msg, ok := <-attachCh:
			if !ok {
				attachCh = nil
				continue
			}
			if msg.ControlRequest == nil {
				continue
			}
			if msg.ControlRequest.Request.ToolName == "AskUserQuestion" {
				result := boundedHelperSnapshot(cfg.responsePath, sess, boundedHelperStatusAskedUser)
				return finish(result, fmt.Errorf("running %s: helper asked for user input", label))
			}
			result := boundedHelperSnapshot(cfg.responsePath, sess, boundedHelperStatusPermissionRequired)
			return finish(result, fmt.Errorf("running %s: helper requested tool permission for %s", label, msg.ControlRequest.Request.ToolName))

		case <-statusCh:
			disposition := boundedHelperTurnDisposition(sess, cfg.completionDir != "")
			if disposition == llm.TurnAwaitingTasks ||
				(disposition == llm.TurnProtocolViolation && resumedAfterEndTurn(sess, sess.Cost())) {
				taskWait.yield(sess, time.Now())
				continue
			}
			taskWait = backgroundTaskWait{}
			if cfg.completionDir != "" && disposition == llm.TurnTruncated && autoResumeAttempts < maxAutoResumeAttempts {
				autoResumeAttempts++
				if err := sess.SendUserMessage(boundedHelperResumeMessage(sess)); err == nil {
					continue
				}
			}
			if cfg.completionDir != "" && disposition == llm.TurnProtocolViolation {
				if phaseCompletionRequests(sess) == nil && sendCompletionNudge(sess, &finishOrViolateNudges, formatFinishOrViolateNudge([]string{"agentico-outcome"})) {
					continue
				}
			}
			result, err := finalizeBoundedHelperResult(cfg.responsePath, sess, label, cfg.requireOutput, cfg.completionDir, cfg.contractPhase, cfg.contractRole)
			// A parsed outcome the contract rejected (wrong verb for the role,
			// artifact mismatch) still has a live session to correct: tell it
			// exactly why the commit was refused instead of failing the phase.
			if err != nil && isProtocolViolationError(err) &&
				(disposition == llm.TurnCommitSuccess || disposition == llm.TurnCommitRetry) {
				violations := protocolViolationsFromError(err)
				if sendCompletionNudge(sess, &finishOrViolateNudges,
					formatCommitViolationNudge(violations, boundedHelperRetryAllowed(cfg))) {
					pendingCommitViolations = violations
					continue
				}
			}
			return finish(result, err)

		case <-sess.Done():
			// The process already exited; there is nothing to nudge. Never unify
			// this arm with the statusCh arm above.
			result, err := finalizeBoundedHelperResult(cfg.responsePath, sess, label, cfg.requireOutput, cfg.completionDir, cfg.contractPhase, cfg.contractRole)
			return finish(result, err)
		}
	}
}

// boundedHelperMissingOutcomeReason is the generic no-outcome violation. It
// also marks the state a correction nudge leaves behind when the session dies
// before answering: the parsed intent was cleared by the nudge itself.
const boundedHelperMissingOutcomeReason = "root helper ended without exactly one valid semantic completion outcome"

// isMissingOutcomeViolationError reports whether err is exactly the generic
// missing-outcome protocol violation (and carries no more specific finding).
func isMissingOutcomeViolationError(err error) bool {
	violations := protocolViolationsFromError(err)
	return len(violations) == 1 && violations[0].Reason == boundedHelperMissingOutcomeReason
}

func boundedHelperResumeMessage(sess ports.SessionView) string {
	if phaseCompletionRequests(sess) != nil {
		return "Continue where you left off. Validate the required artifacts before calling " + llm.CompletePhaseToolName + "."
	}
	return autoResumeMessage
}

// boundedHelperRetryAllowed reports whether the helper's contract role may
// emit the retry outcome.
func boundedHelperRetryAllowed(cfg boundedHelperRunConfig) bool {
	if cfg.contractRole == "" {
		return false
	}
	spec, ok := lookupRoleSpec(cfg.contractPhase, cfg.contractRole)
	if !ok {
		return false
	}
	return spec.AllowsRetry
}

// isRetryableProviderNetworkFailure recognizes transient provider transport
// failures after a helper has already consumed context. Those sessions do not
// meet the no-work infrastructure retry rule, but their output cannot produce
// a valid handoff and a fresh bounded attempt is safe.
func isRetryableProviderNetworkFailure(output string, err error) bool {
	if err == nil {
		return false
	}
	text := strings.ToLower(output + " " + err.Error())
	// Connection-refused / host-not-found style failures are hard and are
	// classified by classifyProviderFailure before this check runs.
	for _, marker := range []string{
		"econnreset",
		"eai_again",
		"etimedout",
	} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return false
}

// tasksStoppedSession reports no live background tasks for a session the
// waiter already stopped over a task stall, and the root turn's Result from
// before the stop, so finalization classifies the root outcome instead of the
// killed tasks or the stop's interrupt.
type tasksStoppedSession struct {
	ports.SessionHandle
	result *llm.ResultMessage
}

func (tasksStoppedSession) LiveBackgroundTaskCount() int { return 0 }

func (s tasksStoppedSession) Cost() *llm.ResultMessage { return s.result }

// boundedHelperTurnDisposition interprets a provider turn. Helpers using the
// phase completion protocol require a root-owned semantic outcome; ordinary
// helpers retain their one-shot text-result behavior.

func boundedHelperTurnDisposition(sess ports.SessionView, completionProtocol bool) llm.TurnDisposition {
	result := sess.Cost()
	if result == nil {
		return llm.TurnUnknown
	}
	if !completionProtocol {
		switch {
		case result.IsError || result.Subtype == "error":
			return llm.TurnErrored
		case result.StopReason == "refusal":
			return llm.TurnRefused
		case result.StopReason == "tool_use" || result.StopReason == "max_tokens" || result.StopReason == "pause_turn":
			return llm.TurnTruncated
		default:
			return llm.TurnCommitSuccess
		}
	}
	return llm.ClassifyTurn(llm.TurnSignals{
		Result:              result,
		RootIntent:          rootCompletionIntent(sess),
		RootQuestionPending: hasPendingRootQuestion(sess),
		TasksRunning:        liveBackgroundTasks(sess) > 0,
	})
}

func finalizeBoundedHelperResult(responsePath string, sess ports.SessionHandle, label string, requireOutput bool, completionDir string, contractPhase feature.Phase, contractRole Role) (*boundedHelperResult, error) {
	if sess.HasPendingAskUserQuestion() {
		result := boundedHelperSnapshot(responsePath, sess, boundedHelperStatusAskedUser)
		return result, fmt.Errorf("running %s: helper asked for user input", label)
	}
	if req := sess.LastControlRequest(); req != nil {
		status := boundedHelperStatusPermissionRequired
		errText := fmt.Sprintf("running %s: helper requested tool permission for %s", label, req.Request.ToolName)
		if req.Request.ToolName == "AskUserQuestion" {
			status = boundedHelperStatusAskedUser
			errText = fmt.Sprintf("running %s: helper asked for user input", label)
		}
		result := boundedHelperSnapshot(responsePath, sess, status)
		return result, fmt.Errorf("%s", errText)
	}

	result := boundedHelperSnapshot(responsePath, sess, boundedHelperStatusCompleted)
	if result.Result == nil {
		result.Status = boundedHelperStatusFailed
		return result, fmt.Errorf("running %s: %w", label, errHelperEndedWithoutResult)
	}

	disposition := boundedHelperTurnDisposition(sess, completionDir != "")
	switch disposition {
	case llm.TurnCommitSuccess, llm.TurnCommitRetry:
		if completionDir != "" {
			_, _, violations, err := CommitPhaseOutcome(CompletionCommitInput{
				Phase:       contractPhase,
				Role:        contractRole,
				ArtifactDir: completionDir,
				SessionID:   sess.ID(),
				Intent:      rootCompletionIntent(sess),
			})
			if err != nil {
				result.Status = boundedHelperStatusFailed
				return result, fmt.Errorf("running %s: committing helper outcome: %w", label, err)
			}
			if len(violations) != 0 {
				result.Status = BoundedHelperStatusProtocolViolation
				return result, newProtocolViolationError(contractRole, completionDir, violations)
			}
		}
		if requireOutput && strings.TrimSpace(result.Output) == "" {
			result.Status = boundedHelperStatusEmptyOutput
			return result, fmt.Errorf("running %s: helper completed without output", label)
		}
		return result, nil
	case llm.TurnAwaitingUser:
		result.Status = boundedHelperStatusAskedUser
		return result, fmt.Errorf("running %s: helper asked for user input", label)
	case llm.TurnErrored:
		result.Status = boundedHelperStatusFailed
		return result, fmt.Errorf("running %s: %w", label, errHelperReturnedErrorResult)
	case llm.TurnRefused:
		result.Status = boundedHelperStatusFailed
		return result, fmt.Errorf("running %s: helper refused the request", label)
	case llm.TurnTruncated:
		result.Status = boundedHelperStatusFailed
		return result, fmt.Errorf("running %s: helper turn ended before completion", label)
	case llm.TurnProtocolViolation:
		result.Status = BoundedHelperStatusProtocolViolation
		return result, newProtocolViolationError(contractRole, completionDir, []ProtocolViolation{{
			Artifact: "agentico-outcome",
			Reason:   boundedHelperMissingOutcomeReason,
		}})
	case llm.TurnAwaitingTasks:
		result.Status = BoundedHelperStatusProtocolViolation
		return result, newProtocolViolationError(contractRole, completionDir, []ProtocolViolation{{
			Artifact: "task-activity",
			Reason:   "provider session exited while delegated tasks were still running",
		}})
	default:
		result.Status = boundedHelperStatusFailed
		return result, fmt.Errorf("running %s: helper ended in an unknown state", label)
	}
}

// archiveExistingLog preserves a session log from a prior attempt at the
// same LogPath before the session manager truncates it via os.Create. This
// covers both an in-process retry (bounded_helper's own retry loop) and a
// fresh process picking up mid-phase after a restart — both start a new
// session against the same axis/log directory, and without this the failed
// attempt's transcript is gone the moment the retry begins.
func archiveExistingLog(path string) {
	if path == "" {
		return
	}
	if _, err := os.Stat(path); err != nil {
		return
	}
	_ = os.Rename(path, fmt.Sprintf("%s.%d.bak", path, time.Now().UnixNano()))
}

func boundedHelperSnapshot(responsePath string, sess ports.SessionHandle, status string) *boundedHelperResult {
	return &boundedHelperResult{
		Output: strings.TrimSpace(readSessionOutput(responsePath, sess)),
		Status: status,
		Result: sess.Cost(),
		Usage:  sess.AccumulatedUsage(),
	}
}
