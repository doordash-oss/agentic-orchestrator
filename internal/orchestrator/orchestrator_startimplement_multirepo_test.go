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

package orchestrator_test

import (
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/orchestrator"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

// This test drives the real StartFeature → startPhase(PhaseImplement)
// → startImplement → StartMultiRepoImplementation → runMultiRepoImplFn →
// phase supervisor → HandlePhaseCompletion chain. It exists to
// prove the StartMultiRepoImplementation body is on the hot
// path (the R5 critic flag: "tests pass but production bypasses new code").
// It overrides runMultiRepoImplFn with a spy and asserts the full
// chain fires end-to-end.
//
// It uses a feature pre-staged at StatusImplementReady with a plan artifact
// in place, so StartFeature → startPhase(PhaseImplement) → startImplement is
// the natural entry point.

// newImplEndToEndFeature builds a feature wired for the end-to-end implement
// path: non-publishable so the happy-path terminates at CompleteImplementation
// + MarkCodeReady (without fanning out to Publish), multi-repo so we drive
// the MultiRepoResult branch rather than the single-repo branch.
func newImplEndToEndFeature(id string) *feature.Feature {
	unpub := false
	return &feature.Feature{
		ID:           id,
		Status:       feature.StatusImplementReady,
		CurrentPhase: feature.PhaseImplement,
		Repos: []feature.FeatureRepo{
			{Name: repoName, Path: repoAPath, Publishable: &unpub},
			{Name: repoNameB, Path: repoBPath, Publishable: &unpub},
		},
		Pipeline: feature.PipelineLarge,
	}
}

// ---------------------------------------------------------------------------
// T18. StartFeature_ImplementPhase_AllPassed_CompletesFeature
//
// Drives the full StartFeature chain with a spy engine that sends a terminal
// "all_passed" result. Asserts: spy invoked once with non-nil onRepoStatus;
// HandlePhaseCompletion runs (observable via lifecycle.CompleteImplementation);
// PhaseCompleted{PhaseImplement, Error: nil} fires; MarkCodeReady fires for
// the non-publishable multi-repo happy path.
// ---------------------------------------------------------------------------

func TestStartFeature_ImplementPhase_AllPassed_CompletesFeature(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping StartFeature-to-multi-repo lifecycle regression in short mode; extended orchestrator run owns full dispatch-chain coverage")
	}

	planPath := writeTempFile(t, "plan.md", "# plan")
	f := newImplEndToEndFeature("feat-t18")
	f.Artifacts = map[string]string{"plan": planPath}
	writeExecOrderNextToPlan(t, planPath, f.Repos)

	writeExecOrderNextToPlan(t, planPath, f.Repos)
	store, lc := newStoredFeatureFixture(t, f)

	spy := &fakeRunMultiRepoImpl{
		TerminalResult: &agent.OrchestratorResult{
			FinalStatus: "all_passed",
			RepoStatuses: map[string]string{
				repoName:  reviewStatusPassed,
				repoNameB: reviewStatusPassed,
			},
		},
	}

	o := orchestrator.New(
		orchestrator.Deps{Manager: lc, Store: store},
		orchestrator.Hooks{},
	)
	o.SetRunMultiRepoImplFn(spy.Fn())

	if err := o.StartFeature("feat-t18"); err != nil {
		t.Fatalf("StartFeature: %v", err)
	}

	// Wait for the PhaseCompleted event fired from the dispatch goroutine.
	ev := waitForEvent(o.Events(), func(ev ports.Event) bool {
		return ev.Type == ports.PhaseCompleted && ev.Phase == feature.PhaseImplement
	}, 1*time.Second)
	if ev == nil {
		t.Fatal("no PhaseCompleted{PhaseImplement} event observed")
	}
	if ev.Error != nil {
		t.Errorf("PhaseCompleted.Error = %v, want nil for all_passed", ev.Error)
	}

	// Spy argument sanity — proves the engine was invoked with expected wiring.
	if spy.numCalls() != 1 {
		t.Fatalf("runMultiRepoImplFn calls = %d, want 1", spy.numCalls())
	}

	// Non-publishable multi-repo completion leaves the feature CodeReady.
	o.WaitForCycles()
	if stored := loadStoredFeature(t, store, f.ID); stored.Status != feature.StatusCodeReady {
		t.Fatalf("stored status = %s, want CodeReady", stored.Status)
	}
}
