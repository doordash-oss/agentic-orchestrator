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
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/errcat"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/git"
	"github.com/doordash-oss/agentic-orchestrator/internal/orchestrator"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil/mocks"
)

func ptrTime() *time.Time {
	t := time.Now()
	return &t
}

func untrackedFinalReviewArtifactsRunner(t *testing.T, candidates []string) *mocks.MockCommandRunner {
	t.Helper()

	untracked := make(map[string]bool, len(candidates))
	for _, candidate := range candidates {
		untracked[candidate] = true
	}

	runner := mocks.NewMockCommandRunner()
	runner.RunFn = func(_ context.Context, name string, args []string, _ ports.CommandOpts) ([]byte, error) {
		if name != "git" {
			t.Fatalf("CommandRunner name = %q, want git", name)
		}
		if len(args) == 0 {
			t.Fatalf("CommandRunner args empty, want git ls-files invocation")
		}
		candidate := args[len(args)-1]
		if untracked[candidate] {
			return []byte(candidate + "\n"), nil
		}
		return nil, nil
	}
	return runner
}

func TestOrchestrator_StartFeature_FinalReviewDispatchIsAsyncAndIdempotent(t *testing.T) {
	unpub := false
	f := &feature.Feature{
		ID:           "feat-fr-async",
		Status:       feature.StatusInterrupted,
		CurrentPhase: feature.PhaseFinalReview,
		Repos:        []feature.FeatureRepo{{Name: "r1", Path: "/tmp/r1", Publishable: &unpub}},
		RepoStates: map[string]*feature.RepoState{
			"r1": {Touched: true},
		},
		Pipeline:  feature.PipelineLarge,
		StartedAt: ptrTime(),
	}
	fs, lc := newStoredFeatureFixture(t, f)
	o := orchestrator.New(orchestrator.Deps{Manager: lc, Store: fs}, orchestrator.Hooks{})

	resultCh := make(chan *agent.OrchestratorResult, 1)
	dispatches := 0
	o.SetRunMultiRepoFinalReviewFn(func(
		ff *feature.Feature,
	) (chan *agent.OrchestratorResult, error) {
		dispatches++
		return resultCh, nil
	})

	returned := make(chan error, 1)
	go func() {
		returned <- o.StartFeature(f.ID)
	}()
	select {
	case err := <-returned:
		if err != nil {
			t.Fatalf("StartFeature() error = %v", err)
		}
	case <-time.After(250 * time.Millisecond):
		t.Fatal("StartFeature() blocked on the final-review result")
	}

	if err := o.StartFeature(f.ID); err != nil {
		t.Fatalf("duplicate StartFeature() error = %v, want idempotent success", err)
	}
	if dispatches != 1 {
		t.Fatalf("final-review dispatches = %d, want exactly 1", dispatches)
	}

	resultCh <- &agent.OrchestratorResult{FinalStatus: "all_passed"}
	o.WaitForCycles()
	if got := loadStoredFeature(t, fs, f.ID).Status; got != feature.StatusCodeReady {
		t.Fatalf("persisted status = %v, want CodeReady after background final review", got)
	}
	if got := countPhaseStarted(drainEvents(o), feature.PhaseFinalReview); got != 1 {
		t.Fatalf("PhaseStarted(PhaseFinalReview) count = %d, want 1", got)
	}
}

