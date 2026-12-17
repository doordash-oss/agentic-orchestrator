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

package session

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm/askuser"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

// SessionStatus and QAPair alias the canonical port types.
type (
	SessionStatus = ports.SessionStatus
	QAPair        = ports.QAPair
)

// Re-exported session status constants.
const (
	SessionRunning           = ports.SessionRunning
	SessionWaitingPermission = ports.SessionWaitingPermission
	SessionWaitingHelp       = ports.SessionWaitingHelp
	SessionDone              = ports.SessionDone
	SessionFailed            = ports.SessionFailed
)

var _ = fmt.Sprintf // keep fmt import used elsewhere in the package

// criticalAttachSendTimeout is the default bound for blocking forward of Result
// messages onto attachCh when an attach consumer is registered. Without it, a
// stuck consumer would deadlock readMessages indefinitely; with it, the CLI
// continues reading after the bound. 5s is long enough for any normal desktop app
// event-loop hitch and short enough that a genuine deadlock surfaces quickly.
// If no consumer is registered, a full attachCh is treated as headless
// backpressure and the Result is dropped without waiting or logging. Result
// drops are recoverable — the next assistant message clears the spinner.
//
// ControlRequest messages no longer share this path — they take a
// dedicated controlCh routed through forwardControlRequests, which
// blocks indefinitely until an attached consumer can receive. Dropping
// a control_request would strand the SDK subprocess, so the forwarder
// keeps it parked until either the user attaches or the session ends.
var criticalAttachSendTimeout = 5 * time.Second

// resultShutdownGrace is how long we give the subprocess to exit cleanly
// after stdin is closed in response to a result message, before sending
// SIGTERM. The same delay is then waited again before escalating to
// SIGKILL. Mirrors Stop()'s escalation; package-level var so tests can
// shrink it.
var resultShutdownGrace = 5 * time.Second

// stopInterruptGrace is how long Stop waits for the Result of a turn it
// interrupted, so the provider can report the turn's cost.
const stopInterruptGrace = 3 * time.Second

// Session manages a CLI subprocess using the JSON stdin/stdout protocol.
// Provider-specific wire protocol logic is delegated to the Protocol interface.
type Session struct {
	id             string
	featureID      string
	runNumber      int
	phase          feature.Phase
	process        *exec.Cmd
	logFile        *os.File
	transcriptPath string
	recoveredPID   int
	status         SessionStatus
	waitingSince   time.Time // stamped on transition into SessionWaitingHelp, cleared on exit
	startedAt      time.Time
	workDir        string
	repoName       string            // repo name for multi-repo features (set via SessionOpts)
	permCacheScope string            // repo scope used by CachingHandler ("" = global)
	pidDir         string            // directory for PID file management
	iteration      int               // current iteration (for implementation phase)
	initialPrompt  string            // the user prompt that started this session (for display in attach view)
	providerName   string            // "claude" or "codex" (for display/logging)
	stderrPath     string            // optional: capture stderr to this file
	stderrTail     *stderrTail       // last stderr bytes when stderrPath is unset
	launchSecrets  []string          // credential values from the launch env, scrubbed from diagnostics
	kind           ports.SessionKind // informational classification; zero value = KindPhase
	turnMode       ports.SessionTurnMode
	label          string // context-specific sub-label (validator domain, helper target, …)

	// effectiveEffort and effortSource record the resolved provider-safe
	// effort for this session launch. Set from SessionOpts before Start().
	effectiveEffort llm.EffortLevel
	effortSource    llm.EffortSource

	// Provider protocol — handles all wire-level communication.
	// Set before Start() via SessionOpts.Protocol.
	protocol             llm.Protocol
	permissionResponseMu sync.Mutex

	// SDK protocol fields
	model            string     // from SystemInitMessage — e.g. "opus[1m]", "sonnet"
	latestUsage      *llm.Usage // most recent usage from a non-partial assistant message
	accumulatedUsage llm.Usage  // cumulative usage across all messages
	streamedUsage    streamedMessageUsage
	messageLog       *MessageLog // structured message log
	cost             *llm.ResultMessage
	// resultSeq counts terminal Result records. Monotonic, so waiters can tell
	// a new result from the one they already classified.
	resultSeq uint64
	// The reader records root output against its preceding terminal Result,
	// so a delayed status consumer can still tell which turn produced it.
	rootOutputResultSeq uint64
	seenRootOutputIDs   map[string]struct{}
	// rootCompletionIntent records recognized outcomes from final root prose
	// for providers without structured completion. Only the harness clears a
	// valid outcome; child task output can never mutate it.
	rootCompletionIntent llm.CompletionIntent
	// rootOutcomeCh coalesces "a committable root outcome is recorded" wake-ups
	// so waiters commit on the outcome itself, not on the terminal Result.
	rootOutcomeCh chan struct{}
	// A single outstanding request is sufficient: parallel completion calls
	// are rejected while the coordinator adjudicates the first one.
	phaseCompletionRequests chan llm.PhaseCompletionRequest
	pendingPhaseCompletion  *llm.PhaseCompletionRequest

	// statusCh carries the SDK-derived session lifecycle status:
	// "SUCCESS" / "API_ERROR" / "FAILED" (see resultSubtypeToStatus).
	// It does NOT carry "RETRY" — the implement loop routes a retry from
	// the committed completion receipt, not from the session subtype.
	statusCh     chan string
	cleanupFuncs []func() // functions to call on session exit

	// Permission handling.
	permHandler                  ports.PermissionHandler
	permissionHandlerDisposeOnce sync.Once
	// pendingControlRequests holds every control_request that has been
	// surfaced to the desktop app but not yet responded to, in arrival order.
	// Multiple AskUserQuestion calls can be in flight concurrently when
	// the LLM issues them as parallel tool uses in a single turn; this
	// slice keeps each requestID first-class so neither the session nor
	// the desktop app silently drops one. LastControlRequest() returns the most
	// recently arrived entry to preserve the historical "single-slot"
	// semantics callers depend on. Access guarded by mu.
	pendingControlRequests []*llm.ControlRequestMessage

	// AskUserQuestion tracking — set when an AskUserQuestion tool_use is
	// detected in an assistant message, cleared when the user sends a message.
	// Used by phase runners to keep sessions alive until the user answers.
	// Access via SetHasUnansweredQuestion; the
	// field is protected by mu.
	hasUnansweredQuestion bool

	// qaLog accumulates question-answer pairs from AskUserQuestion interactions.
	// Appended by RespondToAskUser, read after phase completion to persist to disk.
	qaLog []QAPair

	// onToolAllowed is called when a tool use is auto-approved by the permission
	// handler. It receives the tool name and raw JSON input. Used by the agent
	// layer to track reads of skill/guideline files.
	onToolAllowed func(toolName string, input json.RawMessage)

	// onFileRead is called when a provider reports a concrete file read through
	// a provider-neutral signal. Unlike onToolAllowed, this is not tied to a
	// permission decision.
	onFileRead func(read llm.FileReadEvent)

	// onSubagentEvent is called when the CLI emits a subagent (Task tool)
	// progress or notification message — i.e., msg.TaskProgress or
	// msg.TaskNotification is non-nil. Used by the agent layer to surface
	// subagent heartbeats to events.jsonl while the main agent is blocked
	// in a delegated task.
	onSubagentEvent func(msg llm.SDKMessage)

	// onMessage forwards locally appended records through the same manager
	// event path as provider-originated messages.
	onMessage func(msg llm.SDKMessage)

	// observer receives provider output and control answers synchronously;
	// nil disables observation. Set before Start and never changed.
	observer ports.SessionObserver

	// For attach mode: subscribers receive copies of messages
	attachCh                  chan llm.SDKMessage
	criticalAttachSendTimeout time.Duration
	attachConsumers           atomic.Int64

	// controlCh buffers ControlRequest messages on a dedicated path so a
	// burst of stream/result traffic on attachCh cannot starve them. The
	// forwarder goroutine moves entries from controlCh into attachCh so
	// downstream consumers see a single merged stream and the public
	// AttachCh() contract is preserved. Capacity is generous (1024)
	// because control requests are rare — one per AskUserQuestion or
	// permission decision — and dropping one is unrecoverable from the
	// LLM's perspective.
	controlCh chan llm.SDKMessage

	// controlForwarderDone is closed when the forwarder goroutine exits.
	// readMessages' cleanup waits on it before closing attachCh so the
	// forwarder cannot panic with a send-on-closed-channel.
	controlForwarderDone chan struct{}

	// closing is closed at the very start of readMessages cleanup so the
	// forwarder can break out of its blocking attachCh send immediately
	// when the session is shutting down — without it, a parked
	// control_request that no consumer ever picked up would hold the
	// forwarder forever. Distinct from done (which is closed at the end
	// of cleanup, after attachCh is closed) so callers waiting on Done()
	// still see a fully-shutdown session, not a partially torn-down one.
	closing chan struct{}

	// streamRing buffers high-rate stream_event (and codex stderr
	// synthetic) messages with drop-oldest semantics, so that a burst
	// of partial deltas cannot starve critical Result / ControlRequest
	// messages that share attachCh. A dedicated drainer goroutine moves
	// entries from the ring into attachCh while honoring
	// attachStreamReserve slots of headroom for critical traffic.
	streamRing *streamRing

	// drainerDone is closed when the streamRing drainer goroutine
	// exits. readMessages' cleanup waits on this before closing
	// attachCh to avoid a send-on-closed-channel panic.
	drainerDone chan struct{}

	// drainerOnce guards lazy startup of the ring drainer so that
	// sessions which never call Start (test-only constructions) do
	// not leave a dangling goroutine, while production Start paths
	// idempotently ensure the drainer is running.
	drainerOnce sync.Once

	// attachDropReporter, if non-nil, receives a structured event every
	// time a critical SDK message is dropped after the bounded blocking
	// send on attachCh times out. The interface is minimal (one method)
	// so the session package does not need to import internal/observe
	// directly; production code passes in a small adapter over
	// *observe.Observer.
	attachDropReporter AttachDropReporter

	// lastStdoutAt is the UnixNano of the most recent line read from the
	// CLI subprocess stdout. It is updated in readMessages for every
	// non-empty line — before routing, parsing, or filtering — so that the
	// desktop app can treat any raw stdout activity as evidence that the agent is
	// making progress, even when the event would otherwise be dropped by
	// the protocol (unknown message types, oversized buffers, filtered
	// stream events). Read via LastStdoutAt().
	lastStdoutAt atomic.Int64

	// Internal
	stdin  io.WriteCloser
	stdout io.ReadCloser
	done   chan struct{}
	mu     sync.Mutex

	// resultShutdownStarted ensures the post-result stdin-close + signal
	// escalation runs at most once per session, even if the SDK emits
	// multiple result messages on the same turn. Set via CompareAndSwap
	// in readMessages; never reset.
	resultShutdownStarted atomic.Bool
	resultShutdownGrace   time.Duration

	// turnInFlight is true from a sent prompt or streamed root output until
	// the next Result. Guarded by mu.
	turnInFlight bool
	// stopInterruptGrace bounds how long Stop waits for an interrupted
	// turn's Result before closing stdin.
	stopInterruptGrace time.Duration
	// stopRequested marks an Agentico-initiated Stop; stopResultSeq is
	// resultSeq at that moment. Guarded by mu.
	stopRequested bool
	stopResultSeq uint64
	// featureInterrupted marks a stop issued through Manager.StopSession,
	// which pauses, rewinds, restarts and deletions use. Guarded by mu.
	featureInterrupted bool
	// exitDescription is set once the reaped process exits. Atomic because
	// the reaper holds mu while it waits.
	exitDescription atomic.Pointer[string]

	// keepAliveOnTurnResult lets loop-managed sessions continue the same
	// provider process after any completed turn so the harness can nudge,
	// resume background work, or recover a truncated response.
	keepAliveOnTurnResult bool

	// taskActivities is the provider-neutral delegated-task registry. It
	// retains terminal tasks for observability while lifecycle decisions count
	// only entries whose state is still running. Guarded by mu.
	taskActivities map[string]*llm.TaskActivity

	// lifecycleCtxVal and lifecycleCancel are created once with the session
	// and reused by every permission request. The context is cancelled when
	// the session shuts down, so long-running permission handlers like the
	// automatic-review classifier can abort promptly. One goroutine-free
	// pair avoids per-request goroutine accumulation.
	lifecycleCtxVal context.Context
	lifecycleCancel context.CancelFunc

	// askUserAutoPick optionally answers confidence-qualified AskUserQuestion
	// bundles before they enter pending desktop app routing.
	askUserAutoPick *ports.AskUserAutoPickConfig

	// watchdog monitors provider-specific lifecycle stalls that do not surface
	// as normal Result, Done, or control_request events.
	watchdog *sessionWatchdog
}

