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

package feature

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/config"
	"github.com/doordash-oss/agentic-orchestrator/internal/errcat"
	"github.com/doordash-oss/agentic-orchestrator/internal/git"
)

type Phase int

const (
	PhaseResearch Phase = iota
	PhasePlan
	PhaseImplement
	PhasePublish
	PhaseReview
	// PhaseKnowledgeBase is retired: no profile schedules it. It remains so
	// records persisted by older versions still load and display.
	PhaseKnowledgeBase
	PhaseInquire
	PhaseDesign
	// PhaseFinalReview is the deferred end-of-feature review pass that runs
	// once after the last roadmap-phase implement completes. The implement
	// loop's per-iteration review gate handles iteration-level review for
	// profiles that enable it; this phase covers the cross-cutting "final pass
	// over all repos" that used to be inlined inside RunMultiRepoOrchestrator.
	PhaseFinalReview
	// PhaseLook tags the Pick a look sessions, artifacts, costs, and timings.
	// It is a sub-step of Design, never a lifecycle phase of its own: while
	// mockups are made CurrentPhase stays PhaseDesign.
	PhaseLook
)

// DesignArtifactKey is the artifact-map key for the Design phase output.
const DesignArtifactKey = "design"

// researchArtifactKey is the artifact-map key for the Research phase output.
const researchArtifactKey = "research"

// ArtifactPath resolves a recorded artifact for use by agents. Rewinds store
// paths relative to the active run, while newly generated artifacts may use
// absolute paths. Keep the stored map unchanged for subsequent rewinds.
func (f *Feature) ArtifactPath(key string) string {
	if f == nil {
		return ""
	}
	path := f.Artifacts[key]
	if path == "" || filepath.IsAbs(path) || f.artifactDir == "" {
		return path
	}
	if !filepath.IsLocal(path) {
		return ""
	}
	return filepath.Join(f.artifactDir, path)
}

// DesignArtifactPath returns the path to the active run's design.
func (f *Feature) DesignArtifactPath() string {
	return f.ArtifactPath(DesignArtifactKey)
}

// ResearchArtifactPath returns the path to the active run's research.
func (f *Feature) ResearchArtifactPath() string {
	return f.ArtifactPath(researchArtifactKey)
}

// LookArtifactKey is the artifact-map key for the look the user approved.
const LookArtifactKey = "look"

// LookArtifactPath returns the path to the active run's approved look.
func (f *Feature) LookArtifactPath() string {
	return f.ArtifactPath(LookArtifactKey)
}

// LogicalOrder returns the execution/display sequence order for the phase.
// This avoids breaking existing serialized Phase values (iota-based) while
// providing the correct ordering for progress bar display and done checks.
func (p Phase) logicalOrder() int {
	switch p {
	case PhaseKnowledgeBase:
		return 0
	case PhaseInquire:
		return 1
	case PhaseResearch:
		return 2
	case PhaseDesign, PhaseLook:
		return 3
	case PhasePlan:
		return 4
	case PhaseImplement:
		return 5
	case PhaseReview, PhaseFinalReview:
		// PhaseReview remains the session/artifact tag for the final-review
		// stage; PhaseFinalReview is the lifecycle CurrentPhase value set when
		// the orchestrator enters the deferred end-of-feature review pass.
		// Both share logical position 6 (between Implement and Publish).
		return 6
	case PhasePublish:
		return 7
	default:
		return 99
	}
}

// FailureName returns the stable phase name stored in a failure record's
// phase context block. It matches DirName except for the deferred final
// review pass, which needs a name distinct from the per-iteration review
// phase so load-time reconciliation can identify it without message text.
func (p Phase) FailureName() string {
	if p == PhaseFinalReview {
		return "final_review"
	}
	return p.DirName()
}

func (p Phase) String() string {
	switch p {
	case PhaseResearch:
		return "Research"
	case PhasePlan:
		return "Plan"
	case PhaseImplement:
		return "Implement"
	case PhaseReview:
		return "Review"
	case PhaseKnowledgeBase:
		return "Knowledge Base"
	case PhaseInquire:
		return "Inquire"
	case PhaseDesign:
		return "Design"
	case PhaseFinalReview:
		return "Final Review"
	case PhasePublish:
		return "Publish"
	case PhaseLook:
		return "Look"
	default:
		return fmt.Sprintf("Phase(%d)", int(p))
	}
}

// DirName returns the lowercase directory name used for phase artifacts.
func (p Phase) DirName() string {
	switch p {
	case PhaseResearch:
		return "research"
	case PhasePlan:
		return "plan"
	case PhaseImplement:
		return "implement"
	case PhaseReview:
		return "review"
	case PhaseKnowledgeBase:
		return "knowledgebase"
	case PhaseInquire:
		return "inquire"
	case PhaseDesign:
		return "design"
	case PhaseFinalReview:
		// Share the "review" subdir with PhaseReview so existing artifact
		// resolvers (review_context.go, orchestrator.resolveFinalReviewArtifactDirForRepo)
		// keep working without a parallel phaseN/finalreview tree.
		return "review"
	case PhasePublish:
		return "publish"
	case PhaseLook:
		return "look"
	default:
		return fmt.Sprintf("phase%d", int(p))
	}
}

// RequiresGrilling reports whether a phase relies on the [grill-me] directive
// — i.e. whether its prompt expects the agent to interview the user — or, for
// Look, must be able to ask when it can't make the mockups. Used by
// session builders to override the user's Claude Code "auto" default mode,
// which would otherwise inject a "work without stopping for clarifying
// questions" system-reminder that suppresses grilling.
func (p Phase) RequiresGrilling() bool {
	switch p {
	case PhaseInquire, PhaseLook, PhaseDesign, PhasePlan:
		return true
	default:
		return false
	}
}

type Inquireness string

const (
	InquirenessNone   Inquireness = "none"
	InquirenessMedium Inquireness = "medium"
	InquirenessHigh   Inquireness = "high"
)

// IsValid returns true for known inquireness levels. The empty string is
// treated as valid so callers can apply defaults after the fact.
func (i Inquireness) IsValid() bool {
	switch i {
	case InquirenessNone, InquirenessMedium, InquirenessHigh, "":
		return true
	}
	return false
}