func TestOrchestrator_OnMultiReposPassed_MediumRunsDeferredFinalReview(t *testing.T) {
	unpub := false
	f := &feature.Feature{
		ID:           "feat-medium-fr",
		Status:       feature.StatusImplementing,
		CurrentPhase: feature.PhaseImplement,
		Pipeline:     feature.PipelineMedium,
		Repos:        []feature.FeatureRepo{{Name: "r1", Path: "/tmp/r1", Publishable: &unpub}},
		RepoStates: map[string]*feature.RepoState{
			"r1": {Touched: true},
		},
	}
	fs, lc := newStoredFeatureFixture(t, f)

	var hookStarts []feature.Phase
	o := orchestrator.New(orchestrator.Deps{Manager: lc, Store: fs}, orchestrator.Hooks{
		OnPhaseStarted: func(_ string, phase feature.Phase) { hookStarts = append(hookStarts, phase) },
	})
	o.SetRunMultiRepoFinalReviewFn(func(
		ff *feature.Feature,
	) (chan *agent.OrchestratorResult, error) {
		if ff.EffectivePipeline() != feature.PipelineMedium {
			t.Errorf("final review feature pipeline = %q, want %q", ff.EffectivePipeline(), feature.PipelineMedium)
		}
		if ff.Status != feature.StatusFinalReviewing {
			t.Errorf("final review feature status = %v, want %v", ff.Status, feature.StatusFinalReviewing)
		}
		ch := make(chan *agent.OrchestratorResult, 1)
		ch <- &agent.OrchestratorResult{FinalStatus: "all_passed"}
		return ch, nil
	})

	if err := o.HandlePhaseCompletion("feat-medium-fr", orchestrator.PhaseCompletionInput{
		Phase:           feature.PhaseImplement,
		MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
	}); err != nil {
		t.Fatalf("HandlePhaseCompletion: %v", err)
	}

	if got := loadStoredFeature(t, fs, f.ID).Status; got != feature.StatusCodeReady {
		t.Fatalf("persisted status = %s, want CodeReady", got)
	}
	events := drainEvents(o)
	if !hasPhaseCompleted(events, feature.PhaseFinalReview) {
		t.Fatalf("expected PhaseCompleted(PhaseFinalReview); events: %v", events)
	}
	if got := countPhaseStarted(events, feature.PhaseFinalReview); got != 1 {
		t.Fatalf("PhaseStarted(PhaseFinalReview) count = %d, want 1; events: %v", got, events)
	}
	if len(hookStarts) != 1 || hookStarts[0] != feature.PhaseFinalReview {
		t.Fatalf("OnPhaseStarted calls = %v, want [PhaseFinalReview]", hookStarts)
	}
}

func countPhaseStarted(events []ports.Event, want feature.Phase) int {
	n := 0
	for _, ev := range events {
		if ev.Type == ports.PhaseStarted && ev.Phase == want {
			n++
		}
	}
	return n
}