// AttachDropReporter receives a notification every time a critical SDK
// Result message is dropped because the attachCh consumer did not
// accept it within criticalAttachSendTimeout. ControlRequest messages
// take the dedicated controlCh path and are never dropped — the
// forwarder waits indefinitely for an attached consumer. The
// implementation is expected to record a metric / emit an observability
// event — agentic wires *observe.Observer through an adapter.
//
// The interface is intentionally narrow so internal/session stays free
// of a hard dependency on internal/observe. The field is optional — a
// nil reporter is the default (no metric emitted).
type AttachDropReporter interface {
	ReportAttachDrop(sessionID, featureID, phase, msgType string, timeout time.Duration)
}

// --- Accessor methods ---

func (s *Session) ID() string           { return s.id }
func (s *Session) FeatureID() string    { return s.featureID }
func (s *Session) RunNumber() int       { return s.runNumber }
func (s *Session) Phase() feature.Phase { return s.phase }
func (s *Session) Process() *exec.Cmd   { return s.process }
func (s *Session) StartedAt() time.Time { return s.startedAt }
func (s *Session) WorkDir() string      { return s.workDir }
func (s *Session) RepoName() string     { return s.repoName }
func (s *Session) Kind() ports.SessionKind {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.kind
}
func (s *Session) Label() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.label
}
func (s *Session) SetKind(k ports.SessionKind) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.kind = k
}
func (s *Session) SetLabel(l string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.label = l
}
func (s *Session) Iteration() int        { return s.iteration }
func (s *Session) InitialPrompt() string { return s.initialPrompt }
func (s *Session) ProviderName() string  { return s.providerName }
func (s *Session) SessionID() string {
	return s.protocol.SessionID()
}
func (s *Session) PermCacheScope() string { return s.permCacheScope }
func (s *Session) Model() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.model
}
func (s *Session) EffectiveEffort() llm.EffortLevel {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.effectiveEffort
}
func (s *Session) EffortSource() llm.EffortSource {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.effortSource
}
func (s *Session) LatestUsage() *llm.Usage {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.latestUsage == nil {
		return nil
	}
	usage := *s.latestUsage
	return &usage
}
func (s *Session) AccumulatedUsage() llm.Usage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.accumulatedUsage
}

// streamedMessageUsage is the last streamed assistant message's contribution
// to accumulatedUsage.
type streamedMessageUsage struct {
	id    string
	usage llm.Usage
}

func addUsageTokens(dst *llm.Usage, u llm.Usage, sign int) {
	dst.InputTokens += sign * u.InputTokens
	dst.OutputTokens += sign * u.OutputTokens
	dst.CacheReadInputTokens += sign * u.CacheReadInputTokens
	dst.CacheCreationInputTokens += sign * u.CacheCreationInputTokens
}

func modelUsageTotal(models map[string]llm.ModelUsageEntry) (llm.Usage, bool) {
	var total llm.Usage
	for _, m := range models {
		total.InputTokens += m.InputTokens
		total.OutputTokens += m.OutputTokens
		total.CacheReadInputTokens += m.CacheReadInputTokens
		total.CacheCreationInputTokens += m.CacheCreationInputTokens
	}
	return total, total.InputTokens+total.OutputTokens+total.CacheReadInputTokens+total.CacheCreationInputTokens > 0
}

func (s *Session) seedInitialPromptContextEstimate(prompt string, contextWindow int) {
	if prompt == "" || contextWindow <= 0 {
		return
	}
	tokens := estimateInitialPromptContextTokens(prompt)
	if tokens <= 0 {
		return
	}
	s.mu.Lock()
	s.latestUsage = &llm.Usage{
		ContextTotalTokens: tokens,
		ContextInputTokens: tokens,
		ContextWindow:      contextWindow,
	}
	s.mu.Unlock()
}

func estimateInitialPromptContextTokens(prompt string) int {
	if prompt == "" {
		return 0
	}
	return (len(prompt) + 3) / 4
}

func (s *Session) MessageLog() ports.MessageLog { return s.messageLog }
func (s *Session) StatusCh() <-chan string      { return s.statusCh }

// Cost returns the latest terminal Result record. The read is mutex-guarded:
// the reader loop replaces the pointer under s.mu.
func (s *Session) Cost() *llm.ResultMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cost
}

// ResultSeq returns how many terminal Result records this session has observed.
func (s *Session) ResultSeq() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.resultSeq
}

// RootOutputResultSeq returns the terminal Result sequence preceding the last
// distinct root assistant output.
func (s *Session) RootOutputResultSeq() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rootOutputResultSeq
}

// StopRequested reports whether Agentico has called Stop on this session.
func (s *Session) StopRequested() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stopRequested
}

// FeatureInterrupted reports whether the session was stopped because its
// feature was interrupted rather than by its own phase waiter.
func (s *Session) FeatureInterrupted() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.featureInterrupted
}

// ExitDescription reports how the provider process exited, such as
// "exit code 1" or "signal 9 (killed)", or "" while it is still running.
func (s *Session) ExitDescription() string {
	if d := s.exitDescription.Load(); d != nil {
		return *d
	}
	return ""
}

// recordExitLocked logs and stores how the reaped process exited.
func (s *Session) recordExitLocked() {
	ps := s.process.ProcessState
	desc := describeProcessExit(ps)
	s.exitDescription.Store(&desc)
	pid := 0
	if ps != nil {
		pid = ps.Pid()
	}
	log.Printf("session %s: process %d exited: %s (stop requested: %t)", s.id, pid, desc, s.stopRequested)
}

func describeProcessExit(ps *os.ProcessState) string {
	if ps == nil {
		return "unknown"
	}
	if ws, ok := ps.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return fmt.Sprintf("signal %d (%s)", int(ws.Signal()), ws.Signal())
	}
	return fmt.Sprintf("exit code %d", ps.ExitCode())
}

// ResultInterruptedByStop reports whether the latest Result answered an
// Agentico-initiated stop rather than ending the turn on its own.
func (s *Session) ResultInterruptedByStop() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stopRequested && s.resultSeq > s.stopResultSeq && s.status != SessionFailed
}

// RootOutcomeCh signals whenever a committable root outcome is recorded.
func (s *Session) RootOutcomeCh() <-chan struct{} { return s.rootOutcomeCh }

// AdditionalSessionCost returns provider-specific child-session cost that is
// not included in the primary result cost. Providers without this optional
// capability return a zero adjustment.
func (s *Session) AdditionalSessionCost(ctx context.Context) (llm.SessionCostAdjustment, error) {
	if s == nil {
		return llm.SessionCostAdjustment{}, nil
	}
	augmenter, ok := s.protocol.(llm.SessionCostAugmenter)
	if !ok {
		return llm.SessionCostAdjustment{}, nil
	}
	return augmenter.AdditionalSessionCost(ctx)
}

// ReconciledUsage waits only for a provider's outstanding usage lookup; it does
// not create another turn or terminal result.
func (s *Session) ReconciledUsage(ctx context.Context) *llm.Usage {
	if reconciler, ok := s.protocol.(llm.SessionUsageReconciler); ok {
		return reconciler.ReconciledUsage(ctx)
	}
	return nil
}

// LastControlRequest returns the most recently arrived pending
// control_request, or nil if none are outstanding. Preserves the historical
// "single-slot" semantics: callers that just want "is there one to deal
// with?" still get a definitive nil/non-nil answer. Use
// PendingControlRequests for the full set when handling parallel AUQ
// calls.
func (s *Session) LastControlRequest() *llm.ControlRequestMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastControlRequestLocked()
}

// lastControlRequestLocked is the lock-held form used by methods that
// already hold s.mu. Returns the newest pending request, matching the
// historical semantics where each new control_request overwrote the
// single slot.
func (s *Session) lastControlRequestLocked() *llm.ControlRequestMessage {
	if len(s.pendingControlRequests) == 0 {
		return nil
	}
	return s.pendingControlRequests[len(s.pendingControlRequests)-1]
}

// PendingControlRequests returns a snapshot of every pending
// control_request in arrival order. Used by the desktop app to surface multiple
// concurrent AskUserQuestion calls without losing any of them.
func (s *Session) PendingControlRequests() []*llm.ControlRequestMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.pendingControlRequests) == 0 {
		return nil
	}
	out := make([]*llm.ControlRequestMessage, len(s.pendingControlRequests))
	copy(out, s.pendingControlRequests)
	return out
}

// recordPendingControlRequestLocked appends cr to the pending list. Caller
// must hold s.mu. If a duplicate requestID is already present, the new entry
// replaces the existing one in place but preserves the first WaitingSince
// stamp; otherwise a missing WaitingSince is stamped once on arrival.
func (s *Session) recordPendingControlRequestLocked(cr *llm.ControlRequestMessage) {
	if cr == nil {
		return
	}
	for i, existing := range s.pendingControlRequests {
		if existing != nil && existing.RequestID == cr.RequestID {
			if cr.WaitingSince.IsZero() {
				cr.WaitingSince = existing.WaitingSince
			}
			if cr.WaitingSince.IsZero() {
				cr.WaitingSince = time.Now().UTC()
			}
			s.pendingControlRequests[i] = cr
			return
		}
	}
	if cr.WaitingSince.IsZero() {
		cr.WaitingSince = time.Now().UTC()
	}
	s.pendingControlRequests = append(s.pendingControlRequests, cr)
}

// removePendingControlRequestLocked removes the entry matching requestID.
// Returns true if an entry was removed. Caller must hold s.mu.
func (s *Session) removePendingControlRequestLocked(requestID string) bool {
	for i, cr := range s.pendingControlRequests {
		if cr != nil && cr.RequestID == requestID {
			s.pendingControlRequests = append(s.pendingControlRequests[:i], s.pendingControlRequests[i+1:]...)
			if s.watchdog != nil {
				s.watchdog.ResolveControlRequest(requestID, cr.Request.ToolName)
			}
			return true
		}
	}
	return false
}

// findPendingControlRequestLocked returns the entry matching requestID, or
// nil. Caller must hold s.mu.
func (s *Session) findPendingControlRequestLocked(requestID string) *llm.ControlRequestMessage {
	for _, cr := range s.pendingControlRequests {
		if cr != nil && cr.RequestID == requestID {
			return cr
		}
	}
	return nil
}

// clearPendingControlRequestsLocked resets the pending list. Caller must
// hold s.mu. Used when the session resets (e.g. SendUserMessage).
func (s *Session) clearPendingControlRequestsLocked() {
	s.pendingControlRequests = nil
	if s.watchdog != nil {
		s.watchdog.ClearControlRequests()
	}
}

func (s *Session) QALog() []QAPair {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.qaLog) == 0 {
		return nil
	}
	out := make([]QAPair, len(s.qaLog))
	copy(out, s.qaLog)
	return out
}
func (s *Session) LogFilePath() string {
	if s.logFile == nil {
		return ""
	}
	return s.logFile.Name()
}

// LastStdoutAt returns the timestamp of the most recent non-empty line read
// from the CLI subprocess stdout. Returns the zero time until the first line
// arrives. Used by the desktop app to detect ongoing agent activity independent of
// which parsed messages make it through the attachCh pipeline.
func (s *Session) LastStdoutAt() time.Time {
	ns := s.lastStdoutAt.Load()
	if ns == 0 {
		return time.Time{}
	}
	return time.Unix(0, ns)
}

// --- Setter methods (for test code) ---

func (s *Session) SetProviderName(name string) { s.providerName = name }
func (s *Session) SetLatestUsage(u *llm.Usage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if u == nil {
		s.latestUsage = nil
		return
	}
	usage := *u
	s.latestUsage = &usage
}
func (s *Session) SetAccumulatedUsage(u llm.Usage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.accumulatedUsage = u
	s.streamedUsage = streamedMessageUsage{}
}
func (s *Session) SetCost(c *llm.ResultMessage) { s.cost = c }

func (s *Session) SetPermCacheScope(scope string) { s.permCacheScope = scope }
func (s *Session) SetProcess(cmd *exec.Cmd)       { s.process = cmd }
func (s *Session) SetAskUserAutoPickConfig(cfg *ports.AskUserAutoPickConfig) {
	s.askUserAutoPick = cfg
}

// SetStdinForTest installs a writer as the session's stdin so test code can
// exercise SendUserMessage and other outgoing paths without launching a
// subprocess. Production code should not call this — stdin is normally
// wired during Start from the process's stdin pipe.
func (s *Session) SetStdinForTest(w io.WriteCloser) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stdin = w
}

// SetProtocolForTest installs a protocol on a directly-constructed session so
// test code outside the session package can exercise the session's outgoing
// paths. Production code should not call this — the protocol is normally
// provided through SessionOpts before Start.
func (s *Session) SetProtocolForTest(p llm.Protocol) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.protocol = p
}

// SetAttachDropReporter installs an AttachDropReporter that receives a
// notification when a critical SDK message is dropped on attachCh
// timeout. Optional — a nil reporter means "no metric emitted". The
// log.Printf line at the drop site is unchanged; the reporter is
// additive.
func (s *Session) SetAttachDropReporter(r AttachDropReporter) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.attachDropReporter = r
}