// RepoState carries the minimal per-repo signal orchestration needs:
// whether any phase touched the repo, the optional PR URL, and the optional
// stored publish-failure record. Persisted on Run.RepoStates.
type RepoState struct {
	Touched bool                  `yaml:"touched,omitempty"`
	PRURL   string                `yaml:"pr_url,omitempty"`
	Error   *errcat.FailureRecord `yaml:"error,omitempty"`

	Freshness string `yaml:"-"`
}

// SchemaVersionCurrent is the current durable on-disk schema version stamped
// onto fresh features at Manager.Create time. Schema 7 added
// Run.RoadmapPhaseFrontendByPhase.
const SchemaVersionCurrent = 7

// RiskLevel classifies the blast radius of a feature change.
// Autonomy scales inversely with risk: low-risk changes get lightweight
// validation, high-risk changes get all validators and mandatory human review.
type RiskLevel string

const (
	RiskLow    RiskLevel = "low"
	RiskMedium RiskLevel = "medium"
	RiskHigh   RiskLevel = "high"
)

type Status int

const (
	StatusCreated Status = iota
	StatusResearching
	StatusPlanReady
	StatusPlanning
	StatusImplementReady
	StatusImplementing
	StatusReviewPassed
	StatusCodeReady
	StatusPublished
	StatusFailed
	StatusInterrupted
	StatusDone
	_ // retired BuildingKB; loads as StatusInterrupted
	StatusPlanNeedsReview
	StatusInquiring
	StatusInquireReady
	StatusDesignReady
	StatusDesigning
	StatusPromptNeedsReview
	StatusInquiryNeedsReview
	StatusResearchNeedsReview
	StatusDesignNeedsReview
	statusReviewing
	// StatusFinalReviewing marks a feature in the deferred end-of-feature
	// final review pass. The orchestrator transitions
	// StatusReviewPassed → StatusFinalReviewing on entry and
	// StatusFinalReviewing → StatusCodeReady on success.
	StatusFinalReviewing
	// StatusSettingUpWorktrees marks durable first-run setup before any phase
	// session starts. It is active work, but not a formal pipeline phase.
	StatusSettingUpWorktrees
	// StatusLookNeedsReview pauses a feature until the user picks one of the
	// mockups, asks for another round, or continues without a look.
	StatusLookNeedsReview
)

func (s Status) String() string {
	switch s {
	case StatusCreated:
		return "Created"
	case StatusResearching:
		return "Researching"
	case StatusPlanReady:
		return "PlanReady"
	case StatusPlanning:
		return "Planning"
	case StatusImplementReady:
		return "ImplementReady"
	case StatusImplementing:
		return "Implementing"
	case StatusReviewPassed:
		return "ReviewPassed"
	case StatusCodeReady:
		return "CodeReady"
	case StatusPublished:
		return "Published"
	case StatusDone:
		return "Done"
	case StatusFailed:
		return "Failed"
	case StatusInterrupted:
		return "Interrupted"
	case StatusPlanNeedsReview:
		return "PlanNeedsReview"
	case StatusInquiring:
		return "Inquiring"
	case StatusInquireReady:
		return "InquireReady"
	case StatusDesignReady:
		return "DesignReady"
	case StatusDesigning:
		return "Designing"
	case StatusPromptNeedsReview:
		return "PromptNeedsReview"
	case StatusInquiryNeedsReview:
		return "InquiryNeedsReview"
	case StatusResearchNeedsReview:
		return "ResearchNeedsReview"
	case StatusDesignNeedsReview:
		return "DesignNeedsReview"
	case statusReviewing:
		return "Reviewing"
	case StatusFinalReviewing:
		return "FinalReviewing"
	case StatusSettingUpWorktrees:
		return "SettingUpWorktrees"
	case StatusLookNeedsReview:
		return "LookNeedsReview"
	default:
		return fmt.Sprintf("Status(%d)", int(s))
	}
}

// IsRunning returns true if this status represents an actively executing phase.
func (s Status) IsRunning() bool {
	return s == StatusResearching || s == StatusPlanning || s == StatusImplementing || s == StatusInquiring || s == StatusDesigning || s == StatusFinalReviewing || s == StatusSettingUpWorktrees
}

// IsNeedsReview returns true if this status represents a pending artifact review.
func (s Status) IsNeedsReview() bool {
	return s == StatusPlanNeedsReview ||
		s == StatusPromptNeedsReview ||
		s == StatusInquiryNeedsReview ||
		s == StatusResearchNeedsReview ||
		s == StatusDesignNeedsReview ||
		s == StatusLookNeedsReview
}

// NeedsReviewForPhase returns the NeedsReview status appropriate for the given target phase.
func NeedsReviewForPhase(target Phase) Status {
	switch target {
	case PhaseInquire:
		return StatusPromptNeedsReview
	case PhaseResearch:
		return StatusInquiryNeedsReview
	case PhaseDesign:
		return StatusResearchNeedsReview
	case PhasePlan:
		return StatusDesignNeedsReview
	case PhaseImplement:
		return StatusPlanNeedsReview
	default:
		return StatusCreated
	}
}

// RewindReviewsDescription reports whether a rewind to target reviews the
// feature description because no earlier phase produced an artifact.
func (f *Feature) RewindReviewsDescription(target Phase) bool {
	return target == f.executedPipeline().FirstPhase()
}

// executedPipeline is the pipeline whose phases the feature's runs executed:
// an upgrade without a rewind never runs the phases it added.
func (f *Feature) executedPipeline() PipelineProfile {
	if f.PipelineUpgradedFrom != "" {
		return f.PipelineUpgradedFrom
	}
	return f.EffectivePipeline()
}

// MarshalYAML serializes Status as a string for stable YAML representation.
func (s Status) MarshalYAML() (interface{}, error) {
	return s.String(), nil
}

