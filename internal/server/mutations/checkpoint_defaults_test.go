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

package mutations

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/config"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	serverruntime "github.com/doordash-oss/agentic-orchestrator/internal/server"
)

const allFalseCheckpointsJSON = `{"inquiry_review":false,"research_review":false,"design_review":false,"roadmap_review":false,"phase_plan_review":false,"manual_publish":false,"draft_publish":false}`

func TestServerMutationTargetCreateFeatureResolvesCheckpoints(t *testing.T) {
	tests := []struct {
		name        string
		pipeline    feature.PipelineProfile
		checkpoints string
		defaults    func(*config.Checkpoints)
		want        feature.Checkpoints
	}{
		{
			name:     "omitted drops gates medium does not support",
			pipeline: feature.PipelineMedium,
			want:     feature.Checkpoints{RoadmapReview: true, PhasePlanReview: true, ManualPublish: true},
		},
		{
			name:     "omitted follows configured defaults",
			pipeline: feature.PipelineLarge,
			defaults: func(c *config.Checkpoints) { c.DesignReview = false; c.DraftPublish = true },
			want:     feature.Checkpoints{InquiryReview: true, ResearchReview: true, PickLook: true, RoadmapReview: true, PhasePlanReview: true, ManualPublish: true, DraftPublish: true},
		},
		{
			name:        "omitted pick_look takes the default",
			pipeline:    feature.PipelineLarge,
			checkpoints: allFalseCheckpointsJSON,
			want:        feature.Checkpoints{PickLook: true},
		},
		{
			name:        "omitted pick_look follows a configured off",
			pipeline:    feature.PipelineLarge,
			checkpoints: allFalseCheckpointsJSON,
			defaults:    func(c *config.Checkpoints) { c.PickLook = false },
			want:        feature.Checkpoints{},
		},
		{
			name:        "omitted pick_look stays off for medium",
			pipeline:    feature.PipelineMedium,
			checkpoints: allFalseCheckpointsJSON,
			want:        feature.Checkpoints{},
		},
		{
			name:        "explicit all false stays off",
			pipeline:    feature.PipelineLarge,
			checkpoints: strings.Replace(allFalseCheckpointsJSON, "{", `{"pick_look":false,`, 1),
			want:        feature.Checkpoints{},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			runtimeDir := t.TempDir()
			configPath := filepath.Join(runtimeDir, "config.yaml")
			repoPath := filepath.Join(runtimeDir, testRepoAName)
			initMutationGitRepo(t, repoPath)
			cfg := config.NewDefault()
			cfg.Repos[testRepoAName] = config.RepoConfig{Path: repoPath}
			if tt.defaults != nil {
				tt.defaults(&cfg.Defaults.Checkpoints)
			}
			if err := config.Save(configPath, cfg); err != nil {
				t.Fatal(err)
			}
			store := feature.NewStore(filepath.Join(runtimeDir, "features"))
			target := newRESTCreateFeatureTarget(store, feature.NewManager(store, cfg), cfg, configPath)

			body := `{"name":"Gate defaults","repos":["` + testRepoAName + `"],"pipeline":"` + string(tt.pipeline) + `"`
			if tt.checkpoints != "" {
				body += `,"checkpoints":` + tt.checkpoints
			}
			body += `}`
			var req serverruntime.CreateFeatureRequest
			if err := json.Unmarshal([]byte(body), &req); err != nil {
				t.Fatal(err)
			}

			resp, err := target.CreateFeature(req)
			if err != nil {
				t.Fatalf("CreateFeature() error = %v", err)
			}
			created, err := store.Load(resp.FeatureID)
			if err != nil {
				t.Fatal(err)
			}
			if created.Checkpoints != tt.want {
				t.Fatalf("checkpoints = %+v, want %+v", created.Checkpoints, tt.want)
			}
		})
	}
}

func TestServerMutationTargetRefactorFeatureResolvesCheckpoints(t *testing.T) {
	parentGates := feature.Checkpoints{RoadmapReview: true, PhasePlanReview: true, ManualPublish: true}
	tests := []struct {
		name        string
		checkpoints string
		want        feature.Checkpoints
	}{
		{name: "omitted inherits parent", want: parentGates},
		{name: "explicit all false stays off", checkpoints: allFalseCheckpointsJSON, want: feature.Checkpoints{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			target, store, parent := newChildLaunchTarget(t)
			if err := store.Modify(parent.ID, func(f *feature.Feature) error {
				f.Checkpoints = parentGates
				return nil
			}); err != nil {
				t.Fatal(err)
			}

			body := `{"name":"Rework"`
			if tt.checkpoints != "" {
				body += `,"checkpoints":` + tt.checkpoints
			}
			body += `}`
			var req serverruntime.RefactorFeatureRequest
			if err := json.Unmarshal([]byte(body), &req); err != nil {
				t.Fatal(err)
			}

			resp, err := target.RefactorFeature(parent.ID, req)
			if err != nil {
				t.Fatalf("RefactorFeature() error = %v", err)
			}
			child, err := store.Load(resp.FeatureID)
			if err != nil {
				t.Fatal(err)
			}
			if child.Checkpoints != tt.want {
				t.Fatalf("child checkpoints = %+v, want %+v", child.Checkpoints, tt.want)
			}
			reloaded, err := store.Load(parent.ID)
			if err != nil {
				t.Fatal(err)
			}
			if reloaded.Checkpoints != tt.want {
				t.Fatalf("parent checkpoints = %+v, want %+v", reloaded.Checkpoints, tt.want)
			}
		})
	}
}

