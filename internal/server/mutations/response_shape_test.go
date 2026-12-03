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

package mutations

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/config"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	gitadapter "github.com/doordash-oss/agentic-orchestrator/internal/git"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/orchestrator"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
	serverruntime "github.com/doordash-oss/agentic-orchestrator/internal/server"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil/mocks"
)

// TestMutationTargetSuccessResponsesNameFeatureAndResult pins the success
// vocabulary the module owns for methods no other test here pins: each
// fills its result with its exact result string, and names the feature (or,
// for a child launch, the created child) wherever the response has a feature
// id.
func TestMutationTargetSuccessResponsesNameFeatureAndResult(t *testing.T) {
	for _, tc := range []struct {
		name       string
		wantResult string
		// call drives the success path; responses without a FeatureID field
		// return empty feature ids.
		call func(t *testing.T) (gotFeatureID, wantFeatureID, gotResult string)
	}{
		{"CreateFeature", resultCreated, func(t *testing.T) (string, string, string) {
			runtimeDir := t.TempDir()
			configPath := filepath.Join(runtimeDir, "config.yaml")
			repoPath := filepath.Join(runtimeDir, testRepoAName)
			initMutationGitRepo(t, repoPath)
			cfg := config.NewDefault()
			cfg.Repos[testRepoAName] = config.RepoConfig{Path: repoPath}
			if err := config.Save(configPath, cfg); err != nil {
				t.Fatalf("Save config: %v", err)
			}
			store := feature.NewStore(filepath.Join(runtimeDir, "features"))
			target := newRESTCreateFeatureTarget(store, feature.NewManager(store, cfg), cfg, configPath)
			resp, err := target.CreateFeature(serverruntime.CreateFeatureRequest{
				Name: "response shape create", Repos: []string{testRepoAName}, Pipeline: feature.PipelineMedium,
			})
			if err != nil {
				t.Fatalf("CreateFeature() error = %v", err)
			}
			// The id is minted by creation; pin that it names the stored feature.
			if _, err := store.Load(resp.FeatureID); err != nil {
				t.Fatalf("CreateFeature() feature id %q does not name a stored feature: %v", resp.FeatureID, err)
			}
			return resp.FeatureID, resp.FeatureID, resp.Result
		}},
		{"StopFeature", resultStopped, func(t *testing.T) (string, string, string) {
			store, manager, f := newMutationTestFeature(t, "response shape stop", feature.CreateOptions{Pipeline: feature.PipelineLarge}, feature.StatusCreated, 0)
			target := newMutationTarget(Deps{Orchestrator: orchestrator.New(orchestrator.Deps{Manager: manager, Store: store}, orchestrator.Hooks{})})
			if _, err := target.RunFeatureLifecycle(f.ID, serverruntime.FeatureActionStart, serverruntime.GuardedFeatureActionRequest{}); err != nil {
				t.Fatalf("StartFeature() error = %v", err)
			}
			resp, err := target.RunFeatureLifecycle(f.ID, serverruntime.FeatureActionPauseStop, serverruntime.GuardedFeatureActionRequest{})
			if err != nil {
				t.Fatalf("StopFeature() error = %v", err)
			}
			return resp.FeatureID, f.ID, resp.Result
		}},
		{"AnswerPermission retry_auto_review", resultReviewed, func(t *testing.T) (string, string, string) {
			sess := &responseShapeRetryReviewSession{mutationTargetSessionView: newResponseShapePermissionSession()}
			sess.pending[0].AutomaticReview = &llm.AutomaticReviewStatus{Outcome: "deferred"}
			sessions := &mutationTargetSessionManager{sessions: []ports.SessionView{sess}}
			target := newMutationTarget(Deps{Orchestrator: mutationTargetOrchestrator(sessions), Sessions: sessions})
			resp, err := target.AnswerPermission(serverruntime.PermissionAnswerRequest{
				RequestID: testPermRequestID, SessionID: testSessionPermissionID, Decision: "retry_auto_review",
			})
			if err != nil {
				t.Fatalf("AnswerPermission(retry_auto_review) error = %v", err)
			}
			if len(sess.retried) != 1 || sess.retried[0] != testPermRequestID {
				t.Fatalf("RetryAutomaticReview calls = %v; want %s", sess.retried, testPermRequestID)
			}
			return "", "", resp.Result
		}},
		{"ExecuteRecovery", resultRecovered, func(t *testing.T) (string, string, string) {
			target := newMutationTarget(Deps{Orchestrator: orchestrator.New(orchestrator.Deps{Recovery: responseShapeRecoveryOperator{}}, orchestrator.Hooks{})})
			resp, err := target.ExecuteRecovery(context.Background(), nil, nil)
			if err != nil {
				t.Fatalf("ExecuteRecovery() error = %v", err)
			}
			return "", "", resp.Result
		}},
		{"GeneratePublishDescription", resultGenerated, func(t *testing.T) (string, string, string) {
			_, manager, store, f := newPublishActionTarget(t)
			target := newMutationTarget(Deps{Orchestrator: orchestrator.New(orchestrator.Deps{
				Manager: manager, Store: store,
				PhaseRunner: newResponseShapeDescriptionRunner(t, "TITLE: Generated title\nBODY:\nGenerated body"),
			}, orchestrator.Hooks{})})
			resp, err := target.GeneratePublishDescription(f.ID, serverruntime.PublishDescriptionRequest{Repos: []string{testRepoAName}})
			if err != nil {
				t.Fatalf("GeneratePublishDescription() error = %v", err)
			}
			return resp.FeatureID, f.ID, resp.Result
		}},
		{"MergeFeature", resultMerged, func(t *testing.T) (string, string, string) {
			target, featureID := newResponseShapeLocalMergeTarget(t)
			resp, err := target.RunFeatureLifecycle(featureID, serverruntime.FeatureActionMerge, serverruntime.GuardedFeatureActionRequest{})
			if err != nil {
				t.Fatalf("MergeFeature() error = %v", err)
			}
			return resp.FeatureID, featureID, resp.Result
		}},
		{"RebaseFeature", resultCreated, func(t *testing.T) (string, string, string) {
			target, parentID := newResponseShapeRebaseTarget(t)
			resp, err := target.RebaseFeature(parentID)
			if err != nil {
				t.Fatalf("RebaseFeature() error = %v", err)
			}
			if resp.ParentID != parentID {
				t.Fatalf("RebaseFeature() parent = %q; want %q", resp.ParentID, parentID)
			}
			if resp.FeatureID == "" {
				t.Fatal("rebase child ID is empty")
			}
			return resp.FeatureID, resp.FeatureID, resp.Result
		}},
		{"MarkDone", resultDone, func(t *testing.T) (string, string, string) {
			store, manager, f := newMutationTestFeature(t, "response shape done", feature.CreateOptions{}, feature.StatusPublished, feature.PhasePublish)
			target := newMutationTarget(Deps{Orchestrator: orchestrator.New(orchestrator.Deps{Manager: manager, Store: store}, orchestrator.Hooks{})})
			resp, err := target.RunFeatureLifecycle(f.ID, serverruntime.FeatureActionMarkDone, serverruntime.GuardedFeatureActionRequest{})
			if err != nil {
				t.Fatalf("MarkDone() error = %v", err)
			}
			return resp.FeatureID, f.ID, resp.Result
		}},
		{"DiscardChild", resultDiscarded, func(t *testing.T) (string, string, string) {
			target, childID := newResponseShapeDiscardTarget(t)
			resp, err := target.RunFeatureLifecycle(childID, serverruntime.FeatureActionDiscard, serverruntime.GuardedFeatureActionRequest{})
			if err != nil {
				t.Fatalf("DiscardChild() error = %v", err)
			}
			return resp.FeatureID, childID, resp.Result
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gotFeatureID, wantFeatureID, gotResult := tc.call(t)
			if gotResult != tc.wantResult {
				t.Errorf("result = %q; want %q", gotResult, tc.wantResult)
			}
			if gotFeatureID != wantFeatureID {
				t.Errorf("feature id = %q; want %q", gotFeatureID, wantFeatureID)
			}
		})
	}
}

