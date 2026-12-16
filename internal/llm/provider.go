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

package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/doordash-oss/agentic-orchestrator/internal/llm/askuser"
)

// LLMProvider defines the interface that each coding tool (Claude Code, Codex,
// etc.) must implement to integrate with the orchestrator. One instance exists
// per provider type and is registered in the global Registry. Every provider
// implements the full capability set below; capabilities with a real split
// (role-model recommendations, minimum-version enforcement, catalog refresh
// policy, the structured completion tool, and every Protocol-level option)
// stay behind their own optional interfaces.
type LLMProvider interface {
	// Name returns the provider identifier (e.g. "claude", "codex").
	Name() string

	// MatchesModel reports whether this provider handles the given model string.
	MatchesModel(model string) bool

	// DetectCLI reports whether the provider's CLI binary is available in PATH.
	DetectCLI() bool

	// AvailableModels returns the model strings this provider supports.
	AvailableModels() []string

	// ModelCatalog returns the provider's effective model catalog: the
	// entries stored by SetModelCatalog, or the provider's built-in defaults
	// when nothing is stored. The returned slice is a deep copy callers can
	// freely mutate.
	ModelCatalog() []ModelInfo

	// SetModelCatalog stores a discovered catalog, replacing the stored
	// entries. An empty (or nil) catalog restores the built-in defaults.
	SetModelCatalog(models []ModelInfo)

	// DiscoverModelCatalog refreshes the provider's model catalog from the
	// local provider CLI. Discovery is best-effort: callers keep the
	// built-in default catalog when it fails or returns nothing.
	DiscoverModelCatalog(ctx context.Context) ([]ModelInfo, error)

	// DiscoverModelCatalogWithProgress streams each discovered model to
	// report as soon as the provider surfaces it, before returning the
	// final catalog. report may be nil.
	DiscoverModelCatalogWithProgress(ctx context.Context, report ModelDiscoveryReporter) ([]ModelInfo, error)

	// ContextWindowForModel returns the context window of the first catalog
	// entry matching model by ID or alias whose window is positive; entries
	// without a usable window are skipped. Zero means unknown.
	ContextWindowForModel(model string) int

	// AskingQuestionsClause returns the provider-specific prompt content
	// that teaches the agent how to ask the user questions.
	AskingQuestionsClause() string

	// SupportsNativeToollessReview reports whether the provider's automatic-
	// review launch and protocol expose no native tool, question,
	// child-session, customization, or persistence surface.
	SupportsNativeToollessReview() bool

	// CheckReadiness runs a provider-specific non-interactive readiness
	// probe (typically an auth-status command) and reports whether the
	// installed CLI is actually usable for Agentic startup.
	CheckReadiness(ctx context.Context) ProviderReadiness

	// ReviewPreferenceBand returns the provider-local preference band for an
	// automatic-review model. Lower bands are preferred; false excludes the
	// model from automatic selection.
	ReviewPreferenceBand(model ModelInfo) (int, bool)

	// BuildCommand returns the CLI command args and environment variables
	// needed to start an interactive session with this provider.
	BuildCommand(opts CommandBuildOpts) (args []string, env []string, err error)

	// NewProtocol creates a per-session Protocol instance that handles the
	// wire-level communication with the provider's CLI process.
	NewProtocol(opts ProtocolOpts) Protocol

	// InstallHint returns instructions for installing this provider's CLI.
	InstallHint() string

	// VersionInfo runs the provider's CLI version command and returns the
	// raw version string (e.g. "1.2.3"). Returns an error if the CLI is not
	// installed or the version command fails.
	VersionInfo() (string, error)

	// MinVersion returns the minimum CLI version required for this provider.
	// CheckProviderVersions uses this to validate each provider independently.
	MinVersion() [3]int

	// EnvVarsToExclude returns environment variable prefixes that should be
	// stripped when spawning child processes for this provider.
	EnvVarsToExclude() []string
}

