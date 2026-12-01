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

package orchestrator_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/config"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/observe"
	"github.com/doordash-oss/agentic-orchestrator/internal/orchestrator"
	"github.com/doordash-oss/agentic-orchestrator/internal/permission"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
	"github.com/doordash-oss/agentic-orchestrator/internal/session"
	"go.uber.org/fx"
)

// ---------------------------------------------------------------------------
// Compile-time interface satisfaction checks
// ---------------------------------------------------------------------------

// Session lifecycle methods require the concrete session manager.
var _ ports.SessionManager = (*session.Manager)(nil)

// ---------------------------------------------------------------------------
// TestOrchestrator_CreateFeature
// ---------------------------------------------------------------------------

func TestOrchestrator_CreateFeature(t *testing.T) {
	store, lifecycle := newStoredFeatureFixture(t)

	var hookCalled bool
	var hookFeature *feature.Feature

	o := orchestrator.New(
		orchestrator.Deps{
			Manager: lifecycle,
			Store:   store,
		},
		orchestrator.Hooks{
			OnFeatureCreated: func(f *feature.Feature) {
				hookCalled = true
				hookFeature = f
			},
		},
	)

	f, err := o.CreateFeature("test feature", "description", nil,
		config.ModelConfig{}, "exit criteria", string(feature.InquirenessHigh), nil)
	if err != nil {
		t.Fatalf("CreateFeature: unexpected error: %v", err)
	}
	if f.ID == "" {
		t.Fatal("returned feature has no ID")
	}
	stored := loadStoredFeature(t, store, f.ID)
	if stored.Name != "test feature" {
		t.Errorf("stored feature name = %q, want test feature", stored.Name)
	}

	// Assert: hook was called with the feature
	if !hookCalled {
		t.Error("OnFeatureCreated hook was not called")
	}
	if hookFeature != f {
		t.Error("OnFeatureCreated hook received wrong feature")
	}

	// Assert: event channel receives FeatureCreated event
	select {
	case ev := <-o.Events():
		if ev.Type != ports.FeatureCreated {
			t.Errorf("event type = %v, want FeatureCreated", ev.Type)
		}
		if ev.FeatureID != f.ID {
			t.Errorf("event FeatureID = %q, want %q", ev.FeatureID, f.ID)
		}
		if ev.Feature != f {
			t.Error("event Feature does not match returned feature")
		}
	default:
		t.Error("no event received on Events() channel")
	}

}

// ---------------------------------------------------------------------------
// TestOrchestrator_CreateFeature_Error
// ---------------------------------------------------------------------------

func TestOrchestrator_CreateFeature_Error(t *testing.T) {
	wantErr := errors.New("storage full")
	store, lifecycle := newStoredFeatureFixture(t)
	store.SetSaveInterceptor(func(*feature.Feature) error { return wantErr })
	t.Cleanup(func() { store.SetSaveInterceptor(nil) })

	var hookCalled bool
	o := orchestrator.New(
		orchestrator.Deps{
			Manager: lifecycle,
			Store:   store,
		},
		orchestrator.Hooks{
			OnFeatureCreated: func(f *feature.Feature) { hookCalled = true },
		},
	)

	_, err := o.CreateFeature("test", "desc", nil, config.ModelConfig{}, "", "", nil)
	if err == nil {
		t.Fatal("CreateFeature: expected error, got nil")
	}
	if !errors.Is(err, wantErr) {
		t.Errorf("error = %v, want wrapped %v", err, wantErr)
	}

	// Assert: hook was NOT called
	if hookCalled {
		t.Error("OnFeatureCreated hook was called on error")
	}

	// Assert: no event emitted
	select {
	case ev := <-o.Events():
		t.Errorf("unexpected event emitted: %v", ev.Type)
	default:
		// expected
	}
}

// ---------------------------------------------------------------------------
// TestOrchestrator_CreateFeature_NilHook
// ---------------------------------------------------------------------------

func TestOrchestrator_CreateFeature_NilHook(t *testing.T) {
	store, lifecycle := newStoredFeatureFixture(t)

	// All hooks are nil (zero value).
	o := orchestrator.New(
		orchestrator.Deps{
			Manager: lifecycle,
			Store:   store,
		},
		orchestrator.Hooks{},
	)

	f, err := o.CreateFeature("test", "desc", nil, config.ModelConfig{}, "", "", nil)
	if err != nil {
		t.Fatalf("CreateFeature: %v", err)
	}
	if f.ID == "" {
		t.Fatal("feature ID is empty")
	}
	if stored := loadStoredFeature(t, store, f.ID); stored.Name != "test" {
		t.Errorf("stored feature name = %q, want test", stored.Name)
	}
}

func TestOrchestrator_FxIntegration(t *testing.T) {
	tmpDir := t.TempDir()
	configPath := filepath.Join(tmpDir, "config.yaml")
	stateDir := filepath.Join(tmpDir, "features")

	var orch *orchestrator.Orchestrator

	app := fx.New(
		fx.Supply(
			fx.Annotate(configPath, fx.ResultTags(`name:"configPath"`)),
			fx.Annotate(stateDir, fx.ResultTags(`name:"stateDir"`)),
			fx.Annotate(make(chan any, 100), fx.ResultTags(`name:"eventCh"`)),
			fx.Annotate(false, fx.ResultTags(`name:"dsp"`)),
		),
		config.Module,
		feature.Module,
		session.Module,
		llm.Module,
		observe.Module,
		permission.Module,
		agent.Module,
		orchestrator.Module,
		fx.Populate(&orch),
		fx.NopLogger,
	)

	ctx := context.Background()
	if err := app.Start(ctx); err != nil {
		t.Fatalf("fx.Start failed: %v", err)
	}

	if orch == nil {
		t.Fatal("orchestrator was not resolved by fx")
	}

	// Verify the orchestrator is functional (event channel is set up).
	if orch.Events() == nil {
		t.Error("orchestrator Events() channel is nil")
	}

	if err := app.Stop(ctx); err != nil {
		t.Fatalf("fx.Stop failed: %v", err)
	}
}
