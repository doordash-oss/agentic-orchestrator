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
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/config"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/orchestrator"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
	"github.com/doordash-oss/agentic-orchestrator/internal/workadmission"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil/mocks"
)

const (
	lookNeededQuestions    = "# Research Questions\n\n1. Which screen?\n\n# Pick a look\n\n**Needed:** yes\n"
	lookNotNeededQuestions = "# Research Questions\n\n1. Which screen?\n\n# Pick a look\n\n**Needed:** no\n"
	lookFeatureID          = "feat-look"
)

type lookFixture struct {
	o       *orchestrator.Orchestrator
	store   *feature.Store
	cpr     *capturingPhaseRunner
	runDir  string
	reviews []feature.Phase
}

// newLookFixture stores a feature that is about to start Design, with
// Inquire and Research done.
func newLookFixture(t *testing.T, questions string, change func(*feature.Feature)) *lookFixture {
	t.Helper()
	cpr := newCapturingPhaseRunner(t)
	f := &feature.Feature{
		ID:           lookFeatureID,
		Status:       feature.StatusDesignReady,
		CurrentPhase: feature.PhaseDesign,
		Pipeline:     feature.PipelineLarge,
		Checkpoints:  feature.DefaultCheckpointsForProfile(feature.PipelineLarge),
		ActiveRun:    1,
		RunCount:     1,
	}
	if change != nil {
		change(f)
	}
	store, lc := newStoredFeatureFixture(t, f)
	fx := &lookFixture{store: store, cpr: cpr, runDir: store.RunDir(f.ID, 1)}
	artifacts := map[string]string{}
	for phase, body := range map[string]string{"inquire": questions, "research": "# Research\n"} {
		path := filepath.Join(fx.runDir, phase, phase+".md")
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		artifacts[phase] = path
	}
	if err := store.Modify(f.ID, func(ff *feature.Feature) error {
		ff.Artifacts = artifacts
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	cpr.pr.FeatureStore = store
	cpr.pr.StateDir = store.BaseDir
	fx.o = orchestrator.New(orchestrator.Deps{
		Manager:     lc,
		Store:       store,
		Sessions:    cpr.sm,
		PhaseRunner: cpr.pr,
		CmdRunner:   cpr.cmd,
	}, orchestrator.Hooks{OnReviewRequired: func(_ string, phase feature.Phase) {
		fx.reviews = append(fx.reviews, phase)
	}})
	t.Cleanup(fx.o.WaitForCycles)
	return fx
}

func (fx *lookFixture) load(t *testing.T) *feature.Feature {
	t.Helper()
	return loadStoredFeature(t, fx.store, lookFeatureID)
}

func (fx *lookFixture) sessions(phase feature.Phase) int {
	return len(fx.cpr.startSessionsByPhase(phase))
}

func (fx *lookFixture) finishRound(t *testing.T, round int) {
	t.Helper()
	testutil.WriteLookRound(t, agent.LookRoundDir(fx.runDir, round))
	if err := fx.o.HandlePhaseCompletion(lookFeatureID, orchestrator.PhaseCompletionInput{Phase: feature.PhaseLook, Success: true}); err != nil {
		t.Fatal(err)
	}
}

func (fx *lookFixture) start(t *testing.T) {
	t.Helper()
	if err := fx.o.StartFeature(lookFeatureID); err != nil {
		t.Fatal(err)
	}
}

func TestStartDesignWithLookState(t *testing.T) {
	look := func(state feature.LookStep, round int) func(*feature.Feature) {
		return func(f *feature.Feature) {
			f.Look = &feature.LookState{State: state, Round: round, Notes: "warmer"}
			f.Status = feature.StatusInterrupted
		}
	}
	for _, tt := range []struct {
		name       string
		questions  string
		change     func(*feature.Feature)
		wantLook   *feature.LookState
		wantStatus feature.Status
		wantPhase  feature.Phase // the session that starts
		wantNone   bool
	}{
		{name: "needed", questions: lookNeededQuestions,
			wantLook: &feature.LookState{State: feature.LookMaking, Round: 1}, wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseLook},
		{name: "not needed", questions: lookNotNeededQuestions, wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseDesign},
		{name: "old questions without the section", questions: "# Research Questions\n\n1. Which screen?\n", wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseDesign},
		{name: "checkpoint off", questions: lookNeededQuestions, change: func(f *feature.Feature) { f.Checkpoints.PickLook = false },
			wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseDesign},
		{name: "making resumes the same round", questions: lookNeededQuestions, change: look(feature.LookMaking, 2),
			wantLook: &feature.LookState{State: feature.LookMaking, Round: 2, Notes: "warmer"}, wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseLook},
		{name: "making with the checkpoint turned off", questions: lookNeededQuestions,
			change:     func(f *feature.Feature) { look(feature.LookMaking, 1)(f); f.Checkpoints.PickLook = false },
			wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseDesign},
		{name: "ready reopens the gate", questions: lookNeededQuestions, change: look(feature.LookReady, 1),
			wantLook: &feature.LookState{State: feature.LookReady, Round: 1, Notes: "warmer"}, wantStatus: feature.StatusLookNeedsReview, wantNone: true},
		{name: "picked goes to design", questions: lookNeededQuestions, change: look(feature.LookPicked, 1),
			wantLook: &feature.LookState{State: feature.LookPicked, Round: 1, Notes: "warmer"}, wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseDesign},
		{name: "skipped goes to design", questions: lookNeededQuestions, change: look(feature.LookSkipped, 1),
			wantLook: &feature.LookState{State: feature.LookSkipped, Round: 1, Notes: "warmer"}, wantStatus: feature.StatusDesigning, wantPhase: feature.PhaseDesign},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fx := newLookFixture(t, tt.questions, tt.change)
			fx.start(t)
			f := fx.load(t)
			if f.Status != tt.wantStatus || f.CurrentPhase != feature.PhaseDesign {
				t.Errorf("status = %s in %s, want %s in Design", f.Status, f.CurrentPhase, tt.wantStatus)
			}
			if (f.Look == nil) != (tt.wantLook == nil) || f.Look != nil && *f.Look != *tt.wantLook {
				t.Errorf("look = %+v, want %+v", f.Look, tt.wantLook)
			}
			want := map[feature.Phase]int{tt.wantPhase: 1}
			if tt.wantNone {
				want = nil
			}
			for _, phase := range []feature.Phase{feature.PhaseLook, feature.PhaseDesign} {
				if got := fx.sessions(phase); got != want[phase] {
					t.Errorf("%s sessions = %d, want %d", phase, got, want[phase])
				}
			}
			if tt.wantNone && (len(fx.reviews) != 1 || fx.reviews[0] != feature.PhaseLook) {
				t.Errorf("review hooks = %v, want one for the look", fx.reviews)
			}
		})
	}
}