func newResponseShapePermissionSession() *mutationTargetSessionView {
	sess := newMutationTargetSessionView(testSessionPermissionID, testFeaturePermissionID, feature.PhaseImplement)
	sess.StatusVal = ports.SessionWaitingPermission
	sess.pending = []*llm.ControlRequestMessage{{
		Type: wireTypeControlRequest, RequestID: testPermRequestID,
		Request: llm.ControlRequest{
			Subtype: wireSubtypeCanUseTool, ToolName: toolNameBash,
			Input: json.RawMessage(`{"command":"go test ./cmd/agentico"}`),
		},
	}}
	return sess
}

// responseShapeRetryReviewSession adds the automatic-review retry capability
// the retry_auto_review decision asserts on the session.
type responseShapeRetryReviewSession struct {
	*mutationTargetSessionView
	retried []string
}

func (s *responseShapeRetryReviewSession) RetryAutomaticReview(requestID string) error {
	s.retried = append(s.retried, requestID)
	return nil
}

// responseShapeRecoveryOperator is a recovery operator whose execution
// always succeeds.
type responseShapeRecoveryOperator struct{}

func (responseShapeRecoveryOperator) ScanForRecovery(context.Context) ([]ports.RecoveryItem, error) {
	return nil, nil
}

func (responseShapeRecoveryOperator) ExecuteRecovery(context.Context, []ports.RecoveryItem, map[string]ports.RecoveryAction) error {
	return nil
}

