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
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
	"github.com/doordash-oss/agentic-orchestrator/internal/session"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil/mocks"
)

// raceSafeActiveSessionView overrides fakeSessionView.IsActive with an
// atomic flag so a test can flip session liveness from a different
// goroutine than the one driving handleSessionOutputStream's poll loop,
// without racing on fakeSessionView's plain status field.
type raceSafeActiveSessionView struct {
	*fakeSessionView
	active atomic.Bool
}

func (s *raceSafeActiveSessionView) IsActive() bool { return s.active.Load() }

func TestSessionOutputStreamEmitsIndexedTranscriptRecordsAndTerminates(t *testing.T) {
	t.Parallel()

	sess := &fakeSessionView{
		MockSessionView: &mocks.MockSessionView{
			IDVal:     fixtureSessionID,
			StatusVal: ports.SessionDone,
		},
	}
	sess.log = session.NewMessageLog()
	sess.log.Append(llm.SDKMessage{Type: roleAssistant, Assistant: &llm.AssistantMessage{
		Type:    roleAssistant,
		Message: llm.ConversationMsg{Role: roleAssistant, Content: []llm.ContentBlock{{Type: blockTypeText, Text: "hi"}}},
	}})
	handler := NewHandler(HandlerOptions{
		Sessions:              fakeSessionManager{views: []ports.SessionView{sess}},
		DisableHostValidation: true,
	})

	req := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/sess-1/output/stream?from=0", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	resp := w.Result()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d; want 200 body=%s", resp.StatusCode, w.Body.String())
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read stream: %v", err)
	}
	got := string(data)
	if !strings.Contains(got, `"index":0`) || !strings.Contains(got, `"text":"hi"`) {
		t.Fatalf("stream missing indexed transcript record:\n%s", got)
	}
	if !strings.Contains(got, "event: session.output.done") {
		t.Fatalf("stream missing terminal event:\n%s", got)
	}
}

// TestSessionOutputStreamReincludesMutatingTailRow: a final assistant message
// can replace the last streaming partial in place without growing Len(), so
// the changed tail row must be re-sent.
func TestSessionOutputStreamReincludesMutatingTailRow(t *testing.T) {
	t.Parallel()

	log := session.NewMessageLog()
	log.Append(llm.SDKMessage{Type: roleAssistant, Subtype: "partial", Assistant: &llm.AssistantMessage{
		Type:    roleAssistant,
		Message: llm.ConversationMsg{Role: roleAssistant, Content: []llm.ContentBlock{{Type: blockTypeText, Text: "partial"}}},
	}})
	sess := &raceSafeActiveSessionView{fakeSessionView: &fakeSessionView{
		MockSessionView: &mocks.MockSessionView{
			IDVal: fixtureSessionID,
		},
	}}
	sess.log = log
	sess.active.Store(true)
	handler := NewHandler(HandlerOptions{
		Sessions:              fakeSessionManager{views: []ports.SessionView{sess}},
		DisableHostValidation: true,
	})

	rec := newStreamRecorder()
	done := make(chan struct{})
	go func() {
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/sessions/sess-1/output/stream?from=0", nil))
		close(done)
	}()

	// Once the first (partial) row is on the wire, mutate the tail in place
	// (the production path: a final assistant message replaces the in-flight
	// streaming partial) and mark the session finished so the handler
	// terminates.
	waitForStreamBody(t, rec, "initial partial row", func(body string) bool {
		return strings.Contains(body, `"text":"partial"`)
	})
	log.UpdateLastAssistantPartial(llm.SDKMessage{Type: roleAssistant, Assistant: &llm.AssistantMessage{
		Type:    roleAssistant,
		Message: llm.ConversationMsg{Role: roleAssistant, Content: []llm.ContentBlock{{Type: blockTypeText, Text: "final"}}},
	}})
	waitForStreamBody(t, rec, "re-sent mutated tail row (index re-included on tick)", func(body string) bool {
		return strings.Contains(body, `"text":"final"`)
	})
	sess.active.Store(false)

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("handler did not terminate after session finished")
	}

	got := rec.body()
	if !strings.Contains(got, "event: session.output.done") {
		t.Fatalf("stream missing terminal event:\n%s", got)
	}
}

func newActiveStreamSession(log *session.MessageLog) *raceSafeActiveSessionView {
	sess := &raceSafeActiveSessionView{fakeSessionView: &fakeSessionView{
		MockSessionView: &mocks.MockSessionView{IDVal: fixtureSessionID},
	}}
	sess.log = log
	sess.active.Store(true)
	return sess
}

// streamRecorder is a ResponseRecorder whose body can be read while the
// handler is still writing to it, so a test can poll for SSE frames.
type streamRecorder struct {
	mu     sync.Mutex
	header http.Header
	buf    strings.Builder
}

func newStreamRecorder() *streamRecorder { return &streamRecorder{header: http.Header{}} }

func (r *streamRecorder) Header() http.Header { return r.header }

func (r *streamRecorder) WriteHeader(int) {}

func (r *streamRecorder) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.buf.Write(p)
}

func (r *streamRecorder) Flush() {}

func (r *streamRecorder) body() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.buf.String()
}

