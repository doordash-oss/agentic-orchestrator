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

// Package verification provides the session-scoped, verification-only GitHub
// capability. It never updates a regular feature branch or publishes a PR.
package verification

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/git"
)

type Receipt struct {
	Progress              *Progress `json:"progress,omitempty"`
	Repository            string    `json:"repository"`
	Branch                string    `json:"branch"`
	SHA                   string    `json:"sha"`
	Tree                  string    `json:"tree"`
	CancellationRequested int64     `json:"cancellation_requested,omitempty"`
}

var (
	githubOrigin = regexp.MustCompile(`^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+)/?$`)
	featureID    = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
	objectID     = regexp.MustCompile(`^[0-9a-f]{40}$`)
)

// Origins pins the local clone's exact repository identity only on opt-in.
// No remote requests, credentials or writes are needed to grant access.
func Origins(f *feature.Feature) (map[string]string, error) {
	if f.IsChild() || !featureID.MatchString(f.ID) || len(f.Repos) == 0 {
		return nil, errors.New("remote verification requires a top-level feature with a GitHub repository")
	}
	pins := make(map[string]string)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, r := range f.Repos {
		origin, err := originName(ctx, r.Path)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", r.Name, err)
		}
		pins[r.Name] = origin
	}
	return pins, nil
}

func originName(ctx context.Context, path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", errors.New("repository path must be absolute")
	}
	var name string
	for _, args := range [][]string{{"remote", "get-url", "--all", "origin"}, {"remote", "get-url", "--push", "--all", "origin"}} {
		cmd := exec.CommandContext(ctx, "git", args...)
		cmd.Dir = path
		out, err := cmd.Output()
		parts := githubOrigin.FindStringSubmatch(strings.TrimSpace(string(out)))
		if err != nil || parts == nil {
			return "", errors.New("a single GitHub.com origin is required for remote verification")
		}
		slug := strings.TrimSuffix(parts[1], ".git")
		if base := filepath.Base(slug); base == "." || base == ".." || strings.HasSuffix(slug, "/") || name != "" && name != slug {
			return "", errors.New("invalid or mismatched GitHub origin and push URL")
		}
		name = slug
	}
	return name, nil
}

// Load is the only feature store operation required for verification.
type Load func(string) (*feature.Feature, error)

func eligible(f *feature.Feature, run int, status feature.Status, repo string) (feature.FeatureRepo, error) {
	if !f.AllowsRemoteVerification() || !featureID.MatchString(f.ID) || f.ActiveRun != run || f.Status != status ||
		(status != feature.StatusImplementing && status != feature.StatusFinalReviewing) {
		return feature.FeatureRepo{}, errors.New("remote verification unavailable in this run or session")
	}
	branch := "verification/" + f.ID
	for _, r := range f.Repos {
		if r.Name == repo && f.VerificationOrigins[repo] != "" && filepath.IsAbs(r.WorktreePath) &&
			branch != r.BaseBranch && branch != r.Branch {
			return r, nil
		}
	}
	return feature.FeatureRepo{}, errors.New("repository does not have an eligible feature worktree")
}

func verify(ctx context.Context, load Load, initial *feature.Feature, repo string, cancelID, statusID int64) (Receipt, error) {
	pin := initial.VerificationOrigins[repo]
	authorize := func() (feature.FeatureRepo, error) {
		current, err := load(initial.ID)
		if err != nil || current.ID != initial.ID || current.VerificationOrigins[repo] != pin {
			return feature.FeatureRepo{}, errors.New("remote verification grant missing or changed")
		}
		return eligible(current, initial.ActiveRun, initial.Status, repo)
	}
	r, err := authorize()
	if err != nil {
		return Receipt{}, err
	}
	unlock, ok := git.LockRepositoryUntil(ctx, r.Path)
	if !ok {
		return Receipt{}, errors.New("repository is busy")
	}
	defer unlock()
	base, baseOK := git.ResolveRepoIdentity(r.Path)
	work, workOK := git.ResolveRepoIdentity(r.WorktreePath)
	path, err := filepath.EvalSymlinks(r.WorktreePath)
	if err != nil || !baseOK || !workOK || work.Path != path || base.Path == work.Path || base.CommonDir != work.CommonDir {
		return Receipt{}, errors.New("expected a linked feature worktree belonging to the approved repository")
	}
	validate := func() error {
		next, err := authorize()
		if err != nil || next.Path != r.Path || next.WorktreePath != r.WorktreePath {
			return errors.New("remote verification permission or worktree changed")
		}
		for _, p := range []string{r.Path, r.WorktreePath} {
			origin, err := originName(ctx, p)
			if err != nil || origin != pin {
				return errors.New("verification origin changed since opt-in")
			}
		}
		return nil
	}
	if err = validate(); err != nil {
		return Receipt{}, err
	}
	sn := snapshot{ctx: ctx, worktree: path, remote: "https://github.com/" + pin + ".git", branch: "verification/" + initial.ID}
	if statusID != 0 {
		return sn.runStatus(pin, statusID, validate)
	}
	if cancelID != 0 {
		return sn.cancelRun(pin, cancelID, validate)
	}
	receipt, err := sn.publish(validate)
	if err != nil {
		return Receipt{}, err
	}
	receipt.Repository = pin
	log.Printf("feature %s: remote verification %s %s %s tree %s", initial.ID, pin, receipt.Branch, receipt.SHA, receipt.Tree)
	return receipt, nil
}

type snapshot struct {
	ctx                           context.Context
	worktree, dir, remote, branch string
}

