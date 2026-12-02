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
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

// testWorktreePathA is the sentinel worktree path used across this file's
// "prefer worktree over base path" test cases.
const testWorktreePathA = "/worktree/a"

func TestBuildRoadmapPromptIncludesResearchDocument(t *testing.T) {
	f := &feature.Feature{
		Name:        "Test Feature",
		Description: "A test feature",
	}

	prompt := buildRoadmapPromptWithResearch(f, "/path/to/design.md", "/path/to/research.md", nil)

	if !strings.Contains(prompt, "Design Document: /path/to/design.md") {
		t.Fatalf("prompt missing design document path:\n%s", prompt)
	}
	if !strings.Contains(prompt, "Research Document: /path/to/research.md") {
		t.Fatalf("prompt missing research document path:\n%s", prompt)
	}
}

func TestBuildRoadmapPromptUsesResearchAsPrimaryWhenDesignMissing(t *testing.T) {
	f := &feature.Feature{
		Name:        "Test Feature",
		Description: "A test feature",
	}

	prompt := buildRoadmapPromptWithResearch(f, "", "/path/to/research.md", nil)

	if strings.Contains(prompt, "Design Document") {
		t.Fatalf("prompt should not label a research-only artifact as design:\n%s", prompt)
	}
	if !strings.Contains(prompt, "Research Document: /path/to/research.md") {
		t.Fatalf("prompt missing research document path:\n%s", prompt)
	}
}

func TestBuildRoadmapPrompt_Medium(t *testing.T) {
	f := &feature.Feature{
		Name:        "Medium Feature",
		Description: "Build a new widget",
		Inquireness: feature.InquirenessHigh,
	}

	// Medium: no design artifact — feature description must be in prompt
	prompt := buildRoadmapPromptWithResearch(f, "", "", nil)

	if !strings.Contains(prompt, "Medium Feature") {
		t.Error("prompt should contain feature name")
	}
	if !strings.Contains(prompt, "Build a new widget") {
		t.Error("prompt should contain feature description when no design artifact")
	}
}

func TestBuildRoadmapPrompt_MultiRepo(t *testing.T) {
	f := &feature.Feature{
		Name: "test-feature",
		Repos: []feature.FeatureRepo{
			{Name: "repo-a", Path: "/path/a", WorktreePath: testWorktreePathA},
			{Name: "repo-b", Path: "/path/b"},
		},
	}
	prompt := buildRoadmapPromptWithResearch(f, "/tmp/design.md", "", nil)
	for _, want := range []string{"repo-a", "repo-b", testWorktreePathA, "/path/b"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("multi-repo prompt missing %q:\n%s", want, prompt)
		}
	}
	if strings.Contains(prompt, "/path/a") {
		t.Error("should use worktree path instead of original path for repo-a")
	}
}

func TestBuildPhasePlanPromptWiresPerCallInputs(t *testing.T) {
	f := &feature.Feature{Name: "Dark Mode", Description: "Add dark theme support"}
	phase := RoadmapPhase{Number: 2, Name: "Preference persistence", Goal: "Persist selected theme"}
	prompt := buildPhasePlanPromptWithResearch(f, "/roadmap.md", "/research.md", phase, nil)

	for _, want := range []string{"# Phase 2: Preference persistence", "/roadmap.md", "/research.md", "Persist selected theme"} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("BuildPhasePlanPromptWithResearch() missing per-call content %q:\n%s", want, prompt)
		}
	}
}

func TestBuildRoadmapPrompt_WithQAFiles(t *testing.T) {
	f := &feature.Feature{
		Name:        "Test Feature",
		Description: "A test feature",
		Inquireness: feature.InquirenessMedium,
	}

	qaFiles := []string{"/state/feat/inquire/qa-answers.md", "/state/feat/research/qa-answers.md"}
	prompt := buildRoadmapPromptWithResearch(f, "/path/to/design.md", "", qaFiles)

	if !strings.Contains(prompt, "/state/feat/inquire/qa-answers.md") {
		t.Error("prompt should contain inquire QA file path")
	}
	if !strings.Contains(prompt, "/state/feat/research/qa-answers.md") {
		t.Error("prompt should contain research QA file path")
	}
	if !strings.Contains(prompt, "do not re-ask") {
		t.Error("prompt should instruct not to re-ask answered questions")
	}
}

// TestBuildPhasePlanPrompt_WithQAFiles pins the grill-me Phase-Plan contract:
// upstream Q&A files are re-injected so the planner can respect prior
// decisions and avoid re-asking clarified questions.
func TestBuildPhasePlanPrompt_WithQAFiles(t *testing.T) {
	f := &feature.Feature{
		Name:        "Test Feature",
		Description: "A test",
		Inquireness: feature.InquirenessMedium,
	}

	phase := RoadmapPhase{
		Number: 1,
		Name:   "Phase One",
		Type:   "tracer-bullet",
	}

	qaFiles := []string{"/state/feat/design/qa-answers.md"}
	prompt := buildPhasePlanPromptWithResearch(f, "/roadmap.md", "", phase, qaFiles)

	if !strings.Contains(prompt, "User Decisions") {
		t.Errorf("BuildPhasePlanPromptWithResearch(...) missing User Decisions section")
	}
	if !strings.Contains(prompt, "/state/feat/design/qa-answers.md") {
		t.Errorf("BuildPhasePlanPromptWithResearch(...) missing Q&A file path %q", qaFiles[0])
	}
	if !strings.Contains(prompt, "do not re-ask") {
		t.Errorf("BuildPhasePlanPromptWithResearch(...) missing do-not-re-ask guidance")
	}
}

