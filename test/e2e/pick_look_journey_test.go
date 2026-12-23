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

package e2e

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/config"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/git"
	"github.com/doordash-oss/agentic-orchestrator/internal/orchestrator"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
	"github.com/doordash-oss/agentic-orchestrator/internal/server"
	"github.com/doordash-oss/agentic-orchestrator/internal/session"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
)

// TestPickLookJourney drives a Large feature over HTTP from Inquire, which
// says a look is needed, through a first round, another round with notes and a
// pick, until the Design prompt starts from the approved look.
func TestPickLookJourney(t *testing.T) {
	if testing.Short() {
		t.Skip("journey runs scripted provider subprocesses")
	}
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	repoDir := testutil.InitGitRepo(t)
	store := feature.NewStore(stateDir)
	const id = "pick-look"
	if err := store.Save(&feature.Feature{
		ID:            id,
		Name:          "Board game",
		Slug:          id,
		Description:   "A board game with a setup screen.",
		Status:        feature.StatusCreated,
		CurrentPhase:  feature.PhaseInquire,
		Pipeline:      feature.PipelineLarge,
		Created:       time.Now().UTC().Truncate(time.Second),
		ActiveRun:     1,
		RunCount:      1,
		SchemaVersion: feature.SchemaVersionCurrent,
		Checkpoints:   feature.Checkpoints{PickLook: true, DesignReview: true, ManualPublish: true},
		Repos: []feature.FeatureRepo{{
			Name: "repoA", Path: repoDir, WorktreePath: repoDir, Branch: "main", BaseBranch: "main",
		}},
	}); err != nil {
		t.Fatal(err)
	}

	cfg := config.NewDefault()
	mgr := feature.NewManager(store, cfg)
	wm := git.NewWorktreeManager(filepath.Join(tmp, "worktrees"))
	mgr.Worktrees = wm
	serverEvents := make(chan interface{}, 512)
	sm := session.NewManager(serverEvents)
	t.Cleanup(sm.Shutdown)
	pr, prompts := pickLookPhaseRunner(t, sm, store, stateDir)
	orch := orchestrator.New(orchestrator.Deps{
		Manager:     mgr,
		Store:       store,
		Sessions:    sm,
		Worktrees:   wm,
		PhaseRunner: pr,
		CmdRunner:   pr.CommandRunner,
	}, orchestrator.Hooks{})
	t.Cleanup(func() {
		_ = orch.Shutdown()
		orch.WaitForCycles()
	})
	srv := httptest.NewServer(server.NewHandler(server.HandlerOptions{
		Runtime:               server.RuntimeIdentity{RuntimeDir: tmp, StateDir: stateDir},
		Features:              store,
		FeatureStore:          store,
		Events:                serverEvents,
		Mutations:             newJourneyMutations(t, orch, cfg, sm),
		DisableHostValidation: true,
	}))
	t.Cleanup(srv.Close)
	lookURL := srv.URL + "/api/v1/features/" + id + "/look"

	postAction(t, srv.URL, id, "start", `{}`)
	waitForJourneyStatus(t, srv.URL, id, feature.StatusLookNeedsReview.String())
	look := journeyGetLook(t, lookURL)
	if look.State != server.Ready || look.Round != 1 || len(look.Screens) != 2 || len(look.Options) != 3 {
		t.Fatalf("round 1 = %+v", look)
	}
	if len(prompts(feature.PhaseDesign)) != 0 {
		t.Fatal("Design started before the user picked a look")
	}

	resp, err := http.Get(lookURL + "/rounds/1/options/B/screens/" + look.Screens[1].ID)
	if err != nil {
		t.Fatal(err)
	}
	picture, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/png" || !strings.HasPrefix(string(picture), "\x89PNG") {
		t.Fatalf("picture = %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	journeyPostJSON(t, lookURL+"/decision", `{"round":1,"decision":"another_round","notes":"Warmer colours."}`)
	waitForJourneyStatus(t, srv.URL, id, feature.StatusLookNeedsReview.String())
	if look = journeyGetLook(t, lookURL); look.State != server.Ready || look.Round != 2 {
		t.Fatalf("round 2 = %+v", look)
	}
	lookPrompts := prompts(feature.PhaseLook)
	if len(lookPrompts) != 2 || strings.Contains(lookPrompts[0], "Warmer colours.") || !strings.Contains(lookPrompts[1], "Warmer colours.") {
		t.Fatalf("look prompts = %q, want the notes only in the second", lookPrompts)
	}

	stale, err := http.NewRequest(http.MethodPost, lookURL+"/decision", strings.NewReader(`{"round":1,"decision":"pick","option":"A"}`))
	if err != nil {
		t.Fatal(err)
	}
	stale.Header.Set("Content-Type", "application/json")
	stale.Header.Set("X-Agentico-Client", "local")
	resp, err = http.DefaultClient.Do(stale)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("stale pick = %d, want 409", resp.StatusCode)
	}

	journeyPostJSON(t, lookURL+"/decision", `{"round":2,"decision":"pick","option":"B","notes":"Bigger clock."}`)
	waitForJourneyStatus(t, srv.URL, id, feature.StatusDesignNeedsReview.String())
	if designPrompts := prompts(feature.PhaseDesign); len(designPrompts) != 1 {
		t.Fatalf("design prompts = %d, want 1", len(designPrompts))
	}
	f, err := store.Load(id)
	if err != nil {
		t.Fatal(err)
	}
	approved, err := os.ReadFile(f.LookArtifactPath())
	if err != nil || !strings.Contains(string(approved), "option B of round 2") || !strings.Contains(string(approved), "> Bigger clock.") {
		t.Fatalf("approved look = %q, %v", approved, err)
	}
	if look = journeyGetLook(t, lookURL); look.State != server.Picked || look.Option != "B" {
		t.Fatalf("after the pick = %+v", look)
	}
}

