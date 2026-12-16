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
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/observe"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

type implementationReviewGate string

const implementationReviewGatePerPhase implementationReviewGate = "per_phase"
const implementationReviewGateFinal implementationReviewGate = "final"

// reviewHelperEffortFromImpl returns the effort level to pass to an
// implementation review helper's BuildSessionOpts: the resolved Review-role
// effort when set, otherwise the implementation effort level (preserving the
// pre-coupling fallback for callers that did not resolve Review effort).
func reviewHelperEffortFromImpl(cfg ImplementConfig) llm.EffortLevel {
	if cfg.ReviewEffectiveEffort != "" {
		return cfg.ReviewEffectiveEffort
	}
	if cfg.EffectiveEffort != "" {
		return cfg.EffectiveEffort
	}
	return cfg.EffortLevel
}

type implementationReviewGateMembership struct {
	Gate    implementationReviewGate
	Order   int
	Applies func(implementationReviewAxisSelection) bool
}

// implementationReviewAxis declares one implementation-review axis. Slug
// names the axis helper directory, session id and system-prompt prefix in the
// per-phase and final review loops.
type implementationReviewAxis struct {
	Name             string
	ShortName        string
	Slug             string
	SkillName        string
	Role             Role
	ExecutionPosture reviewExecutionPosture
	Memberships      []implementationReviewGateMembership
}

type implementationReviewAxisSelection struct {
	Profile              feature.PipelineProfile
	CurrentPhaseFrontend bool
	AnyPhaseFrontend     bool
}

var implementationReviewAxisRegistry = []implementationReviewAxis{
	{
		Name:             "Craft",
		ShortName:        "Craft",
		Slug:             "craft",
		SkillName:        "review-implementation-craft",
		Role:             RoleImplementationReviewCraft,
		ExecutionPosture: reviewPostureReadOnly,
		Memberships: []implementationReviewGateMembership{
			{Gate: implementationReviewGatePerPhase, Order: 10, Applies: moonshotImplementationReviewAxis},
			{Gate: implementationReviewGateFinal, Order: 10, Applies: allImplementationReviewProfiles},
		},
	},
	{
		Name:             "Functionality/Evidence",
		ShortName:        "Func",
		Slug:             "functionality-evidence",
		SkillName:        "review-implementation-functionality-evidence",
		Role:             roleImplementationReviewFunctionalityEvidence,
		ExecutionPosture: reviewPostureLiveRun,
		Memberships: []implementationReviewGateMembership{
			{Gate: implementationReviewGatePerPhase, Order: 20, Applies: moonshotImplementationReviewAxis},
		},
	},
	{
		Name:             "Cleanliness",
		ShortName:        "Clean",
		Slug:             "cleanliness",
		SkillName:        "review-implementation-cleanliness",
		Role:             roleImplementationReviewCleanliness,
		ExecutionPosture: reviewPostureReadOnly,
		Memberships: []implementationReviewGateMembership{
			{Gate: implementationReviewGatePerPhase, Order: 30, Applies: moonshotImplementationReviewAxis},
			{Gate: implementationReviewGateFinal, Order: 20, Applies: allImplementationReviewProfiles},
		},
	},
	{
		Name:             "QA",
		ShortName:        "QA",
		Slug:             "qa",
		SkillName:        "review-implementation-qa",
		Role:             roleImplementationReviewQA,
		ExecutionPosture: reviewPostureLiveRun,
		Memberships: []implementationReviewGateMembership{
			{Gate: implementationReviewGateFinal, Order: 30, Applies: allImplementationReviewProfiles},
		},
	},
	{
		Name:             "Design",
		ShortName:        "Design",
		Slug:             "design",
		SkillName:        "review-implementation-design",
		Role:             roleImplementationReviewDesign,
		ExecutionPosture: reviewPostureLiveRun,
		Memberships: []implementationReviewGateMembership{
			{Gate: implementationReviewGatePerPhase, Order: 40, Applies: moonshotFrontendImplementationReviewAxis},
			{Gate: implementationReviewGateFinal, Order: 40, Applies: frontendFinalImplementationReviewAxis},
		},
	},
}

func moonshotImplementationReviewAxis(selection implementationReviewAxisSelection) bool {
	return selection.Profile == feature.PipelineMoonshot
}

func moonshotFrontendImplementationReviewAxis(selection implementationReviewAxisSelection) bool {
	return selection.Profile == feature.PipelineMoonshot && selection.CurrentPhaseFrontend
}

func frontendFinalImplementationReviewAxis(selection implementationReviewAxisSelection) bool {
	return selection.AnyPhaseFrontend
}

func allImplementationReviewProfiles(implementationReviewAxisSelection) bool {
	return true
}

