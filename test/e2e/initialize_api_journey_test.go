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
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// initializeWireResult is the initialize response on the wire.
type initializeWireResult struct {
	Result     string `json:"result"`
	Repository struct {
		RepoKey  string        `json:"repo_key"`
		Path     string        `json:"path"`
		HasHead  bool          `json:"has_head"`
		Root     string        `json:"root"`
		Identity *wireIdentity `json:"identity"`
	} `json:"repository"`
	Error *struct {
		Code string `json:"code"`
	} `json:"error"`
}

// readinessRepository reads one repository row from the authoritative
// readiness snapshot.
func (j *cloneJourney) readinessRepository(name string) (bool, bool, *wireIdentity) {
	j.t.Helper()
	status, body := j.do("GET", "/api/v1/readiness", nil)
	if status != http.StatusOK {
		j.t.Fatalf("readiness status = %d", status)
	}
	var snapshot struct {
		Workspace struct {
			Repositories []struct {
				Name         string        `json:"name"`
				Valid        bool          `json:"valid"`
				FeatureReady bool          `json:"feature_ready"`
				Identity     *wireIdentity `json:"identity"`
			} `json:"repositories"`
		} `json:"workspace"`
	}
	if err := json.Unmarshal(body, &snapshot); err != nil {
		j.t.Fatalf("decode readiness: %v", err)
	}
	for _, repo := range snapshot.Workspace.Repositories {
		if repo.Name == name {
			return repo.Valid, repo.FeatureReady, repo.Identity
		}
	}
	j.t.Fatalf("repository %q missing from readiness", name)
	return false, false, nil
}

// initialize posts the explicit-initialization mutation.
func (j *cloneJourney) initialize(body map[string]any) (int, initializeWireResult) {
	j.t.Helper()
	status, raw := j.do("POST", "/api/v1/workspace/repositories/initialize", body)
	var resp initializeWireResult
	if err := json.Unmarshal(raw, &resp); err != nil {
		j.t.Fatalf("decode initialize response (%d): %v: %s", status, err, raw)
	}
	return status, resp
}

// journeyGit runs git with an isolated global configuration.
func initJourneyGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git -C %s %v: %v\n%s", dir, args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// journeyCloneEmptyRemote clones the given empty remote into destination
// through the real clone API and waits for the unborn success.
func (j *cloneJourney) journeyCloneEmptyRemote(t *testing.T, remote, destination, key string) cloneWireOperation {
	t.Helper()
	op := j.start(remote, destination, key)
	final := j.waitFor(op.ID, "succeeded")
	if final.Published == nil {
		t.Fatalf("no publication evidence: %+v", final)
	}
	if final.Published.HasHead {
		t.Fatalf("clone of empty remote unexpectedly has a head: %+v", final.Published)
	}
	if final.Published.Identity == nil {
		t.Fatalf("unborn publication carries no identity: %+v", final.Published)
	}
	return final
}

// remoteRefs lists the refs a remote advertises, proving whether anything
// was ever pushed to it.
func remoteRefs(t *testing.T, remote string) []string {
	t.Helper()
	cmd := exec.Command("git", "ls-remote", remote)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git ls-remote %s: %v\n%s", remote, err, out)
	}
	var refs []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if line != "" {
			refs = append(refs, line)
		}
	}
	return refs
}

// assertInitialCommitEvidence proves the promised commit shape with real
// git in the cloned repository.
func assertInitialCommitEvidence(t *testing.T, repo, wantBranch string) {
	t.Helper()
	if branch := initJourneyGit(t, repo, "symbolic-ref", "--short", "HEAD"); branch != wantBranch {
		t.Fatalf("branch = %q; want %q", branch, wantBranch)
	}
	if count := initJourneyGit(t, repo, "rev-list", "--count", "HEAD"); count != "1" {
		t.Fatalf("commit count = %q; want 1", count)
	}
	if author := initJourneyGit(t, repo, "log", "-1", "--format=%an <%ae>"); author != "Agentico <agentico@localhost>" {
		t.Fatalf("author = %q; want Agentico <agentico@localhost>", author)
	}
	if committer := initJourneyGit(t, repo, "log", "-1", "--format=%cn <%ce>"); committer != "Agentico <agentico@localhost>" {
		t.Fatalf("committer = %q; want Agentico <agentico@localhost>", committer)
	}
	if subject := initJourneyGit(t, repo, "log", "-1", "--format=%s"); subject != "Initial commit" {
		t.Fatalf("subject = %q", subject)
	}
	if tree := initJourneyGit(t, repo, "show", "-s", "--format=%T", "HEAD"); tree != initJourneyGit(t, repo, "mktree") {
		t.Fatalf("commit tree %q is not the empty tree", tree)
	}
}