func NewSession(id, featureID string, phase feature.Phase) *Session {
	lctx, lcancel := context.WithCancel(context.Background())
	return &Session{
		id:                        id,
		featureID:                 featureID,
		phase:                     phase,
		startedAt:                 time.Now(),
		messageLog:                NewMessageLog(),
		status:                    SessionRunning,
		statusCh:                  make(chan string, 1),
		rootOutcomeCh:             make(chan struct{}, 1),
		phaseCompletionRequests:   make(chan llm.PhaseCompletionRequest, 1),
		attachCh:                  make(chan llm.SDKMessage, 100),
		criticalAttachSendTimeout: criticalAttachSendTimeout,
		controlCh:                 make(chan llm.SDKMessage, 1024),
		streamRing:                newStreamRing(streamRingCap),
		drainerDone:               make(chan struct{}),
		controlForwarderDone:      make(chan struct{}),
		closing:                   make(chan struct{}),
		done:                      make(chan struct{}),
		resultShutdownGrace:       resultShutdownGrace,
		lifecycleCtxVal:           lctx,
		lifecycleCancel:           lcancel,
	}
}

// RegisterAttachConsumer marks a goroutine as actively draining AttachCh. The
// returned cleanup is idempotent and must be called when the read loop exits.
func (s *Session) RegisterAttachConsumer() func() {
	if s == nil {
		return func() {}
	}
	s.attachConsumers.Add(1)
	var once sync.Once
	return func() {
		once.Do(func() {
			s.attachConsumers.Add(-1)
		})
	}
}

func (s *Session) hasAttachConsumer() bool {
	return s != nil && s.attachConsumers.Load() > 0
}

func (s *Session) criticalAttachTimeout() time.Duration {
	if s.criticalAttachSendTimeout > 0 {
		return s.criticalAttachSendTimeout
	}
	return criticalAttachSendTimeout
}

func (s *Session) resultShutdownGraceDuration() time.Duration {
	if s.resultShutdownGrace > 0 {
		return s.resultShutdownGrace
	}
	return resultShutdownGrace
}

// ensureStreamDrainer starts the ring drainer goroutine exactly once.
// Called from Start (production) and from tests that push directly to
// streamRing without launching a subprocess.
func (s *Session) ensureStreamDrainer() {
	s.drainerOnce.Do(func() {
		go s.drainAttachStream()
		go s.forwardControlRequests()
	})
}

// forwardControlRequests bridges controlCh into attachCh. It runs in
// its own goroutine so a slow attachCh consumer cannot stall the
// readMessages producer; control_requests buffer in controlCh while
// this goroutine waits for an attachCh slot.
//
// The send to attachCh is unbounded by design. A control_request is
// the SDK subprocess asking for a decision (permission or
// AskUserQuestion); dropping it would strand the subprocess waiting
// for a response that never comes. When no consumer is attached
// (headless run, or user has detached), the request stays parked in
// controlCh until either a consumer attaches or the session is
// shutting down. The desktop app's attach path replays pending requests via
// PendingControlRequests(), so a request emitted while detached is
// surfaced the next time the user attaches — even if hours later.
// The session's status reflects the wait (SessionWaitingPermission
// for permission requests; SessionWaitingHelp for AskUserQuestion).
//
// Exits when controlCh is closed (signalled by readMessages cleanup)
// or s.closing is closed (shutdown). Closes controlForwarderDone on
// exit so the cleanup defer can wait before closing attachCh.
func (s *Session) forwardControlRequests() {
	defer close(s.controlForwarderDone)
	for {
		var (
			msg llm.SDKMessage
			ok  bool
		)
		select {
		case msg, ok = <-s.controlCh:
			if !ok {
				return
			}
		case <-s.closing:
			return
		}

		select {
		case s.attachCh <- msg:
		case <-s.closing:
			return
		}
	}
}

// drainAttachStream moves entries from the stream ring into attachCh
// while keeping attachStreamReserve slots free for critical messages.
// It exits when the ring is closed and empty, or when s.done closes.
// Sends use a select with a default so a filled attachCh never blocks
// the drainer: we drop stream events rather than starve critical ones.
func (s *Session) drainAttachStream() {
	defer close(s.drainerDone)

	poll := time.NewTicker(10 * time.Millisecond)
	defer poll.Stop()

	for {
		// Once the ring is closed, the producer has stopped (readMessages
		// has exited) so no critical traffic will arrive — the reserve
		// no longer needs protecting, and we must drain unconditionally
		// or the cleanup path that waits on drainerDone will hang.
		closed := s.streamRing.isClosed()

		for {
			if !closed && cap(s.attachCh)-len(s.attachCh) <= attachStreamReserve {
				break
			}
			msg, ok := s.streamRing.Pop()
			if !ok {
				break
			}
			select {
			case s.attachCh <- msg:
			case <-s.done:
				return
			default:
				// attachCh full — drop this stream event. During
				// normal operation the reserve prevents this; during
				// shutdown (closed) the consumer may be gone entirely
				// and dropping the remainder is the correct exit.
			}
		}

		if s.streamRing.isClosedAndEmpty() {
			return
		}
		select {
		case <-s.streamRing.Notify():
		case <-poll.C:
		case <-s.done:
			return
		}
	}
}

// lifecycleCtx returns the session-scoped context that is cancelled when
// the session shuts down. It lets long-running permission handlers like the
// automatic-review classifier abort promptly when the parent session is
// closing. The context is created once in NewSession and reused by every
// request, so no per-request goroutine is needed.
func (s *Session) lifecycleCtx() context.Context {
	return s.lifecycleCtxVal
}

// Start launches the subprocess and begins reading JSONL from stdout.
func (s *Session) Start(command []string, workdir string, env []string, onMessage func(llm.SDKMessage)) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.workDir = workdir
	s.startedAt = time.Now()
	s.onMessage = onMessage

	cmd := exec.Command(command[0], command[1:]...)
	cmd.Dir = workdir
	cmd.Env = append(os.Environ(), env...)
	s.launchSecrets = launchSecretValues(env)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("creating stdin pipe: %w", err)
	}

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("creating stdout pipe: %w", err)
	}

	// Interactive sessions discard stderr by default to prevent provider desktop app
	// escape sequences from corrupting structured session output. When StderrPath
	// is set, capture stderr to a file for debugging.
	if s.stderrPath != "" {
		stderrFile, fileErr := os.Create(s.stderrPath)
		if fileErr == nil {
			cmd.Stderr = stderrFile
			defer func() { _ = stderrFile.Close() }()
		}
	} else if r, w, pipeErr := os.Pipe(); pipeErr == nil {
		// Kept only to explain a child that exits before its handshake.
		cmd.Stderr = w
		defer func() { _ = w.Close() }()
		s.stderrTail = newStderrTail(r)
	} else {
		devNull, devErr := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
		if devErr == nil {
			cmd.Stderr = devNull
			defer func() { _ = devNull.Close() }()
		}
	}

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("starting process: %w", err)
	}

	// Write PID file if directory is configured
	if s.pidDir != "" && cmd.Process != nil {
		logPath := ""
		if s.logFile != nil {
			logPath = s.logFile.Name()
		}
		pf := PIDFile{
			PID: cmd.Process.Pid, StartedAt: s.startedAt, FeatureID: s.featureID,
			ManagerID: s.id, RunNumber: s.runNumber, Phase: s.phase.String(),
			Iteration: s.iteration, RepoName: s.repoName, WorkDir: s.workDir,
			LogPath: logPath, Transcript: s.transcriptPath, Provider: s.providerName,
			Model: s.model, Kind: s.kind, Label: s.label,
		}
		if err := WritePIDFile(s.pidDir, pf); err != nil {
			_ = stdinPipe.Close()
			terminateStartedCommand(cmd)
			return fmt.Errorf("writing PID file: %w", err)
		}
	}

	s.process = cmd
	s.stdin = stdinPipe
	s.stdout = stdoutPipe
	if interposer, ok := s.protocol.(llm.StdoutInterposer); ok {
		s.stdout = interposer.InterposeStdout(stdoutPipe)
	}

	// Start the stream-ring drainer before any producer goroutines
	// begin pushing events.
	s.ensureStreamDrainer()
	if s.watchdog != nil {
		s.watchdog.Start()
	}

	go s.readMessages(onMessage)

	return nil
}

func terminateStartedCommand(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}

	pgid := cmd.Process.Pid
	_ = syscall.Kill(-pgid, syscall.SIGTERM)

	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()

	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case <-done:
		return
	case <-timer.C:
	}

	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	<-done
}

