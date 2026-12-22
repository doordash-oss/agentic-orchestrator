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

package orchestrator

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/errcat"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/session"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil/mocks"
)

func TestResolveArtifactPathDoesNotAliasOldArtifactToDesign(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	oldKey := "brain" + "storm"
	f := &feature.Feature{
		ID:        "feature-001",
		ActiveRun: 1,
		Artifacts: map[string]string{oldKey: oldKey + ".md"},
	}
	oldDir := filepath.Join(agent.ActiveRunDir(stateDir, f), oldKey)
	if err := os.MkdirAll(oldDir, 0o755); err != nil {
		t.Fatalf("mkdir old artifact dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(oldDir, oldKey+".md"), []byte("legacy"), 0o644); err != nil {
		t.Fatalf("write old artifact: %v", err)
	}

	o := New(Deps{PhaseRunner: &agent.PhaseRunner{StateDir: stateDir}}, Hooks{})
	if got := o.resolveArtifactPath(f, "design"); got != "" {
		t.Errorf("resolveArtifactPath(design) = %q, want empty", got)
	}
}

// TestCollectQAFilePaths_IncludesRoadmap asserts that when fixture
// qa-answers.md files exist under inquire/, research/, design/, and
// roadmap/ subdirs, all four paths are returned in the documented order.
func TestCollectQAFilePaths_IncludesRoadmap(t *testing.T) {
	tmpStateDir := t.TempDir()
	featureID := "feat-collect-roadmap"
	f := &feature.Feature{
		ID:        featureID,
		ActiveRun: 1,
		RunCount:  1,
	}

	runDir := agent.ActiveRunDir(tmpStateDir, f)
	for _, phase := range []string{"inquire", "research", "design", "roadmap"} {
		dir := filepath.Join(runDir, phase)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "qa-answers.md"), []byte("# qa\n"), 0o644); err != nil {
			t.Fatalf("write qa-answers.md for %s: %v", phase, err)
		}
	}

	pr := &agent.PhaseRunner{StateDir: tmpStateDir}
	o := New(Deps{PhaseRunner: pr}, Hooks{})

	got := o.collectQAFilePaths(f)

	want := []string{
		filepath.Join(runDir, "inquire", "qa-answers.md"),
		filepath.Join(runDir, "research", "qa-answers.md"),
		filepath.Join(runDir, "design", "qa-answers.md"),
		filepath.Join(runDir, "roadmap", "qa-answers.md"),
	}
	if len(got) != len(want) {
		t.Fatalf("collectQAFilePaths returned %d paths, want %d; got=%v", len(got), len(want), got)
	}
	for i, w := range want {
		if got[i] != w {
			t.Errorf("collectQAFilePaths[%d] = %q, want %q", i, got[i], w)
		}
	}
}

// TestCollectQAFilePaths_SkipsLegacyCycleDirs asserts the probe no longer
// discovers QA files under legacy "refactor-N" prefixed directories: the
// refactor cycle was removed, so artifacts staged there must not leak into
// planning prompts.
func TestCollectQAFilePaths_SkipsLegacyCycleDirs(t *testing.T) {
	tmpStateDir := t.TempDir()
	featureID := "feat-collect-refprefix"
	f := &feature.Feature{
		ID:        featureID,
		ActiveRun: 1,
		RunCount:  1,
	}

	runDir := agent.ActiveRunDir(tmpStateDir, f)
	for _, phase := range []string{"inquire", "research", "design", "roadmap"} {
		dir := filepath.Join(runDir, "refactor-1", phase)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "qa-answers.md"), []byte("# qa\n"), 0o644); err != nil {
			t.Fatalf("write qa-answers.md for %s: %v", phase, err)
		}
	}

	pr := &agent.PhaseRunner{StateDir: tmpStateDir}
	o := New(Deps{PhaseRunner: pr}, Hooks{})

	if got := o.collectQAFilePaths(f); len(got) != 0 {
		t.Errorf("collectQAFilePaths returned %d paths from a legacy refactor-N tree, want 0; got=%v", len(got), got)
	}
}

// Phase planners read what the user told earlier phase planners; nobody else
// gets those files.
func TestStartRoadmapPhasePlan_PassesEarlierPhasePlanAnswers(t *testing.T) {
	stateDir := t.TempDir()
	f := &feature.Feature{
		ID:                  "feat-plan-answers",
		ActiveRun:           1,
		RunCount:            1,
		Status:              feature.StatusPlanning,
		CurrentPhase:        feature.PhasePlan,
		CurrentRoadmapPhase: 3,
		Pipeline:            feature.PipelineLarge,
		Repos:               []feature.FeatureRepo{{Name: "repo1", Path: stateDir}},
	}
	runDir := agent.ActiveRunDir(stateDir, f)
	write := func(rel, body string) string {
		path := filepath.Join(runDir, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	roadmap := write("roadmap/roadmap.md", "# Roadmap\n\n## Phase 1: A\n\n### Goal\nA.\n\n## Phase 2: B\n\n### Goal\nB.\n\n## Phase 3: C\n\n### Goal\nC.\n")
	f.Artifacts = map[string]string{"roadmap": roadmap}
	earlier := []string{write("phase-01/plan/qa-answers.md", "# qa\n"), write("phase-02/plan/qa-answers.md", "# qa\n")}
	own := write("phase-03/plan/qa-answers.md", "# qa\n")

	store, mgr := newFanoutStoreManager(t, f)
	prompts := make(chan string, 1)
	sm := mocks.NewMockSessionManager()
	pr := &agent.PhaseRunner{SessionManager: sm, FeatureStore: store, StateDir: stateDir}
	pr.BuildSessionFn = func(opts agent.BuildSessionOpts) ([]string, []string, *session.SessionOpts, error) {
		select {
		case prompts <- opts.Prompt:
		default:
		}
		return nil, nil, nil, session.ErrShuttingDown
	}
	failed := make(chan struct{}, 1)
	o := New(Deps{Manager: mgr, Store: store, Sessions: sm, PhaseRunner: pr}, Hooks{
		OnFeatureFailed: func(string, errcat.Code, errcat.Class, string) { failed <- struct{}{} },
	})
	if _, err := o.startRoadmapPhasePlan(f.ID, f); err != nil {
		t.Fatal(err)
	}
	select {
	case prompt := <-prompts:
		for _, path := range earlier {
			if !strings.Contains(prompt, path) {
				t.Errorf("phase 3 planner prompt does not list %s", path)
			}
		}
		if strings.Contains(prompt, own) {
			t.Errorf("phase 3 planner prompt lists its own answers %s", own)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the phase planner never started")
	}
	select {
	case <-failed:
	case <-time.After(5 * time.Second):
		t.Fatal("the planning loop did not end")
	}
	if got := o.collectQAFilePaths(f); len(got) != 0 {
		t.Errorf("collectQAFilePaths() = %v, want no phase plan answers", got)
	}
}