// responseShapeDescriptionSession completes a utility session with a
// canned assistant output.
type responseShapeDescriptionSession struct {
	*mocks.MockSessionView
}

func (s *responseShapeDescriptionSession) SetStatus(ports.SessionStatus)                  {}
func (s *responseShapeDescriptionSession) SetLogFile(*os.File)                            {}
func (s *responseShapeDescriptionSession) AddCleanupFunc(func())                          {}
func (s *responseShapeDescriptionSession) SetHasUnansweredQuestion(bool)                  {}
func (s *responseShapeDescriptionSession) SetOnToolAllowed(func(string, json.RawMessage)) {}
func (s *responseShapeDescriptionSession) SetOnFileRead(func(llm.FileReadEvent))          {}
func (s *responseShapeDescriptionSession) SetOnSubagentEvent(func(llm.SDKMessage))        {}

func newResponseShapeDescriptionRunner(t *testing.T, output string) *agent.PhaseRunner {
	t.Helper()
	sm := mocks.NewMockSessionManager()
	sm.StartSessionFn = func(id, featureID string, phase feature.Phase, _ []string, _ string, _ []string, _ ...*ports.SessionOpts) (ports.SessionHandle, error) {
		view := mocks.NewMockSessionView(id, featureID)
		view.PhaseVal = phase
		view.MessageLogVal.Append(mocks.AssistantTextMessage(output))
		view.CostVal = &llm.ResultMessage{Type: "result", Subtype: "success", Result: "done", StopReason: "end_turn"}
		view.StatusChVal <- "SUCCESS"
		return &responseShapeDescriptionSession{MockSessionView: view}, nil
	}
	pr := &agent.PhaseRunner{SessionManager: sm, StateDir: t.TempDir()}
	pr.BuildSessionFn = func(opts agent.BuildSessionOpts) ([]string, []string, *ports.SessionOpts, error) {
		return []string{"mock"}, nil, &ports.SessionOpts{RepoName: opts.RepoName}, nil
	}
	return pr
}

func runResponseShapeGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %s in %s: %s: %v", strings.Join(args, " "), dir, strings.TrimSpace(string(out)), err)
	}
}

// newResponseShapeLocalMergeTarget builds a non-publishable published
// feature whose branch carries one commit ahead of main.
func newResponseShapeLocalMergeTarget(t *testing.T) (*mutationTarget, string) {
	t.Helper()
	runtimeDir := t.TempDir()
	repoPath := filepath.Join(runtimeDir, testRepoAName)
	initMutationGitRepo(t, repoPath)
	runResponseShapeGit(t, repoPath, "checkout", "-b", "feature/local-merge-shape")
	if err := os.WriteFile(filepath.Join(repoPath, "feature.txt"), []byte("merged\n"), 0o644); err != nil {
		t.Fatalf("write feature file: %v", err)
	}
	runResponseShapeGit(t, repoPath, "add", "feature.txt")
	runResponseShapeGit(t, repoPath, "commit", "-m", "feature change")
	runResponseShapeGit(t, repoPath, "checkout", "main")

	store := feature.NewStore(filepath.Join(runtimeDir, "features"))
	notPublishable := false
	f := &feature.Feature{
		ID: "feat-local-merge-shape", Name: "Local merge shape", Slug: "local-merge-shape",
		Status: feature.StatusPublished, CurrentPhase: feature.PhasePublish, SchemaVersion: feature.SchemaVersionCurrent,
		Repos: []feature.FeatureRepo{{
			Name: testRepoAName, Path: repoPath, WorktreePath: repoPath,
			Branch: "feature/local-merge-shape", BaseBranch: "main", Publishable: &notPublishable,
		}},
	}
	if err := store.Save(f); err != nil {
		t.Fatalf("Save feature: %v", err)
	}
	return newMutationTarget(Deps{Orchestrator: newStoreOrchestrator(store)}), f.ID
}