// readMessages is the main goroutine that reads JSONL from stdout and dispatches messages.
func (s *Session) readMessages(onMessage func(llm.SDKMessage)) {
	defer func() {
		s.lifecycleCancel()
		s.disposePermissionHandler()
		s.mu.Lock()
		if s.logFile != nil {
			_ = s.logFile.Close()
		}
		if s.process != nil {
			_ = s.process.Wait()
			s.recordExitLocked()
			clean := s.process.ProcessState != nil && s.process.ProcessState.Success()
			// Providers exit non-zero after an interrupt Agentico sent.
			if clean || s.stopRequested {
				// A clean transport shutdown does not undo a failed turn.
				if s.status != SessionFailed {
					s.setStatusLocked(SessionDone)
				}
			} else if s.status != SessionDone {
				s.setStatusLocked(SessionFailed)
			}
		}
		pidDir := s.pidDir
		repoName := s.repoName
		cleanups := make([]func(), len(s.cleanupFuncs))
		copy(cleanups, s.cleanupFuncs)
		s.mu.Unlock()
		if pidDir != "" {
			_ = removePIDFile(pidDir, s.id, repoName)
		}
		for _, fn := range cleanups {
			fn()
		}
		// Both the stream drainer and the control-request forwarder
		// publish into attachCh, and sending on a closed chan panics.
		// Close their upstream sources first, wait for both to exit,
		// then close attachCh. Order:
		//   1. closing — wakes the forwarder out of any in-flight
		//      bounded-blocking attachCh send so it can exit promptly.
		//   2. streamRing.Close() / close(controlCh) — signal "no more
		//      inputs" to the drainer and forwarder.
		//   3. wait for both goroutines to finish.
		//   4. close attachCh; close done.
		close(s.closing)
		s.streamRing.Close()
		close(s.controlCh)
		<-s.drainerDone
		<-s.controlForwarderDone
		close(s.attachCh)
		close(s.done)
	}()

	// Use a line-based reader instead of json.NewDecoder so that non-JSON
	// output (e.g., from codex CLI) is gracefully skipped rather than causing
	// a fatal decode error that would set SessionFailed and stop all reading.
	scanner := bufio.NewScanner(s.stdout)
	scanner.Buffer(make([]byte, 0, 1024*1024), 10*1024*1024) // up to 10MB per line

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}

		// Record raw stdout activity before any parsing or routing so that
		// the desktop app can detect ongoing work even for lines the protocol
		// filters out (unknown types, stream_event filtering, etc.).
		s.lastStdoutAt.Store(time.Now().UnixNano())

		// Log raw line
		s.mu.Lock()
		if s.logFile != nil {
			_, _ = s.logFile.Write(line)
			_, _ = s.logFile.Write([]byte("\n"))
		}
		s.mu.Unlock()

		// Parse the line via the provider protocol. A single line can yield
		// more than one SDK message, so every parsed message is dispatched, not
		// just the first. Dropping the rest silently loses usage/context.
		parsed, _ := s.protocol.ParseLine(line)
		if len(parsed) == 0 {
			continue // Unrecognized/internal message — skip
		}

		for _, msg := range parsed {
			// Root is the safe default for legacy/generic protocol messages:
			// delegated-task adapters must opt into task provenance explicitly.
			// Central normalization keeps direct JSONL providers and test
			// protocols on the same contract as Claude, Codex, and OpenCode.
			if msg.Origin.Kind == "" {
				msg.Origin.Kind = llm.EventOriginRoot
			}
			if msg.OccurredAt.IsZero() {
				msg.OccurredAt = time.Now().UTC()
			}
			if s.watchdog != nil {
				s.watchdog.Observe(msg)
			}
			if msg.CompletionRequest != nil {
				if err := s.routePhaseCompletionRequest(msg); err != nil {
					log.Printf("session %s: completion request: %v", s.id, err)
				}
				continue
			}

			// Handle init message to capture model
			if msg.Init != nil {
				s.mu.Lock()
				if strings.TrimSpace(msg.Init.Model) != "" {
					s.model = msg.Init.Model
				}
				pidDir := s.pidDir
				s.mu.Unlock()

				// Update PID file with session ID for --resume support
				if pidDir != "" {
					if err := s.updatePIDFileSessionID(pidDir, s.protocol.SessionID()); err != nil {
						log.Printf("session %s: update PID file with session ID: %v", s.id, err)
					}
				}
			}

			// Handle control requests: try to auto-handle synchronously.
			// If handled (hook_callback, auto-approved tool), suppress the message
			// so the desktop app doesn't show a spurious permission prompt.
			if msg.ControlRequest != nil {
				msg.ControlRequest.Origin = msg.Origin
				if s.tryHandleControlRequest(msg) {
					// Auto-handled — don't forward to onMessage/attach/log.
					// Still log the raw JSONL (already done above).
					continue
				}
				s.mu.Lock()
				s.recordPendingControlRequestLocked(msg.ControlRequest)
				s.mu.Unlock()
			}

			// Handle result message. The statusCh signal is deferred until after
			// the message is appended to the log below, so receivers woken by
			// statusCh observe a MessageLog that already contains this result.
			if msg.Result != nil {
				s.mu.Lock()
				s.cost = msg.Result
				s.resultSeq++
				s.turnInFlight = false
				// Extract context window from modelUsage if available (Claude CLI).
				for _, mu := range msg.Result.ModelUsage {
					if mu.ContextWindow > 0 && s.latestUsage != nil {
						s.latestUsage.ContextWindow = mu.ContextWindow
						break
					}
				}
				// Fallback: if no usage was accumulated from streaming messages,
				// use the result's usage (covers sessions that only get a final result).
				if msg.Result.Usage != nil && s.accumulatedUsage == (llm.Usage{}) {
					s.accumulatedUsage = *msg.Result.Usage
				}
				// modelUsage is the session's cumulative total, the same scope
				// as total_cost_usd; result.usage covers only the latest turn.
				if total, ok := modelUsageTotal(msg.Result.ModelUsage); ok {
					s.accumulatedUsage.InputTokens = total.InputTokens
					s.accumulatedUsage.OutputTokens = total.OutputTokens
					s.accumulatedUsage.CacheReadInputTokens = total.CacheReadInputTokens
					s.accumulatedUsage.CacheCreationInputTokens = total.CacheCreationInputTokens
					s.streamedUsage = streamedMessageUsage{}
				}
				s.mu.Unlock()
			} else if msg.Assistant != nil || msg.Type == "stream_event" {
				s.setTurnInFlight(true)
			}

			// Capture usage from any assistant message that carries it.
			// With --include-partial-messages the final accumulated usage may
			// arrive on a partial-subtype message, so we do not filter by subtype.
			if msg.Assistant != nil && msg.Assistant.Message.Usage != nil {
				s.mu.Lock()
				s.latestUsage = msg.Assistant.Message.Usage
				// Accumulate: ADD per-message usage (Claude path — each message is a delta)
				u := *msg.Assistant.Message.Usage
				// Claude repeats a message's usage on every content block.
				if id := msg.Assistant.Message.ID; id != "" && id == s.streamedUsage.id {
					addUsageTokens(&s.accumulatedUsage, s.streamedUsage.usage, -1)
				}
				addUsageTokens(&s.accumulatedUsage, u, 1)
				s.streamedUsage = streamedMessageUsage{id: msg.Assistant.Message.ID, usage: u}
				s.mu.Unlock()
			}

			// Accumulate from provider-synthesized usage updates (Codex path).
			// These carry cumulative totals — use SET semantics.
			if msg.UsageUpdate != nil {
				s.mu.Lock()
				s.accumulatedUsage.InputTokens = msg.UsageUpdate.InputTokens
				s.accumulatedUsage.OutputTokens = msg.UsageUpdate.OutputTokens
				s.accumulatedUsage.CostUSD = msg.UsageUpdate.CostUSD
				if msg.UsageUpdate.CostSource != "" {
					s.accumulatedUsage.CostSource = msg.UsageUpdate.CostSource
					s.accumulatedUsage.CostCreditsMicros = msg.UsageUpdate.CostCreditsMicros
					// Cost() is an immutable terminal record: outcome
					// consumers also use its identity to detect new results.
					// Reconciliation updates cumulative usage only.

				}
				if msg.UsageUpdate.CacheReadInputTokens > 0 {
					s.accumulatedUsage.CacheReadInputTokens = msg.UsageUpdate.CacheReadInputTokens
				}
				if msg.UsageUpdate.CacheCreationInputTokens > 0 {
					s.accumulatedUsage.CacheCreationInputTokens = msg.UsageUpdate.CacheCreationInputTokens
				}
				// Track context window for ContextPercentage() (Codex provides this
				// via token usage update notifications).
				if msg.UsageUpdate.ContextWindow > 0 {
					if s.latestUsage == nil {
						s.latestUsage = &llm.Usage{}
					}
					s.latestUsage.ContextWindow = msg.UsageUpdate.ContextWindow
					s.latestUsage.ContextBaseline = msg.UsageUpdate.ContextBaseline
					// Only refresh the fill snapshot when the provider sent a
					// non-zero one. If Last is empty (thread resume before first
					// turn, Codex's fill_to_context_window corruption — see
					// openai/codex#16068), keep prior values rather than falling
					// back to lifetime-cumulative InputTokens, which would pin
					// the display at 100% for mature sessions.
					if msg.UsageUpdate.ContextTotalTokens > 0 {
						s.latestUsage.ContextTotalTokens = msg.UsageUpdate.ContextTotalTokens
						s.latestUsage.ContextInputTokens = msg.UsageUpdate.ContextInputTokens
						s.latestUsage.InputTokens = msg.UsageUpdate.ContextInputTokens
					} else if msg.UsageUpdate.ContextBaseline == 0 && (msg.UsageUpdate.InputTokens > 0 ||
						msg.UsageUpdate.CacheReadInputTokens > 0 ||
						msg.UsageUpdate.CacheCreationInputTokens > 0) {
						// Some providers report usage_update.used=0 for a completed
						// turn while the prompt result still carries token usage. Keep
						// the provider-reported window, but fall back to result tokens
						// for the fill numerator so the context meter does not stay
						// pinned at 0%.
						s.latestUsage.InputTokens = msg.UsageUpdate.InputTokens
						s.latestUsage.CacheReadInputTokens = msg.UsageUpdate.CacheReadInputTokens
						s.latestUsage.CacheCreationInputTokens = msg.UsageUpdate.CacheCreationInputTokens
					}
				}
				s.mu.Unlock()
			}

			s.observeRootOutput(msg)
			s.observeCompletionIntent(msg)

			// Notify tool use callback for non-partial assistant messages containing
			// tool_use blocks. This catches tool calls that bypass control requests
			// (e.g., --dangerously-skip-permissions). Partial messages are skipped
			// because their tool inputs may be incomplete streaming fragments.
			if msg.Assistant != nil && msg.Subtype != "partial" && s.onToolAllowed != nil {
				for _, block := range msg.Assistant.Message.Content {
					if block.IsToolUse() {
						s.onToolAllowed(block.Name, block.Input)
					}
				}
			}

			if len(msg.FileReads) > 0 && s.onFileRead != nil {
				for _, read := range msg.FileReads {
					if read.FilePath != "" {
						s.onFileRead(read)
					}
				}
			}

			// Track subagent (Task tool) lifecycle so shouldShutdownOnResult
			// and the loop waiter can tell an agent that yielded for running
			// background tasks apart from one that deliberately stopped.
			s.observeTaskActivity(msg)

			// Notify subagent (Task tool) lifecycle callback. These messages
			// are the main signal that a Task() call is still alive while the
			// main agent is blocked waiting for it to return, so we surface
			// them even though they don't otherwise affect session state.
			// Codex does not emit these.
			if (msg.TaskStarted != nil || msg.TaskProgress != nil || msg.TaskNotification != nil) && s.onSubagentEvent != nil {
				s.onSubagentEvent(msg)
			}

			// Stream events (from --include-partial-messages) are low-level API
			// deltas — too numerous for the message log. Forward delta events
			// (thinking, text, input_json) to the attach channel for the UI
			// spinner; skip everything else (message_start, content_block_stop, etc.).
			if msg.Type == "stream_event" {
				if msg.StreamDeltaType != "" {
					// Drop-oldest ring: a burst of deltas evicts stale
					// frames but never blocks readMessages or consumes
					// attachCh slots that critical messages need.
					s.streamRing.Push(msg)
				}
				if s.observer != nil {
					s.observer.ObserveSessionMessage(s.id, msg)
				}
				continue
			}

			// Append to message log. Assistant messages always go through
			// UpdateLastAssistantPartial so that a final (non-partial) assistant
			// message replaces the accumulated partial from streaming deltas
			// instead of being appended alongside it.
			var row int
			if msg.Assistant != nil {
				row = s.messageLog.UpdateLastAssistantPartial(msg)
			} else {
				row = s.messageLog.Append(msg)
			}
			if err := s.persistTranscriptRow(row, msg); err != nil {
				log.Printf("session %s: persist transcript: %v", s.id, err)
			}

			notifiedExternal := false

			// Result status is a completion signal for consumers that immediately
			// inspect both the message log and manager-derived session state.
			// Notify the external callback after the log append but before statusCh
			// so receivers woken by statusCh observe a complete result view.
			if msg.Result != nil {
				if onMessage != nil {
					onMessage(msg)
					notifiedExternal = true
				}

				// Coalesce instead of dropping when the size-1 buffer is
				// full: evict the stale status so the latest always lands.
				// Safe because this loop is the only producer, so the
				// retried send cannot fill the freed slot; the read loop
				// never blocks.
				status := resultSubtypeToStatus(msg.Result)
				for {
					select {
					case s.statusCh <- status:
					default:
						select {
						case <-s.statusCh:
						default:
						}
						continue
					}
					break
				}
			}

			// Result is usually the SDK's terminal signal for a Claude wrapper
			// turn. The wrapper (cat | shell ... nativeBin) can keep `cat`
			// blocked on stdin after the native binary exits, which prevents
			// process.Wait() from returning and leaves s.done unclosed. Close
			// stdin so cat drains, and start a watchdog that escalates
			// SIGTERM/SIGKILL if the wrapper isn't gone within the grace
			// window. PID is captured here so the watchdog never has to
			// acquire s.mu, which the cleanup defer holds while blocked in
			// process.Wait().
			//
			// The Codex provider (`codex app-server`) is multi-turn: the
			// process stays alive across turns and a Result on
			// turn/completed is NOT a process-exit signal. Closing stdin
			// here would EOF the JSON-RPC channel and kill the app-server,
			// which breaks the SessionWaitingHelp branch in
			// agent.WaitForPhaseOutcome that needs the session alive to deliver
			// a follow-up user message. Skip the wrapper-cleanup logic for
			// codex; cleanup happens via the explicit Stop() path instead.
			// Loop-managed Claude sessions also keep stdin open for truncated
			// turns so WaitForPhaseOutcome can send its auto-resume message on the
			// same session. Gate on the producer's lifecycle, not just the
			// message type.
			if msg.Result != nil && s.shouldShutdownOnResult(msg.Result) && s.resultShutdownStarted.CompareAndSwap(false, true) {
				s.mu.Lock()
				stdinW := s.stdin
				s.stdin = nil
				var pid int
				if s.process != nil && s.process.Process != nil {
					pid = s.process.Process.Pid
				}
				s.mu.Unlock()

				if stdinW != nil {
					_ = stdinW.Close()
				}
				if pid > 0 {
					go s.escalateAfterResult(pid, s.resultShutdownGraceDuration())
				}
			}

			// Forward to attach channel. Result and unhandled ControlRequest
			// messages are critical — the desktop app relies on them to clear the
			// "Thinking…" state and to surface permission/question prompts.
			//
			// ControlRequest takes the dedicated controlCh path (forwarder
			// goroutine bridges into attachCh with a much larger timeout)
			// because dropping one strands the SDK subprocess waiting for a
			// response, which the LLM eventually surfaces as an opaque
			// "tool errored" — see forwardControlRequests for the design
			// rationale.
			//
			// Result still uses the bounded-blocking send onto attachCh:
			// dropping a Result is recoverable (the desktop app's spinner state
			// snaps back on the next assistant message), and routing
			// Results onto controlCh would couple two different timeouts
			// onto a shared queue.
			if msg.ControlRequest != nil {
				select {
				case s.controlCh <- msg:
				case <-s.done:
					// Session shutting down; drop is fine.
				}
			} else if msg.Result != nil {
				if !s.hasAttachConsumer() {
					select {
					case s.attachCh <- msg:
					default:
					}
				} else {
					attachTimeout := s.criticalAttachTimeout()
					criticalSendTimer := time.NewTimer(attachTimeout)
					select {
					case s.attachCh <- msg:
					case <-criticalSendTimer.C:
						log.Printf("session %s: dropped critical SDK message (type=%s) after %s on full attachCh", s.id, msg.Type, attachTimeout)
						// Additive metric: surface the drop to observability so
						// dashboards / watchdogs can alert on a stuck consumer
						// without having to grep agentic.log. The log line above
						// is intentionally preserved — the reporter is additive.
						s.mu.Lock()
						reporter := s.attachDropReporter
						featureID := s.featureID
						phaseName := s.phase.String()
						s.mu.Unlock()
						if reporter != nil {
							reporter.ReportAttachDrop(s.id, featureID, phaseName, msg.Type, attachTimeout)
						}
					}
					criticalSendTimer.Stop()
				}
			} else {
				select {
				case s.attachCh <- msg:
				default:
				}
			}

			// Notify external callback
			if onMessage != nil && !notifiedExternal {
				onMessage(msg)
			}
			// The observer runs last so it sees the session status the
			// manager derived from this message.
			if s.observer != nil {
				s.observer.ObserveSessionMessage(s.id, msg)
			}
		}
	}

	// If the scanner exited due to an error (e.g., token too long for a
	// >10MB line), the subprocess may still be running and blocked writing
	// to the full pipe buffer. Kill the process so cmd.Wait() can return
	// and the session reaches a terminal state instead of hanging.
	if scanner.Err() != nil {
		s.mu.Lock()
		proc := s.process
		s.mu.Unlock()
		if proc != nil && proc.Process != nil {
			_ = proc.Process.Kill()
		}
	}
}

