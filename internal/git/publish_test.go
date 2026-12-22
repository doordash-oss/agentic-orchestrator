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

package git

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
)

func TestLockContentionRecognizesGitLockDiagnostics(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		msg  string
		path string
		ok   bool
	}{
		{name: "index file exists", msg: "fatal: Unable to create '/repo/.git/index.lock': File exists.", path: "/repo/.git/index.lock", ok: true},
		{name: "ref cannot lock", msg: "fatal: cannot lock ref 'refs/heads/main': Unable to create '/repo/.git/refs/heads/main.lock': File exists.", path: "/repo/.git/refs/heads/main.lock", ok: true},
		{name: "packed refs could not lock", msg: "error: could not lock config file '/repo/.git/packed-refs.lock': File exists", path: "/repo/.git/packed-refs.lock", ok: true},
		{name: "case insensitive", msg: "FATAL: UNABLE TO CREATE '/repo/.git/HEAD.LOCK': FILE EXISTS", path: "/repo/.git/HEAD.LOCK", ok: true},
		{name: "unquoted retry only", msg: "cannot lock shallow.lock: file exists", ok: true},
		{name: "unrelated failure", msg: "fatal: not a git repository", ok: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			path, ok := lockContention([]byte(tt.msg))
			if ok != tt.ok || path != tt.path {
				t.Fatalf("lockContention(%q) = (%q, %v), want (%q, %v)", tt.msg, path, ok, tt.path, tt.ok)
			}
		})
	}
}

