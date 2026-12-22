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
	"fmt"
	"net/http"
	"os"
	"strconv"
	"unicode/utf8"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/errcat"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

const maxLookNotesLen = 4000

// handleLookRoute dispatches the Pick a look surface under
// /api/v1/features/{feature_id}/look.
func (h *apiHandler) handleLookRoute(w http.ResponseWriter, r *http.Request, featureID string, parts []string) {
	switch {
	case len(parts) == 0:
		if requireMethod(w, r, http.MethodGet) {
			h.handleLook(w, featureID)
		}
	case len(parts) == 1 && parts[0] == routeSegmentDecision:
		if requireMethod(w, r, http.MethodPost) {
			h.handleLookDecision(w, r, featureID)
		}
	case len(parts) == 6 && parts[0] == "rounds" && parts[2] == "options" && parts[4] == "screens":
		if requireMethod(w, r, http.MethodGet) {
			h.handleLookImage(w, r, featureID, parts[1], parts[3], parts[5])
		}
	default:
		writeAPIError(w, http.StatusNotFound, errcat.NotFound, errcat.WithParams(errcat.SubjectParams{Subject: "Endpoint"}))
	}
}

func (h *apiHandler) handleLook(w http.ResponseWriter, featureID string) {
	f, err := h.loadFeature(featureID)
	if err != nil {
		writeStoreError(w, err, featureID)
		return
	}
	if f.Look == nil {
		writeAPIError(w, http.StatusNotFound, errcat.NotFound, errcat.WithParams(errcat.SubjectParams{Subject: "Look"}))
		return
	}
	resp := LookResponse{
		FeatureID: featureID,
		RunNumber: f.ActiveRun,
		State:     LookResponseState(f.Look.State),
		Round:     f.Look.Round,
		Screens:   []LookScreen{},
		Options:   []LookOption{},
		Option:    f.Look.Option,
		Notes:     f.Look.Notes,
	}
	if f.Look.State != feature.LookMaking {
		options, err := agent.LoadLookOptions(h.lookRoundDir(f, f.Look.Round))
		if err != nil {
			writeAPIError(w, http.StatusInternalServerError, errcat.InternalError, errcat.WithDiagnostics(err.Error()))
			return
		}
		for _, screen := range options.Screens {
			resp.Screens = append(resp.Screens, LookScreen{ID: screen.ID, Name: screen.Name})
		}
		for _, option := range options.Options {
			resp.Options = append(resp.Options, LookOption{ID: LookOptionID(option.ID), Summary: option.Summary})
		}
	}
	writeActionJSON(w, http.StatusOK, &resp)
}

func (h *apiHandler) lookRoundDir(f *feature.Feature, round int) string {
	return agent.LookRoundDir(h.store.RunDir(f.ID, f.ActiveRun), round)
}

// handleLookImage serves one picture of a finished round. The file is found
// through the ids in the round's own options, never by joining request text
// into a path.
func (h *apiHandler) handleLookImage(w http.ResponseWriter, r *http.Request, featureID, rawRound, optionID, screenID string) {
	f, err := h.loadFeature(featureID)
	if err != nil {
		writeStoreError(w, err, featureID)
		return
	}
	notFound := func() {
		writeAPIError(w, http.StatusNotFound, errcat.NotFound, errcat.WithParams(errcat.SubjectParams{Subject: "Picture"}))
	}
	round, err := strconv.Atoi(rawRound)
	if err != nil || round < 1 || f.Look == nil || round > f.Look.Round ||
		(round == f.Look.Round && f.Look.State == feature.LookMaking) {
		notFound()
		return
	}
	roundDir := h.lookRoundDir(f, round)
	options, err := agent.LoadLookOptions(roundDir)
	if err != nil {
		notFound()
		return
	}
	path, ok := options.PicturePath(roundDir, optionID, screenID)
	if !ok {
		notFound()
		return
	}
	file, err := os.Open(path)
	if err != nil {
		notFound()
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		notFound()
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// A rewind can put another picture behind the same address.
	w.Header().Set("Cache-Control", "private, no-cache")
	http.ServeContent(w, r, "", info.ModTime(), file)
}

func (h *apiHandler) handleLookDecision(w http.ResponseWriter, r *http.Request, featureID string) {
	if !h.requireTrustedMutation(w, r) {
		return
	}
	if _, err := h.loadFeature(featureID); err != nil {
		writeStoreError(w, err, featureID)
		return
	}
	serveMutation(w, r, http.StatusOK, func(req *LookDecisionRequest) bool {
		if problem := lookDecisionProblem(req); problem != "" {
			writeAPIError(w, http.StatusBadRequest, errcat.BadRequest, errcat.WithDiagnostics(problem))
			return false
		}
		return true
	}, func(req LookDecisionRequest) (LookDecisionResponse, error) {
		return h.mutations.DecideLook(featureID, req)
	})
}

func lookDecisionProblem(req *LookDecisionRequest) string {
	switch {
	case req.Round < 1:
		return "round must be 1 or higher"
	case !req.Decision.Valid():
		return "decision must be pick, another_round, or skip"
	case req.Decision == Pick && !req.Option.Valid():
		return "option must be A, B, or C"
	case req.Decision != Pick && req.Option != "":
		return "option is only for pick"
	case utf8.RuneCountInString(req.Notes) > maxLookNotesLen:
		return fmt.Sprintf("notes must be at most %d characters", maxLookNotesLen)
	}
	return ""
}
