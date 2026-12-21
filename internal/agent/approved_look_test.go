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
	"slices"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent/prompts"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

// featureWithLook returns a feature whose approved look has two screens, plus
// the look's path.
func featureWithLook(t *testing.T) (*feature.Feature, string) {
	t.Helper()
	dir := t.TempDir()
	for _, name := range []string{"look.md", "plan.png", "plan.html", "helm.png", "helm.html", "notes.txt"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	look := filepath.Join(dir, "look.md")
	return &feature.Feature{
		Name:        "Trip planner",
		Description: "Plan a trip.",
		Images:      []string{"/tmp/mock.png"},
		Artifacts:   map[string]string{feature.LookArtifactKey: look},
	}, look
}

func TestApprovedLookSection(t *testing.T) {
	t.Parallel()
	for name, f := range map[string]*feature.Feature{"nil feature": nil, "no look": {}} {
		if got := approvedLookSection(f, "designing"); got != "" {
			t.Errorf("%s: approvedLookSection() = %q, want empty", name, got)
		}
	}

	f, look := featureWithLook(t)
	got := approvedLookSection(f, "designing")
	var paths []string
	for _, line := range strings.Split(got, "\n") {
		if path, ok := strings.CutPrefix(line, "- "); ok {
			paths = append(paths, path)
		}
	}
	dir := filepath.Dir(look)
	want := []string{look}
	for _, name := range []string{"helm.html", "helm.png", "plan.html", "plan.png"} {
		want = append(want, filepath.Join(dir, name))
	}
	if !slices.Equal(paths, want) {
		t.Errorf("listed files = %v, want %v", paths, want)
	}
	if !strings.Contains(got, "Before designing, ") {
		t.Errorf("label missing from section:\n%s", got)
	}
}

func TestApprovedLookReachesPlanningPrompts(t *testing.T) {
	t.Parallel()
	phase := RoadmapPhase{Number: 1, Name: "Screens"}
	axis := roadmapValidatorsForRisk("")[0]
	builders := []struct {
		name string
		// images reports whether the prompt also carries attached images as a
		// Visual References section.
		images bool
		build  func(f *feature.Feature) string
	}{
		{"design", false, func(f *feature.Feature) string { return buildDesignPrompt(f, "", nil) }},
		{"roadmap", true, func(f *feature.Feature) string { return buildRoadmapPromptWithResearch(f, "", "", nil) }},
		{"roadmap revision", false, func(f *feature.Feature) string {
			return roadmapPlanKind().revisionPrompt(planLoopConfig{Feature: f}, "/roadmap.md", "feedback", 2, nil)
		}},
		{"phase plan", true, func(f *feature.Feature) string {
			return buildPhasePlanPromptWithResearch(f, "/roadmap.md", "", phase, nil)
		}},
		{"phase plan revision", true, func(f *feature.Feature) string {
			return buildPhasePlanRevisionPrompt(f, "", "/phase-plan.md", "feedback", phase, 2, nil)
		}},
		{"roadmap validator", false, func(f *feature.Feature) string {
			return buildSpecializedValidationPromptForArtifact(f, "/roadmap.md", "", "", axis, validationArtifactRoadmap, planValidationExtras{})
		}},
		{"phase plan validator", false, func(f *feature.Feature) string {
			return buildSpecializedValidationPromptForArtifact(f, "/phase-plan.md", "", "", axis, validationArtifactPhasePlan, planValidationExtras{})
		}},
	}
	for _, tt := range builders {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			f, look := featureWithLook(t)
			got := tt.build(f)
			if !strings.HasPrefix(got, "## Approved Look\n") || !strings.Contains(got, "- "+look+"\n") {
				t.Errorf("prompt does not start with the approved look:\n%s", got)
			}
			if has := strings.Contains(got, "## Visual References"); has != tt.images {
				t.Errorf("Visual References present = %v, want %v", has, tt.images)
			}
			f.Artifacts = nil
			if without := tt.build(f); strings.Contains(without, "Approved Look") || !strings.HasSuffix(got, without) {
				t.Errorf("the look changed more than its own section:\n%s", without)
			}
		})
	}
}

func TestBuildPickLookPrompt(t *testing.T) {
	t.Parallel()
	in := pickLookUserInput{
		Name:                 "Trip planner",
		Description:          "Plan a trip.\nShow the weather.",
		Images:               []string{"/tmp/logo.png"},
		Repos:                []prompts.RepoView{{Name: "app", Path: "/wt/app"}},
		ResearchArtifactPath: "/run/research/research.md",
		Round:                1,
	}
	first := buildPickLookPrompt(in)
	for _, want := range []string{"# Mockup Round 1\n", "> Show the weather.", "/tmp/logo.png", "/wt/app", "/run/research/research.md"} {
		if !strings.Contains(first, want) {
			t.Errorf("round 1 prompt missing %q:\n%s", want, first)
		}
	}
	if strings.Contains(first, "Earlier rounds") {
		t.Errorf("round 1 prompt mentions earlier rounds:\n%s", first)
	}

	in.Round, in.Notes, in.PreviousRounds = 2, "B, but warmer", []string{"/run/look/round-01"}
	second := buildPickLookPrompt(in)
	for _, want := range []string{"# Mockup Round 2\n", "> B, but warmer\n", "- /run/look/round-01\n"} {
		if !strings.Contains(second, want) {
			t.Errorf("round 2 prompt missing %q:\n%s", want, second)
		}
	}
}