func journeyGetLook(t *testing.T, url string) server.LookResponse {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("GET %s = %d %s", url, resp.StatusCode, body)
	}
	var look server.LookResponse
	if err := json.NewDecoder(resp.Body).Decode(&look); err != nil {
		t.Fatal(err)
	}
	return look
}

// pickLookPhaseRunner scripts Inquire, Research, each round of mockups and
// Design. The returned function lists the prompts each phase was given.
func pickLookPhaseRunner(t *testing.T, sm *session.Manager, store *feature.Store, stateDir string) (*agent.PhaseRunner, func(feature.Phase) []string) {
	t.Helper()
	scriptsDir := t.TempDir()
	mockups := t.TempDir()
	testutil.WriteLookRound(t, mockups)
	documents := map[feature.Phase]string{
		feature.PhaseInquire:  "# Research Questions\n\n1. Which screens exist?\n\n# Pick a look\n\n**Needed:** yes\n**Why:** a new setup screen.\n",
		feature.PhaseResearch: "# Research\n\nNo screens exist yet.\n",
		feature.PhaseDesign:   testutil.DesignDocumentMarkdown,
	}
	var mu sync.Mutex
	prompts := map[feature.Phase][]string{}

	pr := agent.NewPhaseRunner(sm, store, stateDir)
	pr.BuildSessionFn = func(opts agent.BuildSessionOpts) ([]string, []string, *ports.SessionOpts, error) {
		mu.Lock()
		prompts[opts.Phase] = append(prompts[opts.Phase], opts.Prompt)
		n := len(prompts[opts.Phase])
		mu.Unlock()
		f, err := store.Load(opts.FeatureID)
		if err != nil {
			return nil, nil, nil, err
		}
		runDir := agent.ActiveRunDir(stateDir, f)
		var write string
		if opts.Phase == feature.PhaseLook {
			dir := agent.LookRoundDir(runDir, f.Look.Round)
			write = fmt.Sprintf("mkdir -p %q && cp -r %q/. %q", dir, mockups, dir)
		} else {
			name := opts.Phase.DirName()
			dir := filepath.Join(runDir, name)
			write = fmt.Sprintf("mkdir -p %q && cat > %q <<'DOC_EOF'\n%s\nDOC_EOF", dir, filepath.Join(dir, name+".md"), documents[opts.Phase])
		}
		script := testutil.WriteScript(t, scriptsDir, fmt.Sprintf("%s-%d.sh", opts.Phase.DirName(), n),
			testutil.JSONLInit+"\nread -r _agentic_init\n"+write+"\n"+testutil.JSONLSuccess+"\n")
		return []string{"bash", script}, nil, &ports.SessionOpts{
			PIDDir:        opts.PIDDir,
			PermHandler:   opts.PermHandler,
			InitialPrompt: opts.Prompt,
			RepoName:      opts.RepoName,
			Protocol:      testutil.SessionProtocol(opts.Prompt),
		}, nil
	}
	return pr, func(phase feature.Phase) []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), prompts[phase]...)
	}
}