// ProviderReadiness reports whether an installed provider CLI is actually
// usable for Agentic startup. This is deliberately separate from DetectCLI:
// a binary can be present in PATH but still be unusable because the user has
// not completed the provider's authentication flow.
type ProviderReadiness struct {
	Ready  bool
	Detail string
	Remedy string
}

// RoleModelRecommender is implemented by providers that know their own model
// families well enough to nominate defaults per phase role. Entries are the
// provider's own catalog IDs or aliases, most preferred first. Configured
// model_recommendations always take precedence over these nominations.
type RoleModelRecommender interface {
	RecommendedModels(role PhaseRole) []string
}

// VersionEnforcer is implemented by providers whose installed CLI must meet
// MinVersion() to be usable at startup. When EnforcesMinVersion reports true and
// the installed CLI is older than MinVersion(), the provider is excluded from
// the ready set just like a failed readiness probe.
//
// Providers that do not implement this interface (or that return false) keep the
// warn-only version policy: a below-minimum CLI logs a startup warning but the
// provider stays selectable.
type VersionEnforcer interface {
	EnforcesMinVersion() bool
}

// RecommendationConfidenceClause is the provider-agnostic prose that teaches
// agents to self-rate their confidence for every answer option they present.
// The recommended option's score is included so downstream readers can tell
// which option the agent judged strongest without depending on provider-
// specific payload details.
// Both Claude and Codex AskingQuestionsClause implementations embed this
// verbatim so the contract is identical across providers regardless of how the
// question payload itself is wire-formatted.
const RecommendationConfidenceClause = `For every multiple-choice question you construct, assign every answer option a confidence score as a decimal between 0.00 and 1.00. This score is a property of the answer itself: how sure you are that the option is the right answer given the context you have. Surface these confidence scores to the user in the question payload you emit. Mark exactly one recommended option, and that recommended option MUST be the single highest-confidence option. If your intended recommendation is not the highest-confidence option, revise either the recommendation label or the confidence scores before sending. When no option is recommended (e.g. free-text questions or genuinely undecidable choices), you do not need to produce confidence values.`

// SessionCostAdjustment is provider-specific cost and usage that is not carried
// by the primary session result. For example, OpenCode stores Task subagents as
// child sessions outside the parent ACP usage_update total.
type SessionCostAdjustment struct {
	TotalCostUSD float64
	Usage        Usage
	SessionIDs   []string
}

// SessionCostAugmenter is an optional Protocol capability for providers that
// need to account for provider-managed child sessions in addition to the parent
// session's terminal result.
type SessionCostAugmenter interface {
	AdditionalSessionCost(ctx context.Context) (SessionCostAdjustment, error)
}

// SessionUsageReconciler supplies a cumulative usage snapshot after waiting for
// an outstanding provider billing lookup, bounded by ctx. It returns nil when
// no usage is available. The snapshot replaces, rather than augments, usage.
type SessionUsageReconciler interface {
	ReconciledUsage(ctx context.Context) *Usage
}

// CatalogRefreshPolicy is implemented by providers whose catalog depends on
// local configuration independently of CLI version. Version-keyed caches are
// fallback evidence for these providers, not a substitute for discovery.
type CatalogRefreshPolicy interface {
	RefreshCatalogOnStartup() bool
}

// ModelDiscoveryReporter receives models as soon as a provider discovers them.
// It is best-effort and should be safe to call from provider discovery
// goroutines.
type ModelDiscoveryReporter func(ModelInfo)