func TestLookCompletionOpensGate(t *testing.T) {
	fx := newLookFixture(t, lookNeededQuestions, nil)
	fx.start(t)
	fx.finishRound(t, 1)
	f := fx.load(t)
	if !f.WaitingForLook(1) || len(fx.reviews) != 1 || fx.reviews[0] != feature.PhaseLook {
		t.Fatalf("after round 1: %s %+v, reviews %v", f.Status, f.Look, fx.reviews)
	}
	var completed, required bool
	for _, ev := range drainEvents(fx.o) {
		completed = completed || ev.Type == ports.PhaseCompleted && ev.Phase == feature.PhaseLook && ev.Error == nil
		required = required || ev.Type == ports.ReviewRequired && ev.Phase == feature.PhaseLook
	}
	if !completed || !required {
		t.Fatalf("events: look completed %v, review required %v; want both", completed, required)
	}
}

// Answers given to a mockup session reach the next round and Design, so the
// user isn't asked twice.
func TestLookAnswersReachLaterSessions(t *testing.T) {
	fx := newLookFixture(t, lookNeededQuestions, nil)
	fx.start(t)
	testutil.WriteLookRound(t, agent.LookRoundDir(fx.runDir, 1))
	fx.cpr.sm.GetSessionFn = func(id string) ports.SessionView {
		if id != "look-1" {
			return nil
		}
		view := mocks.NewMockSessionView(id, lookFeatureID)
		view.QALogVal = []ports.QAPair{{Question: "Which phone?", Answer: "iPhone"}}
		return view
	}
	if err := fx.o.HandlePhaseCompletion(lookFeatureID, orchestrator.PhaseCompletionInput{
		Phase: feature.PhaseLook, Success: true, SessionID: "look-1",
	}); err != nil {
		t.Fatal(err)
	}
	answers := filepath.Join(agent.LookRoundDir(fx.runDir, 1), "qa-answers.md")
	if _, err := os.Stat(answers); err != nil {
		t.Fatal(err)
	}

	decide := func(d orchestrator.LookDecision, next feature.Phase) {
		t.Helper()
		before := len(fx.cpr.capturedByPhase(next))
		if err := fx.o.DecideLook(lookFeatureID, d); err != nil {
			t.Fatal(err)
		}
		calls := fx.cpr.capturedByPhase(next)
		if len(calls) != before+1 {
			t.Fatalf("%s sessions = %d, want %d", next, len(calls), before+1)
		}
		if prompt := calls[before].Prompt; !strings.Contains(prompt, answers) {
			t.Errorf("%s prompt does not list %s:\n%s", next, answers, prompt)
		}
	}
	decide(orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionAnotherRound}, feature.PhaseLook)
	fx.finishRound(t, 2)
	decide(orchestrator.LookDecision{Round: 2, Decision: orchestrator.LookDecisionSkip}, feature.PhaseDesign)
}