func TestServerMutationTargetUpdateFeatureConfigResolvesCheckpoints(t *testing.T) {
	current := feature.Checkpoints{RoadmapReview: true, PhasePlanReview: true, ManualPublish: true}
	tests := []struct {
		name        string
		checkpoints string
		want        feature.Checkpoints
	}{
		{name: "omitted keeps current", want: current},
		{name: "explicit all false clears", checkpoints: allFalseCheckpointsJSON, want: feature.Checkpoints{}},
	}
	for _, paired := range []bool{false, true} {
		for _, tt := range tests {
			name := tt.name
			if paired {
				name = "paired " + name
			}
			t.Run(name, func(t *testing.T) {
				target, store, parent := newChildLaunchTarget(t)
				target.configPath = filepath.Join(t.TempDir(), "config.yaml")
				if err := store.Modify(parent.ID, func(f *feature.Feature) error {
					f.Checkpoints = current
					return nil
				}); err != nil {
					t.Fatal(err)
				}
				var childID string
				if paired {
					resp, err := target.RefactorFeature(parent.ID, serverruntime.RefactorFeatureRequest{Name: "Rework"})
					if err != nil {
						t.Fatalf("RefactorFeature() error = %v", err)
					}
					childID = resp.FeatureID
				}

				body := `{"pipeline":"medium"`
				if tt.checkpoints != "" {
					body += `,"checkpoints":` + tt.checkpoints
				}
				body += `}`
				var req serverruntime.FeatureConfigMutationRequest
				if err := json.Unmarshal([]byte(body), &req); err != nil {
					t.Fatal(err)
				}
				if _, err := target.UpdateFeatureConfig(parent.ID, req); err != nil {
					t.Fatalf("UpdateFeatureConfig() error = %v", err)
				}

				ids := []string{parent.ID}
				if childID != "" {
					ids = append(ids, childID)
				}
				for _, id := range ids {
					got, err := store.Load(id)
					if err != nil {
						t.Fatal(err)
					}
					if got.Checkpoints != tt.want {
						t.Fatalf("%s checkpoints = %+v, want %+v", id, got.Checkpoints, tt.want)
					}
				}
			})
		}
	}
}

func TestServerMutationTargetPickLookConfigAndPreference(t *testing.T) {
	pipeline := string(feature.PipelineLarge)
	withPickLook := func(value string) string {
		return strings.Replace(allFalseCheckpointsJSON, "{", `{"pick_look":`+value+`,`, 1)
	}
	for _, tt := range []struct {
		name           string
		current        bool
		child          bool
		remembered     *bool
		checkpoints    string
		want           bool
		wantRemembered bool
	}{
		{name: "omitted keeps on", current: true, checkpoints: allFalseCheckpointsJSON, want: true, wantRemembered: true},
		{name: "omitted on an old feature does not turn new ones off", checkpoints: allFalseCheckpointsJSON, wantRemembered: true},
		{name: "unchanged off on an old feature does not turn new ones off", checkpoints: withPickLook("false"), wantRemembered: true},
		{name: "omitted keeps a remembered off", current: true, remembered: new(bool), checkpoints: allFalseCheckpointsJSON, want: true},
		{name: "turning it off is remembered", current: true, checkpoints: withPickLook("false")},
		{name: "turning it on is remembered", remembered: new(bool), checkpoints: withPickLook("true"), want: true, wantRemembered: true},
		{name: "turning it on for a child is not remembered", child: true, remembered: new(bool), checkpoints: withPickLook("true")},
	} {
		t.Run(tt.name, func(t *testing.T) {
			target, store, parent := newChildLaunchTarget(t)
			target.configPath = filepath.Join(t.TempDir(), "config.yaml")
			target.cfg = config.NewDefault()
			repo := parent.Repos[0].Name
			rc := config.RepoConfig{Path: parent.Repos[0].Path}
			if tt.remembered != nil {
				rc.PipelineGates = map[string]config.Checkpoints{pipeline: {PickLook: *tt.remembered}}
			}
			target.cfg.Repos[repo] = rc
			if err := store.Modify(parent.ID, func(f *feature.Feature) error {
				f.Pipeline = feature.PipelineLarge
				f.Checkpoints = feature.Checkpoints{PickLook: tt.current}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			id := parent.ID
			if tt.child {
				resp, err := target.RefactorFeature(parent.ID, serverruntime.RefactorFeatureRequest{Name: "Rework"})
				if err != nil {
					t.Fatal(err)
				}
				id = resp.FeatureID
			}
			var req serverruntime.FeatureConfigMutationRequest
			if err := json.Unmarshal([]byte(`{"pipeline":"large","checkpoints":`+tt.checkpoints+`}`), &req); err != nil {
				t.Fatal(err)
			}
			if _, err := target.UpdateFeatureConfig(id, req); err != nil {
				t.Fatal(err)
			}
			updated, err := store.Load(id)
			if err != nil {
				t.Fatal(err)
			}
			if updated.Checkpoints.PickLook != tt.want {
				t.Errorf("feature pick_look = %v, want %v", updated.Checkpoints.PickLook, tt.want)
			}
			gates, ok := target.cfg.Repos[repo].PipelineGates[pipeline]
			if !ok || gates.PickLook != tt.wantRemembered {
				t.Errorf("remembered pick_look = %v (saved %v), want %v", gates.PickLook, ok, tt.wantRemembered)
			}
		})
	}
}