// waitForStreamBody polls the live stream body until cond holds.
func waitForStreamBody(t *testing.T, rec *streamRecorder, what string, cond func(body string) bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond(rec.body()) {
		if time.Now().After(deadline) {
			t.Fatalf("stream never showed %s:\n%s", what, rec.body())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

const keepaliveComment = ": keepalive\n\n"

// waitForIdleTicks waits until the stream has written n keepalive comments
// after marker. With heartbeat_ms at its floor every idle poll tick writes
// one, so this proves n ticks passed without a resend. It returns early if
// marker is sent again, leaving the caller's frame counts to report it.
func waitForIdleTicks(t *testing.T, rec *streamRecorder, marker string, n int) {
	t.Helper()
	waitForStreamBody(t, rec, fmt.Sprintf("%d keepalive comments after %s", n, marker), func(body string) bool {
		at := strings.Index(body, marker)
		return at >= 0 && (strings.Count(body[at:], keepaliveComment) >= n || strings.Count(body, marker) > 1)
	})
}

// runOutputStream serves path against sess, calls during while the stream is
// live, then ends the session and returns the full body.
func runOutputStream(t *testing.T, sess *raceSafeActiveSessionView, path string, during func(rec *streamRecorder)) string {
	t.Helper()
	handler := NewHandler(HandlerOptions{
		Sessions:              fakeSessionManager{views: []ports.SessionView{sess}},
		DisableHostValidation: true,
	})
	rec := newStreamRecorder()
	done := make(chan struct{})
	go func() {
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		close(done)
	}()
	during(rec)
	sess.active.Store(false)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("handler did not terminate after session finished")
	}
	return rec.body()
}

func outputFrameCount(body string, index int) int {
	return strings.Count(body, fmt.Sprintf("id: %d\nevent: session.output\n", index))
}

func TestSessionOutputStreamSendsIdleRowsOnce(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		from int
		want map[int]int
	}{
		{name: "from start", from: 0, want: map[int]int{0: 1, 1: 1, 2: 1}},
		{name: "resume refreshes last seen row", from: 2, want: map[int]int{0: 0, 1: 1, 2: 1}},
		{name: "caught up", from: 3, want: map[int]int{0: 0, 1: 0, 2: 1}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			log := session.NewMessageLog()
			for _, text := range []string{"a", "b", "c"} {
				log.Append(assistantText(text))
			}
			sess := newActiveStreamSession(log)
			path := fmt.Sprintf("/api/v1/sessions/sess-1/output/stream?from=%d&heartbeat_ms=10", tc.from)
			body := runOutputStream(t, sess, path, func(rec *streamRecorder) {
				waitForIdleTicks(t, rec, `"text":"c"`, 2)
			})
			for index, want := range tc.want {
				if got := outputFrameCount(body, index); got != want {
					t.Errorf("row %d sent %d times; want %d\n%s", index, got, want, body)
				}
			}
			if !strings.Contains(body, "event: session.output.done") {
				t.Fatalf("stream missing terminal event:\n%s", body)
			}
		})
	}
}

func TestSessionOutputStreamResendsTailOncePerChange(t *testing.T) {
	t.Parallel()

	log := session.NewMessageLog()
	partial := func(text string) llm.SDKMessage {
		msg := assistantText(text)
		msg.Subtype = "partial"
		return msg
	}
	log.Append(partial("one"))
	sess := newActiveStreamSession(log)
	body := runOutputStream(t, sess, "/api/v1/sessions/sess-1/output/stream?from=0&heartbeat_ms=10", func(rec *streamRecorder) {
		sent := func(text string) {
			t.Helper()
			waitForStreamBody(t, rec, fmt.Sprintf("row text %q", text), func(body string) bool {
				return strings.Contains(body, fmt.Sprintf(`"text":%q`, text))
			})
		}
		sent("one")
		log.UpdateLastAssistantPartial(partial("two"))
		sent("two")
		log.UpdateLastAssistantPartial(assistantText("three"))
		sent("three")
		log.Append(assistantText("four"))
		waitForIdleTicks(t, rec, `"text":"four"`, 1)
	})
	if got := outputFrameCount(body, 0); got != 3 {
		t.Errorf("row 0 sent %d times; want 3 (initial + two changes)\n%s", got, body)
	}
	if got := outputFrameCount(body, 1); got != 1 {
		t.Errorf("row 1 sent %d times; want 1\n%s", got, body)
	}
	for _, text := range []string{"one", "two", "three", "four"} {
		if got := strings.Count(body, fmt.Sprintf(`"text":%q`, text)); got != 1 {
			t.Errorf("text %q sent %d times; want 1\n%s", text, got, body)
		}
	}
}

func TestSessionOutputStreamErrorIsRetriableForActiveSession(t *testing.T) {
	t.Parallel()

	handler := NewHandler(HandlerOptions{
		Sessions: fakeSessionManager{views: []ports.SessionView{&fakeSessionView{
			MockSessionView: &mocks.MockSessionView{
				IDVal:     fixtureSessionID,
				StatusVal: ports.SessionRunning,
			},
		}}},
		DisableHostValidation: true,
	})

	req := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/sess-1/output/stream?from=-1", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	resp := w.Result()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d; want 400 body=%s", resp.StatusCode, w.Body.String())
	}
}