func implementationReviewAxesForGate(gate implementationReviewGate, selection implementationReviewAxisSelection) []implementationReviewAxis {
	var axes []implementationReviewAxis
	for _, axis := range implementationReviewAxisRegistry {
		for _, membership := range axis.Memberships {
			if membership.Gate != gate {
				continue
			}
			if membership.Applies != nil && !membership.Applies(selection) {
				continue
			}
			selected := axis
			selected.Memberships = []implementationReviewGateMembership{membership}
			axes = append(axes, selected)
		}
	}
	sort.SliceStable(axes, func(i, j int) bool {
		return axes[i].Memberships[0].Order < axes[j].Memberships[0].Order
	})
	return axes
}

type reviewAxisResult = multiAxisReviewResult

func runImplementationReviewAxes(cfg ImplementConfig, sm ports.SessionManager, iteration int, iterDir, reviewDir string, reviewCtx observe.SpanContext, input implementationReviewInput) (reviewStatus, string, map[string]string, error) {
	plan := input.Plan
	if plan == nil {
		for _, axis := range perPhaseReviewAxes(cfg) {
			plan = append(plan, reviewAxisRun{Axis: axis, Mode: reviewRoundFull})
		}
	}
	if len(plan) == 0 {
		feedback := formatStructuredReviewFeedback("Implementation Review", "", "", ReviewApproved)
		return ReviewApproved, feedback, nil, nil
	}

	axes := make([]implementationReviewAxis, 0, len(plan))
	for _, run := range plan {
		axes = append(axes, run.Axis)
	}
	setImplementationReviewAxisStatuses(cfg, axes)
	if cfg.Feature != nil {
		for _, name := range input.Sticky {
			setMultiAxisValidatorState(cfg.FeatureStore, cfg.Feature.ID, name, ReviewApproved.String(), "")
		}
	}
	defer clearImplementationReviewAxisStatuses(cfg)

	// Reviewers may not change the worktrees; a write is undone and fails
	// the round, as in Final Review.
	if err := RecordReadOnlyRepoBaseline(context.Background(), cfg.CommandRunner, cfg.Feature, reviewDir); err != nil {
		return reviewFailed, "", nil, fmt.Errorf("record implementation review read-only repo baseline: %w", err)
	}

	validationCtx := reviewCtx.Child()
	validationStart := time.Now()
	cfg.Observer.ValidationStarted(validationCtx, "implementation_review", len(plan))

	results := make([]reviewAxisResult, len(plan))
	runMultiAxisReviews(len(plan), func(i int) {
		run := plan[i]
		axisCtx := validationCtx.Child()
		axisStart := time.Now()
		cfg.Observer.ValidatorStarted(axisCtx, run.Axis.Name)

		status, feedback, err := runImplementationReviewAxis(cfg, sm, iteration, iterDir, reviewDir, run, axisCtx, input)
		if dir, err := filepath.Rel(iterDir, filepath.Join(reviewDir, run.Axis.Slug)); err == nil {
			feedback = rebaseAxisEvidence(feedback, filepath.ToSlash(dir))
		}
		results[i] = reviewAxisResult{Axis: run.Axis.Name, Status: status, Feedback: feedback, Error: err}

		verdict := status.String()
		if err != nil {
			verdict = "error"
		}
		cfg.Observer.ValidatorCompleted(axisCtx, run.Axis.Name, verdict, time.Since(axisStart))
		updateImplementationReviewAxisStatus(cfg, run.Axis.Name, status, err)
	})
	if cfg.Feature != nil && !isFeatureInterrupted(cfg.FeatureStore, cfg.Feature.ID) {
		violations, err := EnforceReadOnlyRepoMutations(context.Background(), cfg.CommandRunner, cfg.Feature, feature.PhaseReview, reviewDir)
		if err != nil {
			return reviewFailed, "", nil, fmt.Errorf("enforce implementation review read-only repo guard: %w", err)
		}
		if len(violations) > 0 {
			return reviewFailed, "", nil, newProtocolViolationError(roleImplementationReviewCleanliness, iterDir, violations)
		}
	}

	status, feedback, err := composeImplementationReviewFeedback(results, len(plan))
	verdict := status.String()
	if err != nil {
		verdict = "error"
	}
	cfg.Observer.ValidationCompleted(validationCtx, "implementation_review", verdict, time.Since(validationStart), len(plan))
	verdicts := make(map[string]string, len(plan))
	for i, run := range plan {
		verdicts[run.Axis.Slug] = results[i].Status.String()
	}
	return status, feedback, verdicts, err
}

// implementationReviewInput carries a round's scope. A nil Plan runs every
// per-phase axis in full; Sticky names approved axes the round skips.
type implementationReviewInput struct {
	ProgressPath string
	Plan         []reviewAxisRun
	Sticky       []string
	RoundSection func(reviewAxisRun) string
}