// UnmarshalYAML deserializes Status from its canonical string value.
func (s *Status) UnmarshalYAML(unmarshal func(interface{}) error) error {
	stringMap := map[string]Status{
		"Created":             StatusCreated,
		"Researching":         StatusResearching,
		"PlanReady":           StatusPlanReady,
		"Planning":            StatusPlanning,
		"ImplementReady":      StatusImplementReady,
		"Implementing":        StatusImplementing,
		"ReviewPassed":        StatusReviewPassed,
		"CodeReady":           StatusCodeReady,
		"Published":           StatusPublished,
		"Failed":              StatusFailed,
		"Interrupted":         StatusInterrupted,
		"Done":                StatusDone,
		"BuildingKB":          StatusInterrupted,
		"PlanNeedsReview":     StatusPlanNeedsReview,
		"Inquiring":           StatusInquiring,
		"InquireReady":        StatusInquireReady,
		"DesignReady":         StatusDesignReady,
		"Designing":           StatusDesigning,
		"PromptNeedsReview":   StatusPromptNeedsReview,
		"InquiryNeedsReview":  StatusInquiryNeedsReview,
		"ResearchNeedsReview": StatusResearchNeedsReview,
		"DesignNeedsReview":   StatusDesignNeedsReview,
		"Reviewing":           statusReviewing,
		"FinalReviewing":      StatusFinalReviewing,
		"SettingUpWorktrees":  StatusSettingUpWorktrees,
		"LookNeedsReview":     StatusLookNeedsReview,
		// A feature persisted while paused on the removed need-user-input
		// gate resumes as an ordinary interrupted implement phase.
		"NeedUserInput": StatusInterrupted,
	}

	var str string
	if err := unmarshal(&str); err == nil {
		if v, ok := stringMap[str]; ok {
			*s = v
			return nil
		}
		return fmt.Errorf("unknown status: %q", str)
	}

	return fmt.Errorf("cannot unmarshal status: expected string")
}

// Checkpoints controls which phase transitions pause for human review.
type Checkpoints struct {
	InquiryReview   bool `yaml:"inquiry_review,omitempty" json:"inquiry_review,omitempty"`
	ResearchReview  bool `yaml:"research_review,omitempty" json:"research_review,omitempty"`
	PickLook        bool `yaml:"pick_look,omitempty" json:"pick_look,omitempty"`
	DesignReview    bool `yaml:"design_review,omitempty" json:"design_review,omitempty"`
	RoadmapReview   bool `yaml:"roadmap_review,omitempty" json:"roadmap_review,omitempty"`
	PhasePlanReview bool `yaml:"phase_plan_review,omitempty" json:"phase_plan_review,omitempty"`
	ManualPublish   bool `yaml:"manual_publish,omitempty" json:"manual_publish,omitempty"`
	DraftPublish    bool `yaml:"draft_publish,omitempty" json:"draft_publish,omitempty"`
}

// HasGateForPhase returns true if a review gate is enabled for the given target phase.
func (c Checkpoints) HasGateForPhase(phase Phase) bool {
	switch phase {
	case PhaseResearch:
		return c.InquiryReview
	case PhaseDesign:
		return c.ResearchReview
	case PhasePlan:
		return c.DesignReview
	case PhaseImplement:
		return c.PhasePlanReview
	default:
		return false
	}
}

// AutoPublish returns true if manual publish is NOT enabled.
func (c Checkpoints) AutoPublish() bool { return !c.ManualPublish }

// ConfigSnapshot bundles the editable per-feature config axes for
// audit-diff and hook transport. Passed by value; fields mirror the
// feature-level fields on Feature.
type ConfigSnapshot struct {
	AllowRemoteVerification bool
	Models                  config.ModelConfig
	Effort                  config.EffortConfig
	Inquireness             Inquireness
	Checkpoints             Checkpoints
	InputNotifications      InputNotificationsMode
	AutomaticReviewMode     AutomaticReviewMode
}

type InputNotificationsMode string

const (
	inputNotificationsDefault InputNotificationsMode = "default"
	InputNotificationsEnabled InputNotificationsMode = "enabled"
	InputNotificationsMuted   InputNotificationsMode = "muted"
)

func NormalizeInputNotificationsMode(mode InputNotificationsMode) InputNotificationsMode {
	switch mode {
	case InputNotificationsEnabled, InputNotificationsMuted:
		return mode
	default:
		return inputNotificationsDefault
	}
}

func PersistInputNotificationsMode(mode InputNotificationsMode) InputNotificationsMode {
	normalized := NormalizeInputNotificationsMode(mode)
	if normalized == inputNotificationsDefault {
		return ""
	}
	return normalized
}

func InputNotificationsModeForMuted(muted bool) InputNotificationsMode {
	if muted {
		return InputNotificationsMuted
	}
	return InputNotificationsEnabled
}

type AutomaticReviewMode string

const (
	AutomaticReviewDefault         AutomaticReviewMode = "default"
	AutomaticReviewEnabled         AutomaticReviewMode = "enabled"
	AutomaticReviewDisabled        AutomaticReviewMode = "disabled"
	AutomaticReviewSkipPermissions AutomaticReviewMode = "dangerously_skip_permissions"
)

type AutomaticReviewSource string

const (
	automaticReviewSourceGlobal  AutomaticReviewSource = "global"
	automaticReviewSourceFeature AutomaticReviewSource = "feature"
)

func NormalizeAutomaticReviewMode(mode AutomaticReviewMode) AutomaticReviewMode {
	switch mode {
	case AutomaticReviewEnabled, AutomaticReviewDisabled, AutomaticReviewSkipPermissions:
		return mode
	default:
		return AutomaticReviewDefault
	}
}

func ParseAutomaticReviewMode(raw string) (AutomaticReviewMode, error) {
	mode := AutomaticReviewMode(strings.TrimSpace(raw))
	if mode == "" {
		return AutomaticReviewDefault, nil
	}
	switch mode {
	case AutomaticReviewDefault, AutomaticReviewEnabled, AutomaticReviewDisabled, AutomaticReviewSkipPermissions:
		return mode, nil
	default:
		return "", fmt.Errorf("invalid automatic review mode %q", raw)
	}
}

func PersistAutomaticReviewMode(mode AutomaticReviewMode) AutomaticReviewMode {
	normalized := NormalizeAutomaticReviewMode(mode)
	if normalized == AutomaticReviewDefault {
		return ""
	}
	return normalized
}

func ResolveAutomaticReview(mode AutomaticReviewMode, globalEnabled bool) (bool, AutomaticReviewSource) {
	switch NormalizeAutomaticReviewMode(mode) {
	case AutomaticReviewEnabled:
		return true, automaticReviewSourceFeature
	case AutomaticReviewDisabled, AutomaticReviewSkipPermissions:
		return false, automaticReviewSourceFeature
	default:
		return globalEnabled, automaticReviewSourceGlobal
	}
}