func TestLookFailureAndRetryRepeatTheRound(t *testing.T) {
	fx := newLookFixture(t, lookNeededQuestions, nil)
	fx.start(t)
	// The session claims success without writing the round.
	if err := fx.o.HandlePhaseCompletion(lookFeatureID, orchestrator.PhaseCompletionInput{Phase: feature.PhaseLook, Success: true}); err != nil {
		t.Fatal(err)
	}
	f := fx.load(t)
	if f.Status != feature.StatusFailed || f.Look.State != feature.LookMaking || len(fx.reviews) != 0 {
		t.Fatalf("incomplete round = %s %+v, reviews %v; want failed", f.Status, f.Look, fx.reviews)
	}
	if err := fx.o.RetryFeature(lookFeatureID); err != nil {
		t.Fatal(err)
	}
	f = fx.load(t)
	if f.Status != feature.StatusDesigning || f.Look.Round != 1 || f.Look.State != feature.LookMaking {
		t.Fatalf("retried = %s %+v, want round 1 being made", f.Status, f.Look)
	}
	if fx.sessions(feature.PhaseLook) != 2 || fx.sessions(feature.PhaseDesign) != 0 {
		t.Fatalf("sessions: look %d, design %d; want 2 and 0", fx.sessions(feature.PhaseLook), fx.sessions(feature.PhaseDesign))
	}

	if err := fx.o.HandlePhaseCompletion(lookFeatureID, orchestrator.PhaseCompletionInput{Phase: feature.PhaseLook, ErrorDetail: "browser crashed"}); err != nil {
		t.Fatal(err)
	}
	if f = fx.load(t); f.Status != feature.StatusFailed || f.Run().Failure == nil || !strings.Contains(f.Run().Failure.Diagnostics, "browser crashed") {
		t.Fatalf("failed session = %s %+v", f.Status, f.Run().Failure)
	}
}

func TestInterruptedLookResumes(t *testing.T) {
	fx := newLookFixture(t, lookNeededQuestions, nil)
	fx.start(t)
	if err := fx.o.InterruptFeature(lookFeatureID); err != nil {
		t.Fatal(err)
	}
	// A completion that arrives after the stop changes nothing.
	fx.finishRound(t, 1)
	if f := fx.load(t); f.Status != feature.StatusInterrupted || f.Look.State != feature.LookMaking {
		t.Fatalf("late completion = %s %+v, want interrupted while making", f.Status, f.Look)
	}
	fx.start(t)
	fx.finishRound(t, 1)
	if f := fx.load(t); !f.WaitingForLook(1) || fx.sessions(feature.PhaseLook) != 2 {
		t.Fatalf("resumed = %s %+v after %d look sessions", f.Status, f.Look, fx.sessions(feature.PhaseLook))
	}
}