// TestInitializeAPIJourney drives the full explicit-initialization journey
// against a real empty remote over controlled HTTP transport: clone the
// empty remote, initialize it with consent, verify the commit shape, the
// identity-preserving refresh, and the truthful historical clone record.
func TestInitializeAPIJourney(t *testing.T) {
	if testing.Short() {
		t.Skip("journey runs real git over controlled HTTP transport")
	}
	j := newCloneJourney(t)
	remote := bareHTTPRemote(t, 0, true)

	final := j.journeyCloneEmptyRemote(t, remote, "empty-clone", "key-init-journey-1")
	repo := filepath.Join(j.root, "empty-clone")
	// A dumb-HTTP clone of an empty remote cannot learn the remote's HEAD
	// branch, so point the unborn HEAD where a smart-HTTP clone of an
	// empty main remote would: refs/heads/main.
	initJourneyGit(t, repo, "symbolic-ref", "HEAD", "refs/heads/main")

	valid, featureReady, identity := j.readinessRepository("empty-clone")
	if !valid || featureReady {
		t.Fatalf("unborn clone readiness: valid=%v feature_ready=%v", valid, featureReady)
	}
	if identity == nil {
		t.Fatal("unborn clone has no readiness identity")
	}

	status, resp := j.initialize(map[string]any{
		"repo_key": "empty-clone",
		"identity": identity,
		"consent":  true,
	})
	if status != http.StatusOK {
		t.Fatalf("initialize status = %d resp=%+v", status, resp)
	}
	if resp.Result != "initialized" {
		t.Fatalf("result = %q; want initialized", resp.Result)
	}
	if resp.Repository.RepoKey != "empty-clone" || !resp.Repository.HasHead {
		t.Fatalf("repository = %+v", resp.Repository)
	}
	if resp.Repository.Identity == nil || resp.Repository.Identity.Path != identity.Path ||
		resp.Repository.Identity.CommonDir != identity.CommonDir ||
		resp.Repository.Identity.Device != identity.Device || resp.Repository.Identity.Inode != identity.Inode {
		t.Fatalf("result identity %+v does not preserve the clone identity %+v", resp.Repository.Identity, identity)
	}

	assertInitialCommitEvidence(t, repo, "main")
	if origin := initJourneyGit(t, repo, "remote", "get-url", "origin"); origin != remote {
		t.Fatalf("origin = %q; want %q", origin, remote)
	}
	// Nothing was pushed: the empty remote still advertises no refs.
	if refs := remoteRefs(t, remote); len(refs) != 0 {
		t.Fatalf("remote refs after initialize = %v; want none", refs)
	}

	// Readiness flips under the same catalog key and identity.
	valid, featureReady, afterIdentity := j.readinessRepository("empty-clone")
	if !valid || !featureReady {
		t.Fatalf("readiness after initialize: valid=%v feature_ready=%v", valid, featureReady)
	}
	if afterIdentity == nil || afterIdentity.Path != identity.Path || afterIdentity.Inode != identity.Inode {
		t.Fatalf("identity changed across initialization: %+v -> %+v", identity, afterIdentity)
	}

	// The historical clone record stays truthful: it still reports the
	// publication was unborn, while current readiness is authoritative.
	historical := j.snapshot(final.ID)
	if historical.Published == nil || historical.Published.HasHead {
		t.Fatalf("historical clone record was rewritten: %+v", historical.Published)
	}
}