// tryHandleControlRequest attempts to handle a control_request synchronously.
// Returns true if the request was fully handled (response sent to CLI) and the
// message should NOT be forwarded to the desktop app's session channel.
// Returns false if the request needs user interaction (AskUserQuestion, deferred
// permission) and must be surfaced to the desktop app.
func (s *Session) tryHandleControlRequest(msg llm.SDKMessage) bool {
	req := msg.ControlRequest
	if req == nil {
		return false
	}

	// Hook callbacks from the initialize handshake: always auto-continue.
	if req.Request.Subtype == "hook_callback" {
		_ = s.protocol.RespondToHook(req.RequestID)
		return true
	}

	// Only handle can_use_tool requests from here.
	if req.Request.Subtype != "can_use_tool" {
		return false
	}

	// AskUserQuestion normally surfaces to the desktop app, except for allowlisted
	// confidence-qualified creator questions that the session can answer safely.
	// Sub-agent questions are denied outside the supervisor, whose user answers
	// them directly.
	if req.Request.ToolName == "AskUserQuestion" {
		if msg.Origin.Kind == llm.EventOriginTask && s.Kind() != ports.KindSupervisor {
			s.respondToControlViaProtocol(
				req.RequestID,
				false,
				nil,
				"Delegated tasks cannot ask the user directly; report the question to the root agent.",
			)
			return true
		}
		if s.tryAutoPickAskUser(req) {
			return true
		}
		return false
	}

	handler := s.permHandler
	if handler == nil {
		return false
	}

	permReq := ports.ToolPermissionRequest{
		RequestID:        req.RequestID,
		ToolName:         req.Request.ToolName,
		Input:            string(req.Request.Input),
		SessionID:        s.protocol.SessionID(),
		LogicalSessionID: s.id,
		FeatureID:        s.featureID,
		Phase:            s.phase,
		RepoName:         s.repoName,
		Iteration:        s.iteration,
		ProviderName:     s.providerName,
		Ctx:              s.lifecycleCtx(),
		AppendStatus:     s.appendLocalStatus,
	}

	decision, err := handler.CanUseTool(permReq)
	if err != nil {
		s.respondToControlViaProtocol(req.RequestID, false, nil, err.Error())
		return true
	}

	switch decision.Behavior {
	case "allow":
		s.respondToControlViaProtocol(req.RequestID, true, req.Request.Input, "")
		if s.onToolAllowed != nil {
			s.onToolAllowed(req.Request.ToolName, req.Request.Input)
		}
		return true
	case "deny":
		s.respondToControlViaProtocol(req.RequestID, false, nil, decision.Reason)
		return true
	case "":
		req.AutoApproveOffer = decision.AutoApproveOffer
		req.AutomaticReview = decision.AutomaticReview
		req.DeferralReason = decision.Reason
		return false
	default:
		s.respondToControlViaProtocol(req.RequestID, true, req.Request.Input, "")
		if s.onToolAllowed != nil {
			s.onToolAllowed(req.Request.ToolName, req.Request.Input)
		}
		return true
	}
}

func (s *Session) appendLocalStatus(text string) error {
	if s == nil || s.messageLog == nil {
		return errors.New("session message log unavailable")
	}
	msg := llm.SDKMessage{
		Type: "status",
		Status: &llm.StatusMessage{
			Type:      "status",
			SessionID: s.protocol.SessionID(),
			Message:   text,
		},
	}
	if err := s.persistTranscriptRow(s.messageLog.Append(msg), msg); err != nil {
		log.Printf("session %s: persist status: %v", s.id, err)
	}
	select {
	case s.attachCh <- msg:
	default:
	}
	s.mu.Lock()
	onMessage := s.onMessage
	s.mu.Unlock()
	if onMessage != nil {
		onMessage(msg)
	}
	return nil
}

func (s *Session) tryAutoPickAskUser(req *llm.ControlRequestMessage) bool {
	if req == nil || s.askUserAutoPick == nil || s.askUserAutoPick.LoadInquireness == nil {
		return false
	}
	if !askUserAutoPickPurposeCanPick(s.askUserAutoPick.Purpose) {
		return false
	}
	inquireness, err := s.askUserAutoPick.LoadInquireness()
	if err != nil {
		return false
	}
	// A rejected input parses to an empty bundle, which declines.
	bundle, _ := askuser.Parse(req.Request.Input)
	decision := decideAskUserAutoPickBundle(bundle, askUserAutoPickDecisionContext{
		Purpose:     s.askUserAutoPick.Purpose,
		Inquireness: inquireness,
	})
	if !decision.Pickable {
		if merged, ok := s.mergeAskUserToolUseConfidence(req.Request.Input); ok {
			decision = decideAskUserAutoPickBundle(merged, askUserAutoPickDecisionContext{
				Purpose:     s.askUserAutoPick.Purpose,
				Inquireness: inquireness,
			})
		}
	}
	if !decision.Pickable {
		return false
	}
	resolved, err := bundle.Resolve(decision.Answers)
	if err != nil {
		return false
	}

	confidenceByIndex := make(map[int]float64, len(decision.Selections))
	for _, selection := range decision.Selections {
		confidenceByIndex[selection.Index] = selection.Confidence
	}
	if err := s.respondToAskUserAutoPicked(req.RequestID, resolved, confidenceByIndex); err != nil {
		return false
	}

	if s.askUserAutoPick.OnQuestionAutoPicked != nil {
		for _, selection := range decision.Selections {
			s.askUserAutoPick.OnQuestionAutoPicked(selection.Question, selection.Answer, selection.Confidence)
		}
	}
	return true
}

// mergeAskUserToolUseConfidence finds the latest assistant AskUserQuestion
// tool-use block with the control request's auto-pick signature and returns
// the control request's bundle with the option confidence the tool-use block
// carried, which the Claude CLI strips from the control request.
func (s *Session) mergeAskUserToolUseConfidence(controlInput json.RawMessage) (askuser.Bundle, bool) {
	control, err := askuser.Parse(controlInput)
	if err != nil {
		return askuser.Bundle{}, false
	}
	merged, ok := askuser.RecoverConfidence(control, s.messageLog.ToolUseBlocks(), func(block llm.ContentBlock) (string, []byte) {
		return block.Name, block.Input
	})
	if !ok {
		// A miss reports no match: the caller keeps its first decision.
		return askuser.Bundle{}, false
	}
	return merged, true
}

// respondToControlViaProtocol sends a control response through the session's protocol.
func (s *Session) respondToControlViaProtocol(requestID string, allow bool, originalInput json.RawMessage, reason string) {
	if s.watchdog != nil {
		s.watchdog.ResolveControlRequest(requestID, "")
	}
	_ = s.protocol.RespondToControl(requestID, allow, originalInput, reason)
}

// SendUserMessage sends a user message to the session via JSON stdin.
func (s *Session) SendUserMessage(text string) error {
	return s.SendUserMessageWithHiddenContext(text, "")
}

// ApplySettings delegates an in-place model/effort change to a provider that
// supports it. The supervisor can fall back to a relaunch otherwise.
func (s *Session) ApplySettings(ctx context.Context, model, effort string) error {
	s.mu.Lock()
	p := s.protocol
	s.mu.Unlock()
	updater, ok := p.(interface {
		ApplySettings(context.Context, string, string) error
	})
	if !ok {
		return llm.ErrNotSupported
	}
	return updater.ApplySettings(ctx, model, effort)
}

// ForceCompactionForTest invokes a provider's native compaction in opt-in
// integration tests. Normal supervisor operation never calls this method.
func (s *Session) ForceCompactionForTest(ctx context.Context) error {
	s.mu.Lock()
	p := s.protocol
	s.mu.Unlock()
	compactor, ok := p.(interface{ ForceCompactionForTest(context.Context) error })
	if !ok {
		return llm.ErrNotSupported
	}
	return compactor.ForceCompactionForTest(ctx)
}

// SendUserMessageWithHiddenContext sends a user turn whose provider-bound
// text is the hidden context, a blank line, then the visible message, while
// the locally appended chat transcript record carries only the visible
// message. Empty hidden context behaves exactly like SendUserMessage.
func (s *Session) SendUserMessageWithHiddenContext(visible, hiddenContext string) error {
	s.mu.Lock()
	s.hasUnansweredQuestion = false
	// A committable outcome outlives an unrelated user message — a chat nudge
	// must not destroy a recorded success that has not been committed yet.
	// Only the harness discards one, via ClearRootCompletionIntent.
	if !s.rootCompletionIntent.Valid() {
		s.rootCompletionIntent = llm.CompletionIntent{}
	}
	s.clearPendingControlRequestsLocked()
	if s.status == SessionWaitingHelp {
		s.setStatusLocked(SessionRunning)
	}
	s.mu.Unlock()

	// The wire text carries the hidden context; the echo below never does.
	wireText := visible
	if hiddenContext = strings.TrimSpace(hiddenContext); hiddenContext != "" {
		wireText = hiddenContext + "\n\n" + visible
	}
	// Marked before sending so a fast Result cannot be followed by a stale mark.
	s.setTurnInFlight(true)
	if err := s.protocol.SendUserMessage(wireText); err != nil {
		s.setTurnInFlight(false)
		return err
	}

	if s.Kind().Conversational() && strings.TrimSpace(visible) != "" {
		msg := llm.SDKMessage{
			Type:            "user",
			LocallyAppended: true,
			User: &llm.UserMessage{Message: llm.ConversationMsg{
				Role:    "user",
				Content: []llm.ContentBlock{{Type: "text", Text: visible}},
			}},
		}
		row := s.messageLog.Append(msg)
		if err := s.persistTranscriptRow(row, msg); err != nil {
			log.Printf("session %s: persist chat user message: %v", s.id, err)
		}
	}
	return nil
}

// RootCompletionIntent returns the structured outcome emitted by the current
// root-agent turn. A detached value is returned so callers cannot mutate
// session state.
func (s *Session) RootCompletionIntent() llm.CompletionIntent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rootCompletionIntent
}

// UsesStructuredCompletion reports whether this session's phase outcomes
// arrive through an explicit provider tool instead of assistant prose.
func (s *Session) UsesStructuredCompletion() bool {
	protocol, ok := s.protocol.(llm.StructuredCompletionProtocol)
	return ok && protocol.UsesStructuredCompletion()
}

// PhaseCompletionRequests is buffered so requests arriving immediately after
// startup can wait for the coordinator without blocking provider stdout.
func (s *Session) PhaseCompletionRequests() <-chan llm.PhaseCompletionRequest {
	if !s.UsesStructuredCompletion() {
		return nil
	}
	return s.phaseCompletionRequests
}

func (s *Session) routePhaseCompletionRequest(msg llm.SDKMessage) error {
	protocol, ok := s.protocol.(llm.StructuredCompletionProtocol)
	if !ok || !protocol.UsesStructuredCompletion() {
		return fmt.Errorf("structured completion is not enabled")
	}
	request := *msg.CompletionRequest
	if !msg.Origin.IsRoot() {
		return protocol.RespondToCompletion(request.RequestID, false, "Only the root agent may complete the phase.")
	}
	if !request.Intent.Valid() {
		return protocol.RespondToCompletion(request.RequestID, false, "Provide a valid completion outcome: success or retry.")
	}
	s.mu.Lock()
	if s.pendingPhaseCompletion != nil {
		s.mu.Unlock()
		return protocol.RespondToCompletion(request.RequestID, false, "A completion request is already being validated. Wait for its result.")
	}
	s.pendingPhaseCompletion = &request
	select {
	case s.phaseCompletionRequests <- request:
		s.mu.Unlock()
		return nil
	default:
		s.pendingPhaseCompletion = nil
		s.mu.Unlock()
		return protocol.RespondToCompletion(request.RequestID, false, "A completion request is already queued. Wait for its result.")
	}
}

// RespondToPhaseCompletion returns the coordinator's decision to the provider.
// Accepted requests do not become prose outcomes: the coordinator already
// owns their commit and shutdown, and must send this response before stopping.
func (s *Session) RespondToPhaseCompletion(requestID string, accepted bool, message string) error {
	protocol, ok := s.protocol.(llm.StructuredCompletionProtocol)
	if !ok || !protocol.UsesStructuredCompletion() {
		return fmt.Errorf("structured completion is not enabled")
	}
	s.mu.Lock()
	request := s.pendingPhaseCompletion
	if request == nil || request.RequestID != requestID {
		s.mu.Unlock()
		return fmt.Errorf("completion request %q is not pending", requestID)
	}
	// Release the answered request before the provider can observe its result.
	// A corrected request can arrive while the response write is returning.
	s.pendingPhaseCompletion = nil
	s.mu.Unlock()
	if err := protocol.RespondToCompletion(requestID, accepted, message); err != nil {
		s.mu.Lock()
		// Preserve a newer request if the provider received the response even
		// though the transport ultimately reported an error.
		if s.pendingPhaseCompletion == nil {
			s.pendingPhaseCompletion = request
		}
		s.mu.Unlock()
		return err
	}
	return nil
}

