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
	"path/filepath"
	"strings"
	"testing"
)

func testCancellation(t *testing.T, session, dir string, old, tip Receipt) {
	t.Helper()
	fake := `#!/bin/sh
set -eu
case "$*" in
 "api --hostname github.com --method GET repos/team/sample/actions/runs/13") cat "$TEST_RUNS/old";;
 "api --hostname github.com --method GET repos/team/sample/actions/runs/13/attempts/1/jobs?per_page=100") cat "$TEST_RUNS/jobs";;
 "api --hostname github.com --method GET repos/team/sample/actions/runs/13/artifacts?per_page=100") cat "$TEST_RUNS/artifacts";;
 "api --hostname github.com --method GET repos/team/sample/actions/workflows/7/runs?head_sha=$TEST_TIP&event=push") cat "$TEST_RUNS/latest";;
 "api --hostname github.com --method GET repos/team/sample/compare/$TEST_OLD...$TEST_TIP?per_page=1") cat "$TEST_RUNS/comparison";;
 "api --hostname github.com --method POST repos/team/sample/actions/runs/13/cancel") echo "$*" >> "$TEST_RUNS/writes";;
 *) echo "$*" >> "$TEST_RUNS/writes"; exit 1;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(fake), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_RUNS", dir)
	t.Setenv("TEST_TIP", tip.SHA)
	t.Setenv("TEST_OLD", old.SHA)
	save := func(file string, data any) {
		t.Helper()
		b, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(dir, file), b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	fixture := func(id int64, r Receipt) actionsRun {
		repo := actionsRepo{ID: 123, FullName: "Team/sample"}
		v := actionsRun{ID: id, Workflow: 7, Number: id, Attempt: 1, Event: "push", Status: "in_progress", Path: ".github/workflows/verify.yml", Branch: r.Branch, SHA: r.SHA, Repo: repo, HeadRepo: repo}
		v.Commit.ID = r.SHA
		v.Commit.Tree = r.Tree
		v.Commit.Message = "Agentico verification " + r.Branch + "\n\nexample"
		v.Commit.Author.Name = "Agentico"
		v.Commit.Author.Email = "agentico@localhost"
		v.Commit.Committer = v.Commit.Author
		return v
	}
	target, latest := fixture(13, old), fixture(15, tip)
	writeRuns := func(v actionsRun, newer ...actionsRun) {
		save("old", v)
		save("latest", map[string]any{"workflow_runs": newer})
	}
	for _, tc := range []struct {
		name   string
		change func(*actionsRun, *actionsRun)
	}{
		{"other run", func(a, b *actionsRun) { a.ID++ }},
		{"other branch", func(a, b *actionsRun) { a.Branch = "verification/other" }},
		{"other origin", func(a, b *actionsRun) { a.Repo.FullName = "wrong/sample"; a.HeadRepo = a.Repo }},
		{"fork", func(a, b *actionsRun) { a.HeadRepo.ID++ }},
		{"dispatch", func(a, b *actionsRun) { a.Event = "workflow_dispatch" }},
		{"rerun", func(a, b *actionsRun) { a.Attempt++ }},
		{"complete", func(a, b *actionsRun) { a.Status = "completed" }},
		{"unknown status", func(a, b *actionsRun) { a.Status = "" }},
		{"wrong marker", func(a, b *actionsRun) { a.Commit.Message = "unrelated" }},
		{"wrong commit", func(a, b *actionsRun) { a.Commit.ID = tip.SHA }},
		{"current tip", func(a, b *actionsRun) { a.SHA = tip.SHA; a.Commit.ID = tip.SHA }},
		{"no newer run", func(a, b *actionsRun) { b.Number = a.Number }},
		{"different workflow", func(a, b *actionsRun) { b.Workflow++ }},
		{"different path", func(a, b *actionsRun) { b.Path += "x" }},
		{"unrelated replacement", func(a, b *actionsRun) { b.Commit.Committer.Name = "other" }},
		{"stale replacement", func(a, b *actionsRun) { b.SHA = a.SHA; b.Commit.ID = a.SHA }},
	} {
		a, b := target, latest
		tc.change(&a, &b)
		writeRuns(a, b)
		if err := Cancel(session, "local", 13, io.Discard); err == nil {
			t.Errorf("accepted %s", tc.name)
		}
	}
	for _, runs := range [][]actionsRun{nil, {latest, latest}} {
		writeRuns(target, runs...)
		if err := Cancel(session, "local", 13, io.Discard); err == nil {
			t.Fatal("missing or ambiguous replacement")
		}
	}
	writeRuns(target, latest)
	t.Run("read live verification without writes", func(t *testing.T) {
		job := map[string]any{"id": 23, "run_id": 13, "run_attempt": 1, "head_sha": old.SHA, "name": "simulator", "status": "in_progress",
			"steps": []map[string]string{
				{"name": "compile", "status": "completed", "conclusion": "success"},
				{"name": "package tests", "status": "completed", "conclusion": "failure"},
				{"name": "journeys", "status": "in_progress", "started_at": "2026-12-19T08:48:43Z"},
			}}
		save("jobs", map[string]any{"total_count": 1, "jobs": []any{job}})
		save("artifacts", map[string]any{"total_count": 101, "artifacts": []any{
			map[string]any{"name": "checkpoint"}, map[string]any{"name": "expired", "expired": true}}})
		var buf bytes.Buffer
		if err := Status(session, "local", 13, &buf); err != nil {
			t.Fatal(err)
		}
		var receipt Receipt
		if err := json.Unmarshal(buf.Bytes(), &receipt); err != nil {
			t.Fatal(err)
		}
		p := receipt.Progress
		if receipt.SHA != old.SHA || receipt.Tree != old.Tree || receipt.CancellationRequested != 0 ||
			p == nil || !p.Truncated || p.RunID != 13 || len(p.Jobs) != 1 || strings.Join(p.Artifacts, ",") != "checkpoint" {
			t.Fatalf("unexpected progress: %s", buf.String())
		}
		if j := p.Jobs[0]; j.Active != "journeys" || j.Started == nil || j.FirstFailure != "package tests" || j.Total != 3 || j.Finished != 2 {
			t.Fatalf("unexpected job: %+v", j)
		}
		job["head_sha"] = tip.SHA
		save("jobs", map[string]any{"jobs": []any{job}})
		if err := Status(session, "local", 13, io.Discard); err == nil {
			t.Fatal("accepted foreign job")
		}
		foreign := target
		foreign.Branch = "verification/other"
		writeRuns(foreign)
		if err := Status(session, "local", 13, io.Discard); err == nil || !strings.Contains(err.Error(), "original verification") {
			t.Fatalf("wrong branch: %v", err)
		}
		writeRuns(target, latest)
		for _, req := range []request{{Status: &runRequest{"local", 0}}, {Status: &runRequest{"local", 13}, Cancel: &runRequest{"local", 13}}, {Repo: "local", Status: &runRequest{"local", 13}}} {
			if err := send(session, req, io.Discard); err == nil {
				t.Fatal("accepted ambiguous or invalid request")
			}
		}
		if _, err := os.Stat(filepath.Join(dir, "writes")); !os.IsNotExist(err) {
			t.Fatal("unexpected remote write")
		}
	})
	save("comparison", map[string]any{"status": "diverged"})
	if err := Cancel(session, "local", 13, io.Discard); err == nil || !strings.Contains(err.Error(), "history") {
		t.Fatalf("unrelated history: %v", err)
	}
	save("comparison", map[string]any{"status": "ahead", "merge_base_commit": map[string]string{"sha": old.SHA}})
	if err := Cancel(session, "unknown", 13, io.Discard); err == nil {
		t.Fatal("wrong repo")
	}
	if err := Cancel(session+"x", "local", 13, io.Discard); err == nil {
		t.Fatal("bad session")
	}
	if err := Cancel(session, "local", 0, io.Discard); err == nil {
		t.Fatal("zero id")
	}
	var b bytes.Buffer
	if err := Cancel(session, "local", 13, &b); err != nil {
		t.Fatal(err)
	}
	var got Receipt
	if err := json.Unmarshal(b.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	old.CancellationRequested = 13
	if got != old {
		t.Fatalf("unexpected cancellation receipt: %+v", got)
	}
	writes, err := os.ReadFile(filepath.Join(dir, "writes"))
	if err != nil || strings.TrimSpace(string(writes)) != "api --hostname github.com --method POST repos/team/sample/actions/runs/13/cancel" {
		t.Fatalf("unexpected writes: %s %v", writes, err)
	}
}