func runImplementationReviewAxis(cfg ImplementConfig, sm ports.SessionManager, iteration int, iterDir, reviewDir string, run reviewAxisRun, parentCtx observe.SpanContext, input implementationReviewInput) (reviewStatus, string, error) {
	axis := run.Axis
	axisSlug := axis.Slug
	axisDir := filepath.Join(reviewDir, axisSlug)
	if err := os.MkdirAll(axisDir, 0o755); err != nil {
		return reviewFailed, "", fmt.Errorf("creating %s implementation review helper directory: %w", axis.Name, err)
	}
	feedbackPath := filepath.Join(axisDir, "review-feedback.md")
	// Stop/restart resume: an axis that already completed its verdict for
	// this iteration is reused instead of re-running the helper. Helper
	// Failure stubs never receive a harness completion receipt, so they are
	// never reused.
	if hasCommittedPhaseOutcome(axisDir, feature.PhaseReview, axis.Role) {
		if cached, err := parseReviewFeedback(feedbackPath); err == nil && len(cached.ProtocolViolations) == 0 {
			return cached.Verdict, cached.Body, nil
		}
	}
	removeCompletionReceipt(axisDir)
	intent := resolvePromptIntent(cfg.Feature)
	reviewPrompt := buildImplementationReviewAxisPromptWithOpts(implementationReviewAxisPromptOpts{
		Gate:                  implementationReviewGatePerPhase,
		AxisLabel:             axis.Name,
		Repos:                 featureRepoViews(cfg.Feature),
		FeatureDescription:    intent.Description,
		DesignArtifactPath:    designArtifactPathForImplementationReview(cfg.Feature),
		LiveRunAxis:           axis.ExecutionPosture == reviewPostureLiveRun,
		RefactorPassForkPoint: refactorPassForkPoint(cfg.Feature),
		PlanPath:              cfg.PlanPath,
		ExitCriteria:          cfg.ExitCriteria,
		ProgressPath:          input.ProgressPath,
		IterDir:               iterDir,
		Iteration:             iteration,
		RoadmapPath:           cfg.RoadmapPath,
		PhaseType:             cfg.PhaseType,
		FeedbackPath:          feedbackPath,
	})
	if input.RoundSection != nil {
		reviewPrompt += "\n" + input.RoundSection(run)
	}
	if cfg.Feature != nil {
		if block := visualReferencesSection(cfg.Feature.Images, "reviewing this iteration"); block != "" {
			reviewPrompt = block + reviewPrompt
		}
	}

	reviewID := implementationReviewSessionID(cfg, axisSlug, iteration)
	helper := &PhaseRunner{
		SessionManager: sm,
		FeatureStore:   cfg.FeatureStore,
		StateDir:       cfg.stateRoot(),
		SkillsDir:      cfg.SkillsDir,
		GuidelinesDir:  cfg.GuidelinesDir,
		Observer:       cfg.Observer,
		BuildSessionFn: cfg.BuildSession,
	}
	featureID := ""
	if cfg.Feature != nil {
		featureID = cfg.Feature.ID
	}
	helperCfg := reviewHelperConfig{
		SessionID:              reviewID,
		FeatureID:              featureID,
		Phase:                  feature.PhaseReview,
		ParentSpanCtx:          parentCtx,
		Model:                  cfg.ReviewModel,
		Prompt:                 reviewPrompt,
		PromptPath:             filepath.Join(axisDir, "review-prompt.md"),
		FeedbackPath:           feedbackPath,
		HelperIterDir:          axisDir,
		Role:                   axis.Role,
		WorkDir:                cfg.WorkDir,
		RepoName:               cfg.RepoName,
		AdditionalDirs:         cfg.AdditionalDirs,
		LogPath:                filepath.Join(axisDir, "review-output.txt"),
		SystemPromptPrefix:     "implementation-review-" + axisSlug,
		CompletionAskingClause: cfg.AskingClause,
		CompletionTool:         cfg.CompletionTool,
		EffortLevel:            reviewHelperEffortFromImpl(cfg),
		EffectiveEffort:        cfg.ReviewEffectiveEffort,
		EffortSource:           cfg.ReviewEffortSource,
		Kind:                   ports.KindValidator,
		Label:                  axis.Name,
		Posture:                axis.ExecutionPosture,
		SharedCaches:           axis.ExecutionPosture == reviewPostureLiveRun,
		OnRetry: func(_ int, err error) {
			if cfg.Feature != nil {
				markMultiAxisValidatorRetrying(cfg.FeatureStore, cfg.Feature.ID, axis.Name, err)
			}
		},
	}
	helperResult, err := helper.runReviewHelper(context.Background(), helperCfg)
	if err != nil {
		feedback := ""
		if helperResult != nil {
			feedback = helperResult.Feedback
		}
		if _, statErr := os.Stat(feedbackPath); os.IsNotExist(statErr) {
			stub := formatStructuredReviewFeedback(
				fmt.Sprintf("%s Implementation Review — Helper Failed", axis.Name),
				fmt.Sprintf("- **Critical**: %s implementation review axis terminated before writing review-feedback.md: %v", axis.Name, err),
				"",
				reviewChangesRequested,
			)
			_ = os.WriteFile(feedbackPath, []byte(stub), 0o644)
			feedback = stub
		}
		return reviewChangesRequested, feedback, err
	}
	return helperResult.Status, helperResult.Feedback, nil
}