type PermissionRequest struct {
	Tool    string    `yaml:"tool"`
	Args    string    `yaml:"args"`
	Time    time.Time `yaml:"time"`
	Pending bool      `yaml:"pending"`
}

type HelpRequest struct {
	Question string    `yaml:"question"`
	Answer   string    `yaml:"answer"`
	Time     time.Time `yaml:"time"`
	Pending  bool      `yaml:"pending"`
}

type FeatureRepo struct {
	Name         string              `yaml:"name"`
	Path         string              `yaml:"path"`
	WorktreePath string              `yaml:"worktree_path"`
	Branch       string              `yaml:"branch"`
	BaseBranch   string              `yaml:"base_branch,omitempty"`
	Publishable  *bool               `yaml:"publishable,omitempty"` // nil = publishable (backward compat); *false = no origin remote
	Source       *acceptedRepoSource `yaml:"source,omitempty"`
}

// acceptedRepoSource is the immutable local source accepted for an ordinary
// feature. It is intentionally distinct from BaseBranch, which remains the
// publication and merge target.
type acceptedRepoSource struct {
	Mode      string `yaml:"mode"`
	Kind      string `yaml:"kind"`
	Branch    string `yaml:"branch,omitempty"`
	Commit    string `yaml:"commit"`
	Path      string `yaml:"path"`
	CommonDir string `yaml:"common_dir"`
	Device    uint64 `yaml:"device"`
	Inode     uint64 `yaml:"inode"`
	BirthTime string `yaml:"birth_time,omitempty"`
}

// Feature is the top-level aggregate persisted under
// `<stateDir>/<featureID>/feature.yaml`. Per-attempt state (timings, costs,
// iteration counters, artifacts, repo impl tracking, …) lives on the
// companion Run struct persisted under `runs/run-NNN/run.yaml`. The
// per-attempt fields remain addressable on Feature as transient shadows
// (yaml:"-") so the thousands of call sites that read/write them keep
// compiling; Store synchronises shadows <-> Run on every save/load.
type Feature struct {
	ID           string    `yaml:"id"`
	Name         string    `yaml:"name"`
	Slug         string    `yaml:"slug"`
	Description  string    `yaml:"description"`
	Summary      string    `yaml:"summary,omitempty"`
	Images       []string  `yaml:"images,omitempty"`
	Attachments  []string  `yaml:"attachments,omitempty"`
	Created      time.Time `yaml:"created"`
	Status       Status    `yaml:"status"`
	CurrentPhase Phase     `yaml:"current_phase"`

	Repos                []FeatureRepo       `yaml:"repos"`
	Models               config.ModelConfig  `yaml:"models"`
	Effort               config.EffortConfig `yaml:"effort,omitempty"`
	ExitCriteria         string              `yaml:"exit_criteria"`
	Inquireness          Inquireness         `yaml:"inquireness"`
	PermissionsQueue     []PermissionRequest `yaml:"permissions_queue"`
	HelpQueue            []HelpRequest       `yaml:"help_queue"`
	MaxIterations        int                 `yaml:"max_iterations,omitempty"`
	MaxPlanIterations    int                 `yaml:"max_plan_iterations,omitempty"`
	RiskLevel            RiskLevel           `yaml:"risk_level,omitempty"`
	Pipeline             PipelineProfile     `yaml:"pipeline,omitempty"`
	PipelineUpgradedFrom PipelineProfile     `yaml:"pipeline_upgraded_from,omitempty"` // original profile before UpgradePipeline; used to restart from the first phase on rewind
	Checkpoints          Checkpoints         `yaml:"checkpoints,omitempty"`
	LastAttachedRepo     string              `yaml:"last_attached_repo,omitempty"` // repo name for attach mode tab restoration
	// InputNotifications overrides global notification behavior for this
	// feature's "waiting for input" alerts. Empty means "use global default".
	InputNotifications InputNotificationsMode `yaml:"input_notifications,omitempty"`
	// VerificationOrigins pins GitHub destinations at explicit opt-in. An empty
	// set is always disabled. Never copy this capability to child features.
	VerificationOrigins map[string]string `yaml:"verification_origins,omitempty"`

	// AutomaticReviewMode overrides the workspace Automatic Review setting for
	// fresh sessions. Empty/default inherits the current workspace setting.
	AutomaticReviewMode AutomaticReviewMode `yaml:"automatic_review_mode,omitempty"`
	// AutomaticReviewEnabled and AutomaticReviewSource are read-model fields
	// populated for display. They are derived from AutomaticReviewMode plus the
	// current workspace setting and are never persisted.
	AutomaticReviewEnabled bool                  `yaml:"-"`
	AutomaticReviewSource  AutomaticReviewSource `yaml:"-"`
	// CreationWarnings are transient best-effort origin branch probe warnings
	// returned by Manager.Create for immediate API projection. They are not
	// durable feature failures and never imply source freshness.
	CreationWarnings []git.BranchProbeWarning `yaml:"-"`

	// Parent links this feature to its launch parent (child-owned
	// relationship identity). Nil for top-level features. Parent-to-child
	// lookup and active-child classification are derived by scanning stored
	// feature records — the parent never persists a child pointer or list.
	Parent *ChildRelationship `yaml:"parent,omitempty"`
	// ReviewFeedback preserves the selected GitHub comment payloads for a
	// review-feedback child. The deterministic description is planning input;
	// this structured copy is the integration tail's durable routing input.
	ReviewFeedback []ReviewFeedbackComment `yaml:"review_feedback,omitempty"`
	// PendingChild is the durable intent for an in-flight child creation on
	// this (parent) feature. Present only between the atomic intent commit
	// and child materialization; startup reconciliation rolls an interrupted
	// creation forward from it.
	PendingChild *ChildCreationIntent `yaml:"pending_child,omitempty"`
	// PendingConfigUpdate is the durable intent for an in-flight paired
	// Review configuration update. Present only between the intent commit
	// and the completion of both record updates; startup reconciliation
	// rolls an interrupted update forward exactly once.
	PendingConfigUpdate *PairedConfigIntent `yaml:"pending_config_update,omitempty"`
	// DiscardIntent is the durable intent for an in-flight child discard.
	// Present on the child from the moment discard is requested until safe
	// closure is durable. Startup reconciliation resumes an interrupted
	// discard from the durable step.
	DiscardIntent *DiscardIntent `yaml:"discard_intent,omitempty"`

	TraceID       string `yaml:"trace_id,omitempty"`        // observability correlation; derived from ID if absent
	FeatureSpanID string `yaml:"feature_span_id,omitempty"` // persisted feature-level span ID so all phases share a common parent

	// Run bookkeeping. ActiveRun is the run currently being mutated; RunCount
	// is the highest run number on disk. Both are 1-indexed. A freshly-created
	// feature has ActiveRun = 1 and RunCount = 1 after Create completes.
	ActiveRun int `yaml:"active_run"`
	RunCount  int `yaml:"run_count"`

	// SchemaVersion is the durable per-feature on-disk-shape marker. Fresh
	// features are stamped SchemaVersionCurrent at Manager.Create time.
	SchemaVersion int `yaml:"schema_version,omitempty"`

	// PersistSeq is the store's monotonic save counter, incremented by every
	// saveUnlocked and stamped onto the companion run file. Readers use it to
	// detect a feature.yaml/run.yaml interleaved read: a run stamped newer
	// than the feature record means the reader raced a save between the two
	// file renames and must re-read the feature. Absent (zero) on records
	// written before the stamp existed.
	PersistSeq int64 `yaml:"persist_seq,omitempty"`

	// --- Transient per-run shadows (yaml:"-"; NOT persisted in feature.yaml) ---
	// Store.saveUnlocked copies these into the companion Run before writing
	// run.yaml; Store.loadUnlocked copies the loaded Run back into these fields
	// so existing call sites (hundreds of them) can keep reading/writing
	// `f.PhaseTimings` etc. directly while the on-disk layout splits across
	// files.
	StartedAt         *time.Time        `yaml:"-"`
	CurrentIteration  int               `yaml:"-"`
	ReviewingGate     bool              `yaml:"-"`
	ReviewFixing      bool              `yaml:"-"`
	ValidatingPlan    bool              `yaml:"-"`
	ValidatorStatuses map[string]string `yaml:"-"`
	// ValidatorErrors holds the last error of a failed or retrying validator,
	// keyed like ValidatorStatuses.
	ValidatorErrors map[string]string `yaml:"-"`
	PlanIteration   int               `yaml:"-"`
	ReviewIteration int               `yaml:"-"`
	Artifacts       map[string]string `yaml:"-"`
	// RepoStates is the per-repo state map. agent.AtomicPhaseStamp writes it
	// in a single FeatureStore.Modify call; orchestration readers consume it
	// via Feature.AllReposPublished / Feature.TouchedRepos. Persisted on
	// Run.RepoStates.
	RepoStates                      map[string]*RepoState    `yaml:"-"`
	PhaseTimings                    map[string]time.Duration `yaml:"-"`
	ActivePhaseStart                *time.Time               `yaml:"-"`
	ActiveTimingKey                 string                   `yaml:"-"`
	PhaseCosts                      map[string]float64       `yaml:"-"`
	SessionCosts                    []SessionCostRecord      `yaml:"-"`
	PendingReviewPhase              *Phase                   `yaml:"-"`
	PendingRewindReviewRoadmapPhase *int                     `yaml:"-"`
	IsRewind                        bool                     `yaml:"-"`
	// CurrentPhaseStatus tracks the mid-flight phase implement status for the
	// unified phase-implement loop ("implementing", "reviewing",
	// PhaseStatusFinalizing, or "" when not in a phase). Replaces the per-repo
	// mid-flight presentation tokens retired in SchemaVersionCurrent = 4.
	CurrentPhaseStatus string `yaml:"-"`

	// Roadmap tracking (transient shadows).
	CurrentRoadmapPhase         int          `yaml:"-"`
	TotalRoadmapPhases          int          `yaml:"-"`
	RoadmapPhaseType            string       `yaml:"-"`
	RoadmapPhaseFrontendByPhase map[int]bool `yaml:"-"`

	// Look tracks the Pick a look step (transient shadow). Nil when the run
	// has no such step.
	Look *LookState `yaml:"-"`

	// Transient: populated by Store.Load, not serialized. Exposed via Run().
	run         *Run   `yaml:"-"`
	artifactDir string // Active run directory supplied by the store.
}