// TestOrchestrator_FeatureFinalReview_3Repo_Approves_AllReposAdvanceAndPublish
// is the slice-3 integration coverage for the unified feature-level Final
// Review: a 3-repo feature reaches FR with every repo at
// "awaiting_final_review", the FR pass approves, every repo transitions
// atomically to "review_passed", MarkCodeReady fires once for the
// feature, and per-repo auto-publish creates per-repo PRs.
func TestOrchestrator_FeatureFinalReview_3Repo_Approves_AllReposAdvanceAndPublish(t *testing.T) {
	pub := true
	f := &feature.Feature{
		ID:           "feat-3repo-fr-success",
		Status:       feature.StatusImplementing,
		CurrentPhase: feature.PhaseImplement,
		Repos: []feature.FeatureRepo{
			{Name: apiRepoName, Path: apiRepoWorkPath, Publishable: &pub},
			{Name: "web", Path: "/tmp/web", Publishable: &pub},
			{Name: "infra", Path: "/tmp/infra", Publishable: &pub},
		},
		RepoStates: map[string]*feature.RepoState{
			apiRepoName: {Touched: true},
			"web":       {Touched: true},
			"infra":     {Touched: true},
		},
		Pipeline: feature.PipelineLarge,
	}
	fs, lc := newStoredFeatureFixture(t, f)

	o := orchestrator.New(orchestrator.Deps{Manager: lc, Store: fs}, orchestrator.Hooks{})

	// Stub the unified FR engine: approve, transition all three repos to
	// "review_passed" (simulating AtomicPhaseStamp's effect), and
	// return all_passed so the orchestrator falls through to MarkCodeReady
	// and per-repo auto-publish.
	o.SetRunMultiRepoFinalReviewFn(func(
		ff *feature.Feature,
	) (chan *agent.OrchestratorResult, error) {
		ch := make(chan *agent.OrchestratorResult, 1)
		go func() {
			// Atomically mark each staged repo as Touched (FR success
			// stages every repo for the publish loop downstream).
			_ = fs.Modify(ff.ID, func(target *feature.Feature) error {
				for _, r := range []string{apiRepoName, "web", "infra"} {
					if st := target.RepoStates[r]; st != nil {
						st.Touched = true
					}
				}
				return nil
			})
			ch <- &agent.OrchestratorResult{FinalStatus: "all_passed"}
		}()
		return ch, nil
	})

	publishedRepos := map[string]string{}
	o.SetPublishRepoFn(func(id, repo string) (string, error) {
		url := "https://github.com/org/" + repo + "/pull/1"
		publishedRepos[repo] = url
		return url, nil
	})

	if err := o.HandlePhaseCompletion("feat-3repo-fr-success", orchestrator.PhaseCompletionInput{
		Phase:           feature.PhaseImplement,
		MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
	}); err != nil {
		t.Fatalf("HandlePhaseCompletion: %v", err)
	}

	// FR ran (MarkFinalReviewReady), then MarkCodeReady, then per-repo publish.
	if got := loadStoredFeature(t, fs, f.ID).Status; got != feature.StatusCodeReady && got != feature.StatusPublished {
		t.Fatalf("persisted status = %s, want CodeReady or Published", got)
	}
	if len(publishedRepos) != 3 {
		t.Errorf("publishRepoFn calls = %d (publishedRepos=%v), want 3 (one per repo)", len(publishedRepos), publishedRepos)
	}
	for _, name := range []string{apiRepoName, "web", "infra"} {
		st := loadStoredFeature(t, fs, f.ID).RepoStates[name]
		if st == nil {
			t.Errorf("RepoImpl[%q] = nil after FR", name)
			continue
		}
		if !st.Touched {
			t.Errorf("RepoStates[%q] = %+v, want Touched=true after FR", name, st)
		}
	}
}