// observeRootOutput records substantive root assistant output. Thinking and
// partial deltas can be replayed or followed by a complete assistant record.
func (s *Session) observeRootOutput(msg llm.SDKMessage) {
	if !s.keepAliveOnTurnResult ||
		msg.Assistant == nil || msg.Subtype == "partial" || !msg.Origin.IsRoot() {
		return
	}
	assistant := msg.Assistant.Message
	key := ""
	for _, block := range assistant.Content {
		if block.IsToolUse() || (block.IsText() && strings.TrimSpace(block.Text) != "") {
			if assistant.ID != "" {
				key = "message:" + assistant.ID
			} else if block.IsToolUse() && block.ID != "" {
				key = "tool:" + block.ID
			} else {
				// For providers without message IDs, omit volatile metadata
				// such as token usage when detecting repeated output.
				data, _ := json.Marshal(assistant.Content)
				key = fmt.Sprintf("content:%x", sha256.Sum256(data))
			}
			break
		}
	}
	if key == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.kind.Conversational() {
		return
	}
	if _, seen := s.seenRootOutputIDs[key]; seen {
		return
	}
	if s.seenRootOutputIDs == nil {
		s.seenRootOutputIDs = make(map[string]struct{})
	}
	s.seenRootOutputIDs[key] = struct{}{}
	s.rootOutputResultSeq = s.resultSeq
}

// observeCompletionIntent tracks only final root-assistant text. A child task
// may repeat the system prompt or emit completion-like text, but its origin
// prevents that output from authorizing the phase.
func (s *Session) observeCompletionIntent(msg llm.SDKMessage) {
	if s.UsesStructuredCompletion() {
		return
	}
	if msg.Assistant == nil || msg.Subtype == "partial" || !msg.Origin.IsRoot() {
		return
	}
	var text strings.Builder
	for _, block := range msg.Assistant.Message.Content {
		if block.IsText() {
			text.WriteString(block.Text)
		}
	}
	intent := llm.ParseCompletionIntent(text.String())
	s.mu.Lock()
	// Untagged trailing text parses as the zero intent; letting it overwrite a
	// committable outcome would silently erase the phase result.
	if intent.Found || !s.rootCompletionIntent.Valid() {
		s.rootCompletionIntent = intent
	}
	valid := s.rootCompletionIntent.Valid()
	s.mu.Unlock()
	if valid {
		s.signalRootOutcome()
	}
}

// signalRootOutcome wakes one waiter per recorded committable outcome,
// coalescing repeats into the size-1 buffer.
func (s *Session) signalRootOutcome() {
	select {
	case s.rootOutcomeCh <- struct{}{}:
	default:
	}
}

// ClearRootCompletionIntent discards the recorded root outcome so a correction
// turn starts clean. Called by the harness after it rejects a commit.
func (s *Session) ClearRootCompletionIntent() {
	s.mu.Lock()
	s.rootCompletionIntent = llm.CompletionIntent{}
	s.mu.Unlock()
}

// RespondToControl sends a control response to a pending control request.
func (s *Session) RespondToControl(requestID string, allow bool, reason string) error {
	s.permissionResponseMu.Lock()
	defer s.permissionResponseMu.Unlock()
	return s.respondToPendingControl(requestID, allow, reason)
}

// RespondToControlRemember lets providers with a native session permission
// memory receive the user's remembered approval as such.
func (s *Session) RespondToControlRemember(requestID string) error {
	s.permissionResponseMu.Lock()
	defer s.permissionResponseMu.Unlock()
	if _, ok := s.protocol.(llm.RememberingControlResponder); !ok {
		return s.respondToPendingControl(requestID, true, "")
	}
	s.mu.Lock()
	pending := s.findPendingControlRequestLocked(requestID)
	if pending == nil {
		s.mu.Unlock()
		return errors.New("permission request is no longer pending")
	}
	toolName := pending.Request.ToolName
	s.mu.Unlock()
	if err := s.protocol.(llm.RememberingControlResponder).RespondToControlRemember(requestID); err != nil {
		return err
	}
	s.mu.Lock()
	if s.findPendingControlRequestLocked(requestID) == pending {
		s.removePendingControlRequestLocked(requestID)
	}
	if s.status == SessionWaitingPermission && len(s.pendingControlRequests) == 0 {
		s.setStatusLocked(SessionRunning)
	}
	s.mu.Unlock()
	if s.observer != nil {
		s.observer.ObserveControlAnswer(s.id, ports.ControlAnswer{RequestID: requestID, ToolName: toolName, Allowed: true})
	}
	return nil
}

// RetryAutomaticReview reruns only a previously failed review. It neither
// grants permission itself nor changes auto mode or remembered rules.
func (s *Session) RetryAutomaticReview(requestID string) error {
	if !s.permissionResponseMu.TryLock() {
		return errors.New("a permission response is already in progress")
	}
	defer s.permissionResponseMu.Unlock()
	s.mu.Lock()
	pending := s.findPendingControlRequestLocked(requestID)
	if pending == nil || pending.AutomaticReview == nil || pending.Request.ToolName != "Bash" || s.permHandler == nil {
		s.mu.Unlock()
		return errors.New("automatic review is not available for this request")
	}
	input := string(pending.Request.Input)
	s.mu.Unlock()
	decision, err := s.permHandler.CanUseTool(ports.ToolPermissionRequest{
		RequestID: requestID, ToolName: "Bash", Input: input,
		LogicalSessionID: s.id, FeatureID: s.featureID, Phase: s.phase,
		RepoName: s.repoName, Iteration: s.iteration, ProviderName: s.providerName,
		Ctx: s.lifecycleCtx(), AppendStatus: s.appendLocalStatus, RetryAutomaticReview: true,
	})
	if err != nil {
		return err
	}
	if err := s.lifecycleCtx().Err(); err != nil {
		return err
	}
	if decision.Behavior == "allow" {
		return s.respondToPendingControl(requestID, true, "")
	}
	// A failed or deferred review leaves the request pending for the user.
	s.mu.Lock()
	if s.findPendingControlRequestLocked(requestID) == pending {
		updated := *pending
		updated.AutomaticReview = decision.AutomaticReview
		updated.AutoApproveOffer = decision.AutoApproveOffer
		for i, request := range s.pendingControlRequests {
			if request == pending {
				s.pendingControlRequests[i] = &updated
				break
			}
		}
	}
	s.mu.Unlock()
	return nil
}

func (s *Session) respondToPendingControl(requestID string, allow bool, reason string) error {
	s.mu.Lock()
	pending := s.findPendingControlRequestLocked(requestID)
	if pending == nil {
		s.mu.Unlock()
		return errors.New("permission request is no longer pending")
	}

	var originalInput json.RawMessage
	if pending != nil {
		originalInput = pending.Request.Input
	}
	toolName := pending.Request.ToolName
	wireReason := reason
	if !allow {
		wireReason = withDeferralReason(reason, pending.DeferralReason)
	}
	s.mu.Unlock()

	if err := s.protocol.RespondToControl(requestID, allow, originalInput, wireReason); err != nil {
		return err
	}

	s.mu.Lock()
	if pending != nil && s.findPendingControlRequestLocked(requestID) == pending {
		s.removePendingControlRequestLocked(requestID)
	}
	if s.status == SessionWaitingPermission && len(s.pendingControlRequests) == 0 {
		s.setStatusLocked(SessionRunning)
	}
	s.mu.Unlock()

	if s.observer != nil {
		s.observer.ObserveControlAnswer(s.id, ports.ControlAnswer{
			RequestID: requestID,
			ToolName:  toolName,
			Allowed:   allow,
			Reason:    reason,
		})
	}
	return nil
}

// withDeferralReason appends the permission handler's deferral explanation to
// the user's denial so the model learns why the request needed a prompt.
func withDeferralReason(reason, deferral string) string {
	switch {
	case deferral == "":
		return reason
	case reason == "":
		return deferral
	default:
		return reason + ". " + deferral
	}
}

// RespondToAskUser sends a control response that allows an AskUserQuestion
// tool use and supplies the user's answers, resolved against the request's
// question bundle. The Q&A log, the locally echoed user messages and the
// observer's text-keyed answers all derive from resolved, in question order.
//
// The request is released before the write so a follow-up question the
// provider sends on receipt is not mistaken for the answered one. A rejected
// write restores the request so it can be answered again.
func (s *Session) RespondToAskUser(requestID string, resolved askuser.Resolved) error {
	s.mu.Lock()
	answered := s.findPendingControlRequestLocked(requestID)
	priorStatus := s.status
	s.mu.Unlock()
	s.captureAskUserResponse(requestID, resolved, nil)

	if err := s.protocol.RespondToAskUser(requestID, resolved); err != nil {
		s.restoreAskUserRequest(answered, priorStatus, resolved)
		return err
	}
	s.appendAskUserMessages(resolved, nil)
	if s.observer != nil {
		s.observer.ObserveControlAnswer(s.id, ports.ControlAnswer{
			RequestID: requestID,
			ToolName:  "AskUserQuestion",
			Allowed:   true,
			Answers:   resolved.ByText(),
		})
	}
	return nil
}

// restoreAskUserRequest undoes captureAskUserResponse after the provider
// rejected the answer, unless a newer request with the same ID has arrived.
func (s *Session) restoreAskUserRequest(answered *llm.ControlRequestMessage, priorStatus SessionStatus, resolved askuser.Resolved) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if answered != nil && s.findPendingControlRequestLocked(answered.RequestID) == nil {
		s.recordPendingControlRequestLocked(answered)
	}
	if n := len(s.qaLog) - len(resolved.Answers); n >= 0 && len(resolved.Answers) > 0 {
		matches := true
		for i, a := range resolved.Answers {
			if s.qaLog[n+i].Question != a.Question {
				matches = false
				break
			}
		}
		if matches {
			s.qaLog = s.qaLog[:n]
		}
	}
	s.hasUnansweredQuestion = s.hasPendingAskUserQuestionLocked()
	if s.hasUnansweredQuestion && priorStatus == SessionWaitingHelp && s.status == SessionRunning {
		s.setStatusLocked(SessionWaitingHelp)
	}
}

// respondToAskUserAutoPicked delivers auto-picked answers. confidenceByIndex
// holds each question's selection confidence keyed by one-based question
// index.
func (s *Session) respondToAskUserAutoPicked(requestID string, resolved askuser.Resolved, confidenceByIndex map[int]float64) error {
	if err := s.protocol.RespondToAskUser(requestID, resolved); err != nil {
		return err
	}
	s.captureAskUserResponse(requestID, resolved, confidenceByIndex)
	s.appendAskUserMessages(resolved, confidenceByIndex)
	return nil
}

// appendAskUserMessages appends locally-recorded AskUserQuestion answers to the
// message log, in question order. confidenceByIndex is non-nil for the
// auto-picked path (answers get tagged with auto-pick metadata) and nil for
// the manual path.
func (s *Session) appendAskUserMessages(resolved askuser.Resolved, confidenceByIndex map[int]float64) {
	autoPicked := confidenceByIndex != nil
	if autoPicked {
		if len(resolved.Answers) == 0 || len(confidenceByIndex) == 0 {
			return
		}
	} else if len(resolved.Answers) == 0 || s.messageLog == nil {
		return
	}

	if !autoPicked && s.hasTrailingManualAskUserMessages(resolved) {
		return
	}

	for _, a := range resolved.Answers {
		var confidence float64
		if autoPicked {
			c, ok := confidenceByIndex[a.Index]
			if !ok || a.Raw == "" {
				continue
			}
			confidence = c
		} else if a.Raw == "" {
			continue
		}

		msg := llm.SDKMessage{
			Type:            "user",
			LocallyAppended: true,
			User: &llm.UserMessage{
				Message: llm.ConversationMsg{
					Role:    "user",
					Content: []llm.ContentBlock{{Type: "text", Text: a.Raw}},
				},
			},
		}
		if autoPicked {
			msg.AutoPicked = true
			msg.AutoPickQuestion = a.Question
			msg.AutoPickConfidence = confidence
		}
		if err := s.persistTranscriptRow(s.messageLog.Append(msg), msg); err != nil {
			log.Printf("session %s: persist ask-user answer: %v", s.id, err)
		}
	}
}

