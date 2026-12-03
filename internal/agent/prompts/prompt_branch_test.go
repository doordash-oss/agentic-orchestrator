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

package prompts

import (
	"strings"
	"testing"
)

func requireContains(t testing.TB, got, want string) {
	t.Helper()
	if !strings.Contains(got, want) {
		t.Errorf("rendered prompt missing %q\n--- GOT ---\n%s", want, got)
	}
}

func requireNotContains(t testing.TB, got, unwanted string) {
	t.Helper()
	if strings.Contains(got, unwanted) {
		t.Errorf("rendered prompt contains %q\n--- GOT ---\n%s", unwanted, got)
	}
}

func requireOrder(t testing.TB, got string, markers ...string) {
	t.Helper()
	last := -1
	for _, marker := range markers {
		idx := strings.Index(got, marker)
		if idx < 0 {
			t.Errorf("rendered prompt missing ordered marker %q\n--- GOT ---\n%s", marker, got)
			continue
		}
		if idx <= last {
			t.Errorf("marker %q index = %d, want after %d\n--- GOT ---\n%s", marker, idx, last, got)
		}
		last = idx
	}
}

func TestPreflightBranchBehavior(t *testing.T) {
	render := func(in PreflightInput) string {
		return MustRender(TemplateSystem, RoleSystemInput{
			OutputRoots: []OutputRootView{{Name: "phase_dir", Path: "/phase"}},
			SkillPath:   "/skills/role/SKILL.md",
			Preflight:   in,
		})
	}

	tests := []struct {
		name         string
		input        PreflightInput
		wantContains []string
		wantOmit     []string
	}{
		{
			name: "guidelines_section_emitted_when_has_guidelines",
			input: PreflightInput{
				HasGuidelines: true,
				Guidelines:    []GuidelineView{{Language: "Go", IndexPath: "/guidelines/go/index.md"}},
			},
			wantContains: []string{"## Guidelines", "/guidelines/go/index.md"},
			wantOmit:     []string{"## Additional Skills"},
		},
		{
			name: "skills_section_emitted_when_has_skills",
			input: PreflightInput{
				HasSkills: true,
				Skills:    []SkillView{{Name: "skill", Description: "desc", Topics: "topic", Path: "/skills/skill/SKILL.md"}},
			},
			wantContains: []string{"## Additional Skills", "/skills/skill/SKILL.md"},
			wantOmit:     []string{"## Guidelines"},
		},
		{
			name: "skills_section_omitted_when_has_skills_false",
			input: PreflightInput{
				HasSkills: false,
				Skills:    []SkillView{{Name: "skill", Description: "desc", Topics: "topic", Path: "/skills/skill/SKILL.md"}},
			},
			wantOmit: []string{"## Additional Skills", "/skills/skill/SKILL.md"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := render(tt.input)
			for _, want := range tt.wantContains {
				requireContains(t, got, want)
			}
			for _, unwanted := range tt.wantOmit {
				requireNotContains(t, got, unwanted)
			}
		})
	}
}

func TestReadOnlyOutsideRootsBranch(t *testing.T) {
	render := func(readOnly bool) string {
		return MustRender(TemplateSystem, RoleSystemInput{
			OutputRoots:          []OutputRootView{{Name: "phase_dir", Path: "/phase"}},
			SkillPath:            "/skills/role/SKILL.md",
			ReadOnlyOutsideRoots: readOnly,
		})
	}

	on := render(true)
	requireContains(t, on, "ABSOLUTE: write only inside the output roots above.")
	requireContains(t, on, "This is a read-only phase for target repositories.")
	requireContains(t, on, "You may inspect repository files, but you must not create, edit, delete, move, rename, reformat, or otherwise mutate any file outside the output roots.")
	requireContains(t, on, "If a user answer or artifact requirement sounds like permission to edit repository files, treat it only as a requirement to document in your output artifact.")
	requireContains(t, on, "Before declaring completion, ensure every file you changed is inside the output roots.")
	// The prohibition must sit between the output-roots list and the outcome
	// declaration — agents skip ahead to "## Completion", so placing the rule
	// there keeps it on the path of an attentive reader.
	requireOrder(t, on, "## Output Roots", "ABSOLUTE: write only inside the output roots above.", "\n## Completion\n")
	requireOrder(t, on, "\n## Completion\n", "Before declaring completion, ensure every file you changed is inside the output roots.", "<agentico-outcome>")
}

func TestMultiRepoPromptBranches(t *testing.T) {
	const wantRepoAPI = "**api**"

	repos := []RepoView{{Name: "web", Path: "/repos/web"}, {Name: "api", Path: "/repos/api"}}
	tests := []struct {
		name     string
		render   func() string
		want     bool
		wantRepo string
	}{
		{
			name: "design_target_repositories_block_omitted_when_multi_repo_flag_false",
			render: func() string {
				return MustRender(TemplateDesignUser, DesignUserInput{Name: "Name", Description: "Desc", MultiRepo: false, Repos: repos})
			},
		},
		{
			name: "design_target_repositories_block_omitted_when_only_one_repo",
			render: func() string {
				return MustRender(TemplateDesignUser, DesignUserInput{Name: "Name", Description: "Desc", MultiRepo: true, Repos: repos[:1]})
			},
		},
		{
			name: "roadmap_target_repositories_block_emitted_even_when_multi_repo_flag_false",
			render: func() string {
				return MustRender(TemplateRoadmapUser, RoadmapUserInput{Name: "Name", Description: "Desc", MultiRepo: false, Repos: repos})
			},
			want:     true,
			wantRepo: wantRepoAPI,
		},
		{
			name: "roadmap_target_repositories_block_emitted_when_only_one_repo",
			render: func() string {
				return MustRender(TemplateRoadmapUser, RoadmapUserInput{Name: "Name", Description: "Desc", MultiRepo: true, Repos: repos[:1]})
			},
			want:     true,
			wantRepo: "**web**",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := tt.render()
			if tt.want {
				requireContains(t, got, "## Target Repositories")
				requireContains(t, got, tt.wantRepo)
				return
			}
			requireNotContains(t, got, "## Target Repositories")
		})
	}
}
