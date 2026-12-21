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

package feature_test

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

func saveLookFeature(t *testing.T, status feature.Status, look *feature.LookState) *feature.Manager {
	t.Helper()
	mgr := newTestManager(t)
	if err := mgr.Store.Save(&feature.Feature{
		ID:            "look",
		Name:          "Look",
		Status:        status,
		CurrentPhase:  feature.PhaseDesign,
		Pipeline:      feature.PipelineLarge,
		ActiveRun:     1,
		RunCount:      1,
		SchemaVersion: feature.SchemaVersionCurrent,
		Look:          look,
	}); err != nil {
		t.Fatal(err)
	}
	return mgr
}

func loadLookFeature(t *testing.T, mgr *feature.Manager) *feature.Feature {
	t.Helper()
	f, err := mgr.Store.Load("look")
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func TestLookStatusTransitions(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		from, to feature.Status
		want     bool
	}{
		{feature.StatusDesigning, feature.StatusLookNeedsReview, true},
		{feature.StatusLookNeedsReview, feature.StatusDesigning, true},
		{feature.StatusLookNeedsReview, feature.StatusFailed, true},
		{feature.StatusLookNeedsReview, feature.StatusInterrupted, false},
		{feature.StatusLookNeedsReview, feature.StatusPlanReady, false},
		{feature.StatusDesignReady, feature.StatusLookNeedsReview, false},
	} {
		f := &feature.Feature{Status: tt.from}
		if err := f.Transition(tt.to); (err == nil) != tt.want {
			t.Errorf("%s -> %s error = %v, want allowed %v", tt.from, tt.to, err, tt.want)
		}
	}
	if !feature.StatusLookNeedsReview.IsNeedsReview() || feature.StatusLookNeedsReview.IsRunning() {
		t.Error("LookNeedsReview must wait on the user, not run")
	}
}

