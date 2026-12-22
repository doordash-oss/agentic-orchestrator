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
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

func TestResolvePromptIntent(t *testing.T) {
	f := &feature.Feature{
		Description:  "raw description",
		ExitCriteria: "raw criteria",
		Artifacts:    map[string]string{},
	}

	got := resolvePromptIntent(f)
	if got.Description != "raw description" || got.ExitCriteria != "raw criteria" || got.AcceptanceClause != "" {
		t.Fatalf("no artifacts: want raw intent, got %+v", got)
	}

	roadmapPath := writeArtifact(t, "roadmap.md", "# Roadmap\n\n## Overall Exit Criteria\n\ndone.\n")
	f.Artifacts["roadmap"] = roadmapPath
	got = resolvePromptIntent(f)
	if got.Description != "" || got.ExitCriteria != "" {
		t.Fatalf("roadmap present: raw intent must not flow, got %+v", got)
	}
	if !strings.Contains(got.AcceptanceClause, "## Overall Exit Criteria") ||
		!strings.Contains(got.AcceptanceClause, roadmapPath) {
		t.Fatalf("roadmap present: clause must cite the roadmap section, got %q", got.AcceptanceClause)
	}

	designPath := writeArtifact(t, "design.md", "# Design\n\n## Acceptance Criteria\n\ndone.\n")
	f.Artifacts[feature.DesignArtifactKey] = designPath
	got = resolvePromptIntent(f)
	if got.Description != "" || got.ExitCriteria != "" {
		t.Fatalf("design present: raw intent must not flow, got %+v", got)
	}
	if !strings.Contains(got.AcceptanceClause, "## Acceptance Criteria") ||
		!strings.Contains(got.AcceptanceClause, designPath) {
		t.Fatalf("design present: clause must cite the design section, got %q", got.AcceptanceClause)
	}

	if got := resolvePromptIntent(nil); got != (promptIntent{}) {
		t.Fatalf("nil feature: want zero value, got %+v", got)
	}
}

// writeArtifact writes content to a file named name under a fresh temp dir
// and returns its path.
func writeArtifact(t *testing.T, name, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write artifact %s: %v", name, err)
	}
	return path
}

func TestResolvePromptIntentMissingHeadingFallsBackToRaw(t *testing.T) {
	base := &feature.Feature{
		Description:  "raw description",
		ExitCriteria: "raw criteria",
	}

	// (a) design file with the heading -> design clause.
	f := *base
	f.Artifacts = map[string]string{
		feature.DesignArtifactKey: writeArtifact(t, "design.md", "## Acceptance Criteria\ntext\n"),
	}
	got := resolvePromptIntent(&f)
	if got.ExitCriteria != "" || !strings.Contains(got.AcceptanceClause, "## Acceptance Criteria") {
		t.Fatalf("design with heading: want design clause, got %+v", got)
	}

	// (b) design without heading but roadmap with heading -> roadmap clause.
	f = *base
	f.Artifacts = map[string]string{
		feature.DesignArtifactKey: writeArtifact(t, "design.md", "# no heading here\n"),
		"roadmap":                 writeArtifact(t, "roadmap.md", "## Overall Exit Criteria\ntext\n"),
	}
	got = resolvePromptIntent(&f)
	if got.ExitCriteria != "" || !strings.Contains(got.AcceptanceClause, "## Overall Exit Criteria") {
		t.Fatalf("design missing heading, roadmap has it: want roadmap clause, got %+v", got)
	}

	// (c) neither heading present -> raw fallback.
	f = *base
	f.Artifacts = map[string]string{
		feature.DesignArtifactKey: writeArtifact(t, "design.md", "# no heading\n"),
		"roadmap":                 writeArtifact(t, "roadmap.md", "# no heading either\n"),
	}
	got = resolvePromptIntent(&f)
	if got.AcceptanceClause != "" || got.Description != "raw description" || got.ExitCriteria != "raw criteria" {
		t.Fatalf("neither heading present: want raw fallback, got %+v", got)
	}

	// (d) nonexistent paths -> raw fallback.
	f = *base
	f.Artifacts = map[string]string{
		feature.DesignArtifactKey: filepath.Join(t.TempDir(), "missing-design.md"),
		"roadmap":                 filepath.Join(t.TempDir(), "missing-roadmap.md"),
	}
	got = resolvePromptIntent(&f)
	if got.AcceptanceClause != "" || got.Description != "raw description" || got.ExitCriteria != "raw criteria" {
		t.Fatalf("nonexistent paths: want raw fallback, got %+v", got)
	}
}