// WorkspaceSlug is the stable slug used for generated feature branches and
// worktree directories. It keeps the human-readable slug visible while
// qualifying it with the persisted feature ID, avoiding local branch
// collisions across separate state dirs or abandoned setup attempts.
func (f *Feature) WorkspaceSlug() string {
	if f == nil {
		return ""
	}
	return WorkspaceSlug(f.Slug, f.ID)
}

// WorkspaceSlug joins a human-readable slug with the feature ID unless it is
// already qualified.
func WorkspaceSlug(slug, id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return slug
	}
	if slug == "" {
		return id
	}
	if strings.HasSuffix(slug, "-"+id) {
		return slug
	}
	return slug + "-" + id
}

// Run returns the feature's active run. Callers should treat the result as
// always non-nil for a feature loaded via Store.Load. In tests that
// construct a Feature directly without a run, Run lazily creates one mirrored
// against the current shadow fields; subsequent mutations to either the run
// or the shadow fields are reconciled via f.syncShadowsToRun() on save.
func (f *Feature) Run() *Run {
	if f.run == nil {
		rn := f.ActiveRun
		if rn == 0 {
			rn = 1
		}
		f.run = &Run{RunNumber: rn}
		f.syncShadowsToRun()
	}
	return f.run
}

// SetRun installs the given run as the feature's active run in memory.
// Used by Store.Load / Store.SealAndForkRun. Also synchronises the shadow
// fields on Feature to match the new run.
func (f *Feature) SetRun(r *Run) {
	f.run = r
	if r != nil {
		f.syncRunToShadows()
		f.reconcileTerminalRunFailure()
		if f.CurrentPhase == PhaseKnowledgeBase {
			f.accumulateActiveTime()
			f.CurrentPhase = PhaseInquire
		}
	}
}

