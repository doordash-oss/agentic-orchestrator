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
	"errors"
	"fmt"
	"os"
	"time"
)

// Progress is advisory. Only the workflow conclusion and final evidence can
// establish verification. An old step start alone cannot diagnose a hang.
type Progress struct {
	RunID      int64         `json:"run_id"`
	Workflow   string        `json:"workflow"`
	Status     string        `json:"status"`
	Conclusion string        `json:"conclusion,omitempty"`
	Jobs       []JobProgress `json:"jobs"`
	Artifacts  []string      `json:"artifacts"`
	Truncated  bool          `json:"truncated,omitempty"`
}

type JobProgress struct {
	ID           int64      `json:"id"`
	Name         string     `json:"name"`
	Status       string     `json:"status"`
	Conclusion   string     `json:"conclusion,omitempty"`
	Active       string     `json:"active_step,omitempty"`
	Started      *time.Time `json:"step_started_at,omitempty"`
	FirstFailure string     `json:"first_unsuccessful_step,omitempty"`
	Finished     int        `json:"finished_steps"`
	Total        int        `json:"total_steps"`
}

type actionsJob struct {
	ID                       int64
	RunID                    int64  `json:"run_id"`
	SHA                      string `json:"head_sha"`
	Attempt                  int    `json:"run_attempt"`
	Name, Status, Conclusion string
	Steps                    []struct {
		Name, Status, Conclusion string
		Started                  *time.Time `json:"started_at"`
	}
}

func (j actionsJob) progress() JobProgress {
	out := JobProgress{ID: j.ID, Name: j.Name, Status: j.Status, Conclusion: j.Conclusion, Total: len(j.Steps)}
	for _, step := range j.Steps {
		switch step.Status {
		case "in_progress":
			out.Active, out.Started = step.Name, step.Started
		case "completed":
			out.Finished++
			switch step.Conclusion {
			case "success", "skipped", "neutral":
			default:
				if out.FirstFailure == "" {
					out.FirstFailure = step.Name
				}
			}
		}
	}
	return out
}

func (s snapshot) runStatus(pin string, id int64, validate func() error) (Receipt, error) {
	dir, err := os.MkdirTemp("", "agentico-progress-")
	if err != nil {
		return Receipt{}, err
	}
	defer os.RemoveAll(dir)
	s.dir = dir
	path := fmt.Sprintf("repos/%s/actions/runs/%d", pin, id)
	var run struct {
		actionsRun
		Conclusion string
	}
	if err = s.actionsAPI("GET", path, &run); err != nil {
		return Receipt{}, err
	}
	if run.ID != id || run.Attempt != 1 || !run.matches(pin, s.branch) {
		return Receipt{}, errors.New("not an original verification run for this feature")
	}
	// Bound the amount of remote metadata per poll. Never fetch log or artifact content.
	var jobs struct {
		Total int `json:"total_count"`
		Jobs  []actionsJob
	}
	if err = s.actionsAPI("GET", path+"/attempts/1/jobs?per_page=100", &jobs); err != nil {
		return Receipt{}, err
	}
	p := &Progress{RunID: id, Workflow: run.Path, Status: run.Status, Conclusion: run.Conclusion,
		Truncated: jobs.Total > len(jobs.Jobs), Jobs: []JobProgress{}, Artifacts: []string{}}
	for _, job := range jobs.Jobs {
		if job.RunID != id || job.Attempt != 1 || job.SHA != run.SHA {
			return Receipt{}, errors.New("verification job identity mismatch")
		}
		p.Jobs = append(p.Jobs, job.progress())
	}
	var artifacts struct {
		Total     int `json:"total_count"`
		Artifacts []struct {
			Name    string
			Expired bool
		}
	}
	if err = s.actionsAPI("GET", path+"/artifacts?per_page=100", &artifacts); err != nil {
		return Receipt{}, err
	}
	for _, a := range artifacts.Artifacts {
		if !a.Expired {
			p.Artifacts = append(p.Artifacts, a.Name)
		}
	}
	p.Truncated = p.Truncated || artifacts.Total > len(artifacts.Artifacts)
	if err = validate(); err != nil {
		return Receipt{}, err
	}
	return Receipt{Repository: pin, Branch: s.branch, SHA: run.SHA, Tree: run.Commit.Tree, Progress: p}, nil
}