// Protocol handles the wire-level communication with a provider's CLI process.
// One instance is created per session. Implementations hold provider-specific
// state (e.g. Codex thread IDs, handshake channels).
type Protocol interface {
	// SetStdin sets the stdin writer for the CLI process. Called after the
	// process starts but before Handshake.
	SetStdin(w io.Writer)

	// Handshake performs the provider-specific initialization sequence.
	// For Claude: sends the initialize request.
	// For Codex: performs the 3-step initialize → thread/start → turn/start.
	// Returns when the session is ready to accept user messages.
	Handshake(ctx context.Context) error

	// ParseLine translates a line from the CLI's stdout into zero or more
	// SDKMessages. Returns nil slice for lines that produce no messages
	// (e.g. Codex token usage updates).
	ParseLine(line []byte) ([]SDKMessage, error)

	// SendUserMessage sends a user message to the CLI process.
	SendUserMessage(text string) error

	// RespondToControl responds to a tool permission request.
	// originalInput is the original tool input JSON (used by Claude to echo back).
	RespondToControl(requestID string, allow bool, originalInput json.RawMessage, reason string) error

	// RespondToHook responds to a PreToolUse hook callback (Claude-specific).
	// Providers that don't use hooks should no-op.
	RespondToHook(requestID string) error

	// RespondToAskUser responds to an AskUserQuestion request with answers
	// already resolved against the request's question bundle.
	RespondToAskUser(requestID string, resolved askuser.Resolved) error

	// Interrupt asks the CLI to cancel the current turn while keeping the
	// session alive for subsequent messages. Returns ErrNotSupported when
	// the provider has no protocol-level interrupt.
	Interrupt() error

	// SessionID returns the provider's session identifier, if available.
	// Claude returns the session_id from the init message; Codex returns "".
	SessionID() string

	// TranscriptPath returns the path to the provider's transcript file, if available.
	// Claude returns the ~/.claude/projects/... JSONL path; Codex returns "".
	TranscriptPath() string

	// Close performs any cleanup needed when the session ends.
	Close() error
}

// StdoutInterposer is implemented by protocols that deliver messages from a
// side channel (such as a provider's HTTP event stream) through the same
// ordered ParseLine path as the process's stdout. The session calls it once,
// before Handshake, and reads the returned stream in place of stdout; the
// returned stream must end when stdout ends.
type StdoutInterposer interface {
	InterposeStdout(stdout io.ReadCloser) io.ReadCloser
}

// StartupSerializer is implemented by protocols whose processes cannot safely
// start concurrently. The session calls it before spawning the process and
// calls the returned release once the handshake has finished or failed.
type StartupSerializer interface {
	SerializeStartup() (release func())
}

// DiagnosticSanitizer is implemented by protocols whose process output may
// echo provider credentials; the session passes provider text through it
// before surfacing that text.
type DiagnosticSanitizer interface {
	SanitizeDiagnostic(text string) string
}

// RememberingControlResponder is implemented by protocols whose provider can
// itself remember an approval for the rest of the session. The session calls
// it instead of RespondToControl(allow=true) when the user approves and asks
// for the decision to be remembered.
type RememberingControlResponder interface {
	RespondToControlRemember(requestID string) error
}