// syncShadowsToRun copies the transient shadow fields on Feature into the
// active run. Callers (Store.saveUnlocked and the lazy Run() accessor) must
// hold the semantic right to mutate f.run.
func (f *Feature) syncShadowsToRun() {
	if f.run == nil {
		return
	}
	r := f.run
	r.StartedAt = f.StartedAt
	r.CurrentIteration = f.CurrentIteration
	r.ReviewingGate = f.ReviewingGate
	r.ReviewFixing = f.ReviewFixing
	r.ValidatingPlan = f.ValidatingPlan
	r.ValidatorStatuses = f.ValidatorStatuses
	r.ValidatorErrors = f.ValidatorErrors
	r.PlanIteration = f.PlanIteration
	r.ReviewIteration = f.ReviewIteration
	r.Artifacts = f.Artifacts
	if f.RoadmapPhaseFrontendByPhase != nil {
		r.RoadmapPhaseFrontendByPhase = f.RoadmapPhaseFrontendByPhase
	} else if r.RoadmapPhaseFrontendByPhase != nil {
		f.RoadmapPhaseFrontendByPhase = r.RoadmapPhaseFrontendByPhase
	}
	r.RepoStates = f.RepoStates
	r.PhaseTimings = f.PhaseTimings
	r.ActivePhaseStart = f.ActivePhaseStart
	r.ActiveTimingKey = f.ActiveTimingKey
	r.PhaseCosts = f.PhaseCosts
	r.SessionCosts = f.SessionCosts
	r.PendingReviewPhase = f.PendingReviewPhase
	r.PendingRewindReviewRoadmapPhase = f.PendingRewindReviewRoadmapPhase
	r.IsRewind = f.IsRewind
	r.CurrentRoadmapPhase = f.CurrentRoadmapPhase
	r.TotalRoadmapPhases = f.TotalRoadmapPhases
	r.RoadmapPhaseType = f.RoadmapPhaseType
	r.MaxPlanIterations = f.MaxPlanIterations
	r.CurrentPhaseStatus = f.CurrentPhaseStatus
	r.Look = f.Look
}

// syncRunToShadows copies run-scoped fields from f.run into Feature's shadow
// fields so existing call sites that read `f.X` see post-load/post-seal state.
func (f *Feature) syncRunToShadows() {
	if f.run == nil {
		return
	}
	r := f.run
	f.StartedAt = r.StartedAt
	f.CurrentIteration = r.CurrentIteration
	f.ReviewingGate = r.ReviewingGate
	f.ReviewFixing = r.ReviewFixing
	f.ValidatingPlan = r.ValidatingPlan
	f.ValidatorStatuses = r.ValidatorStatuses
	f.ValidatorErrors = r.ValidatorErrors
	f.PlanIteration = r.PlanIteration
	f.ReviewIteration = r.ReviewIteration
	f.Artifacts = r.Artifacts
	f.RoadmapPhaseFrontendByPhase = r.RoadmapPhaseFrontendByPhase
	f.RepoStates = r.RepoStates
	f.PhaseTimings = r.PhaseTimings
	f.ActivePhaseStart = r.ActivePhaseStart
	f.ActiveTimingKey = r.ActiveTimingKey
	f.PhaseCosts = r.PhaseCosts
	f.SessionCosts = r.SessionCosts
	f.PendingReviewPhase = r.PendingReviewPhase
	f.PendingRewindReviewRoadmapPhase = r.PendingRewindReviewRoadmapPhase
	f.IsRewind = r.IsRewind
	f.CurrentRoadmapPhase = r.CurrentRoadmapPhase
	f.TotalRoadmapPhases = r.TotalRoadmapPhases
	f.RoadmapPhaseType = r.RoadmapPhaseType
	f.MaxPlanIterations = r.MaxPlanIterations
	f.CurrentPhaseStatus = r.CurrentPhaseStatus
	f.Look = r.Look
}

// HasTerminalFailure reports whether the active run carries a stored
// canonical failure record. The record is run-scoped, so a feature in a
// successful terminal status with a record is inconsistent and must be
// treated as failed by status projections and recovery paths.
func (f *Feature) HasTerminalFailure() bool {
	return f.FailureRecord() != nil
}

// FailureRecord returns the active run's stored canonical failure record, or
// nil when the run has none.
func (f *Feature) FailureRecord() *errcat.FailureRecord {
	if f == nil {
		return nil
	}
	return f.Run().Failure
}

// FailureCode returns the active run's failure code; empty when the run has
// no failure record. Predicates that used to compare the removed failure
// type string key on this value instead.
func (f *Feature) FailureCode() errcat.Code {
	if rec := f.FailureRecord(); rec != nil {
		return rec.Code
	}
	return ""
}

// FailedSetupTask returns the setup task that owns the run's stored setup
// failure — the task named by the run record's setup_task block — or nil
// when the run carries no such record or names no known task.
func (f *Feature) FailedSetupTask() *SetupTask {
	if f == nil {
		return nil
	}
	rec := f.FailureRecord()
	if rec == nil || rec.Context == nil || rec.Context.SetupTask == nil {
		return nil
	}
	setup := f.Run().Setup
	if setup == nil {
		return nil
	}
	task, ok := setup.Tasks[rec.Context.SetupTask.Key]
	if !ok {
		return nil
	}
	return &task
}

func (f *Feature) reconcileTerminalRunFailure() {
	if !f.HasTerminalFailure() {
		return
	}
	switch f.Status {
	case StatusCodeReady, StatusPublished, StatusDone:
		f.Status = StatusFailed
		if f.CurrentPhase == PhasePublish && failureRecordNamesFinalReview(f.FailureRecord()) {
			f.CurrentPhase = PhaseFinalReview
		}
	}
}

// failureRecordNamesFinalReview reports whether a stored record's phase
// block names the deferred end-of-feature final review pass.
func failureRecordNamesFinalReview(rec *errcat.FailureRecord) bool {
	return rec != nil && rec.Context != nil && rec.Context.Phase != nil &&
		rec.Context.Phase.Name == PhaseFinalReview.FailureName()
}