// restarted returns an orchestrator on the same state, as after a server
// restart.
func (fx *lookFixture) restarted(t *testing.T, recovery ports.RecoveryOperator) *orchestrator.Orchestrator {
	t.Helper()
	o := orchestrator.New(orchestrator.Deps{
		Manager:     feature.NewManager(fx.store, config.NewDefault()),
		Store:       fx.store,
		Sessions:    fx.cpr.sm,
		PhaseRunner: fx.cpr.pr,
		CmdRunner:   fx.cpr.cmd,
		Recovery:    recovery,
	}, orchestrator.Hooks{})
	t.Cleanup(o.WaitForCycles)
	return o
}

func TestLookSurvivesServerRestart(t *testing.T) {
	t.Run("orphaned session", func(t *testing.T) {
		fx := newLookFixture(t, lookNeededQuestions, nil)
		fx.start(t)
		items := []ports.RecoveryItem{{Feature: fx.load(t)}}
		o := fx.restarted(t, &fakeRecoveryOp{Items: items})
		if err := o.ExecuteRecovery(t.Context(), items, map[string]ports.RecoveryAction{
			ports.RecoveryActionKey(lookFeatureID, ""): ports.RecoveryResume,
		}); err != nil {
			t.Fatal(err)
		}
		if f := fx.load(t); f.Status != feature.StatusDesigning || *f.Look != (feature.LookState{State: feature.LookMaking, Round: 1}) {
			t.Fatalf("recovered = %s %+v", f.Status, f.Look)
		}
		if fx.sessions(feature.PhaseLook) != 2 || fx.sessions(feature.PhaseDesign) != 0 {
			t.Fatalf("sessions: look %d, design %d", fx.sessions(feature.PhaseLook), fx.sessions(feature.PhaseDesign))
		}
	})
	t.Run("at the gate", func(t *testing.T) {
		fx := newLookFixture(t, lookNeededQuestions, nil)
		fx.start(t)
		fx.finishRound(t, 1)
		o := fx.restarted(t, nil)
		if err := o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionPick, Option: "C"}); err != nil {
			t.Fatal(err)
		}
		if f := fx.load(t); f.Look.Option != "C" || fx.sessions(feature.PhaseDesign) != 1 {
			t.Fatalf("picked = %+v, design sessions %d", f.Look, fx.sessions(feature.PhaseDesign))
		}
	})
}

func TestLookAutoResumesAfterUsageLimit(t *testing.T) {
	fx := newLookFixture(t, lookNeededQuestions, nil)
	now := autoResumeNow(t)
	fx.o.SetNowFn(func() time.Time { return now })
	t.Cleanup(func() { _ = fx.o.Shutdown() })
	fx.start(t)
	if err := fx.o.HandlePhaseCompletion(lookFeatureID, orchestrator.PhaseCompletionInput{Phase: feature.PhaseLook, ErrorDetail: claudeLimitError}); err != nil {
		t.Fatal(err)
	}
	pending := fx.load(t).PendingAutoResume()
	if pending == nil {
		t.Fatal("no auto-resume was scheduled")
	}
	fx.o.FireAutoResume(lookFeatureID, pending.ResumeAt)
	if f := fx.load(t); f.Status != feature.StatusDesigning || f.Look.State != feature.LookMaking || fx.sessions(feature.PhaseLook) != 2 {
		t.Fatalf("auto-resumed = %s %+v after %d look sessions", f.Status, f.Look, fx.sessions(feature.PhaseLook))
	}
}

