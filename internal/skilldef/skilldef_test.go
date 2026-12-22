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

package skilldef

import (
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	skillsFS "github.com/doordash-oss/agentic-orchestrator/skills"
)

const expectedEmbeddedSkillCount = 25

func TestParseSkillFile(t *testing.T) {
	tests := []struct {
		name      string
		content   string
		dirName   string
		want      SkillDef
		wantError bool
	}{
		{
			name:    "full frontmatter",
			content: "---\nname: my-skill\ndescription: A test skill\nlicense: MIT\nprovenance: upstream-adapted\n---\nThis is the body.",
			dirName: "fallback",
			want:    SkillDef{Name: "my-skill", Description: "A test skill", License: "MIT", Provenance: "upstream-adapted", Body: "This is the body."},
		},
		{
			name:    "name fallback to dirName",
			content: "---\ndescription: A skill without a name\n---\nBody text.",
			dirName: "my-skill",
			want:    SkillDef{Name: "my-skill", Description: "A skill without a name", License: "", Body: "Body text."},
		},
		{
			name:      "no frontmatter",
			content:   "Just plain text without delimiters",
			dirName:   "whatever",
			wantError: true,
		},
		{
			name:      "unterminated frontmatter",
			content:   "---\nname: broken\ndescription: no closing delimiter",
			dirName:   "broken",
			wantError: true,
		},
		{
			name:      "empty description",
			content:   "---\nname: no-desc\n---\nBody here.",
			dirName:   "no-desc",
			wantError: true,
		},
		{
			name:    "extra fields ignored",
			content: "---\nname: extra\ndescription: Has extras\ncolor: blue\npriority: high\n---\nBody.",
			dirName: "extra",
			want:    SkillDef{Name: "extra", Description: "Has extras", License: "", Body: "Body."},
		},
		{
			name:    "body only after closing delimiter",
			content: "---\nname: bodied\ndescription: Has body\n---\n\nMulti-line\nbody content\nhere.",
			dirName: "bodied",
			want:    SkillDef{Name: "bodied", Description: "Has body", License: "", Body: "Multi-line\nbody content\nhere."},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseSkillFile(tt.content, tt.dirName)
			if tt.wantError {
				if err == nil {
					t.Fatal("expected error, got nil")
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got.Name != tt.want.Name {
				t.Errorf("Name = %q, want %q", got.Name, tt.want.Name)
			}
			if got.Description != tt.want.Description {
				t.Errorf("Description = %q, want %q", got.Description, tt.want.Description)
			}
			if got.License != tt.want.License {
				t.Errorf("License = %q, want %q", got.License, tt.want.License)
			}
			if got.Provenance != tt.want.Provenance {
				t.Errorf("Provenance = %q, want %q", got.Provenance, tt.want.Provenance)
			}
			if got.Body != tt.want.Body {
				t.Errorf("Body = %q, want %q", got.Body, tt.want.Body)
			}
		})
	}
}

func TestEmbeddedSkillProvenance(t *testing.T) {
	skills, err := ParseEmbedded()
	if err != nil {
		t.Fatalf("ParseEmbedded() error: %v", err)
	}

	allowed := map[string]bool{
		"agentic-orchestrator-original": true,
		"upstream-adapted":              true,
		"upstream-inspired":             true,
	}
	pinnedSource := regexp.MustCompile(`https://github\.com/[^/]+/[^/]+/blob/[0-9a-f]{40}/`)

	for name, def := range skills {
		t.Run(name, func(t *testing.T) {
			if def.License == "" {
				t.Fatal("embedded skill has no license declaration")
			}
			if !allowed[def.Provenance] {
				t.Fatalf("provenance = %q, want one of agentic-orchestrator-original, upstream-adapted, upstream-inspired", def.Provenance)
			}
			if def.Provenance == "agentic-orchestrator-original" {
				return
			}

			attributionPath := path.Join(name, "ATTRIBUTION.md")
			attribution, err := fs.ReadFile(skillsFS.FS, attributionPath)
			if err != nil {
				t.Fatalf("reading %s: %v", attributionPath, err)
			}
			if !pinnedSource.Match(attribution) {
				t.Errorf("%s has no commit-pinned GitHub blob URL", attributionPath)
			}
			entries, err := fs.ReadDir(skillsFS.FS, name)
			if err != nil {
				t.Fatalf("reading embedded skill directory: %v", err)
			}
			hasLicense := false
			for _, entry := range entries {
				if !entry.IsDir() && strings.HasPrefix(entry.Name(), "LICENSE") {
					hasLicense = true
					break
				}
			}
			if !hasLicense {
				t.Error("non-original embedded skill has no bundled upstream license or notice")
			}
		})
	}
}

func TestParseEmbedded(t *testing.T) {
	skills, err := ParseEmbedded()
	if err != nil {
		t.Fatalf("ParseEmbedded() error: %v", err)
	}
	if len(skills) != expectedEmbeddedSkillCount {
		t.Fatalf("ParseEmbedded() returned %d skills, want %d", len(skills), expectedEmbeddedSkillCount)
	}

	reader, ok := skills["guideline-reader"]
	if !ok {
		t.Fatal("missing expected skill: guideline-reader")
	}
	if reader.Name != "guideline-reader" {
		t.Errorf("guideline-reader Name = %q, want %q", reader.Name, "guideline-reader")
	}
	if reader.Description == "" {
		t.Error("guideline-reader has empty Description")
	}
	if reader.Body == "" {
		t.Error("guideline-reader has empty Body")
	}

	// All entries must have non-empty Description and Body
	for name, def := range skills {
		if def.Description == "" {
			t.Errorf("skill %q has empty Description", name)
		}
		if def.Body == "" {
			t.Errorf("skill %q has empty Body", name)
		}
	}
}

func TestReconcileSkills(t *testing.T) {
	skillsDir := filepath.Join(t.TempDir(), "skills")

	// First call succeeds
	if err := ReconcileSkills(skillsDir); err != nil {
		t.Fatalf("first ReconcileSkills() error: %v", err)
	}

	// Verify all skill directories exist
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		t.Fatalf("reading skills dir: %v", err)
	}
	if len(entries) != expectedEmbeddedSkillCount {
		t.Fatalf("expected %d skill directories, got %d", expectedEmbeddedSkillCount, len(entries))
	}

	// guideline-reader/SKILL.md exists with correct content
	skillPath := filepath.Join(skillsDir, "guideline-reader", "SKILL.md")
	data, err := os.ReadFile(skillPath)
	if err != nil {
		t.Fatalf("reading reconciled file: %v", err)
	}
	content := string(data)
	if !strings.Contains(content, "name: guideline-reader") {
		t.Error("reconciled file missing 'name: guideline-reader'")
	}
	if !strings.Contains(content, "description:") {
		t.Error("reconciled file missing 'description:'")
	}
	for _, companion := range []string{"ATTRIBUTION.md", "LICENSE.upstream.txt"} {
		companionPath := filepath.Join(skillsDir, "design", companion)
		data, err := os.ReadFile(companionPath)
		if err != nil {
			t.Fatalf("reading reconciled provenance file %s: %v", companionPath, err)
		}
		if len(data) == 0 {
			t.Errorf("reconciled provenance file %s is empty", companionPath)
		}
	}

	// Idempotent on second call (modtime unchanged)
	info, err := os.Stat(skillPath)
	if err != nil {
		t.Fatalf("stat reconciled file: %v", err)
	}
	before := info.ModTime()
	// Retained: creates a visible filesystem mtime boundary for idempotence.
	time.Sleep(20 * time.Millisecond)
	if err := ReconcileSkills(skillsDir); err != nil {
		t.Fatalf("second ReconcileSkills() error: %v", err)
	}
	info, err = os.Stat(skillPath)
	if err != nil {
		t.Fatalf("stat after second reconcile: %v", err)
	}
	after := info.ModTime()
	if !before.Equal(after) {
		t.Error("modtime changed on idempotent reconcile")
	}

	// No leftover temp files
	matches, _ := filepath.Glob(filepath.Join(skillsDir, "*", ".tmp.*"))
	if len(matches) > 0 {
		t.Errorf("leftover temp files: %v", matches)
	}

	// Verify user guide files are reconciled alongside SKILL.md
	for _, rel := range []string{"index.md", "getting-started.md", "feature-lifecycle.md", "configuration.md", "post-publish.md", "permissions.md"} {
		embeddedPath := path.Join("supervisor", "user-guide", rel)
		want, err := fs.ReadFile(skillsFS.FS, embeddedPath)
		if err != nil {
			t.Fatalf("reading embedded %s: %v", embeddedPath, err)
		}
		got, err := os.ReadFile(filepath.Join(skillsDir, "supervisor", "user-guide", rel))
		if err != nil {
			t.Fatalf("reading reconciled %s: %v", embeddedPath, err)
		}
		if string(got) != string(want) {
			t.Errorf("reconciled %s does not match the embedded file", embeddedPath)
		}
	}

	indexData, err := os.ReadFile(filepath.Join(skillsDir, "supervisor", "user-guide", "index.md"))
	if err != nil {
		t.Fatalf("reading supervisor/user-guide/index.md: %v", err)
	}
	if !strings.Contains(string(indexData), "getting-started.md") {
		t.Error("supervisor/user-guide/index.md does not link getting-started.md")
	}

	cfgData, err := os.ReadFile(filepath.Join(skillsDir, "supervisor", "user-guide", "configuration.md"))
	if err != nil {
		t.Fatalf("reading supervisor/user-guide/configuration.md: %v", err)
	}
	if !strings.Contains(string(cfgData), "config.yaml") {
		t.Error("supervisor/user-guide/configuration.md does not name config.yaml")
	}
}