func TestBuildImplementPromptOmitsEmptyExitCriteria(t *testing.T) {
	without := buildImplementPrompt("/plan.md", "", "", "", "", nil, 1, nil)
	if strings.Contains(without, "**Exit criteria**") {
		t.Fatalf("empty exit criteria must not render a header:\n%s", without)
	}
}

func TestFinalFixPromptCitesAcceptanceAuthority(t *testing.T) {
	prompt := buildFinalFixPrompt(finalFixPromptOpts{
		Feedback:         "feedback body",
		FeedbackPath:     "/iter/review-feedback.md",
		AcceptanceClause: "Feature acceptance is defined by the `## Acceptance Criteria` section of the approved design at /state/design.md. Judge acceptance against that section, not against any restatement of it.",
		Iteration:        1,
		Publishable:      true,
	})
	if !strings.Contains(prompt, "/state/design.md") {
		t.Fatalf("final fix prompt must cite the acceptance authority:\n%s", prompt)
	}
}

func TestValidatorPromptUsesDistilledIntent(t *testing.T) {
	designPath := writeArtifact(t, "design.md", "## Acceptance Criteria\ntext\n")
	f := &feature.Feature{
		Name:         "sample-feature",
		Description:  "raw description",
		ExitCriteria: "raw criteria",
		Artifacts:    map[string]string{feature.DesignArtifactKey: designPath},
	}
	scopeDomain := testPlanValidatorAxis(t, "validate-phase-plan-scope")
	prompt := buildSpecializedValidationPromptForArtifact(f, "/plan.md", "", "/feedback.md", scopeDomain, validationArtifactPhasePlan, planValidationExtras{})
	if strings.Contains(prompt, "raw criteria") || strings.Contains(prompt, "raw description") {
		t.Fatalf("design-backed validator prompt must not inline raw intent:\n%s", prompt)
	}
	if !strings.Contains(prompt, designPath) {
		t.Fatalf("design-backed validator prompt must cite the acceptance authority:\n%s", prompt)
	}

	f.Artifacts = map[string]string{}
	prompt = buildSpecializedValidationPromptForArtifact(f, "/plan.md", "", "/feedback.md", scopeDomain, validationArtifactPhasePlan, planValidationExtras{})
	if !strings.Contains(prompt, "raw criteria") {
		t.Fatalf("artifact-less validator prompt keeps raw intent:\n%s", prompt)
	}
}

func TestFinalReviewAxisPromptCitesAcceptanceAuthority(t *testing.T) {
	prompt := buildImplementationReviewAxisPromptWithOpts(implementationReviewAxisPromptOpts{
		Gate:             implementationReviewGateFinal,
		AxisLabel:        "qa",
		AcceptanceClause: "Feature acceptance is defined by the `## Acceptance Criteria` section of the approved design at /state/design.md. Judge acceptance against that section, not against any restatement of it.",
		Iteration:        1,
		IterDir:          "/iter",
		FeedbackPath:     "/iter/review-feedback.md",
	})
	if !strings.Contains(prompt, "/state/design.md") {
		t.Fatalf("final axis prompt must cite the acceptance authority:\n%s", prompt)
	}
}