func TestDecideLook(t *testing.T) {
	atGate := func(t *testing.T) *lookFixture {
		fx := newLookFixture(t, lookNeededQuestions, nil)
		fx.start(t)
		fx.finishRound(t, 1)
		return fx
	}

	t.Run("pick", func(t *testing.T) {
		fx := atGate(t)
		if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionPick, Option: "B", Notes: "Bigger clock."}); err != nil {
			t.Fatal(err)
		}
		f := fx.load(t)
		if f.Status != feature.StatusDesigning || *f.Look != (feature.LookState{State: feature.LookPicked, Round: 1, Option: "B", Notes: "Bigger clock."}) {
			t.Fatalf("picked = %s %+v", f.Status, f.Look)
		}
		path := filepath.Join(fx.runDir, filepath.Join("look", "approved", "look.md"))
		if f.Artifacts[feature.LookArtifactKey] != path {
			t.Fatalf("artifact = %q, want %q", f.Artifacts[feature.LookArtifactKey], path)
		}
		if doc, err := os.ReadFile(path); err != nil || !strings.Contains(string(doc), "option B of round 1") {
			t.Fatalf("look.md = %q, %v", doc, err)
		}
		if fx.sessions(feature.PhaseDesign) != 1 {
			t.Fatalf("design sessions = %d, want 1", fx.sessions(feature.PhaseDesign))
		}
	})

	t.Run("another round", func(t *testing.T) {
		fx := atGate(t)
		leftover := filepath.Join(agent.LookRoundDir(fx.runDir, 2), "old.txt")
		if err := os.MkdirAll(filepath.Dir(leftover), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(leftover, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionAnotherRound, Notes: "warmer"}); err != nil {
			t.Fatal(err)
		}
		f := fx.load(t)
		if f.Status != feature.StatusDesigning || *f.Look != (feature.LookState{State: feature.LookMaking, Round: 2, Notes: "warmer"}) {
			t.Fatalf("another round = %s %+v", f.Status, f.Look)
		}
		if fx.sessions(feature.PhaseLook) != 2 || fx.sessions(feature.PhaseDesign) != 0 {
			t.Fatalf("sessions: look %d, design %d", fx.sessions(feature.PhaseLook), fx.sessions(feature.PhaseDesign))
		}
		if _, err := os.Stat(leftover); !os.IsNotExist(err) {
			t.Fatalf("leftover of an earlier round 2 remains: %v", err)
		}
		fx.finishRound(t, 2)
		if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionPick, Option: "A"}); !errors.Is(err, feature.ErrLookNotWaiting) {
			t.Fatalf("stale round error = %v, want ErrLookNotWaiting", err)
		}
		if !fx.load(t).WaitingForLook(2) {
			t.Fatal("a stale decision closed the gate")
		}
	})

	t.Run("skip", func(t *testing.T) {
		fx := atGate(t)
		if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionSkip}); err != nil {
			t.Fatal(err)
		}
		f := fx.load(t)
		if f.Status != feature.StatusDesigning || f.Look.State != feature.LookSkipped || f.Artifacts[feature.LookArtifactKey] != "" || fx.sessions(feature.PhaseDesign) != 1 {
			t.Fatalf("skipped = %s %+v %v, design sessions %d", f.Status, f.Look, f.Artifacts, fx.sessions(feature.PhaseDesign))
		}
	})

	t.Run("double submit", func(t *testing.T) {
		fx := atGate(t)
		errs := make([]error, 2)
		var wg sync.WaitGroup
		for i := range errs {
			wg.Go(func() {
				errs[i] = fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionPick, Option: "A"})
			})
		}
		wg.Wait()
		if (errs[0] == nil) == (errs[1] == nil) || !errors.Is(errors.Join(errs...), feature.ErrLookNotWaiting) {
			t.Fatalf("errors = %v, want one success and one ErrLookNotWaiting", errs)
		}
		if fx.sessions(feature.PhaseDesign) != 1 {
			t.Fatalf("design sessions = %d, want 1", fx.sessions(feature.PhaseDesign))
		}
	})

	t.Run("closed for an update", func(t *testing.T) {
		fx := newLookFixture(t, lookNeededQuestions, nil)
		boundary := workadmission.New(workadmission.Options{})
		fx.o.SetAdmissionBoundary(boundary)
		fx.start(t)
		fx.finishRound(t, 1)
		if !boundary.CloseIfQuiesced() {
			t.Fatal("a feature waiting for a pick still holds work")
		}
		if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionPick, Option: "A"}); err == nil {
			t.Fatal("DecideLook succeeded while admission is closed")
		}
		if f := fx.load(t); !f.WaitingForLook(1) || fx.sessions(feature.PhaseDesign) != 0 {
			t.Fatalf("refused decision = %s %+v, want the gate still open", f.Status, f.Look)
		}
	})

	t.Run("failed start is recorded and can be retried", func(t *testing.T) {
		fx := atGate(t)
		start := fx.cpr.sm.StartSessionFn
		fx.cpr.sm.StartSessionFn = func(string, string, feature.Phase, []string, string, []string, ...*ports.SessionOpts) (ports.SessionHandle, error) {
			return nil, errors.New("no provider")
		}
		if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionPick, Option: "A"}); err == nil {
			t.Fatal("DecideLook succeeded without a session")
		}
		if f := fx.load(t); f.Status != feature.StatusFailed || f.Look.State != feature.LookPicked {
			t.Fatalf("failed start = %s %+v, want failed with the pick kept", f.Status, f.Look)
		}
		fx.cpr.sm.StartSessionFn = start
		if err := fx.o.RetryFeature(lookFeatureID); err != nil {
			t.Fatal(err)
		}
		if f := fx.load(t); f.Status != feature.StatusDesigning || f.Look.State != feature.LookPicked {
			t.Fatalf("retried = %s %+v", f.Status, f.Look)
		}
	})
}

