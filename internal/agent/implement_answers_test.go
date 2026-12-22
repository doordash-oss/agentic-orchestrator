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

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
	"github.com/doordash-oss/agentic-orchestrator/internal/session"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
)

func writeAnswers(t *testing.T, dir string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, qaAnswersFile)
	if err := os.WriteFile(path, []byte("# qa\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func readAnswers(t *testing.T, dir string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, qaAnswersFile))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestImplementAnswersStayOutOfReviewerInputs(t *testing.T) {
	t.Parallel()
	runDir := t.TempDir()
	implement := []string{
		writeAnswers(t, filepath.Join(runDir, "implement", "iteration-01")),
		writeAnswers(t, filepath.Join(runDir, "phase-01", "implement", "iteration-02")),
	}
	planning := []string{
		writeAnswers(t, filepath.Join(runDir, "design")),
		writeAnswers(t, filepath.Join(runDir, "phase-01", "plan")),
	}
	if got := implementAnswerPaths(runDir); !slices.Equal(got, implement) {
		t.Errorf("implementAnswerPaths() = %v, want %v", got, implement)
	}
	if got := userAnswerPaths(runDir); !slices.Equal(got, planning) {
		t.Errorf("userAnswerPaths() = %v, want %v", got, planning)
	}
}

func TestOrdinaryAnswersLeaveOutReviewDecisions(t *testing.T) {
	t.Parallel()
	const handoff = "Phase 1 review needs your decision.\n\nHow should Phase 1 review proceed?"
	own := ports.QAPair{Question: "No browser here. How should I proceed?", Answer: "Skip the screenshots"}
	dispute := ports.QAPair{Question: "Dispute: keep the fixed delay?", Answer: "Accept as is"}
	qa := []ports.QAPair{
		own,
		dispute,
		{Question: handoff, Answer: "Stop"},
		{Question: "Which color?", Answer: "Blue", AutoPicked: true, Confidence: 0.9},
		{Question: "Which font?"},
	}
	gate := &phaseReviewGate{pending: &reviewHandoffPromptInput{Question: handoff}}
	if got := gate.ordinaryAnswers(qa); !slices.Equal(got, []ports.QAPair{own}) {
		t.Errorf("ordinaryAnswers() = %+v, want only the ordinary answer", got)
	}
	// Without a gate no decisions file exists, so disputes are kept here.
	var none *phaseReviewGate
	if got := none.ordinaryAnswers(qa[:2]); !slices.Equal(got, []ports.QAPair{own, dispute}) {
		t.Errorf("ordinaryAnswers() without a gate = %+v, want both", got)
	}
}

func TestImplementLoopKeepsAnswersAcrossCrashResume(t *testing.T) {
	featureID := "answers-crash-resume"
	artifactDir, stateDir, workDir, observeDir := crashResumeTestDirs(t, featureID)
	cfg := newCrashResumeLoopConfig(t, artifactDir, stateDir, workDir, observeDir, featureID)
	cfg.RunDir = filepath.Join(stateDir, "runs", "run-001")
	earlier := writeAnswers(t, filepath.Join(cfg.RunDir, "phase-01", "implement", "iteration-01"))
	var prompt string
	cfg.BuildSession = func(opts BuildSessionOpts) ([]string, []string, *session.SessionOpts, error) {
		if prompt == "" {
			prompt = opts.Prompt
		}
		return []string{"mock-agent"}, nil, &session.SessionOpts{}, nil
	}
	iterDir := filepath.Join(artifactDir, "iteration-01")
	starts := 0
	cfg.SessionStartFunc = func(string, string, feature.Phase, []string, string, []string, ...*session.SessionOpts) (ports.SessionHandle, error) {
		starts++
		if starts == 1 {
			dead := &crashResumeTestSession{utilityTestSession: newUtilityTestSession(), providerSessionID: "native-123"}
			dead.QALogVal = []ports.QAPair{{Question: "Which phone?", Answer: "iPhone"}, {Question: "Which color?", Answer: "Blue", AutoPicked: true}}
			dead.StatusChVal <- agentStatusFailed
			return dead, nil
		}
		testutil.WriteImplementHandoffFiles(t, artifactDir, iterDir)
		resumed := newUtilityTestSession()
		resumed.QALogVal = []ports.QAPair{{Question: "Which screen?", Answer: "Home"}}
		resumed.setRootIntent(validSuccessCompletionIntent())
		resumed.CostVal = &llm.ResultMessage{Subtype: testResultSuccessValue, StopReason: "end_turn"}
		resumed.StatusChVal <- agentStatusSuccess
		return resumed, nil
	}
	if _, err := runImplementationLoop(cfg, nil); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(prompt, "**User's earlier answers**:\n- "+earlier) {
		t.Errorf("prompt does not list %s:\n%s", earlier, prompt)
	}
	got := readAnswers(t, iterDir)
	if !strings.Contains(got, "iPhone") || !strings.Contains(got, "Home") || strings.Contains(got, "Blue") {
		t.Errorf("answers = %s, want both sessions' own answers and no auto-picked one", got)
	}
}

func TestImplementLoopKeepsAnswersOfInterruptedSessions(t *testing.T) {
	featureID := "answers-interrupt"
	artifactDir, stateDir, workDir, observeDir := crashResumeTestDirs(t, featureID)
	cfg := newCrashResumeLoopConfig(t, artifactDir, stateDir, workDir, observeDir, featureID)
	store := feature.NewStore(filepath.Join(t.TempDir(), "features"))
	f := seedInterruptFeature(t, store, featureID)
	f.Repos = cfg.Feature.Repos
	cfg.Feature = f
	cfg.FeatureStore = store
	cfg.BuildSession = func(BuildSessionOpts) ([]string, []string, *session.SessionOpts, error) {
		return []string{"mock-agent"}, nil, &session.SessionOpts{}, nil
	}
	// The same iteration runs again after each stop.
	for _, answer := range []string{"iPhone", "Home", "Home"} {
		setFeatureStatus(t, store, featureID, feature.StatusImplementing)
		cfg.SessionStartFunc = func(string, string, feature.Phase, []string, string, []string, ...*session.SessionOpts) (ports.SessionHandle, error) {
			sess := newUtilityTestSession()
			sess.QALogVal = []ports.QAPair{{Question: "Which one?", Answer: answer}}
			setFeatureStatus(t, store, featureID, feature.StatusInterrupted)
			sess.StatusChVal <- agentStatusFailed
			return sess, nil
		}
		if result, err := runImplementationLoop(cfg, nil); err != nil || result.FinalStatus != "interrupted" {
			t.Fatalf("runImplementationLoop() = %+v, %v; want interrupted", result, err)
		}
	}
	got := readAnswers(t, filepath.Join(artifactDir, "iteration-01"))
	if strings.Count(got, "iPhone") != 1 || strings.Count(got, "Home") != 1 {
		t.Errorf("answers after three stops = %s, want each once", got)
	}
}