func TestLookRoundsPersistAndResolveOnce(t *testing.T) {
	t.Parallel()
	mgr := saveLookFeature(t, feature.StatusDesignReady, nil)

	if err := mgr.StartLook("look", feature.LookState{Round: 1}); err != nil {
		t.Fatal(err)
	}
	f := loadLookFeature(t, mgr)
	if f.Status != feature.StatusDesigning || f.ActiveTimingKey != "look" || f.Look == nil || *f.Look != (feature.LookState{State: feature.LookMaking, Round: 1}) {
		t.Fatalf("making = %s %q %+v", f.Status, f.ActiveTimingKey, f.Look)
	}
	if err := mgr.ResolveLook("look", 1, feature.LookState{State: feature.LookSkipped, Round: 1}, ""); !errors.Is(err, feature.ErrLookNotWaiting) {
		t.Fatalf("decision while making error = %v, want ErrLookNotWaiting", err)
	}
	if err := mgr.NeedsLookReview("look"); err != nil {
		t.Fatal(err)
	}
	if f = loadLookFeature(t, mgr); !f.WaitingForLook(1) || f.WaitingForLook(2) {
		t.Fatalf("ready = %s %+v", f.Status, f.Look)
	}

	next := feature.LookState{State: feature.LookMaking, Round: 2, Notes: "warmer"}
	if err := mgr.ResolveLook("look", 1, next, ""); err != nil {
		t.Fatal(err)
	}
	if err := mgr.ResolveLook("look", 1, next, ""); !errors.Is(err, feature.ErrLookNotWaiting) {
		t.Fatalf("second decision error = %v, want ErrLookNotWaiting", err)
	}
	if err := mgr.NeedsLookReview("look"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.ResolveLook("look", 1, next, ""); !errors.Is(err, feature.ErrLookNotWaiting) {
		t.Fatalf("stale round error = %v, want ErrLookNotWaiting", err)
	}

	picked := feature.LookState{State: feature.LookPicked, Round: 2, Option: "B", Notes: "keep it"}
	if err := mgr.ResolveLook("look", 2, picked, "/run/look/approved/look.md"); err != nil {
		t.Fatal(err)
	}
	f = loadLookFeature(t, mgr)
	if f.Status != feature.StatusDesigning || f.ActiveTimingKey != "design" || *f.Look != picked || f.Artifacts[feature.LookArtifactKey] != "/run/look/approved/look.md" {
		t.Fatalf("picked = %s %q %+v %v", f.Status, f.ActiveTimingKey, f.Look, f.Artifacts)
	}
}

func TestFeatureWithoutLookLoadsAsBefore(t *testing.T) {
	t.Parallel()
	mgr := saveLookFeature(t, feature.StatusDesigning, nil)
	runYAML, err := os.ReadFile(filepath.Join(mgr.Store.RunDir("look", 1), "run.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	featureYAML, err := os.ReadFile(filepath.Join(mgr.Store.BaseDir, "look", "feature.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range [][]byte{runYAML, featureYAML} {
		if strings.Contains(string(data), "look:") {
			t.Fatalf("a feature without the step stores look fields:\n%s", data)
		}
	}
	if f := loadLookFeature(t, mgr); f.Look != nil || f.Checkpoints.PickLook {
		t.Fatalf("look = %+v, pick_look = %v; want neither", f.Look, f.Checkpoints.PickLook)
	}
}

func TestRewindCarriesLook(t *testing.T) {
	t.Parallel()
	picked := &feature.LookState{State: feature.LookPicked, Round: 2, Option: "B", Notes: "keep it"}
	for _, tt := range []struct {
		name         string
		look         *feature.LookState
		target       feature.Phase
		want         *feature.LookState
		wantRounds   bool
		wantArtifact bool
	}{
		{name: "research drops it", look: picked, target: feature.PhaseResearch},
		{name: "design reopens the picked round", look: picked, target: feature.PhaseDesign,
			want: &feature.LookState{State: feature.LookReady, Round: 2, Option: "B", Notes: "keep it"}, wantRounds: true},
		{name: "design reopens a skipped round", look: &feature.LookState{State: feature.LookSkipped, Round: 1}, target: feature.PhaseDesign,
			want: &feature.LookState{State: feature.LookReady, Round: 1}, wantRounds: true},
		{name: "design falls back to the last finished round", look: &feature.LookState{State: feature.LookMaking, Round: 2, Notes: "warmer"}, target: feature.PhaseDesign,
			want: &feature.LookState{State: feature.LookReady, Round: 1}, wantRounds: true},
		{name: "design without a finished round starts over", look: &feature.LookState{State: feature.LookMaking, Round: 1}, target: feature.PhaseDesign},
		{name: "plan keeps the pick", look: picked, target: feature.PhasePlan, want: picked, wantRounds: true, wantArtifact: true},
		{name: "implement keeps the pick", look: picked, target: feature.PhaseImplement, want: picked, wantRounds: true, wantArtifact: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			mgr := newTestManager(t)
			f, _ := seedRewindableFeature(t, mgr)
			lookMd := filepath.Join(mgr.Store.RunDir(f.ID, 1), filepath.Join("look", "approved", "look.md"))
			writeCarryForwardFile(t, lookMd, "# Approved look\n")
			writeCarryForwardFile(t, filepath.Join(mgr.Store.RunDir(f.ID, 1), "look", "round-01", "brief.md"), "# Brief\n")
			if err := mgr.Store.Modify(f.ID, func(ff *feature.Feature) error {
				ff.Pipeline = feature.PipelineLarge
				ff.Look = tt.look
				if ff.Artifacts == nil {
					ff.Artifacts = map[string]string{}
				}
				ff.Artifacts[feature.LookArtifactKey] = lookMd
				ff.RecordSessionCost(feature.SessionCostRecord{SessionID: "s-look", PhaseKey: "look", CostUSD: 3})
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if _, _, err := mgr.RewindWithRequest(f.ID, feature.RewindRequest{TargetPhase: tt.target}); err != nil {
				t.Fatalf("RewindWithRequest: %v", err)
			}
			got, err := mgr.Store.Load(f.ID)
			if err != nil {
				t.Fatal(err)
			}
			if (got.Look == nil) != (tt.want == nil) || got.Look != nil && *got.Look != *tt.want {
				t.Errorf("look = %+v, want %+v", got.Look, tt.want)
			}
			if cost := got.PhaseCosts["look"]; (cost == 3) != tt.wantRounds {
				t.Errorf("look cost = %v, want carried %v", cost, tt.wantRounds)
			}
			_, err = os.Stat(filepath.Join(mgr.Store.RunDir(f.ID, 2), "look", "round-01", "brief.md"))
			if (err == nil) != tt.wantRounds {
				t.Errorf("round files carried = %v, want %v", err == nil, tt.wantRounds)
			}
			artifact := got.Artifacts[feature.LookArtifactKey]
			if want := map[bool]string{true: filepath.Join("look", "approved", "look.md")}[tt.wantArtifact]; artifact != want {
				t.Errorf("look artifact = %q, want %q", artifact, want)
			}
		})
	}
}

func TestPickLookStaysOffForChildren(t *testing.T) {
	t.Parallel()
	mgr := newChildTestManager(t, map[string]string{"/wt/repo": "aaaa"}, cleanEverywhere())
	saveChildTestParent(t, mgr, &feature.Feature{
		ID:          "p-look",
		Slug:        "p-look",
		Status:      feature.StatusPublished,
		Pipeline:    feature.PipelineLarge,
		Checkpoints: feature.DefaultCheckpointsForProfile(feature.PipelineLarge),
		Repos: []feature.FeatureRepo{
			{Name: "repo", Path: "/src/repo", WorktreePath: "/wt/repo", Branch: "main", BaseBranch: "main"},
		},
	})
	spec := childTestSpec()
	spec.Pipeline = feature.PipelineLarge
	spec.Checkpoints = &feature.Checkpoints{PickLook: true, DesignReview: true}
	child, err := mgr.CreateRefactorChild("p-look", spec)
	if err != nil {
		t.Fatal(err)
	}
	check := func(step string, wantParent bool) {
		t.Helper()
		parent, err := mgr.Store.Load("p-look")
		if err != nil {
			t.Fatal(err)
		}
		reloaded, err := mgr.Store.Load(child.ID)
		if err != nil {
			t.Fatal(err)
		}
		if parent.Checkpoints.PickLook != wantParent || reloaded.Checkpoints.PickLook {
			t.Fatalf("%s: pick_look parent = %v, child = %v; want %v and off", step, parent.Checkpoints.PickLook, reloaded.Checkpoints.PickLook, wantParent)
		}
	}
	check("launch", true)
	on := feature.PairedConfigInput{Checkpoints: feature.Checkpoints{PickLook: true}}
	if _, err := mgr.Store.UpdatePairedConfig("p-look", on, feature.PipelineLarge, "p-look"); err != nil {
		t.Fatal(err)
	}
	check("update through the parent", true)
	if _, err := mgr.Store.UpdatePairedConfig("p-look", feature.PairedConfigInput{}, feature.PipelineLarge, child.ID); err != nil {
		t.Fatal(err)
	}
	check("update through the child", true)
	if _, err := mgr.Store.UpdatePairedConfig("p-look", feature.PairedConfigInput{}, feature.PipelineLarge, "p-look"); err != nil {
		t.Fatal(err)
	}
	check("turned off on the parent", false)
}
