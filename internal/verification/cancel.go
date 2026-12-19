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
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

type actionsRepo struct {
	ID       int64
	FullName string `json:"full_name"`
}

type actionsRun struct {
	ID                  int64
	Workflow            int64 `json:"workflow_id"`
	Number              int64 `json:"run_number"`
	Attempt             int   `json:"run_attempt"`
	Event, Status, Path string
	Branch              string      `json:"head_branch"`
	SHA                 string      `json:"head_sha"`
	Repo                actionsRepo `json:"repository"`
	HeadRepo            actionsRepo `json:"head_repository"`
	Commit              struct {
		ID, Message       string
		Tree              string `json:"tree_id"`
		Author, Committer struct{ Name, Email string }
	} `json:"head_commit"`
}

// Bind both runs to the pinned origin, dedicated branch and isolated push
// format. In particular a PR from a similarly named fork is never eligible.
func (r actionsRun) matches(pin, branch string) bool {
	actor := r.Commit.Author
	return r.ID > 0 && r.Workflow > 0 && r.Number > 0 && r.Event == "push" &&
		r.Repo.ID > 0 && r.HeadRepo == r.Repo && strings.EqualFold(r.Repo.FullName, pin) &&
		r.Branch == branch && strings.HasPrefix(r.Path, ".github/workflows/") &&
		objectID.MatchString(r.SHA) && r.Commit.ID == r.SHA && objectID.MatchString(r.Commit.Tree) &&
		actor == r.Commit.Committer && actor.Name == "Agentico" && actor.Email == "agentico@localhost" &&
		strings.HasPrefix(r.Commit.Message, "Agentico verification "+branch+"\n\n")
}

func (s snapshot) actionsAPI(method, path string, result any) error {
	cmd := exec.CommandContext(s.ctx, "gh", "api", "--hostname", "github.com", "--method", method, path)
	cmd.Dir = s.dir
	cmd.WaitDelay = 3 * time.Second
	data, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("GitHub Actions %s failed: %w", method, err)
	}
	if result != nil {
		return json.Unmarshal(data, result)
	}
	return nil
}

func (s snapshot) cancelRun(pin string, id int64, validate func() error) (Receipt, error) {
	// Use the same isolated Git environment and repository lock as publishing.
	dir, err := os.MkdirTemp("", "agentico-cancel-")
	if err != nil {
		return Receipt{}, err
	}
	defer os.Remove(dir)
	s.dir = dir
	prefix := "repos/" + pin + "/actions/"
	path := prefix + "runs/" + strconv.FormatInt(id, 10)
	var target actionsRun
	if err = s.actionsAPI("GET", path, &target); err != nil {
		return Receipt{}, err
	}
	if !target.matches(pin, s.branch) || target.ID != id || target.Attempt != 1 {
		return Receipt{}, errors.New("not an original verification run for this feature")
	}
	switch target.Status {
	case "queued", "in_progress", "waiting", "pending", "requested":
	default:
		return Receipt{}, errors.New("verification run is not active")
	}
	tip, err := s.branchTip()
	if err != nil {
		return Receipt{}, err
	}
	if !objectID.MatchString(tip) || tip == target.SHA {
		return Receipt{}, errors.New("cannot cancel the current verification snapshot")
	}
	var newer struct {
		Runs []actionsRun `json:"workflow_runs"`
	}
	query := fmt.Sprintf("%sworkflows/%d/runs?head_sha=%s&event=push", prefix, target.Workflow, tip)
	if err = s.actionsAPI("GET", query, &newer); err != nil {
		return Receipt{}, err
	}
	if len(newer.Runs) != 1 || !target.supersededBy(newer.Runs[0], pin, tip) {
		return Receipt{}, errors.New("no unique newer verification for this workflow at the branch tip")
	}
	// A branch name alone cannot establish that an old push belongs to
	// this history. A recreated or force-replaced branch must fail closed.
	var comparison struct {
		Status    string
		MergeBase struct{ SHA string } `json:"merge_base_commit"`
	}
	if err = s.actionsAPI("GET", "repos/"+pin+"/compare/"+target.SHA+"..."+tip+"?per_page=1", &comparison); err != nil {
		return Receipt{}, err
	}
	if comparison.Status != "ahead" || comparison.MergeBase.SHA != target.SHA {
		return Receipt{}, errors.New("verification run is outside the current snapshot history")
	}
	// If the branch moved during the lookup, re-evaluate on a fresh request.
	latest, err := s.branchTip()
	if err != nil {
		return Receipt{}, err
	}
	if latest != tip {
		return Receipt{}, errors.New("verification branch changed during cancellation")
	}
	if err = validate(); err != nil {
		return Receipt{}, err
	}
	if err = s.actionsAPI("POST", path+"/cancel", nil); err != nil {
		return Receipt{}, err
	}
	log.Printf("remote verification cancellation requested for %s %s run %d superseded by %s", pin, s.branch, id, tip)
	return Receipt{Repository: pin, Branch: s.branch, SHA: target.SHA, Tree: target.Commit.Tree, CancellationRequested: id}, nil
}

func (r actionsRun) supersededBy(next actionsRun, pin, tip string) bool {
	return next.matches(pin, r.Branch) && next.Repo.ID == r.Repo.ID && next.SHA == tip &&
		next.Workflow == r.Workflow && next.Path == r.Path && next.Number > r.Number && next.ID != r.ID
}
