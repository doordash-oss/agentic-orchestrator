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

package integration

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/config"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

// TestRewindToImplement_RoadmapPipeline_CarriedPlanPathResolves is the
// end-to-end counterpart to iteration-02's reviewer fix: on Large/Moonshot
// pipelines the orchestrator writes f.Artifacts["plan"] = abs(<run-NNN>/phase-NN/plan/plan.md)
// when the implementer starts, so after Phase 2 carry-forward the new run
// carries a RUN-RELATIVE "phase-NN/plan/plan.md" value. The desktop app and orchestrator
// path resolvers must combine that relative value with ActiveRunDir to locate
// the deep-copied plan in run-002; otherwise the rewind review fails with
// "no artifact found for the previous phase" and proceed persists an empty
// plan path.
//
// This test seeds the lifecycle through inquire → research → design,
// writes phase-NN/plan/plan.md under run-001 (simulating a roadmap planner's
// output), populates f.Artifacts["plan"] with the absolute path (matching
// orchestrator.go:854's write), then drives RewindWithRequest(PhaseImplement)
// end-to-end. Assertions:
//
//  1. run-002/phase-NN/plan/plan.md exists with identical content to run-001.
//  2. f.Artifacts["plan"] on run-002 is run-relative (no absolute, no "run-001").
//  3. Joining the carried value to ActiveRunDir(run-002) produces a valid path
//     that stats cleanly through orchestrator/context.go.
func TestRewindToImplement_RoadmapPipeline_CarriedPlanPathResolves(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping integration test in short mode")
	}

	tmpDir := t.TempDir()
	stateDir := filepath.Join(tmpDir, "state")
	repoDir := filepath.Join(tmpDir, "repo")
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatalf("mkdir stateDir: %v", err)
	}
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repoDir: %v", err)
	}

	store := feature.NewStore(stateDir)
	cfg := &config.Config{
		Defaults: config.DefaultsConfig{
			Models: config.ModelConfig{
				Research:       "test-research",
				Planning:       "test-planning",
				Implementation: "test-impl",
				Review:         "test-review",
			},
			ExitCriteria:  "all tests pass",
			MaxIterations: 10,
			Pipeline:      "large",
		},
		Repos: map[string]config.RepoConfig{
			"test-repo": {Path: repoDir},
		},
	}
	mgr := feature.NewManager(store, cfg)

	f, err := mgr.Create(
		"Roadmap Rewind",
		"integration test for Phase 2 rewind-to-Implement on roadmap pipeline",
		[]string{"test-repo"},
		cfg.Defaults.Models,
		"",
		"",
		nil,
	)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	run1Dir := filepath.Join(stateDir, f.ID, "runs", "run-001")

	// Walk inquire → research → design with real writers so carry-forward
	// has genuine content to copy, not just seeded fixtures.
	phaseSteps := []struct {
		name  string
		phase feature.Phase
		done  feature.Status
	}{
		{"inquire", feature.PhaseInquire, feature.StatusInquireReady},
		{"research", feature.PhaseResearch, feature.StatusDesignReady},
		{"design", feature.PhaseDesign, feature.StatusPlanReady},
	}
	for _, step := range phaseSteps {
		if err := mgr.StartPhase(f.ID, step.phase); err != nil {
			t.Fatalf("Start%s: %v", step.name, err)
		}
		if err := mgr.Transition(f.ID, step.done); err != nil {
			t.Fatalf("Complete%s: %v", step.name, err)
		}
		if f, err = mgr.Store.Load(f.ID); err != nil {
			t.Fatalf("Get after %s: %v", step.name, err)
		}
	}

	// Seed the Large-pipeline artifacts on disk: roadmap + two phase plans +
	// an implement marker (simulating a partially-completed implementation).
	phaseSeeds := map[string]string{
		filepath.Join("roadmap", "roadmap.md"):           "# roadmap",
		filepath.Join("phase-01", "plan", "plan.md"):     "# phase-01 plan",
		filepath.Join("phase-01", "implement", "out.md"): "phase-01 output",
		filepath.Join("phase-02", "plan", "plan.md"):     "# phase-02 plan (active)",
	}
	for rel, content := range phaseSeeds {
		full := filepath.Join(run1Dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	// Mirror orchestrator.go:854 exactly: f.Artifacts["plan"] is stamped with
	// the absolute path of the current phase's plan.md. For Phase 2 this is
	// the critical input: carryForwardArtifactsMap MUST strip the sealedRunDir
	// prefix and produce "phase-02/plan/plan.md" on run-002.
	absPhase02Plan := filepath.Join(run1Dir, "phase-02", "plan", "plan.md")
	absRoadmap := filepath.Join(run1Dir, "roadmap", "roadmap.md")
	absPhase01Plan := filepath.Join(run1Dir, "phase-01", "plan", "plan.md")
	if err := mgr.Store.Modify(f.ID, func(ff *feature.Feature) error {
		ff.Artifacts = map[string]string{
			"plan":         absPhase02Plan,
			"roadmap":      absRoadmap,
			"phase-1-plan": absPhase01Plan,
			"phase-2-plan": absPhase02Plan,
		}
		ff.Pipeline = feature.PipelineLarge
		ff.TotalRoadmapPhases = 2
		ff.CurrentRoadmapPhase = 2
		ff.Status = feature.StatusImplementing
		ff.CurrentPhase = feature.PhaseImplement
		return nil
	}); err != nil {
		t.Fatalf("Modify: %v", err)
	}

	// Drive the rewind to Implement.
	if _, _, err := mgr.RewindWithRequest(f.ID, feature.RewindRequest{TargetPhase: feature.PhaseImplement}); err != nil {
		t.Fatalf("RewindWithRequest(PhaseImplement): %v", err)
	}

	run2Dir := filepath.Join(stateDir, f.ID, "runs", "run-002")

	// 1. Carried phase-NN/plan/plan.md files exist with identical content.
	for _, rel := range []string{filepath.Join("phase-01", "plan", "plan.md"), filepath.Join("phase-02", "plan", "plan.md"), filepath.Join("roadmap", "roadmap.md")} {
		r1 := filepath.Join(run1Dir, rel)
		r2 := filepath.Join(run2Dir, rel)
		r1Bytes, err := os.ReadFile(r1)
		if err != nil {
			t.Fatalf("read run-001/%s: %v", rel, err)
		}
		r2Bytes, err := os.ReadFile(r2)
		if err != nil {
			t.Errorf("run-002/%s missing (should be carried): %v", rel, err)
			continue
		}
		if string(r1Bytes) != string(r2Bytes) {
			t.Errorf("run-002/%s content = %q, want %q", rel, r2Bytes, r1Bytes)
		}
	}
	// phase-NN/implement/ must NOT carry — implementation is regenerated.
	if _, err := os.Stat(filepath.Join(run2Dir, "phase-01", "implement")); !os.IsNotExist(err) {
		t.Errorf("run-002/phase-01/implement should NOT exist (err=%v)", err)
	}

	// 2. Carried Artifacts["plan"] is run-relative "phase-02/plan/plan.md".
	freshRun, err := mgr.Store.LoadRun(f.ID, 2)
	if err != nil {
		t.Fatalf("LoadRun(2): %v", err)
	}
	carriedPlan, ok := freshRun.Artifacts["plan"]
	if !ok || carriedPlan == "" {
		t.Fatalf("run-002 Artifacts missing 'plan' key — carry-forward dropped it")
	}
	if filepath.IsAbs(carriedPlan) {
		t.Errorf("run-002 Artifacts[plan] = %q is absolute, want run-relative", carriedPlan)
	}
	if strings.Contains(carriedPlan, "run-001") {
		t.Errorf("run-002 Artifacts[plan] = %q still contains run-001 prefix", carriedPlan)
	}
	wantRel := filepath.Join("phase-02", "plan", "plan.md")
	if carriedPlan != wantRel {
		t.Errorf("run-002 Artifacts[plan] = %q, want %q", carriedPlan, wantRel)
	}

	// 3. Joining the run-relative value to ActiveRunDir(run-002) must produce
	// a valid absolute path that stats cleanly. This is the exact operation
	// the desktop app's resolvePhaseArtifactPath and the orchestrator's
	// resolvePlanPath perform after iteration-02's fix — the rewind review
	// path ("startRewindReviewSessionCmd") and the proceed path
	// ("reviewProceed") both rely on this resolution.
	if fresh, err := mgr.Store.Load(f.ID); err != nil {
		t.Fatalf("Get after rewind: %v", err)
	} else {
		activeRun := agent.ActiveRunDir(stateDir, fresh)
		resolved := filepath.Join(activeRun, carriedPlan)
		info, err := os.Stat(resolved)
		if err != nil {
			t.Fatalf("resolver simulation: stat %q failed (%v); run-relative plan did not resolve via ActiveRunDir", resolved, err)
		}
		if info.IsDir() {
			t.Errorf("resolved plan path is a directory, want file: %s", resolved)
		}
		body, err := os.ReadFile(resolved)
		if err != nil {
			t.Fatalf("read resolved plan %q: %v", resolved, err)
		}
		if got, want := string(body), "# phase-02 plan (active)"; got != want {
			t.Errorf("resolved plan content = %q, want %q (wrong file resolved)", got, want)
		}
	}

	// 4. phase-*-plan keys also survive carry-forward for Implement target.
	for _, k := range []string{"phase-1-plan", "phase-2-plan", "roadmap"} {
		if _, ok := freshRun.Artifacts[k]; !ok {
			t.Errorf("run-002 Artifacts missing %q (should carry for PhaseImplement)", k)
		}
	}
}
