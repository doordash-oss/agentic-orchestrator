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

// Package agent — final_review_helpers.go owns the shared helpers used by
// the unified feature-level Final Review loop (final_review_loop.go).
//
// The prompt builders and prior-implementation-evidence resolver stay here
// because the feature-level Final Review loop is the single consumer.
package agent

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent/prompts"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/git"
)

// finalFixPromptOpts contains the parameters for building the fix agent prompt.
type finalFixPromptOpts struct {
	Repos            []prompts.RepoView
	Feedback         string
	FeedbackPath     string
	ExitCriteria     string
	AcceptanceClause string
	Iteration        int
	Publishable      bool
	Images           []string // user-attached visual references, re-injected per iteration
	// RefactorPassForkPoint resolves the spec's "fork point" references for a
	// refactor child ("repo @ sha"). Empty for top-level features.
	RefactorPassForkPoint string

	RoadmapPath     string
	UserAnswerPaths []string
	DecisionsPath   string
	Handoff         *reviewHandoffPromptInput
}

// buildFinalFixPrompt constructs the prompt for the fix agent session.
// The fix agent addresses specific review feedback without adding new features.
//
// The prose lives in internal/agent/prompts/templates/final_fix.user.tmpl
// (with the manual-verification-outcomes partial branched on a flag).
func buildFinalFixPrompt(opts finalFixPromptOpts) string {
	return prompts.MustRender(prompts.TemplateFinalFixUser, finalFixUserInput{
		VisualReferences: prompts.VisualReferencesInput{
			Images: opts.Images,
			Label:  "applying this fix",
		},
		Iteration:             opts.Iteration,
		Repos:                 opts.Repos,
		ExitCriteria:          opts.ExitCriteria,
		AcceptanceClause:      opts.AcceptanceClause,
		Feedback:              opts.Feedback,
		FeedbackPath:          opts.FeedbackPath,
		Publishable:           opts.Publishable,
		RefactorPassForkPoint: opts.RefactorPassForkPoint,
		RoadmapPath:           opts.RoadmapPath,
		UserAnswerPaths:       opts.UserAnswerPaths,
		DecisionsPath:         opts.DecisionsPath,
		Handoff:               opts.Handoff,
	})
}

// guidelineAdditionalDirs returns a single-element slice containing dir when
// non-empty, or nil otherwise. Used to conditionally add the guidelines
// directory to AdditionalDirs.
func guidelineAdditionalDirs(dir string) []string {
	if dir == "" {
		return nil
	}
	return []string{dir}
}

func finalReviewArtifactPath(stateDir string, f *feature.Feature, key string) string {
	if f == nil {
		return ""
	}
	path := f.Artifacts[key]
	if path == "" || filepath.IsAbs(path) {
		return path
	}
	return filepath.Join(ActiveRunDir(stateDir, f), path)
}

// The model, roles and feature are fixed within runReview. Check the
// mutable inputs referred to by the prompts as well as the separate repo
// state. An unknown input disables partial retries.
func (s *featureFinalReviewLoopState) reviewRetryInputs(iteration int, plan []reviewAxisRun) string {
	if len(plan) < 2 {
		return ""
	}
	cfg := s.cfg
	bases := make(map[string]string)
	for name, repo := range s.workspace.RepoPaths {
		sha, err := git.ReadRefSHA(repo, featureDefaultDiffBase(cfg.Feature))
		if err != nil {
			return ""
		}
		bases[name] = sha
	}
	h := sha256.New()
	fmt.Fprint(h, bases)
	paths := []string{cfg.Feature.DesignArtifactPath(), finalReviewArtifactPath(cfg.StateDir, cfg.Feature, "plan")}
	paths = append(paths, cfg.Feature.Images...)
	for _, run := range plan {
		in := s.reviewRoundInput(iteration, run)
		paths = append(paths, in.RoadmapPath, in.DecisionsPath, in.PriorFeedbackPath)
		paths = append(paths, in.UserAnswerPaths...)
		paths = append(paths, in.FixNotePaths...)
		if cfg.SkillsDir != "" {
			paths = append(paths, filepath.Join(cfg.SkillsDir, run.Axis.SkillName, "SKILL.md"))
		}
	}
	seen := map[string]bool{}
	for _, path := range paths {
		if path == "" || seen[path] {
			continue
		}
		seen[path] = true
		data, err := os.ReadFile(path)
		if err != nil {
			return ""
		}
		fmt.Fprintf(h, "%q:%x", path, sha256.Sum256(data))
	}
	return fmt.Sprintf("%x", h.Sum(nil))
}

var evidenceTarget = regexp.MustCompile("\\]\\((?:\\./)?(evidence/[^)#?]+)")

func validReviewSibling(dir string, role Role, feedback string) bool {
	if !hasCommittedPhaseOutcome(dir, feature.PhaseReview, role) {
		return false
	}
	data, err := os.ReadFile(filepath.Join(dir, "review-feedback.md"))
	if err != nil || strings.TrimSpace(string(data)) != feedback {
		return false
	}
	for _, m := range evidenceTarget.FindAllStringSubmatch(feedback, -1) {
		if !filepath.IsLocal(m[1]) || existingPath(filepath.Join(dir, m[1])) == "" {
			return false
		}
	}
	return true
}