func TestTurningTheGateOffKeepsARunningRound(t *testing.T) {
	fx := newLookFixture(t, lookNeededQuestions, nil)
	fx.start(t)
	if err := fx.store.Modify(lookFeatureID, func(f *feature.Feature) error {
		f.Checkpoints.PickLook = false
		f.Status = feature.StatusInterrupted
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	fx.cpr.sm.FeatureSessionsFn = func(string) []ports.SessionView {
		view := mocks.NewMockSessionView("look-1", lookFeatureID)
		view.PhaseVal = feature.PhaseLook
		view.IsActiveVal = true
		return []ports.SessionView{view}
	}
	fx.start(t)
	if f := fx.load(t); f.Look == nil || f.Look.State != feature.LookMaking || f.Look.Round != 1 {
		t.Errorf("look = %+v, want round 1 still being made", f.Look)
	}
	if look, design := fx.sessions(feature.PhaseLook), fx.sessions(feature.PhaseDesign); look != 1 || design != 0 {
		t.Errorf("sessions: look %d, design %d; want the running look only", look, design)
	}
}

func TestPhaseStartedNamesTheLook(t *testing.T) {
	fx := newLookFixture(t, lookNeededQuestions, nil)
	started := func(typ ports.EventType) []feature.Phase {
		var phases []feature.Phase
		for _, ev := range drainEvents(fx.o) {
			if ev.Type == typ {
				phases = append(phases, ev.Phase)
			}
		}
		return phases
	}
	fx.start(t)
	if got := started(ports.PhaseStarted); !slices.Equal(got, []feature.Phase{feature.PhaseLook}) {
		t.Errorf("started = %v, want Look", got)
	}
	fx.finishRound(t, 1)
	if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 1, Decision: orchestrator.LookDecisionAnotherRound}); err != nil {
		t.Fatal(err)
	}
	if got := started(ports.FeatureAdvanced); !slices.Equal(got, []feature.Phase{feature.PhaseLook}) {
		t.Errorf("advanced to %v after another round, want Look", got)
	}
	fx.finishRound(t, 2)
	if err := fx.o.DecideLook(lookFeatureID, orchestrator.LookDecision{Round: 2, Decision: orchestrator.LookDecisionSkip}); err != nil {
		t.Fatal(err)
	}
	if got := started(ports.PhaseStarted); !slices.Equal(got, []feature.Phase{feature.PhaseDesign}) {
		t.Errorf("started after a skip = %v, want Design", got)
	}
}