// validTransitions maps each status to the set of statuses it can transition to.
var validTransitions = map[Status][]Status{
	StatusCreated:             {StatusInquiring, StatusResearching, StatusPlanReady, StatusFailed},
	StatusResearching:         {StatusDesignReady, StatusPlanReady, StatusFailed, StatusInterrupted},
	StatusInquiring:           {StatusInquireReady, StatusFailed, StatusInterrupted},
	StatusInquireReady:        {StatusResearching, StatusFailed},
	StatusDesignReady:         {StatusDesigning, StatusFailed},
	StatusDesigning:           {StatusPlanReady, StatusLookNeedsReview, StatusFailed, StatusInterrupted},
	StatusLookNeedsReview:     {StatusDesigning, StatusFailed},
	StatusPlanReady:           {StatusPlanning, StatusFailed},
	StatusPlanning:            {StatusImplementReady, StatusPlanNeedsReview, StatusFailed, StatusInterrupted},
	StatusImplementReady:      {StatusImplementing, StatusFailed},
	StatusImplementing:        {StatusReviewPassed, StatusImplementReady, StatusFailed, StatusInterrupted},
	StatusReviewPassed:        {StatusCodeReady, StatusDone, StatusImplementing, StatusImplementReady, StatusFailed, StatusPlanning, statusReviewing, StatusFinalReviewing},
	StatusFinalReviewing:      {StatusCodeReady, StatusReviewPassed, StatusFailed, StatusInterrupted},
	statusReviewing:           {StatusCodeReady, StatusFailed, StatusInterrupted},
	StatusCodeReady:           {StatusPublished, StatusDone, StatusFailed, StatusImplementReady, StatusInquiring},
	StatusPublished:           {StatusDone, StatusFailed, StatusImplementReady, StatusInquiring, StatusPlanReady, StatusCodeReady},
	StatusDone:                {},
	StatusFailed:              {StatusCreated, StatusInquiring, StatusResearching, StatusDesigning, StatusImplementReady, StatusCodeReady},
	StatusInterrupted:         {StatusInquiring, StatusResearching, StatusDesigning, StatusPlanning, StatusImplementing, StatusFinalReviewing, StatusFailed},
	StatusPlanNeedsReview:     {StatusPlanning, StatusImplementReady, StatusFailed},
	StatusPromptNeedsReview:   {StatusInquiring, StatusFailed},
	StatusInquiryNeedsReview:  {StatusResearching, StatusFailed},
	StatusResearchNeedsReview: {StatusDesigning, StatusFailed},
	StatusDesignNeedsReview:   {StatusPlanning, StatusFailed},
	StatusSettingUpWorktrees:  {StatusCreated, StatusFailed},
}

// accumulateActiveTime moves elapsed time from ActivePhaseStart into
// PhaseTimings under the ActiveTimingKey, then clears ActivePhaseStart.
// ActiveTimingKey is intentionally preserved so rebase cycle keys survive
// interrupt/fail transitions and are available when
// the phase is resumed.
func (f *Feature) accumulateActiveTime() {
	if f.ActivePhaseStart == nil || f.ActiveTimingKey == "" {
		return
	}
	elapsed := time.Since(*f.ActivePhaseStart)
	if f.PhaseTimings == nil {
		f.PhaseTimings = make(map[string]time.Duration)
	}
	f.PhaseTimings[f.ActiveTimingKey] += elapsed
	f.ActivePhaseStart = nil
}

// PRURL returns the feature's primary PR URL. Source of truth is the
// per-repo RepoStates[name].PRURL map; this accessor returns the first
// non-empty entry in feature.Repos order, falling back to the run-level
// shadow for legacy fixtures that haven't yet seeded RepoStates.
func (f *Feature) PRURL() string {
	if f == nil {
		return ""
	}
	for _, repo := range f.Repos {
		if state, ok := f.RepoStates[repo.Name]; ok && state != nil && state.PRURL != "" {
			return state.PRURL
		}
	}
	return f.Run().PRURL
}

// SetPRURL updates the run-level PR URL shadow. New code should set
// per-repo PR URLs via RepoStates[name].PRURL; this setter exists so the
// publish path can record a feature-level URL until per-repo wiring is
// complete on every caller.
func (f *Feature) SetPRURL(url string) {
	f.Run().PRURL = url
}

// SetRoadmapPhaseFrontend records whether a roadmap phase contains frontend
// work on the active run.
func (f *Feature) SetRoadmapPhaseFrontend(phase int, frontend bool) {
	if f == nil || phase <= 0 {
		return
	}
	if f.RoadmapPhaseFrontendByPhase == nil {
		f.RoadmapPhaseFrontendByPhase = make(map[int]bool)
	}
	f.RoadmapPhaseFrontendByPhase[phase] = frontend
	f.Run().SetRoadmapPhaseFrontend(phase, frontend)
}

// RoadmapPhaseFrontend reports whether a roadmap phase was recorded as
// frontend on the active run. Missing phases default to false.
func (f *Feature) RoadmapPhaseFrontend(phase int) bool {
	if f == nil {
		return false
	}
	return f.Run().RoadmapPhaseFrontend(phase)
}

// AnyRoadmapPhaseFrontend reports whether any recorded roadmap phase is
// frontend on the active run.
func (f *Feature) AnyRoadmapPhaseFrontend() bool {
	if f == nil {
		return false
	}
	return f.Run().AnyRoadmapPhaseFrontend()
}

// EffectivePipeline returns the feature's pipeline profile, defaulting to
// PipelineMoonshot when the field is empty (backward compatibility with
// features created before pipeline profiles existed).
func (f *Feature) EffectivePipeline() PipelineProfile {
	if f.Pipeline == "" {
		return PipelineMoonshot
	}
	return f.Pipeline
}

// AllowsRemoteVerification reports whether this top-level feature has opted in.
func (f *Feature) AllowsRemoteVerification() bool {
	return !f.IsChild() && len(f.VerificationOrigins) > 0
}

// IsPublishable returns true when ALL repos have an origin remote.
// A nil Publishable pointer (pre-existing features) is treated as publishable
// for backward compatibility.
func (f *Feature) IsPublishable() bool {
	for _, r := range f.Repos {
		if r.Publishable != nil && !*r.Publishable {
			return false
		}
	}
	return true
}

// isImplementTimingKey returns true if the key belongs to the implement phase
// (initial implementation or any cycle variant).
func isImplementTimingKey(key string) bool {
	return key == "implement" ||
		strings.HasPrefix(key, "rebase-") ||
		strings.HasSuffix(key, "-impl")
}

// TotalRuntime returns the total active runtime for the feature.
// This is the sum of all accumulated phase timings plus any currently
// running phase time. For legacy features without PhaseTimings, falls
// back to time.Since(StartedAt).
func (f *Feature) TotalRuntime() time.Duration {
	if len(f.PhaseTimings) > 0 || f.ActivePhaseStart != nil {
		var total time.Duration
		for _, d := range f.PhaseTimings {
			total += d
		}
		if f.ActivePhaseStart != nil {
			total += time.Since(*f.ActivePhaseStart)
		}
		return total
	}
	if f.StartedAt != nil {
		return time.Since(*f.StartedAt)
	}
	return 0
}

