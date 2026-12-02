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
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

// TestGrillMeBuildersInvariantAcrossInquireness pins that every builder
// emitting the [grill-me] directive renders a byte-identical prompt for each
// inquireness level: harness policy is intentionally absent from agent-facing
// text. Each template's golden renders a single level, so only this test
// catches a template branching on the level.
func TestGrillMeBuildersInvariantAcrossInquireness(t *testing.T) {
	levels := []feature.Inquireness{
		feature.InquirenessNone,
		feature.InquirenessMedium,
		feature.InquirenessHigh,
	}
	repos := []feature.FeatureRepo{{Name: "myrepo", Path: "/tmp/myrepo"}}
	phase := RoadmapPhase{Number: 1, Name: "Test", Type: "tdd-fill-in"}

	tests := []struct {
		name  string
		build func(f *feature.Feature) string
	}{
		{
			name:  "inquire",
			build: buildInquirePrompt,
		},
		{
			name: "design",
			build: func(f *feature.Feature) string {
				return buildDesignPrompt(f, "/tmp/research.md", nil)
			},
		},
		{
			name: "roadmap",
			build: func(f *feature.Feature) string {
				return buildRoadmapPromptWithResearch(f, "/tmp/design.md", "", nil)
			},
		},
		{
			name: "phase_plan",
			build: func(f *feature.Feature) string {
				return buildPhasePlanPromptWithResearch(f, "/roadmap.md", "", phase, nil)
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var first string
			for _, level := range levels {
				f := &feature.Feature{
					Name:        "Test Feature",
					Description: "exercise grill-me directive",
					Repos:       repos,
					Inquireness: level,
				}
				got := tt.build(f)
				if first == "" {
					first = got
					continue
				}
				if got != first {
					t.Errorf("%s prompt for level %q differs from level %q\n--- first ---\n%s\n--- got ---\n%s", tt.name, level, levels[0], first, got)
				}
			}
		})
	}
}
