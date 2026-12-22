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

package agent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
)

func TestLookMakerContract(t *testing.T) {
	t.Parallel()
	write := func(rel, body string) func(*testing.T, string) {
		return func(t *testing.T, dir string) {
			if err := os.WriteFile(filepath.Join(dir, rel), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	remove := func(rel string) func(*testing.T, string) {
		return func(t *testing.T, dir string) {
			if err := os.Remove(filepath.Join(dir, rel)); err != nil {
				t.Fatal(err)
			}
		}
	}
	options := func(old, replacement string) func(*testing.T, string) {
		if !strings.Contains(testutil.LookOptionsJSON, old) {
			t.Fatalf("fixture has no %q", old)
		}
		return write("options.json", strings.Replace(testutil.LookOptionsJSON, old, replacement, 1))
	}
	symlink := func(rel, target string) func(*testing.T, string) {
		return func(t *testing.T, dir string) {
			path := filepath.Join(dir, rel)
			if err := os.RemoveAll(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, path); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, tt := range []struct {
		name   string
		change func(*testing.T, string)
		want   string
	}{
		{name: "complete round", change: func(*testing.T, string) {}},
		{name: "missing brief", change: remove("brief.md"), want: "brief.md"},
		{name: "empty brief", change: write("brief.md", " \n"), want: "brief.md is empty"},
		{name: "missing options", change: remove("options.json"), want: "options.json"},
		{name: "invalid JSON", change: write("options.json", "{"), want: "not valid JSON"},
		{name: "no screens", change: write("options.json", `{"options":[{"id":"A","summary":"a"},{"id":"B","summary":"b"},{"id":"C","summary":"c"}]}`), want: "1 to 4 screens"},
		{name: "too many screens", change: options(`"screens": [`, `"screens": [{"id":"a","name":"a"},{"id":"b","name":"b"},{"id":"c","name":"c"},`), want: "found 5"},
		{name: "screen id with a path", change: options(`"id": "board"`, `"id": "../board"`), want: "screen id"},
		{name: "screen id too long", change: options(`"id": "board"`, `"id": "`+strings.Repeat("b", 33)+`"`), want: "screen id"},
		{name: "repeated screen id", change: options(`"id": "board"`, `"id": "game-setup"`), want: "more than once"},
		{name: "blank screen name", change: options(`"name": "Board"`, `"name": " "`), want: "the name of screen"},
		{name: "long screen name", change: options(`"name": "Board"`, `"name": "`+strings.Repeat("n", 61)+`"`), want: "the name of screen"},
		{name: "blank summary", change: options("Dense and quiet.", ""), want: "the summary of option"},
		{name: "long summary", change: options("Dense and quiet.", strings.Repeat("s", 201)), want: "the summary of option"},
		{name: "unknown option id", change: options(`"id": "C"`, `"id": "D"`), want: "exactly A, B and C"},
		{name: "options out of order", change: write("options.json", strings.NewReplacer(`"id": "A"`, `"id": "B"`, `"id": "B"`, `"id": "A"`).Replace(testutil.LookOptionsJSON)), want: "exactly A, B and C"},
		{name: "missing source", change: remove("B/board.html"), want: "B/board.html is missing"},
		{name: "empty source", change: write("B/board.html", ""), want: "B/board.html is empty"},
		{name: "missing picture", change: remove("C/game-setup.png"), want: "C/game-setup.png is missing"},
		{name: "picture is not a PNG", change: write("C/board.png", "<svg/>"), want: "not a PNG"},
		{name: "small picture", change: func(t *testing.T, dir string) {
			write("C/board.png", string(testutil.LookPicture(t, 320, 299)))(t, dir)
		}, want: "at least 300"},
		{name: "picture too big", change: func(t *testing.T, dir string) {
			if err := os.Truncate(filepath.Join(dir, "C/board.png"), 10<<20+1); err != nil {
				t.Fatal(err)
			}
		}, want: "at most 10 MiB"},
		{name: "linked picture", change: symlink("C/board.png", "game-setup.png"), want: "must be a regular file"},
		{name: "linked option directory", change: symlink("C", "B"), want: "C/board.png is missing"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			testutil.WriteLookRound(t, dir)
			tt.change(t, dir)
			_, violations, err := Validate(feature.PhaseLook, RoleLookMaker, dir)
			if err != nil {
				t.Fatal(err)
			}
			if tt.want == "" {
				if len(violations) != 0 {
					t.Fatalf("violations = %+v, want none", violations)
				}
				return
			}
			var reasons []string
			for _, v := range violations {
				reasons = append(reasons, v.Reason)
			}
			if !strings.Contains(strings.Join(reasons, "\n"), tt.want) {
				t.Fatalf("violations = %q, want %q", reasons, tt.want)
			}
		})
	}
}

func TestLookPicturePathResolvesOnlyListedIDs(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	testutil.WriteLookRound(t, dir)
	options, err := LoadLookOptions(dir)
	if err != nil {
		t.Fatal(err)
	}
	if path, ok := options.PicturePath(dir, "B", "board"); !ok || path != filepath.Join(dir, "B", "board.png") {
		t.Fatalf("PicturePath = %q, %v", path, ok)
	}
	for _, ids := range [][2]string{{"D", "board"}, {"b", "board"}, {"B", "other"}, {"..", "board"}, {"B", "../A/board"}, {"", ""}} {
		if path, ok := options.PicturePath(dir, ids[0], ids[1]); ok || path != "" {
			t.Errorf("PicturePath(%q, %q) = %q, want none", ids[0], ids[1], path)
		}
	}
}

func TestWriteApprovedLook(t *testing.T) {
	t.Parallel()
	runDir := t.TempDir()
	testutil.WriteLookRound(t, LookRoundDir(runDir, 1))
	testutil.WriteLookRound(t, LookRoundDir(runDir, 2))

	if _, err := WriteApprovedLook(runDir, 1, "A", ""); err != nil {
		t.Fatal(err)
	}
	path, err := WriteApprovedLook(runDir, 2, "B", "Warmer colours.\nBigger clock.")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(runDir, filepath.Join("look", "approved", "look.md")); path != want {
		t.Fatalf("path = %q, want %q", path, want)
	}
	doc, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	want := `# Approved look

The user picked option B of round 2.

| Screen | Picture | Source |
| --- | --- | --- |
| Game setup | game-setup.png | game-setup.html |
| Board | board.png | board.html |

## User's notes

> Warmer colours.
> Bigger clock.
`
	if string(doc) != want {
		t.Fatalf("look.md = %q, want %q", doc, want)
	}
	html, err := os.ReadFile(filepath.Join(filepath.Dir(path), "board.html"))
	if err != nil || string(html) != "<p>B board</p>\n" {
		t.Fatalf("board.html = %q, %v; want option B's source", html, err)
	}
	entries, err := os.ReadDir(filepath.Join(runDir, "look"))
	if err != nil || len(entries) != 3 {
		t.Fatalf("look directory = %v, %v; want the two rounds and approved", entries, err)
	}

	if err := os.Remove(filepath.Join(LookRoundDir(runDir, 2), "C", "board.png")); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteApprovedLook(runDir, 2, "C", ""); err == nil {
		t.Fatal("an incomplete round was approved")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("a refused pick removed the approved look: %v", err)
	}
}

func TestLookNeeded(t *testing.T) {
	t.Parallel()
	for body, want := range map[string][2]bool{
		"# Research Questions\n\n1. Q?\n":                               {false, false},
		"# Pick a look\n\n**Needed:** yes\n**Why:** a new screen.\n":    {true, true},
		"# Pick a look\n\n**Needed:** No.  \n":                          {false, true},
		"# Pick a look\n\n**Needed:** yes or no\n":                      {false, false},
		"# Notes\n\n**Needed:** yes\n":                                  {false, false},
		"```markdown\n# Pick a look\n\n**Needed:** yes\n```\n# Other\n": {false, false},
	} {
		if needed, recorded := LookNeeded(body); needed != want[0] || recorded != want[1] {
			t.Errorf("LookNeeded(%q) = %v, %v; want %v", body, needed, recorded, want)
		}
	}
}