// PhaseRuntime returns the runtime for a specific phase/cycle timing key.
// If the key matches the currently active phase, includes live elapsed time.
func (f *Feature) PhaseRuntime(key string) time.Duration {
	d := f.PhaseTimings[key]
	if f.ActiveTimingKey == key && f.ActivePhaseStart != nil {
		d += time.Since(*f.ActivePhaseStart)
	}
	return d
}

// TotalCost returns the total accumulated cost for the feature across all phases.
func (f *Feature) TotalCost() float64 {
	var total float64
	for _, c := range f.PhaseCosts {
		total += c
	}
	return total
}

// AddPhaseCost adds a cost amount to the given phase/cycle key.
func (f *Feature) AddPhaseCost(key string, cost float64) {
	if cost <= 0 {
		return
	}
	if f.PhaseCosts == nil {
		f.PhaseCosts = make(map[string]float64)
	}
	f.PhaseCosts[key] += cost
}

// RecordSessionCost appends one session-level ledger row and updates the
// phase-level aggregate used by existing dashboard and summary readers. A
// session that consumed tokens but has no known price still records its row
// and materializes its phase key, so the phase is visible in cost.by_phase
// rather than silently missing.
func (f *Feature) RecordSessionCost(record SessionCostRecord) {
	f.PhaseCosts, f.SessionCosts = recordSessionCost(f.PhaseCosts, f.SessionCosts, record)
}

// RecordSessionCost is Feature.RecordSessionCost for a run record.
func (r *Run) RecordSessionCost(record SessionCostRecord) {
	r.PhaseCosts, r.SessionCosts = recordSessionCost(r.PhaseCosts, r.SessionCosts, record)
}

func recordSessionCost(phaseCosts map[string]float64, sessions []SessionCostRecord, record SessionCostRecord) (map[string]float64, []SessionCostRecord) {
	record.PhaseKey = strings.TrimSpace(record.PhaseKey)
	if !record.HasUsage() || record.PhaseKey == "" {
		return phaseCosts, sessions
	}
	record.SessionID = strings.TrimSpace(record.SessionID)
	record.ObserverPhase = strings.TrimSpace(record.ObserverPhase)
	record.RepoName = strings.TrimSpace(record.RepoName)
	if phaseCosts == nil {
		phaseCosts = make(map[string]float64)
	}
	if record.CostUSD > 0 {
		phaseCosts[record.PhaseKey] += record.CostUSD
	} else if _, ok := phaseCosts[record.PhaseKey]; !ok {
		phaseCosts[record.PhaseKey] = 0
	}
	return phaseCosts, append(sessions, record)
}

func (f *Feature) Transition(to Status) error {
	allowed, ok := validTransitions[f.Status]
	if !ok {
		return fmt.Errorf("no transitions defined from %s", f.Status)
	}
	for _, s := range allowed {
		if s == to {
			// Accumulate time when leaving a running state for a non-running state
			if f.Status.IsRunning() && !to.IsRunning() {
				f.accumulateActiveTime()
			}
			f.Status = to
			return nil
		}
	}
	return fmt.Errorf("%w from %s to %s", ErrInvalidTransition, f.Status, to)
}

// AllReposPublished returns true when every repo declared on f.Repos has
// either never been touched by a phase (Touched=false → no work to publish)
// or has a non-empty PR URL recorded. Returns false when f or f.Repos is
// empty so callers cannot mistake an unconfigured feature for a published
// one.
func (f *Feature) allReposPublished() bool {
	if f == nil || len(f.Repos) == 0 {
		return false
	}
	for _, repo := range f.Repos {
		st := f.RepoStates[repo.Name]
		if st == nil {
			continue
		}
		if st.Touched && st.PRURL == "" {
			return false
		}
	}
	return true
}

// TouchedRepos returns the names of repos whose RepoState carries Touched=true,
// sorted lexicographically for deterministic iteration. Replaces
// reposAwaitingFinalReview as the FR-staged-subset reader under the new shape.
func (f *Feature) TouchedRepos() []string {
	if f == nil || len(f.RepoStates) == 0 {
		return nil
	}
	names := make([]string, 0, len(f.RepoStates))
	for name, st := range f.RepoStates {
		if st != nil && st.Touched {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}

// FirstRepoPRURL returns the PR URL of the first repo (by Repos order) that has one.
// Returns empty string if no repo has a PR URL.
func (f *Feature) FirstRepoPRURL() string {
	for _, repo := range f.Repos {
		if state, ok := f.RepoStates[repo.Name]; ok && state != nil && state.PRURL != "" {
			return state.PRURL
		}
	}
	return ""
}

// PhaseStatusFinalizing marks the synchronous end-of-roadmap-phase git
// boundary: the feature already transitioned to StatusReviewPassed but the
// per-repo phase commit is still running, so it is not startable yet.
const PhaseStatusFinalizing = "finalizing_phase"

// IsFinalizingPhase reports whether the feature is inside the end-of-phase
// git boundary. Readers use it to present in-progress work and refuse Start
// while StatusReviewPassed looks like a steady state.
func (f *Feature) IsFinalizingPhase() bool {
	return f != nil && f.CurrentPhaseStatus == PhaseStatusFinalizing
}

// IsReviewing reports whether the feature is in a Final Review state. Under
// SchemaVersionCurrent = 4 the mid-flight per-repo "final reviewing" state is
// gone; the feature-level Status (StatusFinalReviewing) is the only signal.
// Kept as a method for backward-compat call sites; cycle paths slated for
// slices 3-7 will retire it alongside their migration.
func (f *Feature) IsReviewing() bool {
	if f == nil {
		return false
	}
	return f.Status == StatusFinalReviewing
}

// PRURLs returns the per-repo PR URL map. Each entry's value is the URL
// from RepoStates[name].PRURL when populated. Repos with no PR URL are
// omitted.
func (f *Feature) PRURLs() map[string]string {
	if f == nil {
		return nil
	}
	out := make(map[string]string, len(f.Repos))
	for _, repo := range f.Repos {
		if state, ok := f.RepoStates[repo.Name]; ok && state != nil && state.PRURL != "" {
			out[repo.Name] = state.PRURL
		}
	}
	return out
}