func (s *Session) hasTrailingManualAskUserMessages(resolved askuser.Resolved) bool {
	if s.messageLog == nil {
		return false
	}
	want := make([]string, 0, len(resolved.Answers))
	for _, a := range resolved.Answers {
		if a.Raw != "" {
			want = append(want, a.Raw)
		}
	}
	if len(want) == 0 {
		return true
	}
	msgs := s.messageLog.Messages()
	if len(msgs) < len(want) {
		return false
	}
	msgs = msgs[len(msgs)-len(want):]
	for i, msg := range msgs {
		if msg.User == nil || !msg.LocallyAppended || msg.AutoPicked {
			return false
		}
		if len(msg.User.Message.Content) != 1 || !msg.User.Message.Content[0].IsText() {
			return false
		}
		if msg.User.Message.Content[0].Text != want[i] {
			return false
		}
	}
	return true
}

func (s *Session) captureAskUserResponse(requestID string, resolved askuser.Resolved, confidenceByIndex map[int]float64) {
	s.mu.Lock()
	s.removePendingControlRequestLocked(requestID)
	// hasUnansweredQuestion stays true while any other AskUserQuestion
	// is still outstanding — only the last response answer clears it.
	s.hasUnansweredQuestion = s.hasPendingAskUserQuestionLocked()
	if s.status == SessionWaitingHelp && !s.hasUnansweredQuestion {
		s.setStatusLocked(SessionRunning)
	}
	for _, a := range resolved.Answers {
		confidence, autoPicked := confidenceByIndex[a.Index]
		s.qaLog = append(s.qaLog, QAPair{
			Question:   a.Question,
			Answer:     a.Raw,
			AutoPicked: autoPicked,
			Confidence: confidence,
		})
	}
	s.mu.Unlock()
}

// SetHasUnansweredQuestion atomically sets hasUnansweredQuestion under the
// session mutex. Use this from any goroutine (e.g. phase runners, readyCheck
// closures) instead of writing the field directly.
func (s *Session) SetHasUnansweredQuestion(v bool) {
	s.mu.Lock()
	s.hasUnansweredQuestion = v
	s.mu.Unlock()
}

// HasPendingAskUserQuestion returns true when the session is currently waiting
// on at least one AskUserQuestion control request.
func (s *Session) HasPendingAskUserQuestion() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.hasUnansweredQuestion {
		return true
	}
	return s.hasPendingAskUserQuestionLocked()
}

// HasPendingRootAskUserQuestion reports whether the root agent is waiting for
// user input. Delegated-task questions are denied at ingress and never create
// this gate.
func (s *Session) HasPendingRootAskUserQuestion() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, cr := range s.pendingControlRequests {
		if cr != nil &&
			cr.Request.ToolName == "AskUserQuestion" &&
			cr.Origin.IsRoot() {
			return true
		}
	}
	return false
}

// hasPendingAskUserQuestionLocked reports whether any pending
// control_request is for the AskUserQuestion tool. Caller must hold s.mu.
func (s *Session) hasPendingAskUserQuestionLocked() bool {
	for _, cr := range s.pendingControlRequests {
		if cr != nil && cr.Request.ToolName == "AskUserQuestion" {
			return true
		}
	}
	return false
}

// Interrupt cancels the agent's current turn while keeping the session
// alive for follow-up messages. Prefers the provider's protocol-level
// interrupt (Claude: control_request/interrupt); falls back to SIGINT on
// the CLI's process group when the provider returns ErrNotSupported
// (Codex). Safe to call when no turn is active — the CLI treats it as a
// no-op and replies with an interrupted-turn result.
func (s *Session) Interrupt() error {
	s.mu.Lock()
	p := s.protocol
	proc := s.process
	s.mu.Unlock()

	err := p.Interrupt()
	if err == nil {
		return nil
	}
	if !errors.Is(err, llm.ErrNotSupported) {
		return err
	}

	if proc == nil || proc.Process == nil {
		return nil
	}
	pgid := proc.Process.Pid
	if err := syscall.Kill(-pgid, syscall.SIGINT); err != nil {
		return fmt.Errorf("sending SIGINT to session pgid %d: %w", pgid, err)
	}
	return nil
}

func (s *Session) setTurnInFlight(v bool) {
	s.mu.Lock()
	s.turnInFlight = v
	s.mu.Unlock()
}

// interruptTurnForStop asks the provider to end an in-flight turn and waits,
// bounded, for its Result so the turn's cost is recorded. No SIGINT fallback:
// Stop escalates on its own. Conversational sessions mark a cut turn as
// interrupted themselves, so their turns are not completed here.
func (s *Session) interruptTurnForStop() {
	s.mu.Lock()
	p := s.protocol
	inFlight := s.turnInFlight && s.stdin != nil && s.process != nil && !s.kind.Conversational()
	seq := s.resultSeq
	grace := s.stopInterruptGrace
	s.mu.Unlock()
	if !inFlight || p == nil || p.Interrupt() != nil {
		return
	}
	if grace <= 0 {
		grace = stopInterruptGrace
	}
	deadline := time.NewTimer(grace)
	defer deadline.Stop()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-deadline.C:
			return
		case <-tick.C:
			if s.ResultSeq() != seq {
				return
			}
		}
	}
}

// Stop gracefully stops the session: interrupt an in-flight turn → close
// stdin → SIGTERM → SIGKILL.
func (s *Session) Stop() error {
	s.mu.Lock()
	if !s.stopRequested {
		s.stopRequested = true
		s.stopResultSeq = s.resultSeq
	}
	s.mu.Unlock()
	s.lifecycleCancel()
	s.disposePermissionHandler()
	s.interruptTurnForStop()

	s.mu.Lock()
	proc := s.process
	w := s.stdin
	recoveredPID := s.recoveredPID
	pidDir := s.pidDir
	repoName := s.repoName
	s.mu.Unlock()

	if proc == nil || proc.Process == nil {
		if recoveredPID > 0 {
			// Recovered sessions still own the original provider process group.
			// Use the same bounded group termination as ordinary recovery so a
			// child cannot survive after its group leader exits.
			terminateProcessGroup(recoveredPID)
			s.mu.Lock()
			s.setStatusLocked(SessionDone)
			s.recoveredPID = 0
			s.mu.Unlock()
			s.CloseDone()
			if pidDir != "" {
				_ = removePIDFile(pidDir, s.id, repoName)
			}
		}
		return nil
	}

	// Close stdin to signal EOF
	if w != nil {
		_ = w.Close()
		s.mu.Lock()
		s.stdin = nil
		s.mu.Unlock()
	}

	// Wait up to 5s for exit
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-s.done:
		return nil
	case <-timer.C:
	}

	// SIGTERM the entire process group so child processes are also signaled.
	// The process was started with Setpgid: true, so its PGID equals its PID.
	pgid := proc.Process.Pid
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	timer2 := time.NewTimer(5 * time.Second)
	defer timer2.Stop()
	select {
	case <-s.done:
		return nil
	case <-timer2.C:
	}

	// SIGKILL the entire process group
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	<-s.done
	return nil
}

type disposablePermissionHandler interface {
	Dispose()
}

func (s *Session) disposePermissionHandler() {
	s.permissionHandlerDisposeOnce.Do(func() {
		s.mu.Lock()
		handler := s.permHandler
		s.mu.Unlock()
		if disposable, ok := handler.(disposablePermissionHandler); ok {
			disposable.Dispose()
		}
	})
}

func (s *Session) Wait() {
	<-s.done
}

// observeTaskActivity folds provider-normalized task lifecycle events into a
// durable snapshot. Progress can create a task when the start event predates
// the current stream; terminal events retain the task for post-run inspection.
func (s *Session) observeTaskActivity(msg llm.SDKMessage) {
	key := ""
	taskID := ""
	toolUseID := ""
	switch {
	case msg.TaskStarted != nil:
		taskID = msg.TaskStarted.TaskID
		toolUseID = msg.TaskStarted.ToolUseID
	case msg.TaskProgress != nil:
		taskID = msg.TaskProgress.TaskID
		toolUseID = msg.TaskProgress.ToolUseID
	case msg.TaskNotification != nil:
		taskID = msg.TaskNotification.TaskID
		toolUseID = msg.TaskNotification.ToolUseID
	default:
		return
	}
	key = backgroundTaskKey(taskID, toolUseID)
	if key == "" {
		return
	}
	at := msg.OccurredAt
	if at.IsZero() {
		at = time.Now().UTC()
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.taskActivities == nil {
		s.taskActivities = make(map[string]*llm.TaskActivity)
	}
	activity := s.findTaskActivityLocked(taskID, toolUseID)
	if activity == nil {
		stableID := taskID
		if stableID == "" {
			stableID = toolUseID
		}
		activity = &llm.TaskActivity{
			TaskID:    stableID,
			ToolUseID: toolUseID,
			State:     llm.TaskActivityRunning,
			StartedAt: at,
		}
		s.taskActivities[key] = activity
	} else if !activity.IsRunning() && msg.TaskNotification == nil {
		// Provider events can arrive slightly out of order. Once a task has a
		// terminal notification, delayed start/progress must never resurrect it
		// and strand the phase behind a phantom live task.
		return
	}
	if taskID != "" && (activity.TaskID == "" || activity.TaskID == activity.ToolUseID) {
		activity.TaskID = taskID
	}
	if activity.ToolUseID == "" {
		activity.ToolUseID = toolUseID
	}
	if msg.Origin.ChildSessionID != "" {
		activity.ChildSessionID = msg.Origin.ChildSessionID
	}
	activity.UpdatedAt = at

	switch {
	case msg.TaskStarted != nil:
		if msg.TaskStarted.Description != "" {
			activity.Description = msg.TaskStarted.Description
		}
		if msg.TaskStarted.TaskType != "" {
			activity.TaskType = msg.TaskStarted.TaskType
		}
		activity.State = llm.TaskActivityRunning
	case msg.TaskProgress != nil:
		if msg.TaskProgress.Description != "" {
			activity.Description = msg.TaskProgress.Description
		}
		if msg.TaskProgress.LastToolName != "" {
			activity.LastToolName = msg.TaskProgress.LastToolName
		}
		if msg.TaskProgress.LastPath != "" {
			activity.LastPath = msg.TaskProgress.LastPath
		}
		activity.Usage = cloneTaskUsage(msg.TaskProgress.Usage)
		activity.State = llm.TaskActivityRunning
	case msg.TaskNotification != nil:
		activity.Status = msg.TaskNotification.Status
		activity.Summary = msg.TaskNotification.Summary
		activity.OutputFile = msg.TaskNotification.OutputFile
		if msg.TaskNotification.Usage != nil {
			activity.Usage = cloneTaskUsage(msg.TaskNotification.Usage)
		}
		activity.State = terminalTaskActivityState(msg.TaskNotification.Status)
		activity.FinishedAt = at
	}
}

func (s *Session) findTaskActivityLocked(taskID, toolUseID string) *llm.TaskActivity {
	for _, activity := range s.taskActivities {
		if activity == nil {
			continue
		}
		if taskID != "" && activity.TaskID == taskID {
			return activity
		}
		if toolUseID != "" && activity.ToolUseID == toolUseID {
			return activity
		}
	}
	return nil
}

func backgroundTaskKey(taskID, toolUseID string) string {
	if taskID != "" {
		return taskID
	}
	return toolUseID
}

// LiveBackgroundTaskCount returns the number of background subagents that
// have started but not yet reached their terminal task_notification.
func (s *Session) LiveBackgroundTaskCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.liveBackgroundTaskCountLocked()
}

func (s *Session) liveBackgroundTaskCountLocked() int {
	count := 0
	for _, activity := range s.taskActivities {
		if activity != nil && activity.IsRunning() {
			count++
		}
	}
	return count
}

// TaskActivities returns a stable, detached snapshot of every delegated task
// observed by the session, including terminal tasks.
func (s *Session) TaskActivities() []llm.TaskActivity {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]llm.TaskActivity, 0, len(s.taskActivities))
	for _, activity := range s.taskActivities {
		if activity == nil {
			continue
		}
		snapshot := *activity
		snapshot.Usage = cloneTaskUsage(activity.Usage)
		out = append(out, snapshot)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].StartedAt.Equal(out[j].StartedAt) {
			return backgroundTaskKey(out[i].TaskID, out[i].ToolUseID) <
				backgroundTaskKey(out[j].TaskID, out[j].ToolUseID)
		}
		return out[i].StartedAt.Before(out[j].StartedAt)
	})
	return out
}

func cloneTaskUsage(usage *llm.TaskUsage) *llm.TaskUsage {
	if usage == nil {
		return nil
	}
	cloned := *usage
	return &cloned
}

func terminalTaskActivityState(status string) llm.TaskActivityState {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "", "completed", "complete", "success", "succeeded":
		return llm.TaskActivityCompleted
	case "cancelled", "canceled":
		return llm.TaskActivityCancelled
	default:
		return llm.TaskActivityFailed
	}
}