func implementationReviewSessionID(cfg ImplementConfig, axisSlug string, iteration int) string {
	featureID := "feature"
	phasePart := ""
	if cfg.Feature != nil {
		featureID = cfg.Feature.ID
		if cfg.Feature.CurrentRoadmapPhase > 0 {
			phasePart = fmt.Sprintf("-phase-%02d", cfg.Feature.CurrentRoadmapPhase)
		}
	}
	return fmt.Sprintf("%s%s-implementation-review-%s-%02d", featureID, phasePart, axisSlug, iteration)
}

func designArtifactPathForImplementationReview(f *feature.Feature) string {
	if f == nil {
		return ""
	}
	return f.DesignArtifactPath()
}

func setImplementationReviewAxisStatuses(cfg ImplementConfig, axes []implementationReviewAxis) {
	if cfg.Feature == nil {
		return
	}
	names := make([]string, 0, len(axes))
	for _, axis := range axes {
		names = append(names, axis.Name)
	}
	setMultiAxisValidatorStatuses(cfg.FeatureStore, cfg.Feature.ID, names)
}

func updateImplementationReviewAxisStatus(cfg ImplementConfig, axisName string, status reviewStatus, err error) {
	if cfg.Feature == nil {
		return
	}
	updateMultiAxisValidatorStatus(cfg.FeatureStore, cfg.Feature.ID, axisName, status, err)
}

func clearImplementationReviewAxisStatuses(cfg ImplementConfig) {
	if cfg.Feature == nil {
		return
	}
	clearMultiAxisValidatorStatuses(cfg.FeatureStore, cfg.Feature.ID)
}

func composeImplementationReviewFeedback(results []reviewAxisResult, selectedCount int) (reviewStatus, string, error) {
	return composeMultiAxisReviewFeedback("Multi-Axis Implementation Review", results, selectedCount)
}

// Live reviewers write relative links next to their own evidence directory.
// Rebase those links as reports move up to the aggregate and handoff.
var reviewEvidenceLink = regexp.MustCompile("\\]\\((?:\\./)?((?:[\\w-]+/)*evidence/)")

func rebaseAxisEvidence(feedback, dir string) string {
	return strings.NewReplacer("](evidence/", "]("+dir+"/evidence/", "](./evidence/", "]("+dir+"/evidence/").Replace(feedback)
}

func composeMultiAxisReviewFeedback(title string, results []reviewAxisResult, selectedCount int) (reviewStatus, string, error) {
	status := strictMultiAxisReviewStatus(results, selectedCount)
	firstErr := firstMultiAxisReviewError(results)
	var findings strings.Builder
	var suggestions strings.Builder
	for _, result := range results {
		for _, axis := range implementationReviewAxisRegistry {
			if axis.Name == result.Axis {
				result.Feedback = rebaseAxisEvidence(result.Feedback, axis.Slug)
				break
			}
		}
		fmt.Fprintf(&findings, "### %s\n", result.Axis)
		axisFindings := strings.TrimSpace(extractMarkdownSection(result.Feedback, "## Findings"))
		if result.Error != nil {
			fmt.Fprintf(&findings, "- **Critical**: %s axis failed: %v\n\n", result.Axis, result.Error)
		} else if axisFindings == "" {
			findings.WriteString("- (none)\n\n")
		} else {
			fmt.Fprintf(&findings, "%s\n\n", axisFindings)
		}

		fmt.Fprintf(&suggestions, "### %s\n", result.Axis)
		axisSuggestions := strings.TrimSpace(extractMarkdownSection(result.Feedback, "## Suggestions"))
		if axisSuggestions == "" {
			suggestions.WriteString("- (none)\n\n")
		} else {
			fmt.Fprintf(&suggestions, "%s\n\n", axisSuggestions)
		}
	}
	return status, formatStructuredReviewFeedback(
		title,
		strings.TrimRight(findings.String(), "\n"),
		strings.TrimRight(suggestions.String(), "\n"),
		status,
	), firstErr
}