// CommandBuildOpts contains all parameters needed to build a CLI command.
type CommandBuildOpts struct {
	Model                string
	Prompt               string
	SystemPrompt         string
	DangerouslySkipPerms bool
	DisallowedTools      []string
	AllowedTools         []string
	ResumeSessionID      string
	IncludePartial       bool
	AdditionalDirs       []string
	AgentNames           []string
	AgentsJSON           string
	StateDir             string
	PermissionPromptTool string
	EffortLevel          EffortLevel // pipeline-driven effort level; each provider maps to its own naming
	// WritableRoots lists the only locations a provider may edit/patch in normal
	// operation, mirroring ProtocolOpts.WritableRoots. Empty means the provider
	// applies its default writable scope; providers that do not consume it leave
	// their behavior unchanged.
	WritableRoots []string
	// ReadRoots lists the directories a provider may read without per-call
	// mediation, mirroring the read mounts Agentico granted (feature state, work
	// dir, and additional read roots such as skills, guidelines, worktrees,
	// images, and attachments). Empty means the provider applies
	// its default read scope; providers that do not consume it leave their
	// behavior unchanged.
	ReadRoots []string
	// WorkDir is the session's working directory (cwd). Empty leaves a provider's
	// path matching unchanged.
	WorkDir string
	// SystemPromptFile holds SystemPrompt for providers implementing
	// SystemPromptFileReader, keeping the prompt out of the process argv.
	SystemPromptFile string
	// PermissionMode pins the provider's session-level permission mode. Empty
	// means inherit the user's default (e.g. ~/.claude/settings.json). Set this
	// for phases whose prompts require behavior that the user's defaults could
	// silently override — most notably, grilling phases must avoid Claude
	// Code's "auto" mode because it injects a "work without stopping for
	// clarifying questions" system-reminder that overrides [grill-me].
	PermissionMode string
	// NativeToollessReview, when true, asks the provider to launch its
	// audited one-turn reviewer boundary: zero tools (e.g. Claude's
	// --tools "") — stronger than DisallowedTools because it removes the
	// entire native and MCP tool surface rather than denylisting known tool
	// names — no native session persistence (e.g. Claude's
	// --no-session-persistence) so no provider transcript or session
	// identity is created, and no project/user customization — CLAUDE.md
	// auto-discovery, hooks, LSP, plugin sync, settings, rules, skills, and
	// local configuration (e.g. Claude's --safe-mode) — so the hidden
	// reviewer's context contains only the static review policy and the
	// declared execution-context fields, with no project-injected
	// instructions that could alter the classification. Providers that do
	// not support it leave their behavior unchanged.
	NativeToollessReview bool
	// Interactive marks human-driven chat, mirroring ProtocolOpts.Interactive,
	// so a provider can choose its interactive launch profile. Non-interactive
	// sessions build exactly the orchestrated-phase command.
	Interactive bool
}

// SystemPromptFileReader is implemented by providers whose CLI reads the
// system prompt from CommandBuildOpts.SystemPromptFile. Any process of the
// same user can read another's argv, so a prompt there leaks and can match
// pattern-based process kills.
type SystemPromptFileReader interface {
	ReadsSystemPromptFromFile() bool
}

// ProtocolOpts contains all parameters needed to create a Protocol instance.
type ProtocolOpts struct {
	Model          string
	EffortLevel    EffortLevel
	ContextWindow  int
	WorkDir        string
	SystemPrompt   string
	InitialPrompt  string
	ApprovalPolicy string
	WritableRoots  []string
	DSP            bool
	StateDir       string
	// StructuredCompletion exposes a harness-validated completion tool for
	// sessions governed by a phase contract.
	StructuredCompletion bool
	// DisableUserQuestions removes provider question tools for bounded reviews.
	DisableUserQuestions bool
	// NativeToollessReview selects the provider's audited one-turn reviewer
	// protocol boundary. Providers whose SupportsNativeToollessReview attests
	// the isolation contract use this to omit every tool, question,
	// child-session, continuation, and persistent session surface while
	// leaving ordinary sessions unchanged.
	NativeToollessReview bool
	// ResumeSessionID, when non-empty, asks the protocol to resume a prior
	// provider session identity rather than start a fresh one. Empty means a
	// normal new session, so providers that do not resume leave their behavior
	// unchanged.
	ResumeSessionID string
	// Interactive marks human-driven chat rather than an orchestrated phase.
	// Codex omits Agentico phase tools and retains its normal collaboration
	// instructions; OpenCode skips its text-based question extraction. These
	// sessions use ordinary chat replies instead of the phase question policy.
	Interactive bool
	// SeedHistoryPath, when non-empty, names a rendered history file the
	// protocol delivers to the new session as context, without a model reply,
	// before the first prompt. Used by harnesses that seed history rather
	// than resume a native session.
	SeedHistoryPath string
	// LaunchArgs and LaunchEnv are the command and environment BuildCommand
	// returned for this session, so a protocol can recover per-launch values
	// its command builder chose (OpenCode's HTTP port and server password).
	LaunchArgs []string
	LaunchEnv  []string
}