// shouldShutdownOnResult reports whether this session's underlying CLI should
// be torn down after a Result message. Single-shot autonomous sessions need
// wrapper cleanup (stdin close + SIGTERM/SIGKILL watchdog) to unstick a
// process.Wait() that would otherwise hang on the wrapper's `cat`.
// Multi-turn server CLIs (Codex `app-server`), interactive sessions, and
// loop-managed provider sessions stay alive after a Result; Stop() or user EOF
// is their explicit cleanup path.
func (s *Session) shouldShutdownOnResult(_ *llm.ResultMessage) bool {
	s.mu.Lock()
	name := s.providerName
	turnMode := s.turnMode
	keepAliveOnTurnResult := s.keepAliveOnTurnResult
	s.mu.Unlock()
	if turnMode == ports.TurnModeInteractive {
		return false
	}
	if keepAliveOnTurnResult {
		return false
	}
	return name != "codex"
}

// escalateAfterResult runs in a goroutine after a result message: it waits
// for the subprocess (whose group ID equals pid because Start used
// Setpgid: true) to exit on its own, then sends SIGTERM, then SIGKILL.
// Each stage is short-circuited if s.done closes (the readMessages
// cleanup defer's process.Wait() returned). The pid and grace are
// captured by the caller — the goroutine reads no shared state — so
// this never needs to acquire s.mu (which the cleanup defer holds
// while blocked in process.Wait()).
func (s *Session) escalateAfterResult(pid int, grace time.Duration) {
	select {
	case <-s.done:
		return
	case <-time.After(grace):
	}
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	select {
	case <-s.done:
		return
	case <-time.After(grace):
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

// Done returns a channel that is closed when the session exits.
func (s *Session) Done() <-chan struct{} {
	return s.done
}

// CloseDone closes the done channel, signaling session exit.
// This is exposed for testing; production code closes done via the read loop.
func (s *Session) CloseDone() {
	select {
	case <-s.done:
		// already closed
	default:
		close(s.done)
	}
}

// SetLogFile sets the log file for writing session output.
func (s *Session) SetLogFile(f *os.File) {
	s.mu.Lock()
	s.logFile = f
	pidDir := s.pidDir
	var pid int
	if s.process != nil && s.process.Process != nil {
		pid = s.process.Process.Pid
	}
	s.mu.Unlock()
	if pidDir != "" && pid > 0 {
		if err := WritePIDFile(pidDir, s.pidFile(pid, s.SessionID())); err != nil {
			log.Printf("session %s: update PID file with log path: %v", s.id, err)
		}
	}
}

// idleDuration returns how long since the session last produced output.
// IsActive returns true if the session is still running or waiting for input.
func (s *Session) IsActive() bool {
	s.mu.Lock()
	active := s.status == SessionRunning || s.status == SessionWaitingPermission || s.status == SessionWaitingHelp
	recoveredPID := s.recoveredPID
	s.mu.Unlock()
	if active && recoveredPID > 0 {
		return isProcessRunning(recoveredPID)
	}
	return active
}

// SetStatus sets the session status under the mutex.
func (s *Session) SetStatus(status SessionStatus) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.setStatusLocked(status)
}

// setStatusLocked sets the status and maintains waitingSince: stamped once on
// the transition into SessionWaitingHelp (preserved while it persists),
// cleared on any transition out. Caller must hold s.mu.
func (s *Session) setStatusLocked(status SessionStatus) {
	switch {
	case status != SessionWaitingHelp:
		s.waitingSince = time.Time{}
	case s.status != SessionWaitingHelp || s.waitingSince.IsZero():
		s.waitingSince = time.Now().UTC()
	}
	s.status = status
}

// WaitingSince returns when the session last entered SessionWaitingHelp,
// falling back to StartedAt when no transition has been stamped.
func (s *Session) WaitingSince() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.waitingSince.IsZero() {
		return s.startedAt
	}
	return s.waitingSince
}

// Status returns the session status under the mutex.
func (s *Session) Status() SessionStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}

// ContextPercentage returns the estimated context window usage as a percentage (0-100).
// Returns -1 if no usage data is available yet.
//
// Two provider styles are supported:
//
//   - Codex: ContextTotalTokens holds Last.TotalTokens (input + output +
//     reasoning). ContextBaseline holds the 12K fixed-overhead constant that
//     Codex subtracts from both numerator and denominator in its own
//     `/status` display, so Agentic matches Codex within rounding.
//   - Claude: cache buckets do not overlap with InputTokens, so the fill is
//     the sum of all three. No baseline subtraction is applied.
func (s *Session) ContextPercentage() int {
	s.mu.Lock()
	var usage *llm.Usage
	if s.latestUsage != nil {
		usageCopy := *s.latestUsage
		usage = &usageCopy
	}
	s.mu.Unlock()

	if usage == nil || usage.ContextWindow == 0 {
		return -1
	}

	var total int
	if usage.ContextTotalTokens > 0 {
		total = usage.ContextTotalTokens
	} else {
		total = usage.InputTokens + usage.CacheCreationInputTokens + usage.CacheReadInputTokens
	}

	baseline := usage.ContextBaseline
	used := total - baseline
	if used < 0 {
		used = 0
	}
	window := usage.ContextWindow - baseline
	if window <= 0 {
		return -1
	}
	pct := used * 100 / window
	if pct > 100 {
		pct = 100
	}
	return pct
}

// AddCleanupFunc appends a function to be called when the session exits.
// SetOnToolAllowed registers a callback invoked when a tool use is auto-approved.
func (s *Session) SetOnToolAllowed(fn func(toolName string, input json.RawMessage)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onToolAllowed = fn
}

// SetOnFileRead registers a callback invoked when the provider reports a file
// read through a provider-neutral signal.
func (s *Session) SetOnFileRead(fn func(read llm.FileReadEvent)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onFileRead = fn
}

// SetOnSubagentEvent registers a callback invoked whenever the session
// receives a subagent (Task tool) progress or notification message. The
// callback is fire-and-forget and must not block on channel sends or I/O.
func (s *Session) SetOnSubagentEvent(fn func(msg llm.SDKMessage)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onSubagentEvent = fn
}

func (s *Session) AddCleanupFunc(fn func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupFuncs = append(s.cleanupFuncs, fn)
}

// resultSubtypeToStatus maps a ResultMessage subtype to a status string.
// Only "success" maps to SUCCESS; "error" maps to API_ERROR; everything
// else (max_turns, max_budget, etc.) maps to FAILED because the agent
// did not complete its task.
func resultSubtypeToStatus(result *llm.ResultMessage) string {
	switch {
	case result.Subtype == "error":
		return "API_ERROR"
	case result.IsSuccess():
		return "SUCCESS"
	default:
		return "FAILED"
	}
}

// updatePIDFileSessionID re-writes the PID file to include the session ID.
func (s *Session) updatePIDFileSessionID(pidDir, sessionID string) error {
	s.mu.Lock()
	if s.process == nil || s.process.Process == nil {
		s.mu.Unlock()
		return fmt.Errorf("session process is not available")
	}
	pid := s.process.Process.Pid
	repoName := s.repoName
	s.mu.Unlock()

	pf := s.pidFile(pid, sessionID)
	pf.RepoName = repoName
	return WritePIDFile(pidDir, pf)
}

func (s *Session) pidFile(pid int, providerSessionID string) PIDFile {
	s.mu.Lock()
	defer s.mu.Unlock()
	logPath := ""
	if s.logFile != nil {
		logPath = s.logFile.Name()
	}
	return PIDFile{
		PID: pid, StartedAt: s.startedAt, FeatureID: s.featureID,
		ManagerID: s.id, RunNumber: s.runNumber, Phase: s.phase.String(),
		Iteration: s.iteration, SessionID: providerSessionID, RepoName: s.repoName,
		WorkDir: s.workDir, LogPath: logPath, Transcript: s.transcriptPath,
		Provider: s.providerName, Model: s.model, Kind: s.kind, Label: s.label,
	}
}

type persistedTranscriptRecord struct {
	Index   int                 `json:"index"`
	Message persistedSDKMessage `json:"message"`
}

// persistedSDKMessage mirrors llm.SDKMessage with persistence tags for fields
// that are intentionally json:"-" on the live provider protocol shape.
type persistedSDKMessage struct {
	Type               string                       `json:"type"`
	Subtype            string                       `json:"subtype,omitempty"`
	Origin             llm.EventOrigin              `json:"origin"`
	OccurredAt         time.Time                    `json:"occurred_at,omitempty"`
	Init               *llm.SystemInitMessage       `json:"init,omitempty"`
	Assistant          *llm.AssistantMessage        `json:"assistant,omitempty"`
	User               *llm.UserMessage             `json:"user,omitempty"`
	Result             *llm.ResultMessage           `json:"result,omitempty"`
	ControlRequest     *llm.ControlRequestMessage   `json:"control_request,omitempty"`
	Status             *llm.StatusMessage           `json:"status,omitempty"`
	ToolProgress       *llm.ToolProgressMessage     `json:"tool_progress,omitempty"`
	HookStarted        *llm.HookStartedMessage      `json:"hook_started,omitempty"`
	HookProgress       *llm.HookProgressMessage     `json:"hook_progress,omitempty"`
	HookResponse       *llm.HookResponseMessage     `json:"hook_response,omitempty"`
	RateLimit          *llm.RateLimitMessage        `json:"rate_limit,omitempty"`
	Compact            *llm.CompactBoundaryMessage  `json:"compact,omitempty"`
	FileReads          []llm.FileReadEvent          `json:"file_reads,omitempty"`
	FileChanges        []llm.FileChangeEvent        `json:"file_changes,omitempty"`
	TaskStarted        *llm.TaskStartedMessage      `json:"task_started,omitempty"`
	TaskProgress       *llm.TaskProgressMessage     `json:"task_progress,omitempty"`
	TaskNotification   *llm.TaskNotificationMessage `json:"task_notification,omitempty"`
	UsageUpdate        *llm.Usage                   `json:"usage_update,omitempty"`
	LocallyAppended    bool                         `json:"locally_appended,omitempty"`
	AutoPicked         bool                         `json:"auto_picked,omitempty"`
	AutoPickQuestion   string                       `json:"auto_pick_question,omitempty"`
	AutoPickConfidence float64                      `json:"auto_pick_confidence,omitempty"`
}

func persistableSDKMessage(msg llm.SDKMessage) persistedSDKMessage {
	return persistedSDKMessage{
		Type: msg.Type, Subtype: msg.Subtype, Origin: msg.Origin, OccurredAt: msg.OccurredAt,
		Init: msg.Init, Assistant: msg.Assistant,
		User: msg.User, Result: msg.Result, ControlRequest: msg.ControlRequest,
		Status: msg.Status, ToolProgress: msg.ToolProgress, HookStarted: msg.HookStarted,
		HookProgress: msg.HookProgress, HookResponse: msg.HookResponse, RateLimit: msg.RateLimit,
		Compact: msg.Compact, FileReads: msg.FileReads, FileChanges: msg.FileChanges,
		TaskStarted: msg.TaskStarted, TaskProgress: msg.TaskProgress,
		TaskNotification: msg.TaskNotification, UsageUpdate: msg.UsageUpdate,
		LocallyAppended: msg.LocallyAppended, AutoPicked: msg.AutoPicked,
		AutoPickQuestion: msg.AutoPickQuestion, AutoPickConfidence: msg.AutoPickConfidence,
	}
}

func (m persistedSDKMessage) sdkMessage() llm.SDKMessage {
	return llm.SDKMessage{
		Type: m.Type, Subtype: m.Subtype, Origin: m.Origin, OccurredAt: m.OccurredAt,
		Init: m.Init, Assistant: m.Assistant,
		User: m.User, Result: m.Result, ControlRequest: m.ControlRequest,
		Status: m.Status, ToolProgress: m.ToolProgress, HookStarted: m.HookStarted,
		HookProgress: m.HookProgress, HookResponse: m.HookResponse, RateLimit: m.RateLimit,
		Compact: m.Compact, FileReads: m.FileReads, FileChanges: m.FileChanges,
		TaskStarted: m.TaskStarted, TaskProgress: m.TaskProgress,
		TaskNotification: m.TaskNotification, UsageUpdate: m.UsageUpdate,
		LocallyAppended: m.LocallyAppended, AutoPicked: m.AutoPicked,
		AutoPickQuestion: m.AutoPickQuestion, AutoPickConfidence: m.AutoPickConfidence,
	}
}

// persistTranscriptRow appends one row to the on-disk transcript: the index
// the message log assigned to msg under its own lock, and msg itself. The
// caller captures both at append time so a concurrent appender can never
// cause another row to be persisted in this row's place.
func (s *Session) persistTranscriptRow(index int, msg llm.SDKMessage) error {
	s.mu.Lock()
	path := s.transcriptPath
	s.mu.Unlock()
	if path == "" {
		return nil
	}
	record := persistedTranscriptRecord{Index: index, Message: persistableSDKMessage(msg)}
	data, err := json.Marshal(record)
	if err != nil {
		return fmt.Errorf("marshaling record: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("opening transcript: %w", err)
	}
	defer f.Close()
	if _, err := f.Write(append(data, '\n')); err != nil {
		return fmt.Errorf("writing transcript: %w", err)
	}
	return nil
}

// AttachCh returns the channel for receiving messages in attach mode.
func (s *Session) AttachCh() <-chan llm.SDKMessage {
	return s.attachCh
}