// All mutations happen in an isolated temporary repository. In particular,
// no worktree hooks, filter drivers, alternative push URLs, tags, local
// commits, staging area or local tracking refs participate in the push.
func (s snapshot) git(dir string, input []byte, args ...string) (string, error) {
	cmd := exec.CommandContext(s.ctx, "git", append([]string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "http.followRedirects=false", "-c", "credential.helper=!gh auth git-credential"}, args...)...)
	cmd.Dir = dir
	cmd.WaitDelay = time.Second
	for _, pair := range os.Environ() {
		if !strings.HasPrefix(pair, "GIT_") {
			cmd.Env = append(cmd.Env, pair)
		}
	}
	// The sole worktree read must honor the user's core.excludesFile.
	if dir == s.dir {
		cmd.Env = append(cmd.Env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null")
	} else if custom, ok := os.LookupEnv("GIT_CONFIG_GLOBAL"); ok {
		cmd.Env = append(cmd.Env, "GIT_CONFIG_GLOBAL="+custom)
	}
	cmd.Env = append(cmd.Env, "GIT_TERMINAL_PROMPT=0", "GIT_LITERAL_PATHSPECS=1",
		"GIT_AUTHOR_NAME=Agentico", "GIT_AUTHOR_EMAIL=agentico@localhost", "GIT_COMMITTER_NAME=Agentico", "GIT_COMMITTER_EMAIL=agentico@localhost")
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("verification git %s failed: %w", args[0], err)
	}
	return strings.TrimSuffix(string(out), "\n"), nil
}

var excluded = regexp.MustCompile(`(?i)^(?:phase_complete|progress\.md|verification-report\.yaml|review-feedback\.md|meta\.yaml)$|(^|/)(?:\.env(?:\..*)?|\.agentico|\.agentic-orchestrator|\.claude|\.codex|\.ssh|\.gnupg|\.aws|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|ecdsa|ed25519)|credentials(?:\..*)?|secrets?(?:\..*)?|.*\.(?:pem|key|p8|p12|pfx|mobileprovision|keystore|jks))(/|$)`)

func (s snapshot) tree() (string, error) {
	names, err := s.git(s.worktree, nil, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return "", err
	}
	var files bytes.Buffer
	for _, name := range strings.Split(names, "\x00") {
		if name == "" || excluded.MatchString(name) {
			continue
		}
		info, err := os.Lstat(filepath.Join(s.worktree, name))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || (!info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0) {
			return "", fmt.Errorf("unsupported path in verification snapshot %q", name)
		}
		files.WriteString(name)
		files.WriteByte(0)
	}
	if files.Len() == 0 {
		return "", errors.New("empty verification snapshot")
	}
	if _, err = s.git(s.dir, files.Bytes(), "--work-tree="+s.worktree, "add", "--pathspec-from-file=-", "--pathspec-file-nul"); err != nil {
		return "", err
	}
	return s.git(s.dir, nil, "write-tree")
}

func (s snapshot) branchTip() (string, error) {
	ref := "refs/heads/" + s.branch
	refs, err := s.git(s.dir, nil, "ls-remote", "--symref", s.remote, "HEAD", ref)
	if err != nil {
		return "", err
	}
	var head, prev string
	for _, line := range strings.Split(refs, "\n") {
		sha, name, _ := strings.Cut(line, "\t")
		if name == "HEAD" && strings.HasPrefix(sha, "ref: refs/heads/") {
			head = strings.TrimPrefix(sha, "ref: ")
		}
		if name == ref {
			prev = sha
		}
	}
	if head == "" || head == ref {
		return "", errors.New("cannot verify onto the default branch or a remote with no identifiable default")
	}
	return prev, nil
}

func (s snapshot) publish(validate func() error) (Receipt, error) {
	dir, err := os.MkdirTemp("", "agentico-snapshot-")
	if err != nil {
		return Receipt{}, err
	}
	defer os.RemoveAll(dir)
	s.dir = dir
	if _, err = s.git(dir, nil, "init", "-q", "--template=", "--initial-branch=snapshot"); err != nil {
		return Receipt{}, err
	}
	tree, err := s.tree()
	if err != nil {
		return Receipt{}, err
	}
	ref := "refs/heads/" + s.branch
	prev, err := s.branchTip()
	if err != nil {
		return Receipt{}, err
	}
	marker := "Agentico verification " + s.branch
	args := []string{"commit-tree", tree, "-m", marker, "-m", rand.Text()}
	if prev != "" {
		if !objectID.MatchString(prev) {
			return Receipt{}, errors.New("bad verification ref")
		}
		if _, err = s.git(dir, nil, "fetch", "--no-tags", "--depth=1", s.remote, ref); err != nil {
			return Receipt{}, err
		}
		message, err := s.git(dir, nil, "show", "-s", "--format=%s", prev)
		if err != nil || message != marker {
			return Receipt{}, errors.New("verification branch has an unrelated tip")
		}
		args = append(args, "-p", prev)
	}
	sha, err := s.git(dir, nil, args...)
	if err != nil {
		return Receipt{}, err
	}
	if err = validate(); err != nil {
		return Receipt{}, err
	}
	// No force, upstream tracking, local branch changes or additional refs.
	if _, err = s.git(dir, nil, "push", "--no-follow-tags", s.remote, sha+":"+ref); err != nil {
		return Receipt{}, fmt.Errorf("%w (check GitHub Actions workflow and repository write permissions)", err)
	}
	return Receipt{SHA: sha, Tree: tree, Branch: s.branch}, nil
}