func TestBuildPhasePlanPrompt_WithRoadmapAssignedCommitments(t *testing.T) {
	f := &feature.Feature{
		Name:        "Test Feature",
		Description: "A test",
		Inquireness: feature.InquirenessMedium,
	}

	phase := RoadmapPhase{
		Number:        3,
		Name:          "Fill in Validator",
		Type:          "tdd-fill-in",
		StubsToRetire: []string{"Validator stub"},
	}

	prompt := buildPhasePlanPromptWithResearch(f, "/roadmap.md", "", phase, nil)

	if !strings.Contains(prompt, "Roadmap-Assigned Phase Commitments") {
		t.Error("prompt should contain roadmap-assigned commitments section")
	}
	if !strings.Contains(prompt, "Validator stub") {
		t.Error("prompt should contain roadmap-assigned commitment")
	}
}

func TestBuildRoadmapRevisionPrompt(t *testing.T) {
	prompt := buildRoadmapRevisionPrompt("", "/prev.md", "Fix the stub inventory", 2, nil)

	if !strings.Contains(prompt, "Fix the stub inventory") {
		t.Error("prompt should contain feedback")
	}
	if !strings.Contains(prompt, "attempt 2") {
		t.Error("prompt should mention attempt number")
	}
	if strings.Contains(prompt, "Prior Axis Approvals") {
		t.Error("prompt should not include approvals section when approvals are nil")
	}
}

func TestBuildRoadmapRevisionPromptWithApprovals(t *testing.T) {
	approvals := []axisApproval{
		{Axis: "architecture", FrozenSections: []string{"Phase 3: Wire the hedging dispatcher", "Architecture Approach"}},
		{Axis: "scope", FrozenSections: []string{"Deferred Work"}},
	}

	prompt := buildRoadmapRevisionPrompt("", "/prev.md", "Testing axis flagged a gap", 3, approvals)

	for _, want := range []string{
		"### architecture",
		"- Phase 3: Wire the hedging dispatcher",
		"- Architecture Approach",
		"### scope",
		"- Deferred Work",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("prompt missing %q\n%s", want, prompt)
		}
	}

	// Axis approved with no frozen sections still appears but with the placeholder bullet.
	emptyApprovals := []axisApproval{{Axis: "scope"}}
	emptyPrompt := buildRoadmapRevisionPrompt("", "/p.md", "feedback", 2, emptyApprovals)
	if !strings.Contains(emptyPrompt, "(no specific sections listed") {
		t.Errorf("expected placeholder for empty FrozenSections, got:\n%s", emptyPrompt)
	}
}

func TestBuildPhasePlanRevisionPrompt(t *testing.T) {
	f := &feature.Feature{
		Name: "Test Feature",
	}

	phase := RoadmapPhase{
		Number: 2,
		Name:   "Fill in Parser",
		Type:   "tdd-fill-in",
	}

	prompt := buildPhasePlanRevisionPrompt(f, "", "/phase-plan.md", "Add missing tests", phase, 2, nil)

	if !strings.Contains(prompt, "Phase 2") {
		t.Error("prompt should contain phase number")
	}
	if !strings.Contains(prompt, "Add missing tests") {
		t.Error("prompt should contain feedback")
	}
	if strings.Contains(prompt, "Prior Axis Approvals") {
		t.Error("prompt should not include approvals section when approvals are nil")
	}
}

func TestBuildPhasePlanRevisionPromptWithApprovals(t *testing.T) {
	f := &feature.Feature{Name: "Test Feature"}
	phase := RoadmapPhase{Number: 1, Name: "Tracer", Type: "tracer-bullet"}

	approvals := []axisApproval{
		{Axis: "structural", FrozenSections: []string{"Desired End State", "Changes Required"}},
		{Axis: testAxisGrounding, FrozenSections: []string{testGroundingSectionHeading}},
	}

	prompt := buildPhasePlanRevisionPrompt(f, "", "/phase-plan.md", "Scope axis flagged drift", phase, 3, approvals)

	for _, want := range []string{
		"phase plan",
		"### structural",
		"- Desired End State",
		"- Changes Required",
		"### grounding",
		"- ## Grounding",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("prompt missing %q\n%s", want, prompt)
		}
	}

	// Axis approved with no frozen sections still appears with the placeholder bullet.
	emptyApprovals := []axisApproval{{Axis: "scope"}}
	emptyPrompt := buildPhasePlanRevisionPrompt(f, "", "/p.md", "feedback", phase, 2, emptyApprovals)
	if !strings.Contains(emptyPrompt, "(no specific sections listed") {
		t.Errorf("expected placeholder for empty FrozenSections, got:\n%s", emptyPrompt)
	}
}
