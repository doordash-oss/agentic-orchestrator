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

package session

import (
	"context"
	"encoding/json"
	"io"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm/askuser"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

// stubProtocol is a minimal llm.Protocol for testing session accessors.
type stubProtocol struct {
	sessionID      string
	transcriptPath string
}

func (p *stubProtocol) SetStdin(io.Writer)                                           {}
func (p *stubProtocol) Handshake(context.Context) error                              { return nil }
func (p *stubProtocol) ParseLine([]byte) ([]llm.SDKMessage, error)                   { return nil, nil }
func (p *stubProtocol) SendUserMessage(string) error                                 { return nil }
func (p *stubProtocol) RespondToControl(string, bool, json.RawMessage, string) error { return nil }
func (p *stubProtocol) RespondToHook(string) error                                   { return nil }
func (p *stubProtocol) Interrupt() error                                             { return llm.ErrNotSupported }
func (p *stubProtocol) RespondToAskUser(string, askuser.Resolved) error {
	return nil
}
func (p *stubProtocol) SessionID() string      { return p.sessionID }
func (p *stubProtocol) TranscriptPath() string { return p.transcriptPath }
func (p *stubProtocol) Close() error           { return nil }

func TestManagerFeatureSessionsReturnsSessionView(t *testing.T) {
	mgr := NewManager(nil)
	s1 := NewSession("s1", "f1", feature.PhaseResearch)
	s2 := NewSession("s2", "f2", feature.PhasePlan)
	registerTestSession(mgr, s1)
	registerTestSession(mgr, s2)

	sessions := mgr.FeatureSessions("f1")
	if len(sessions) != 1 {
		t.Fatalf("FeatureSessions('f1') returned %d sessions, want 1", len(sessions))
	}
	var sv ports.SessionView = sessions[0]
	if sv.FeatureID() != "f1" {
		t.Errorf("FeatureID() = %q, want %q", sv.FeatureID(), "f1")
	}
}
