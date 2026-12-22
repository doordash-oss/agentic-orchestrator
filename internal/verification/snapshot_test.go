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

package verification

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

func TestSessionLocalVerification(t *testing.T) {
	dir := t.TempDir()
	remote := filepath.Join(dir, "mirror")
	source := filepath.Join(dir, "clone")
	work := filepath.Join(dir, "feature")
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	// Redirect only the approved push endpoint to our bare repo. The test
	// binary refuses network transports even if the supplied URL changes.
	script := "#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\ncase \" $* \" in *\" remote get-url \"*) exec \"$TEST_GIT\" \"$@\" ;; esac\nexec \"$TEST_GIT\" -c \"url.file://$TEST_REMOTE.insteadOf=https://github.com/team/sample.git\" \"$@\"\n"
	t.Setenv("TEST_GIT", gitBin)
	t.Setenv("TEST_REMOTE", remote)
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(dir, "globalconfig"))
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	run := func(path string, args ...string) string {
		cmd := exec.Command(gitBin, append([]string{"-C", path}, args...)...)
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %s: %v %s", args[0], err, output)
		}
		return strings.TrimSpace(string(output))
	}
	write := func(path, value string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0700); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(dir, "exclude"), "global-ignored\n")
	run(dir, "config", "--global", "core.excludesfile", filepath.Join(dir, "exclude"))
	run(dir, "init", "--bare", "-b", "main", remote)
	run(dir, "init", "-b", "main", source)
	run(source, "config", "user.name", "Tester")
	run(source, "config", "user.email", "tester@example.invalid")
	write(filepath.Join(source, "tracked"), "old")
	write(filepath.Join(source, "deleted"), "deleted")
	write(filepath.Join(source, ".gitignore"), "ignored\n")
	run(source, "add", ".")
	run(source, "commit", "-m", "base")
	main := run(source, "rev-parse", "HEAD")
	run(source, "push", remote, "main")
	run(source, "remote", "add", "origin", "https://github.com/team/sample.git")
	run(source, "worktree", "add", "-b", "feature/example", work)
	write(filepath.Join(work, "tracked"), "staged")
	run(work, "add", "tracked")
	write(filepath.Join(work, "tracked"), "actual")
	if err := os.Remove(filepath.Join(work, "deleted")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"new file", "ignored", "global-ignored", ".env.local", "signing.p12", ".agentico/run.json", "progress.md", ".github/workflows/verify.yml"} {
		write(filepath.Join(work, name), "new")
	}
	write(filepath.Join(source, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 99\n")
	write(filepath.Join(dir, "git"), script)
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	before := run(work, "status", "--porcelain")
	f := &feature.Feature{ID: "abc123", Status: feature.StatusImplementing, ActiveRun: 1,
		Repos: []feature.FeatureRepo{{Name: "local", Path: source, WorktreePath: work, Branch: "feature/example", BaseBranch: "main"}}}
	f.VerificationOrigins, err = Origins(f)
	if err != nil {
		t.Fatal(err)
	}
	var state atomic.Pointer[feature.Feature]
	state.Store(f)
	session, stop, err := Serve(func(id string) (*feature.Feature, error) { return state.Load(), nil }, f)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	for _, sessionID := range []string{"", session + "wrong"} {
		if err := Request(sessionID, "local", io.Discard); err == nil {
			t.Fatal("unexpected access without capability")
		}
	}
	deny := func(repo, match string) {
		t.Helper()
		if err := Request(session, repo, io.Discard); err == nil || !strings.Contains(err.Error(), match) {
			t.Fatalf("want %q failure, got %v", match, err)
		}
	}
	deny("local --force", "eligible")
	deny("../clone", "eligible")
	push := func() Receipt {
		t.Helper()
		var b bytes.Buffer
		if err := Request(session, "local", &b); err != nil {
			t.Fatal(err)
		}
		var receipt Receipt
		if err := json.Unmarshal(b.Bytes(), &receipt); err != nil {
			t.Fatal(err)
		}
		if receipt.Repository != "team/sample" || receipt.Branch != "verification/abc123" ||
			receipt.SHA != run(remote, "rev-parse", receipt.Branch) || receipt.Tree != run(remote, "rev-parse", receipt.Branch+"^{tree}") {
			t.Fatalf("invalid receipt: %+v", receipt)
		}
		return receipt
	}
	first := push()
	if got := run(remote, "ls-tree", "-r", "--name-only", first.SHA); got != ".github/workflows/verify.yml\n.gitignore\nnew file\ntracked" {
		t.Fatalf("unexpected files: %s", got)
	}
	if run(remote, "show", first.SHA+":tracked") != "actual" || run(work, "show", ":tracked") != "staged" {
		t.Fatal("snapshot or index wrong")
	}
	second := push()
	if second.SHA == first.SHA || first.Tree != second.Tree {
		t.Fatal("unchanged QA rerun needs a new SHA but same tree")
	}
	write(filepath.Join(work, "new file"), "fix")
	third := push()
	if third.Tree == first.Tree || run(remote, "rev-list", "--count", third.SHA) != "3" {
		t.Fatal("unexpected history")
	}
	if main != run(remote, "rev-parse", "main") || main != run(work, "rev-parse", "HEAD") || run(work, "status", "--porcelain") != before {
		t.Fatal("other state changed")
	}
	// Exercise both sides of the socket with a real isolated Git history.
	// The fake gh only accepts the exact pinned reads and one cancellation.
	testCancellation(t, session, dir, first, third)
	if got := run(remote, "rev-parse", third.Branch); got != third.SHA {
		t.Fatal("cancellation created a new snapshot")
	}
	run(remote, "symbolic-ref", "HEAD", "refs/heads/"+third.Branch)
	deny("local", "default branch")
	run(remote, "symbolic-ref", "HEAD", "refs/heads/main")
	run(remote, "update-ref", "refs/heads/"+third.Branch, main)
	deny("local", "unrelated tip")
	run(source, "remote", "set-url", "origin", "git@github.com:another/target.git")
	deny("local", "origin changed")
	if err := Cancel(session, "local", 13, io.Discard); err == nil || !strings.Contains(err.Error(), "origin changed") {
		t.Fatalf("cancel after origin change: %v", err)
	}
	revoked := *f
	revoked.VerificationOrigins = nil
	state.Store(&revoked)
	deny("local", "grant missing")
	if err := Cancel(session, "local", 13, io.Discard); err == nil || !strings.Contains(err.Error(), "grant missing") {
		t.Fatalf("cancel with revoked grant: %v", err)
	}
	stop()
	if err := Cancel(session, "local", 13, io.Discard); err == nil {
		t.Fatal("cancel with expired session")
	}
	if err := Request(session, "local", io.Discard); err == nil {
		t.Fatal("expired verification session accepted")
	}
}