func TestStrategicAndPhaseContext(t *testing.T) {
	design := writeArtifact(t, "design.md", "## Acceptance Criteria\nPreserve scrolling.\n")
	f := &feature.Feature{Name: "feature", Description: "Owner priority", ExitCriteria: "original checks", Artifacts: map[string]string{"design": design, "roadmap": "/stored.md"}}
	phase := RoadmapPhase{Number: 4, Name: "History"}
	creator := buildRoadmapPromptWithResearch(f, design, "/research.md", nil)
	scope := testPlanValidatorAxis(t, "validate-roadmap-scope")
	critic := buildSpecializedValidationPromptForArtifact(f, "/draft.md", design, "", scope, validationArtifactRoadmap, planValidationExtras{})
	for _, prompt := range []string{creator, critic} {
		if !strings.Contains(prompt, f.Description) || strings.Count(prompt, design) != 1 || strings.Contains(prompt, f.ExitCriteria) || strings.Contains(prompt, "## Research Findings") {
			t.Errorf("strategic brief/design routing failed:\n%s", prompt)
		}
	}
	validator := testPlanValidatorAxis(t, "validate-phase-plan-scope")
	check := buildSpecializedValidationPromptForArtifact(f, "/phase.md", "", "", validator, validationArtifactPhasePlan, planValidationExtras{PhaseNumber: 4, RoadmapPath: "/approved.md"})
	if !strings.Contains(check, "/approved.md (focus on Phase 4)") || strings.Contains(check, "/stored.md") {
		t.Fatalf("phase validator lost assigned roadmap: %s", check)
	}
	for _, prompt := range []string{
		buildPhasePlanPromptWithResearch(f, "/approved.md", "/research.md", phase, nil),
		buildPhasePlanRevisionPrompt(f, "", "/phase.md", "feedback", phase, 2, nil),
		buildImplementPrompt("/phase.md", design, "", "", "", nil, 2, nil), check,
	} {
		if !strings.Contains(prompt, design) || strings.Contains(prompt, f.Description) || strings.Contains(prompt, "Preserve scrolling.") {
			t.Errorf("phase must receive design by reference only: %s", prompt)
		}
	}
	// Older designs can still constrain a phase even when the roadmap owns acceptance.
	legacy := writeArtifact(t, "legacy.md", "# Design without acceptance heading")
	f.Artifacts["design"] = legacy
	f.Artifacts["roadmap"] = writeArtifact(t, "roadmap.md", "## Overall Exit Criteria\nDone.")
	check = buildSpecializedValidationPromptForArtifact(f, "/phase.md", "", "", validator, validationArtifactPhasePlan, planValidationExtras{})
	if !strings.Contains(check, legacy) || !strings.Contains(check, "## Overall Exit Criteria") {
		t.Errorf("phase validator lost design or roadmap acceptance: %s", check)
	}
	f.Artifacts = nil
	if prompt := buildPhasePlanPromptWithResearch(f, "/approved.md", "/research.md", phase, nil); strings.Contains(prompt, "Approved design:") {
		t.Errorf("missing design incorrectly referenced: %s", prompt)
	}
}

func TestRewoundPromptArtifactPaths(t *testing.T) {
	store := feature.NewStore(t.TempDir())
	f := &feature.Feature{ID: "rewound", SchemaVersion: feature.SchemaVersionCurrent, ActiveRun: 2, RunCount: 2, Artifacts: map[string]string{
		"design": "design/spec.md", "research": "research/report.md", "roadmap": "roadmap/roadmap.md",
	}}
	dir := store.RunDir(f.ID, 2)
	for key, heading := range map[string]string{"design": "## Acceptance Criteria", "roadmap": "## Overall Exit Criteria"} {
		path := filepath.Join(dir, f.Artifacts[key])
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(heading+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Save(f); err != nil {
		t.Fatal(err)
	}
	got, err := store.Load(f.ID)
	if err != nil {
		t.Fatal(err)
	}
	design := filepath.Join(dir, "design/spec.md")
	roadmap := filepath.Join(dir, "roadmap/roadmap.md")
	plan := buildPhasePlanPromptWithResearch(got, roadmap, got.ResearchArtifactPath(), RoadmapPhase{Number: 1}, nil)
	validator := buildSpecializedValidationPromptForArtifact(got, "/plan.md", "", "", testPlanValidatorAxis(t, "validate-phase-plan-scope"), validationArtifactPhasePlan, planValidationExtras{})
	impl := buildImplementPrompt("/plan.md", got.DesignArtifactPath(), "", "", "", nil, 1, nil)
	for _, prompt := range []string{plan, validator, impl} {
		if !strings.Contains(prompt, design) {
			t.Errorf("missing active design %q in %s", design, prompt)
		}
	}
	if !strings.Contains(plan, filepath.Join(dir, "research/report.md")) || !strings.Contains(validator, roadmap) || !strings.Contains(validator, "## Acceptance Criteria") || strings.Contains(validator, "## Overall Exit Criteria") {
		t.Fatalf("wrong research, roadmap or acceptance authority:\n%s\n%s", plan, validator)
	}
	delete(got.Artifacts, "design")
	if !strings.Contains(resolvePromptIntent(got).AcceptanceClause, roadmap) {
		t.Fatal("relative roadmap did not supply fallback acceptance")
	}
}