func TestReconcileSkills_PartialFailureThenRetry(t *testing.T) {
	skillsDir := filepath.Join(t.TempDir(), "skills")
	os.MkdirAll(filepath.Join(skillsDir, "guideline-reader"), 0o755)
	// Block SKILL.md path with a directory
	blockedPath := filepath.Join(skillsDir, "guideline-reader", "SKILL.md")
	os.Mkdir(blockedPath, 0o755)

	err := ReconcileSkills(skillsDir)
	if err == nil {
		t.Fatal("ReconcileSkills() should fail with blocked path")
	}

	// Unblock and retry
	os.RemoveAll(blockedPath)
	if err := ReconcileSkills(skillsDir); err != nil {
		t.Fatalf("retry ReconcileSkills() error: %v", err)
	}

	// Assert file now has correct content
	data, err := os.ReadFile(filepath.Join(skillsDir, "guideline-reader", "SKILL.md"))
	if err != nil {
		t.Fatalf("reading retried file: %v", err)
	}
	if !strings.Contains(string(data), "guideline-reader") {
		t.Error("retried file missing expected content")
	}
}

// TestReconcileSkills_RemovesRetiredSkills proves an upgrade from a binary
// that shipped retired skills deletes their reconciled trees, writes the
// supervisor tree, and leaves a user-authored sibling skill untouched.
func TestReconcileSkills_RemovesRetiredSkills(t *testing.T) {
	skillsDir := filepath.Join(t.TempDir(), "skills")
	stale := map[string]string{
		filepath.Join("chat", "SKILL.md"):                 "---\ndescription: old chat\n---\n",
		filepath.Join("chat", "user-guide", "index.md"):   "old guide",
		filepath.Join("knowledge-reader", "SKILL.md"):     "---\ndescription: old\n---\n",
		filepath.Join("build-knowledge-base", "SKILL.md"): "---\ndescription: old\n---\n",
		filepath.Join("frontend-design", "SKILL.md"):      "---\ndescription: old\n---\n",
		filepath.Join("frontend-design", "LICENSE.txt"):   "old license",
		filepath.Join("my-skill", "SKILL.md"):             "---\ndescription: mine\n---\nbody\n",
		filepath.Join("my-skill", "notes", "private.md"):  "user notes",
	}
	for rel, content := range stale {
		p := filepath.Join(skillsDir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	if err := ReconcileSkills(skillsDir); err != nil {
		t.Fatalf("ReconcileSkills() error: %v", err)
	}

	for _, name := range []string{"chat", "knowledge-reader", "build-knowledge-base", "frontend-design"} {
		if _, err := os.Lstat(filepath.Join(skillsDir, name)); !os.IsNotExist(err) {
			t.Fatalf("retired %s skill should be removed, stat err = %v", name, err)
		}
	}
	for _, rel := range []string{"SKILL.md", "api-reference.md", "recipes.md", "slack-monitoring.md", "environment.md", filepath.Join("user-guide", "index.md")} {
		if _, err := os.Stat(filepath.Join(skillsDir, "supervisor", rel)); err != nil {
			t.Errorf("supervisor/%s not reconciled: %v", rel, err)
		}
	}
	for _, rel := range []string{filepath.Join("my-skill", "SKILL.md"), filepath.Join("my-skill", "notes", "private.md")} {
		data, err := os.ReadFile(filepath.Join(skillsDir, rel))
		if err != nil {
			t.Fatalf("user-authored %s removed: %v", rel, err)
		}
		if string(data) != stale[rel] {
			t.Errorf("user-authored %s changed: %q", rel, data)
		}
	}
}