// EffortLevel is a provider-agnostic effort/reasoning level that each provider
// maps to its own CLI-specific naming. The canonical ordered set is
// low < medium < high < xhigh < max < ultra. Providers advertise supported levels;
// each provider's ModelInfo.EffortCapabilities advertises only the levels it
// supports. Utility sessions can request Low directly; pipeline profiles
// determine phase effort as Medium → Medium and Large/Moonshot → High.
type EffortLevel string

const (
	EffortLow    EffortLevel = "low"
	EffortMedium EffortLevel = "medium"
	EffortHigh   EffortLevel = "high"
	EffortXHigh  EffortLevel = "xhigh"
	EffortMax    EffortLevel = "max"
	EffortUltra  EffortLevel = "ultra"
)

// EffortAuto is the configuration value that means "derive the effective effort
// from the active pipeline profile." It is never a member of
// EffortCapabilities on a ModelInfo; it is only used in persisted configuration
// and in the EffortSource enum to signal that the effective level was
// auto-derived rather than explicitly chosen.
const EffortAuto EffortLevel = "auto"

// EffortSource indicates whether the effective effort level was derived from
// the pipeline (Auto) or came from an explicit user configuration (Explicit).
type EffortSource string

const (
	EffortSourceAuto     EffortSource = "auto"
	EffortSourceExplicit EffortSource = "explicit"
)

// AllEffortLevels is the canonical ordered set of explicit effort levels from
// lowest to highest, excluding Auto. Providers use this to build
// EffortCapabilities slices and the resolver uses it for validation.
var AllEffortLevels = []EffortLevel{EffortLow, EffortMedium, EffortHigh, EffortXHigh, EffortMax, EffortUltra}

// IsValidExplicitEffort reports whether level is one of the closed set
// auto|low|medium|high|xhigh|max|ultra. It accepts EffortAuto in addition to the six
// explicit levels.
func IsValidExplicitEffort(level EffortLevel) bool {
	switch level {
	case EffortAuto, EffortLow, EffortMedium, EffortHigh, EffortXHigh, EffortMax, EffortUltra:
		return true
	}
	return false
}

// EffortCapabilitiesForModel returns the ordered effort capabilities for a
// model in the given provider's catalog. If the provider is nil or the model
// is not found, it returns nil (Auto-only).
func EffortCapabilitiesForModel(provider LLMProvider, model string) []EffortLevel {
	if provider == nil {
		return nil
	}
	if entry, ok := LookupModel(provider.ModelCatalog(), model); ok {
		return entry.EffortCapabilities
	}
	return nil
}

// EffortCapabilitySupported reports whether level is in capabilities. EffortAuto
// is never in capabilities (it is always implicitly supported).
func EffortCapabilitySupported(capabilities []EffortLevel, level EffortLevel) bool {
	for _, cap := range capabilities {
		if cap == level {
			return true
		}
	}
	return false
}

// MapStandardEffortLevel maps a provider-agnostic EffortLevel to the CLI
// --effort/model_reasoning_effort value shared by Claude and Codex: low,
// medium, high, xhigh, max, ultra (Codex), defaulting to high for unrecognized levels.
func MapStandardEffortLevel(level EffortLevel) string {
	switch level {
	case EffortLow:
		return "low"
	case EffortMedium:
		return "medium"
	case EffortHigh:
		return "high"
	case EffortXHigh:
		return "xhigh"
	case EffortMax:
		return "max"
	case EffortUltra:
		return "ultra"
	default:
		return "high" // safe default
	}
}

// ErrNotSupported is returned when a provider doesn't support an operation.
var ErrNotSupported = fmt.Errorf("operation not supported by this provider")

// PhaseRole identifies which config phase a model default applies to.
type PhaseRole string

const (
	PhaseInquiry         PhaseRole = "inquiry"
	PhaseResearch        PhaseRole = "research"
	PhasePlanning        PhaseRole = "planning"
	PhaseImplementation  PhaseRole = "implementation"
	PhaseReview          PhaseRole = "review"
	PhaseChat            PhaseRole = "chat"
	PhaseAutomaticReview PhaseRole = "automatic_review"
)
