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

package integration

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/session"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
)

// TestSessionManagerMultipleSessions tests running multiple sessions concurrently.
func TestSessionManagerMultipleSessions(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping integration test in short mode")
	}

	tmpDir := t.TempDir()

	// Two scripts that run concurrently, emitting stream-json
	assist1 := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Session 1 running"}]}}`
	assist2 := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Session 2 running"}]}}`
	script1 := testutil.WriteScript(t, tmpDir, "session1.sh",
		testutil.JSONLInit+"\n"+`echo '`+assist1+`'`+"\n"+testutil.JSONLSuccess+"\n")
	script2 := testutil.WriteScript(t, tmpDir, "session2.sh",
		testutil.JSONLInit+"\n"+`echo '`+assist2+`'`+"\n"+testutil.JSONLSuccess+"\n")

	eventCh := make(chan interface{}, 100)
	sm := session.NewManager(eventCh)
	defer sm.Shutdown()

	sess1, err := sm.StartSession("sess-1", "feat-1", feature.PhaseResearch, []string{"bash", script1}, tmpDir, nil, &session.SessionOpts{Protocol: testutil.SessionProtocol("")})
	if err != nil {
		t.Fatalf("StartSession 1: %v", err)
	}
	sess2, err := sm.StartSession("sess-2", "feat-2", feature.PhaseResearch, []string{"bash", script2}, tmpDir, nil, &session.SessionOpts{Protocol: testutil.SessionProtocol("")})
	if err != nil {
		t.Fatalf("StartSession 2: %v", err)
	}

	// Wait for both to complete
	done := make(chan struct{})
	go func() {
		sess1.Wait()
		sess2.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("sessions did not complete within timeout")
	}

	// Verify outputs from assistant messages
	out1 := sess1.MessageLog().AssistantText()
	if !strings.Contains(out1, "Session 1 running") {
		t.Errorf("session 1 output missing expected text: %s", out1)
	}

	out2 := sess2.MessageLog().AssistantText()
	if !strings.Contains(out2, "Session 2 running") {
		t.Errorf("session 2 output missing expected text: %s", out2)
	}

	// Verify active sessions returns empty after completion
	active := sm.ActiveSessions()
	if len(active) != 0 {
		t.Errorf("expected 0 active sessions, got %d", len(active))
	}
}

// TestSessionWithLogFile tests that session output is correctly written to a log file.
func TestSessionWithLogFile(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping integration test in short mode")
	}

	tmpDir := t.TempDir()

	assist1 := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Line 1: hello"}]}}`
	assist2 := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Line 2: world"}]}}`
	script := testutil.WriteScript(t, tmpDir, "log-test.sh",
		testutil.JSONLInit+"\n"+`echo '`+assist1+`'`+"\n"+`echo '`+assist2+`'`+"\n"+testutil.JSONLSuccess+"\n")

	eventCh := make(chan interface{}, 100)
	sm := session.NewManager(eventCh)
	defer sm.Shutdown()

	logPath := filepath.Join(tmpDir, "output.txt")
	sess, err := sm.StartSession(
		"log-test",
		"feat-log",
		feature.PhaseResearch,
		[]string{"bash", script},
		tmpDir,
		nil,
		&session.SessionOpts{LogPath: logPath, Protocol: testutil.SessionProtocol("")},
	)
	if err != nil {
		t.Fatalf("StartSession: %v", err)
	}

	// Wait for completion
	done := make(chan struct{})
	go func() {
		sess.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("session did not complete within timeout")
	}

	// Verify log file contains JSONL output
	logData, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("Read log file: %v", err)
	}
	logStr := string(logData)
	if !strings.Contains(logStr, "Line 1: hello") {
		t.Errorf("expected log to contain 'Line 1: hello' in JSON, got: %s", logStr)
	}
	if !strings.Contains(logStr, `"subtype":"success"`) {
		t.Errorf("expected log to contain result message, got: %s", logStr)
	}

	// Verify message log captured assistant text
	assistText := sess.MessageLog().AssistantText()
	if !strings.Contains(assistText, "Line 2: world") {
		t.Errorf("expected message log to contain 'Line 2: world', got: %s", assistText)
	}
}

// TestPIDFileLifecycle tests that PID files are created during a session and cleaned up after.
func TestPIDFileLifecycle(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping integration test in short mode")
	}

	tmpDir := t.TempDir()
	pidDir := filepath.Join(tmpDir, "pids")
	os.MkdirAll(pidDir, 0o755)

	script := testutil.WriteScript(t, tmpDir, "pid-test.sh",
		testutil.JSONLInit+"\n"+`sleep 0.2`+"\n"+testutil.JSONLSuccess+"\n")

	eventCh := make(chan interface{}, 100)
	sm := session.NewManager(eventCh)
	defer sm.Shutdown()

	sess, err := sm.StartSession(
		"pid-test",
		"feat-pid",
		feature.PhaseImplement,
		[]string{"bash", script},
		tmpDir,
		nil,
		&session.SessionOpts{PIDDir: pidDir, Iteration: 1, RepoName: "pid-repo", Protocol: testutil.SessionProtocol("")},
	)
	if err != nil {
		t.Fatalf("StartSession: %v", err)
	}

	// Session.Start writes the PID file before StartSession returns; the
	// script's sleep keeps the child alive for this check.
	pidFile := filepath.Join(pidDir, "session-pid-repo-pid-test.pid")
	if _, err := os.Stat(pidFile); os.IsNotExist(err) {
		t.Error("expected PID file to exist during session execution")
	}

	// Wait for completion
	done := make(chan struct{})
	go func() {
		sess.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("session did not complete within timeout")
	}

	// The read loop removes the PID file before closing Done, so it is gone
	// once Wait returns.
	if _, err := os.Stat(pidFile); !os.IsNotExist(err) {
		t.Error("expected PID file to be removed after session completion")
	}
}
