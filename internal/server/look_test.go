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

package server

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/errcat"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
)

const lookTestPath = "/api/v1/features/feat-look"

type lookMutationTarget struct {
	MutationTarget
	received []LookDecisionRequest
	err      error
}

func (t *lookMutationTarget) DecideLook(featureID string, req LookDecisionRequest) (LookDecisionResponse, error) {
	t.received = append(t.received, req)
	return LookDecisionResponse{FeatureID: featureID, Decision: string(req.Decision), Result: "reviewed"}, t.err
}

func newLookHandler(t *testing.T, status feature.Status, look *feature.LookState, opts HandlerOptions) (http.Handler, *feature.Store) {
	t.Helper()
	store := feature.NewStore(t.TempDir())
	if err := store.Save(&feature.Feature{
		ID:            "feat-look",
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
	opts.Features, opts.FeatureStore, opts.DisableHostValidation = store, store, true
	return NewHandler(opts), store
}

func getLook(handler http.Handler, path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, http.NoBody))
	return w
}

func TestGetFeatureLook(t *testing.T) {
	handler, _ := newLookHandler(t, feature.StatusDesigning, nil, HandlerOptions{})
	if w := getLook(handler, lookTestPath+"/look"); w.Code != http.StatusNotFound {
		t.Fatalf("feature without a look = %d, want 404", w.Code)
	}
	if w := getLook(handler, "/api/v1/features/missing/look"); w.Code != http.StatusNotFound {
		t.Fatalf("missing feature = %d, want 404", w.Code)
	}

	handler, _ = newLookHandler(t, feature.StatusDesigning, &feature.LookState{State: feature.LookMaking, Round: 2, Notes: "warmer"}, HandlerOptions{})
	w := getLook(handler, lookTestPath+"/look")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"screens":[]`) || !strings.Contains(w.Body.String(), `"options":[]`) {
		t.Fatalf("making = %d %s, want empty screens and options", w.Code, w.Body)
	}

	handler, store := newLookHandler(t, feature.StatusLookNeedsReview, &feature.LookState{State: feature.LookReady, Round: 1, Option: "B"}, HandlerOptions{})
	testutil.WriteLookRound(t, filepath.Join(store.RunDir("feat-look", 1), "look", "round-01"))
	got := doReviewSessionJSON[LookResponse](t, handler, http.MethodGet, lookTestPath+"/look", nil, http.StatusOK)
	if got.FeatureID != "feat-look" || got.RunNumber != 1 || got.State != Ready || got.Round != 1 || got.Option != "B" || got.APIVersion == "" {
		t.Fatalf("look = %+v", got)
	}
	if len(got.Screens) != 2 || got.Screens[0] != (LookScreen{ID: "game-setup", Name: "Game setup"}) || len(got.Options) != 3 || got.Options[2] != (LookOption{ID: LookOptionIDC, Summary: "Dense and quiet."}) {
		t.Fatalf("screens = %+v, options = %+v", got.Screens, got.Options)
	}
}

func TestGetFeatureLookImage(t *testing.T) {
	handler, store := newLookHandler(t, feature.StatusDesigning, &feature.LookState{State: feature.LookMaking, Round: 2}, HandlerOptions{})
	lookDir := filepath.Join(store.RunDir("feat-look", 1), "look")
	testutil.WriteLookRound(t, filepath.Join(lookDir, "round-01"))
	testutil.WriteLookRound(t, filepath.Join(lookDir, "round-02"))
	testutil.WriteLookRound(t, filepath.Join(lookDir, "round-03"))

	w := getLook(handler, lookTestPath+"/look/rounds/1/options/B/screens/board")
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "image/png" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("picture = %d %v", w.Code, w.Header())
	}
	if !strings.HasPrefix(w.Body.String(), "\x89PNG") {
		t.Fatal("body is not the picture")
	}

	for _, path := range []string{
		"rounds/2/options/B/screens/board", // still being made
		"rounds/3/options/B/screens/board", // past the current round
		"rounds/0/options/B/screens/board",
		"rounds/-1/options/B/screens/board",
		"rounds/x/options/B/screens/board",
		"rounds/1/options/D/screens/board",
		"rounds/1/options/b/screens/board",
		"rounds/1/options/B/screens/other",
		"rounds/1/options/B/screens/board.png",
		"rounds/1/options/../screens/board",
		"rounds/1/options/%2e%2e/screens/board",
		"rounds/1/options/B/screens/..%2fA%2fboard",
		"rounds/1/options/B/screens/..%2f..%2f..%2f..%2frun",
		"rounds/..%2f..%2flook%2fround-01/options/B/screens/board",
		"rounds/1/options/B/screens",
		"rounds/1/options/B/screens/board/extra",
		"rounds",
	} {
		w := getLook(handler, lookTestPath+"/look/"+path)
		if w.Code == http.StatusOK || w.Header().Get("Content-Type") == "image/png" {
			t.Errorf("GET %s = %d %s, want a refusal", path, w.Code, w.Header().Get("Content-Type"))
		}
	}
}

func TestFeatureLookRequiresAuth(t *testing.T) {
	handler, store := newLookHandler(t, feature.StatusLookNeedsReview, &feature.LookState{State: feature.LookReady, Round: 1}, HandlerOptions{AuthToken: "secret-token"})
	testutil.WriteLookRound(t, filepath.Join(store.RunDir("feat-look", 1), "look", "round-01"))
	for _, path := range []string{"/look", "/look/rounds/1/options/A/screens/board"} {
		if w := getLook(handler, lookTestPath+path); w.Code != http.StatusUnauthorized {
			t.Errorf("GET %s without a token = %d, want 401", path, w.Code)
		}
		req := httptest.NewRequest(http.MethodGet, lookTestPath+path, http.NoBody)
		req.Header.Set("Authorization", "Bearer secret-token")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Errorf("GET %s with the token = %d, want 200", path, w.Code)
		}
	}
}

func TestDecideFeatureLook(t *testing.T) {
	look := &feature.LookState{State: feature.LookReady, Round: 1}
	const path = lookTestPath + "/look/decision"
	target := &lookMutationTarget{}
	handler, _ := newLookHandler(t, feature.StatusLookNeedsReview, look, HandlerOptions{Mutations: target})

	longest := strings.Repeat("é", 4000)
	for _, body := range []map[string]any{
		{"round": 1, "decision": "pick", "option": "B", "notes": longest},
		{"round": 1, "decision": "another_round", "notes": "warmer"},
		{"round": 1, "decision": "skip"},
	} {
		got := doReviewSessionJSON[LookDecisionResponse](t, handler, http.MethodPost, path, body, http.StatusOK)
		if got.FeatureID != "feat-look" || got.Decision != body["decision"] || got.APIVersion == "" {
			t.Fatalf("decision = %+v", got)
		}
	}
	if len(target.received) != 3 || target.received[0].Option != "B" || target.received[0].Notes != longest {
		t.Fatalf("received %d decisions", len(target.received))
	}

	for name, body := range map[string]map[string]any{
		"no round":                {"decision": "skip"},
		"unknown decision":        {"round": 1, "decision": "approve"},
		"pick without an option":  {"round": 1, "decision": "pick"},
		"pick of an unknown one":  {"round": 1, "decision": "pick", "option": "D"},
		"option on another round": {"round": 1, "decision": "another_round", "option": "A"},
		"option on skip":          {"round": 1, "decision": "skip", "option": "A"},
		"notes too long":          {"round": 1, "decision": "pick", "option": "A", "notes": longest + "é"},
	} {
		t.Run(name, func(t *testing.T) {
			doReviewSessionJSON[ErrorResponse](t, handler, http.MethodPost, path, body, http.StatusBadRequest)
		})
	}
	if len(target.received) != 3 {
		t.Fatal("an invalid decision reached the orchestrator")
	}

	untrusted := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"round":1,"decision":"skip"}`))
	untrusted.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, untrusted)
	if w.Code != http.StatusForbidden {
		t.Fatalf("decision without the trusted client header = %d, want 403", w.Code)
	}

	target.err = feature.ErrLookNotWaiting
	conflict := doReviewSessionJSON[ErrorResponse](t, handler, http.MethodPost, path, map[string]any{"round": 1, "decision": "skip"}, http.StatusConflict)
	if conflict.Error.Code != string(errcat.Conflict) {
		t.Fatalf("conflict code = %q", conflict.Error.Code)
	}
}

func TestReviewEndpointPointsToLook(t *testing.T) {
	_, store := newLookHandler(t, feature.StatusLookNeedsReview, &feature.LookState{State: feature.LookReady, Round: 1}, HandlerOptions{})
	_, err := newReviewSessionService(store, nil).resolveContext("feat-look")
	var conflict *ActionConflictError
	if !errors.As(err, &conflict) || !strings.Contains(conflict.Detail, lookTestPath+"/look") {
		t.Fatalf("review context error = %v, want a conflict naming the look endpoint", err)
	}

	handler := NewHandler(HandlerOptions{Features: store, FeatureStore: store, DisableHostValidation: true})
	doReviewSessionJSON[ErrorResponse](t, handler, http.MethodGet, lookTestPath+"/reviews", nil, http.StatusConflict)
	doReviewSessionJSON[ErrorResponse](t, handler, http.MethodPost, lookTestPath+"/reviews", map[string]any{}, http.StatusConflict)
}