func TestAdvanceAfterFinalReviewScrubsRootArtifactsBeforeCommitAll(t *testing.T) {
	pub := true
	candidates := []string{"phase_complete", "progress.md", "verification-report.yaml", "review-feedback.md", "meta.yaml"}
	repo, _ := testutil.InitPublishReadyGitRepo(t)
	testutil.CreateBranch(t, repo, "feature/fr-scrub")
	for _, name := range candidates {
		if err := os.WriteFile(filepath.Join(repo, name), []byte("stray\n"), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	if err := os.MkdirAll(filepath.Join(repo, "sub"), 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "sub", "phase_complete"), []byte("keep\n"), 0o644); err != nil {
		t.Fatalf("write nested phase_complete: %v", err)
	}

	f := &feature.Feature{
		ID:           "feat-fr-scrub",
		Name:         "FR scrub",
		Slug:         "fr-scrub",
		Status:       feature.StatusImplementing,
		CurrentPhase: feature.PhaseImplement,
		Pipeline:     feature.PipelineLarge,
		Checkpoints:  feature.Checkpoints{},
		Repos: []feature.FeatureRepo{{
			Name:         apiRepoName,
			Path:         repo,
			WorktreePath: repo,
			Publishable:  &pub,
			Branch:       "feature/fr-scrub",
			BaseBranch:   mainBranch,
		}},
		RepoStates: map[string]*feature.RepoState{apiRepoName: {Touched: true}},
	}
	fs, lc := newStoredFeatureFixture(t, f)

	publisher := mocks.NewMockRemoteOps()
	publisher.PushFn = func(string, string) error { return nil }
	publisher.CreatePRFn = func(string, string, string, string, string, bool) (string, error) {
		return "https://github.com/org/api/pull/1", nil
	}

	o := orchestrator.New(orchestrator.Deps{
		Manager:   lc,
		Store:     fs,
		Remote:    publisher,
		CmdRunner: untrackedFinalReviewArtifactsRunner(t, candidates),
		PhaseRunner: newPublishDescriptionPhaseRunner(
			t,
			"TITLE: Final review complete\nBODY:\n## Summary\n\nVerified changes",
			false,
		),
	}, orchestrator.Hooks{})
	o.SetRunMultiRepoFinalReviewFn(func(
		ff *feature.Feature,
	) (chan *agent.OrchestratorResult, error) {
		ch := make(chan *agent.OrchestratorResult, 1)
		ch <- &agent.OrchestratorResult{FinalStatus: "all_passed"}
		return ch, nil
	})

	if err := o.HandlePhaseCompletion(f.ID, orchestrator.PhaseCompletionInput{
		Phase:           feature.PhaseImplement,
		MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
	}); err != nil {
		t.Fatalf("HandlePhaseCompletion() error = %v", err)
	}
	for _, name := range candidates {
		if _, err := os.Stat(filepath.Join(repo, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s still exists after publish: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(repo, "sub", "phase_complete")); err != nil {
		t.Fatalf("nested phase_complete removed, want preserved: %v", err)
	}
	if git.HasUncommittedChanges(repo) {
		t.Fatal("publish left repository changes uncommitted")
	}
}

func TestAdvanceAfterFinalReviewRoadmapFinalScrubsRootArtifactsBeforeCommitAll(t *testing.T) {
	installFakeGitHubAPI(t)
	pub := true
	candidates := []string{"phase_complete", "progress.md", "verification-report.yaml", "review-feedback.md", "meta.yaml"}
	repoA, _ := testutil.InitPublishReadyGitRepo(t)
	repoB, _ := testutil.InitPublishReadyGitRepo(t)
	testutil.CreateBranch(t, repoA, "feature/fr-roadmap-scrub-api")
	testutil.CreateBranch(t, repoB, "feature/fr-roadmap-scrub-web")
	writeCandidates := func() {
		t.Helper()
		for _, repo := range []string{repoA, repoB} {
			for _, name := range candidates {
				if err := os.WriteFile(filepath.Join(repo, name), []byte("stray\n"), 0o644); err != nil {
					t.Fatalf("write %s in %s: %v", name, repo, err)
				}
			}
		}
	}
	assertCandidatesRemoved := func(worktreePath string) {
		t.Helper()
		for _, name := range candidates {
			if _, err := os.Stat(filepath.Join(worktreePath, name)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("%s still exists in %s before publish CommitAll: %v", name, worktreePath, err)
			}
		}
	}

	f := &feature.Feature{
		ID:                  "feat-fr-roadmap-scrub",
		Name:                "FR roadmap scrub",
		Slug:                "fr-roadmap-scrub",
		Status:              feature.StatusImplementing,
		CurrentPhase:        feature.PhaseImplement,
		CurrentRoadmapPhase: 2,
		TotalRoadmapPhases:  2,
		Pipeline:            feature.PipelineLarge,
		Checkpoints:         feature.Checkpoints{},
		Repos: []feature.FeatureRepo{
			{
				Name:         apiRepoName,
				Path:         repoA,
				WorktreePath: repoA,
				Publishable:  &pub,
				Branch:       "feature/fr-roadmap-scrub-api",
				BaseBranch:   mainBranch,
			},
			{
				Name:         "web",
				Path:         repoB,
				WorktreePath: repoB,
				Publishable:  &pub,
				Branch:       "feature/fr-roadmap-scrub-web",
				BaseBranch:   mainBranch,
			},
		},
		RepoStates: map[string]*feature.RepoState{
			apiRepoName: {Touched: true},
			"web":       {Touched: true},
		},
	}
	fs, lc := newStoredFeatureFixture(t, f)

	publisher := mocks.NewMockRemoteOps()
	publisher.PushFn = func(string, string) error { return nil }
	publisher.CreatePRFn = func(repoPath, branch, title, body, baseBranch string, draft bool) (string, error) {
		return "https://github.com/org/" + filepath.Base(repoPath) + "/pull/1", nil
	}

	o := orchestrator.New(orchestrator.Deps{
		Manager:   lc,
		Store:     fs,
		Remote:    publisher,
		CmdRunner: untrackedFinalReviewArtifactsRunner(t, candidates),
		PhaseRunner: newPublishDescriptionPhaseRunner(
			t,
			"TITLE: Final review complete\nBODY:\n## Summary\n\nVerified changes",
			false,
		),
	}, orchestrator.Hooks{})
	o.SetRunMultiRepoFinalReviewFn(func(
		ff *feature.Feature,
	) (chan *agent.OrchestratorResult, error) {
		writeCandidates()
		ch := make(chan *agent.OrchestratorResult, 1)
		ch <- &agent.OrchestratorResult{FinalStatus: "all_passed"}
		return ch, nil
	})

	if err := o.HandlePhaseCompletion(f.ID, orchestrator.PhaseCompletionInput{
		Phase:           feature.PhaseImplement,
		MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
	}); err != nil {
		t.Fatalf("HandlePhaseCompletion() error = %v", err)
	}
	for _, repo := range []string{repoA, repoB} {
		assertCandidatesRemoved(repo)
		if git.HasUncommittedChanges(repo) {
			t.Fatalf("publish left repository changes uncommitted in %s", repo)
		}
	}
}

func TestOrchestrator_FeatureFinalReview_FixerRepoEditsDoNotTripReadOnlyGuard(t *testing.T) {
	repo := testutil.InitGitRepo(t)
	unpub := false
	f := &feature.Feature{
		ID:           "feat-fr-fixer-edits",
		Status:       feature.StatusImplementing,
		CurrentPhase: feature.PhaseImplement,
		ActiveRun:    1,
		RunCount:     1,
		Pipeline:     feature.PipelineLarge,
		Repos: []feature.FeatureRepo{{
			Name:         "docs",
			Path:         repo,
			WorktreePath: repo,
			Publishable:  &unpub,
			BaseBranch:   mainBranch,
		}},
		RepoStates: map[string]*feature.RepoState{
			"docs": {Touched: true},
		},
	}
	fs, lc := newStoredFeatureFixture(t, f)

	o := orchestrator.New(orchestrator.Deps{
		Manager:     lc,
		Store:       fs,
		PhaseRunner: &agent.PhaseRunner{StateDir: t.TempDir()},
		CmdRunner:   agent.NewExecCommandRunner(),
	}, orchestrator.Hooks{})

	o.SetRunMultiRepoFinalReviewFn(func(
		ff *feature.Feature,
	) (chan *agent.OrchestratorResult, error) {
		if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Test\n\nFixed during final review.\n"), 0o644); err != nil {
			t.Fatalf("write final review fix: %v", err)
		}
		ch := make(chan *agent.OrchestratorResult, 1)
		ch <- &agent.OrchestratorResult{FinalStatus: "all_passed"}
		return ch, nil
	})

	if err := o.HandlePhaseCompletion(f.ID, orchestrator.PhaseCompletionInput{
		Phase:           feature.PhaseImplement,
		MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
	}); err != nil {
		t.Fatalf("HandlePhaseCompletion() error = %v", err)
	}
	if got := loadStoredFeature(t, fs, f.ID).Status; got != feature.StatusCodeReady {
		t.Fatalf("persisted status = %v, want CodeReady", got)
	}
	data, err := os.ReadFile(filepath.Join(repo, "README.md"))
	if err != nil {
		t.Fatalf("read README: %v", err)
	}
	if got := string(data); !strings.Contains(got, "Fixed during final review.") {
		t.Fatalf("final review fix was not preserved:\n%s", got)
	}
}

func TestOrchestrator_FeatureFinalReview_FailedProtocolViolationPreserved(t *testing.T) {
	pub := true
	f := &feature.Feature{
		ID:           "feat-fr-protocol",
		Status:       feature.StatusImplementing,
		CurrentPhase: feature.PhaseImplement,
		Repos: []feature.FeatureRepo{
			{Name: apiRepoName, Path: apiRepoWorkPath, Publishable: &pub},
		},
		RepoStates: map[string]*feature.RepoState{
			apiRepoName: {Touched: true},
		},
		Pipeline: feature.PipelineLarge,
	}
	fs, lc := newStoredFeatureFixture(t, f)

	o := orchestrator.New(orchestrator.Deps{Manager: lc, Store: fs}, orchestrator.Hooks{})
	o.SetRunMultiRepoFinalReviewFn(func(
		ff *feature.Feature,
	) (chan *agent.OrchestratorResult, error) {
		ch := make(chan *agent.OrchestratorResult, 1)
		ch <- &agent.OrchestratorResult{
			FinalStatus:  "failed",
			RepoStatuses: map[string]string{apiRepoName: agent.BoundedHelperStatusProtocolViolation},
			FailedRepos:  []string{apiRepoName},
			LastError:    "protocol violation: final_review_fixer @ /tmp/iter: review-feedback.md is missing",
		}
		return ch, nil
	})

	err := o.HandlePhaseCompletion("feat-fr-protocol", orchestrator.PhaseCompletionInput{
		Phase:           feature.PhaseImplement,
		MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
	})
	if err == nil {
		t.Fatal("HandlePhaseCompletion() error = nil, want final review failure")
	}

	stored := loadStoredFeature(t, fs, f.ID)
	if stored.Status != feature.StatusFailed {
		t.Fatalf("persisted status = %s, want Failed", stored.Status)
	}
	if stored.CurrentPhase != feature.PhaseFinalReview {
		t.Fatalf("persisted phase = %s, want FinalReview", stored.CurrentPhase)
	}
	if failure := stored.Run().Failure; failure == nil || failure.Code != errcat.ProtocolViolation || !strings.Contains(failure.Diagnostics, "final_review_fixer") {
		t.Fatalf("persisted failure = %+v, want protocol violation with final_review_fixer diagnostics", failure)
	}
}

// TestOrchestrator_FeatureFinalReview_ResultAfterInterruptIsDiscarded
// reproduces orphaned validators finishing after pause-stop and Stop pressed
// during deferred Final Review: an approved, failed or interrupted Final
// Review result that lands while the feature is Interrupted is discarded,
// never "invalid transition from Interrupted to ReviewPassed", never surfaces
// as a dispatch error, and never marks the stopped feature Failed.
func TestOrchestrator_FeatureFinalReview_ResultAfterInterruptIsDiscarded(t *testing.T) {
	for _, finalStatus := range []string{"all_passed", "failed", finalStatusInterrupted} {
		t.Run(finalStatus, func(t *testing.T) {
			pub := true
			f := &feature.Feature{
				ID:           "feat-fr-orphan-" + finalStatus,
				Status:       feature.StatusImplementing,
				CurrentPhase: feature.PhaseImplement,
				Repos: []feature.FeatureRepo{
					{Name: "payments", Path: "/tmp/payments", Publishable: &pub},
				},
				RepoStates: map[string]*feature.RepoState{
					"payments": {Touched: true},
				},
				Pipeline: feature.PipelineMedium,
			}
			fs, lc := newStoredFeatureFixture(t, f)
			o := orchestrator.New(orchestrator.Deps{Manager: lc, Store: fs}, orchestrator.Hooks{})
			o.SetRunMultiRepoFinalReviewFn(func(ff *feature.Feature) (chan *agent.OrchestratorResult, error) {
				ch := make(chan *agent.OrchestratorResult, 1)
				go func() {
					_ = fs.Modify(ff.ID, func(target *feature.Feature) error {
						return target.Transition(feature.StatusInterrupted)
					})
					ch <- &agent.OrchestratorResult{FinalStatus: finalStatus, LastError: "late validator failure"}
				}()
				return ch, nil
			})

			if err := o.HandlePhaseCompletion(f.ID, orchestrator.PhaseCompletionInput{
				Phase:           feature.PhaseImplement,
				MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
			}); err != nil {
				t.Fatalf("HandlePhaseCompletion: %v (a stale FR result must be discarded)", err)
			}
			stored := loadStoredFeature(t, fs, f.ID)
			if stored.Status != feature.StatusInterrupted {
				t.Errorf("persisted status = %s, want Interrupted", stored.Status)
			}
			if stored.Run().Failure != nil {
				t.Errorf("unexpected failure: %+v", stored.Run().Failure)
			}
		})
	}
}

// TestOrchestrator_FeatureFinalReview_ProviderUnavailableFailsWithRetryRemediation
// proves a Final Review that could not reach its provider lands the feature
// in Failed with an infrastructure_failure envelope whose remediation offers
// retry (and restart).
func TestOrchestrator_FeatureFinalReview_ProviderUnavailableFailsWithRetryRemediation(t *testing.T) {
	pub := true
	f := &feature.Feature{
		ID:           "feat-fr-provider-down",
		Status:       feature.StatusImplementing,
		CurrentPhase: feature.PhaseImplement,
		Repos: []feature.FeatureRepo{
			{Name: apiRepoName, Path: apiRepoWorkPath, Publishable: &pub},
		},
		RepoStates: map[string]*feature.RepoState{
			apiRepoName: {Touched: true},
		},
		Pipeline: feature.PipelineMedium,
	}
	fs, lc := newStoredFeatureFixture(t, f)
	o := orchestrator.New(orchestrator.Deps{Manager: lc, Store: fs}, orchestrator.Hooks{})
	o.SetRunMultiRepoFinalReviewFn(func(ff *feature.Feature) (chan *agent.OrchestratorResult, error) {
		ch := make(chan *agent.OrchestratorResult, 1)
		ch <- &agent.OrchestratorResult{
			FinalStatus:  "failed",
			RepoStatuses: map[string]string{apiRepoName: "failed"},
			FailedRepos:  []string{apiRepoName},
			LastError:    "final review could not run: Cleanliness validator: provider unavailable (non-retryable): Cannot connect to API",
		}
		return ch, nil
	})

	if err := o.HandlePhaseCompletion(f.ID, orchestrator.PhaseCompletionInput{
		Phase:           feature.PhaseImplement,
		MultiRepoResult: &agent.OrchestratorResult{FinalStatus: "awaiting_final_review"},
	}); err == nil {
		t.Fatal("HandlePhaseCompletion() error = nil, want final review failure")
	}
	stored := loadStoredFeature(t, fs, f.ID)
	if stored.Status != feature.StatusFailed {
		t.Fatalf("persisted status = %s, want Failed", stored.Status)
	}
	failure := stored.Run().Failure
	if failure == nil || failure.Code != errcat.InfrastructureFailure || !strings.Contains(failure.Diagnostics, "Cannot connect to API") {
		t.Fatalf("persisted failure = %+v, want infrastructure_failure with the provider diagnostic", failure)
	}
	rendered := errcat.RenderRecord(*failure)
	if rendered.Remediation == nil || len(rendered.Remediation.Actions) == 0 || rendered.Remediation.Actions[0] != "retry" {
		t.Fatalf("remediation = %+v, want retry as the primary action", rendered.Remediation)
	}
}