// newResponseShapeRebaseTarget builds a published, non-publishable parent
// whose clean worktree sits one commit behind its local base branch, so the
// rebase preflight finds work and launches a child.
func newResponseShapeRebaseTarget(t *testing.T) (*mutationTarget, string) {
	t.Helper()
	runtimeDir := t.TempDir()
	repoPath := filepath.Join(runtimeDir, testRepoAName)
	initMutationGitRepo(t, repoPath)
	runResponseShapeGit(t, repoPath, "branch", "feature/rebase-shape")
	runResponseShapeGit(t, repoPath, "commit", "--allow-empty", "-m", "base moved ahead")
	runResponseShapeGit(t, repoPath, "checkout", "feature/rebase-shape")

	store := feature.NewStore(filepath.Join(runtimeDir, "features"))
	notPublishable := false
	parent := &feature.Feature{
		ID: "parent-rebase-shape", Name: "Rebase shape", Slug: "rebase-shape",
		Status: feature.StatusPublished, CurrentPhase: feature.PhasePublish, SchemaVersion: feature.SchemaVersionCurrent,
		Repos: []feature.FeatureRepo{{
			Name: testRepoAName, Path: repoPath, WorktreePath: repoPath,
			Branch: "feature/rebase-shape", BaseBranch: "main", Publishable: &notPublishable,
		}},
	}
	if err := store.Save(parent); err != nil {
		t.Fatalf("Save parent: %v", err)
	}
	cfg := config.NewDefault()
	cfg.Repos[testRepoAName] = config.RepoConfig{Path: repoPath}
	manager := feature.NewManager(store, cfg)
	worktrees := gitadapter.NewWorktreeManager(filepath.Join(runtimeDir, "worktrees"))
	manager.Worktrees = worktrees
	orch := orchestrator.New(orchestrator.Deps{
		Manager:   manager,
		Store:     store,
		Worktrees: worktrees,
	}, orchestrator.Hooks{})
	t.Cleanup(func() {
		orch.WaitForCycles()
		_ = orch.Shutdown()
	})
	return newMutationTarget(Deps{Orchestrator: orch}), parent.ID
}

// newResponseShapeDiscardTarget stores an active refactor child (without
// worktrees) under a published parent.
func newResponseShapeDiscardTarget(t *testing.T) (*mutationTarget, string) {
	t.Helper()
	runtimeDir := t.TempDir()
	store := feature.NewStore(filepath.Join(runtimeDir, "features"))
	parent := &feature.Feature{
		ID: "parent-discard-shape", Name: "Discard parent", Slug: "parent-discard-shape",
		Status: feature.StatusPublished, Pipeline: feature.PipelineMoonshot, SchemaVersion: feature.SchemaVersionCurrent,
	}
	child := &feature.Feature{
		ID: "child-discard-shape", Name: "Discard child", Slug: "child-discard-shape",
		Status: feature.StatusCreated, Pipeline: feature.PipelineMedium, SchemaVersion: feature.SchemaVersionCurrent,
		ActiveRun: 1, RunCount: 1,
		Repos: []feature.FeatureRepo{{
			Name: testRepoAName, Path: filepath.Join(runtimeDir, testRepoAName),
			Branch: "feature/child-discard-shape", BaseBranch: "main",
		}},
		Parent: &feature.ChildRelationship{ParentID: parent.ID, Kind: feature.ChildKindRefactor},
	}
	for _, f := range []*feature.Feature{parent, child} {
		if err := store.Save(f); err != nil {
			t.Fatalf("Save %s: %v", f.ID, err)
		}
	}
	return newMutationTarget(Deps{Orchestrator: newStoreOrchestrator(store)}), child.ID
}