func TestResetToCommitClearsStaleIndexLock(t *testing.T) {
	repo := testutil.InitGitRepo(t)
	anchor := testutil.CommitFile(t, repo, "anchor.txt", "anchor\n", "anchor")
	testutil.CommitFile(t, repo, "later.txt", "later\n", "later")
	lockPath := strings.TrimSpace(string(mustGitOutput(t, repo, "rev-parse", "--git-path", "index.lock")))
	if !filepath.IsAbs(lockPath) {
		lockPath = filepath.Join(repo, lockPath)
	}
	if err := os.WriteFile(lockPath, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(lockPath, old, old); err != nil {
		t.Fatal(err)
	}

	mgr := NewWorktreeManager(t.TempDir())
	if err := mgr.ResetToCommit(repo, anchor); err != nil {
		t.Fatalf("ResetToCommit() error = %v, want stale lock recovered", err)
	}
	if _, err := os.Stat(lockPath); !os.IsNotExist(err) {
		t.Fatalf("stale lock still exists, stat error = %v", err)
	}
}

func TestResetToCommitPreservesFreshIndexLockAndReturnsTypedError(t *testing.T) {
	repo := testutil.InitGitRepo(t)
	anchor := testutil.CommitFile(t, repo, "anchor.txt", "anchor\n", "anchor")
	testutil.CommitFile(t, repo, "later.txt", "later\n", "later")
	lockPath := strings.TrimSpace(string(mustGitOutput(t, repo, "rev-parse", "--git-path", "index.lock")))
	if !filepath.IsAbs(lockPath) {
		lockPath = filepath.Join(repo, lockPath)
	}
	if err := os.WriteFile(lockPath, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	previousWindow, previousInitial, previousMax := indexLockRetryWindow, indexLockRetryInitialDelay, indexLockRetryMaxDelay
	indexLockRetryWindow = 30 * time.Millisecond
	indexLockRetryInitialDelay = time.Millisecond
	indexLockRetryMaxDelay = 5 * time.Millisecond
	t.Cleanup(func() {
		indexLockRetryWindow = previousWindow
		indexLockRetryInitialDelay = previousInitial
		indexLockRetryMaxDelay = previousMax
	})

	err := NewWorktreeManager(t.TempDir()).ResetToCommit(repo, anchor)
	var lockErr *gitLockContentionError
	if !errors.As(err, &lockErr) {
		t.Fatalf("ResetToCommit() error = %v, want *gitLockContentionError", err)
	}
	wantInfo, wantErr := os.Stat(lockPath)
	gotInfo, gotErr := os.Stat(lockErr.LockPath)
	if wantErr != nil || gotErr != nil || !os.SameFile(wantInfo, gotInfo) {
		t.Fatalf("lock path = %q, want same file as %q (stat errors %v, %v)", lockErr.LockPath, lockPath, gotErr, wantErr)
	}
	if _, err := os.Stat(lockPath); err != nil {
		t.Fatalf("fresh lock was removed: %v", err)
	}
}

func mustGitOutput(t *testing.T, dir string, args ...string) []byte {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func TestDiffSummary_MixedChanges(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	testutil.CreateBranch(t, repo, "feature/test")
	testutil.CommitFile(t, repo, "new.go", "package main\n", "add new file")

	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Changed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "untracked.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	diff, err := DiffSummary(repo, "main")
	if err != nil {
		t.Fatalf("DiffSummary: %v", err)
	}
	checks := []string{"new.go", "README.md", "untracked.txt", "+hello"}
	for _, want := range checks {
		if !strings.Contains(diff, want) {
			t.Errorf("DiffSummary() missing %q in:\n%s", want, diff)
		}
	}
}

func TestDiffSummary_NoChanges(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	testutil.CreateBranch(t, repo, "feature/test")

	if _, err := DiffSummary(repo, "main"); err == nil {
		t.Fatal("expected error for no changes")
	}
}

func TestBranchDiffPreviews_UpdateAndAdd(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	testutil.CreateBranch(t, repo, "feature/test")

	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Changed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "new.txt"), []byte("hello\nworld\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	previews, err := BranchDiffPreviews(repo, "main")
	if err != nil {
		t.Fatalf("BranchDiffPreviews: %v", err)
	}
	if len(previews) != 2 {
		t.Fatalf("len(previews) = %d, want 2", len(previews))
	}
	if previews[0].Path != "README.md" || previews[0].Operation != "update" {
		t.Errorf("preview[0] = %+v, want README.md update", previews[0])
	}
	if previews[1].Path != "new.txt" || previews[1].Operation != "add" {
		t.Errorf("preview[1] = %+v, want new.txt add", previews[1])
	}
	if previews[1].AddedLines != 2 {
		t.Errorf("new.txt AddedLines = %d, want 2", previews[1].AddedLines)
	}
	if !strings.Contains(previews[1].Patch, "+hello") {
		t.Errorf("new.txt patch = %q, want added content", previews[1].Patch)
	}
}

func TestBranchDiffPreviews_NestedUntrackedFiles(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	testutil.CommitFile(t, repo, ".gitignore", "*.tmp\n", "ignore temporary files")
	testutil.CreateBranch(t, repo, "feature/test")
	if err := os.MkdirAll(filepath.Join(repo, "new dir", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"new dir/a.txt", "new dir/sub/b.txt", "new dir/ignored.tmp", "with spaces.txt"} {
		if err := os.WriteFile(filepath.Join(repo, name), []byte(name+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	previews, err := BranchDiffPreviews(repo, "main")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"new dir/a.txt", "new dir/sub/b.txt", "with spaces.txt"}
	if len(previews) != len(want) {
		t.Fatalf("previews = %+v, want %v", previews, want)
	}
	for i, name := range want {
		p := previews[i]
		if p.Path != name || p.Operation != "add" || !strings.Contains(p.Patch, "+"+name) {
			t.Errorf("preview for %q = %+v", name, p)
		}
	}
}

func TestBranchDiffPreviews_NestedSymlink(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	if err := os.Mkdir(filepath.Join(repo, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../README.md", filepath.Join(repo, "dir", "link")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	previews, err := BranchDiffPreviews(repo, "main")
	if err != nil {
		t.Fatal(err)
	}
	if len(previews) != 1 || !strings.HasSuffix(previews[0].Patch, "+../README.md") {
		t.Fatalf("want the link target path in the preview, got %+v", previews)
	}
}

func TestBranchDiffPreviews_LiteralPaths(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	runGit(t, repo, "config", "core.quotePath", "true")
	names := []string{"[id].txt", "i.txt", "東京.txt"}
	for _, name := range names {
		testutil.CommitFile(t, repo, name, "original\n", "add file")
	}
	testutil.CreateBranch(t, repo, "feature/test")
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(repo, name), []byte(name+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	previews, err := BranchDiffPreviews(repo, "main")
	if err != nil {
		t.Fatal(err)
	}
	if len(previews) != len(names) {
		t.Fatalf("previews = %+v, want %v", previews, names)
	}
	for i, name := range names {
		p := previews[i]
		if p.Path != name || p.AddedLines != 1 || !strings.Contains(p.Patch, "+"+name) {
			t.Errorf("preview for %q = %+v", name, p)
		}
		single, err := SingleFileDiffPreview(repo, "main", name)
		if err != nil || single == nil || single.Fingerprint != p.Fingerprint {
			t.Errorf("single preview for %q = %+v, %v; want %+v", name, single, err, p)
		}
	}
}

func TestBranchDiffPreviews_CommittedFeatureChange(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	testutil.CreateBranch(t, repo, "feature/test")
	testutil.CommitFile(t, repo, "README.md", "# Feature change\n", "feature change on feature branch")

	previews, err := BranchDiffPreviews(repo, "main")
	if err != nil {
		t.Fatalf("BranchDiffPreviews: %v", err)
	}
	if len(previews) != 1 {
		t.Fatalf("len(previews) = %d, want 1 (committed feature change vs main)", len(previews))
	}
	if previews[0].Path != "README.md" {
		t.Fatalf("preview[0].Path = %q, want README.md", previews[0].Path)
	}
	if previews[0].Operation != "update" {
		t.Errorf("preview[0].Operation = %q, want update (modified vs main)", previews[0].Operation)
	}
	if previews[0].AddedLines == 0 {
		t.Errorf("README.md AddedLines = %d, want > 0", previews[0].AddedLines)
	}
}

func TestBranchDiffPreviews_UsesRemoteTrackingBaseWhenLocalBaseIsStale(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	remote := testutil.InitBareRemote(t, repo)

	testutil.CreateBranch(t, repo, "upstream-main")
	testutil.CommitFile(t, repo, "upstream.txt", "already merged\n", "advance remote main")
	testutil.SimulatePush(t, repo, remote, "upstream-main", "main")

	runGit(t, repo, "checkout", "-b", "feature/test", "origin/main")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "feature.txt"), []byte("feature only\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "README.md", "feature.txt")

	previews, err := BranchDiffPreviews(repo, "main")
	if err != nil {
		t.Fatalf("BranchDiffPreviews: %v", err)
	}
	if len(previews) != 2 {
		t.Fatalf("len(previews) = %d, want 2 feature changes: %+v", len(previews), previews)
	}
	for _, preview := range previews {
		if preview.Path == "upstream.txt" {
			t.Fatalf("previews include change already present on origin/main: %+v", previews)
		}
	}
}

func TestBranchDiffPreviews_DeleteAndRename(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping rename/delete diff preview extended regression in short mode")
	}
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	testutil.CommitFile(t, repo, "delete.txt", "gone\n", "add delete target on main")
	testutil.CommitFile(t, repo, "rename.txt", "same\n", "add rename target on main")
	testutil.CreateBranch(t, repo, "feature/test")

	if err := os.Remove(filepath.Join(repo, "delete.txt")); err != nil {
		t.Fatal(err)
	}
	mv := exec.Command("git", "-C", repo, "mv", "rename.txt", "renamed.txt")
	if out, err := mv.CombinedOutput(); err != nil {
		t.Fatalf("git mv: %s: %v", string(out), err)
	}
	runGit(t, repo, "add", "delete.txt", "renamed.txt")

	previews, err := BranchDiffPreviews(repo, "main")
	if err != nil {
		t.Fatalf("BranchDiffPreviews: %v", err)
	}

	var sawDelete, sawRename bool
	for _, preview := range previews {
		switch preview.Path {
		case "delete.txt":
			sawDelete = preview.Operation == "delete"
		case "renamed.txt":
			sawRename = preview.Operation == "rename" && preview.OldPath == "rename.txt"
		}
	}
	if !sawDelete {
		t.Fatalf("expected delete preview, got %+v", previews)
	}
	if !sawRename {
		t.Fatalf("expected rename preview, got %+v", previews)
	}
}

func TestSingleFileDiffPreviewVariants(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping repeated single-file diff preview variants in short mode")
	}

	tests := []struct {
		name      string
		path      string
		setup     func(t *testing.T, repo string)
		wantNil   bool
		wantPatch string
	}{
		{
			name: "update",
			path: "README.md",
			setup: func(t *testing.T, repo string) {
				t.Helper()
				testutil.CreateBranch(t, repo, "feature/test")
				if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Changed\nNew line\n"), 0o644); err != nil {
					t.Fatal(err)
				}
			},
			wantPatch: "+# Changed",
		},
		{
			name: "new file",
			path: "new.txt",
			setup: func(t *testing.T, repo string) {
				t.Helper()
				testutil.CreateBranch(t, repo, "feature/test")
				if err := os.WriteFile(filepath.Join(repo, "new.txt"), []byte("hello\nworld\n"), 0o644); err != nil {
					t.Fatal(err)
				}
			},
			wantPatch: "+hello",
		},
		{
			name:    "no changes",
			path:    "README.md",
			setup:   func(t *testing.T, repo string) {},
			wantNil: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			repo := testutil.InitGitRepo(t)
			tt.setup(t, repo)

			preview, err := SingleFileDiffPreview(repo, "main", tt.path)
			if err != nil {
				t.Fatalf("SingleFileDiffPreview(%q) error = %v", tt.path, err)
			}
			if tt.wantNil {
				if preview != nil {
					t.Fatalf("SingleFileDiffPreview(%q) = %+v, want nil", tt.path, preview)
				}
				return
			}
			if preview == nil {
				t.Fatalf("SingleFileDiffPreview(%q) = nil, want preview", tt.path)
			}
			if preview.Path != tt.path {
				t.Errorf("SingleFileDiffPreview(%q).Path = %q, want %q", tt.path, preview.Path, tt.path)
			}
			if preview.AddedLines == 0 {
				t.Errorf("SingleFileDiffPreview(%q).AddedLines = %d, want > 0", tt.path, preview.AddedLines)
			}
			if !strings.Contains(preview.Patch, tt.wantPatch) {
				t.Errorf("SingleFileDiffPreview(%q).Patch = %q, want %q", tt.path, preview.Patch, tt.wantPatch)
			}
		})
	}
}

func TestCommitAllAndGetHead_CommitsChangesAndReturnsFullSHA(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	if err := os.WriteFile(filepath.Join(repo, "file.txt"), []byte("content\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	sha, err := CommitAllAndGetHead(repo, "test commit with sha")
	if err != nil {
		t.Fatalf("CommitAllAndGetHead: %v", err)
	}
	if len(sha) != 40 {
		t.Fatalf("sha length = %d, want full 40-char SHA: %q", len(sha), sha)
	}
	out, err := exec.Command("git", "-C", repo, "rev-parse", "HEAD").CombinedOutput()
	if err != nil {
		t.Fatalf("rev-parse HEAD: %v\n%s", err, out)
	}
	if got := strings.TrimSpace(string(out)); got != sha {
		t.Errorf("returned SHA = %q, HEAD = %q", sha, got)
	}
	if HasUncommittedChanges(repo) {
		t.Error("expected clean working tree after CommitAllAndGetHead")
	}
}

func TestCommitAllAndGetHead_NoChangesReturnsExistingHead(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	before, err := exec.Command("git", "-C", repo, "rev-parse", "HEAD").CombinedOutput()
	if err != nil {
		t.Fatalf("rev-parse before: %v\n%s", err, before)
	}

	sha, err := CommitAllAndGetHead(repo, "no changes")
	if err != nil {
		t.Fatalf("CommitAllAndGetHead with clean tree: %v", err)
	}
	if sha != strings.TrimSpace(string(before)) {
		t.Errorf("sha = %q, want existing HEAD %q", sha, strings.TrimSpace(string(before)))
	}
}

func TestCommitAllAndGetHeadRetriesTransientIndexLock(t *testing.T) {
	t.Parallel()

	repo := testutil.InitGitRepo(t)
	if err := os.WriteFile(filepath.Join(repo, "file.txt"), []byte("content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	lockOutput, err := exec.Command("git", "-C", repo, "rev-parse", "--git-path", "index.lock").CombinedOutput()
	if err != nil {
		t.Fatalf("resolve index lock path: %v\n%s", err, lockOutput)
	}
	lockPath := strings.TrimSpace(string(lockOutput))
	if !filepath.IsAbs(lockPath) {
		lockPath = filepath.Join(repo, lockPath)
	}
	if err := os.WriteFile(lockPath, []byte("transient test lock\n"), 0o644); err != nil {
		t.Fatalf("create transient index lock: %v", err)
	}

	lockReleased := make(chan struct{})
	go func() {
		defer close(lockReleased)
		timer := time.NewTimer(75 * time.Millisecond)
		defer timer.Stop()
		<-timer.C
		_ = os.Remove(lockPath)
	}()
	t.Cleanup(func() { <-lockReleased })

	sha, err := CommitAllAndGetHead(repo, "commit after transient lock")
	if err != nil {
		t.Fatalf("CommitAllAndGetHead() error = %v, want transient index lock retried", err)
	}
	if len(sha) != 40 {
		t.Fatalf("CommitAllAndGetHead() SHA = %q, want full SHA", sha)
	}
}

func TestCreatePRUsesOriginRemoteAndDraftFlag(t *testing.T) {
	repo, _ := testutil.InitPublishReadyGitRepo(t)
	runGit(t, repo, "remote", "set-url", "origin", "https://github.com/acme/widgets.git")

	fake := testutil.InstallFakeGitHubAPI(t)
	var gotHead string
	var gotDraft bool
	fake.Mux.HandleFunc("/repos/acme/widgets/pulls", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var payload struct {
			Head  string `json:"head"`
			Draft bool   `json:"draft"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("decoding request body: %v", err)
		}
		gotHead, gotDraft = payload.Head, payload.Draft
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"html_url":"https://github.com/acme/widgets/pull/9"}`)
	})

	prURL, err := CreatePR(repo, "feature/x", "title", "body", true, "main")
	if err != nil {
		t.Fatalf("CreatePR() error = %v", err)
	}
	if prURL != "https://github.com/acme/widgets/pull/9" {
		t.Errorf("CreatePR() = %q, want the created PR URL", prURL)
	}
	if gotHead != "feature/x" {
		t.Errorf("request head = %q, want feature/x", gotHead)
	}
	if !gotDraft {
		t.Error("request draft = false, want true")
	}
}
