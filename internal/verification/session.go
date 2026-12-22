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

package verification

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

// A short-lived socket avoids exposing push privileges through the general API.
// The agent chooses a configured repository and, for status or cancellation, a run ID.
// It never supplies a path, branch, revision, URL, workflow or shell command.
const SessionEnv = "AGENTICO_VERIFICATION_SESSION"
const timeout = 3 * time.Minute

type request struct {
	Token, Repo string
	// Keep Repo empty on status and cancellation. Older servers must reject
	// this message instead of treating it as a request to push a snapshot.
	Cancel *runRequest
	Status *runRequest
}
type runRequest struct {
	Repository string
	RunID      int64
}
type reply struct {
	Receipt Receipt
	Error   string
}

func Serve(load Load, initial *feature.Feature) (string, func(), error) {
	dir, err := os.MkdirTemp("", "av-")
	if err != nil {
		return "", nil, err
	}
	path := filepath.Join(dir, "session")
	listener, err := net.Listen("unix", path)
	if err != nil {
		os.Remove(dir)
		return "", nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	token := rand.Text()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			// Serialize requests from this session. The verifier also holds
			// the canonical repo lock to coordinate with other sessions.
			serveOne(ctx, conn, load, initial, token)
		}
	}()
	return path + ":" + token, func() { cancel(); listener.Close(); os.Remove(dir) }, nil
}

func serveOne(parent context.Context, conn net.Conn, load Load, initial *feature.Feature, token string) {
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var req request
	if err := json.NewDecoder(io.LimitReader(conn, 4096)).Decode(&req); err != nil || req.Token != token {
		return
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	repo := req.Repo
	var cancelID, statusID int64
	if req.Status != nil {
		if repo != "" || req.Cancel != nil || req.Status.RunID <= 0 {
			return
		}
		repo, statusID = req.Status.Repository, req.Status.RunID
	} else if req.Cancel != nil {
		if repo != "" || req.Cancel.RunID <= 0 {
			return
		}
		repo, cancelID = req.Cancel.Repository, req.Cancel.RunID
	}
	if repo == "" {
		return
	}
	receipt, err := verify(ctx, load, initial, repo, cancelID, statusID)
	resp := reply{Receipt: receipt}
	if err != nil {
		resp.Error = err.Error()
	}
	_ = json.NewEncoder(conn).Encode(resp)
}

// Request is the client side used by the verify-remote CLI. No server
// discovery credentials or GitHub authentication are passed in the request.
func Request(session, repo string, stdout io.Writer) error {
	return send(session, request{Repo: repo}, stdout)
}

// Cancel requests normal cancellation of an older verification run.
func Cancel(session, repo string, id int64, stdout io.Writer) error {
	if id <= 0 {
		return errors.New("invalid verification run ID")
	}
	return send(session, request{Cancel: &runRequest{Repository: repo, RunID: id}}, stdout)
}

// Status reads the current job steps and checkpoint names without dispatching a run.
func Status(session, repo string, id int64, stdout io.Writer) error {
	if id <= 0 {
		return errors.New("invalid verification run ID")
	}
	return send(session, request{Status: &runRequest{Repository: repo, RunID: id}}, stdout)
}

func send(session string, req request, stdout io.Writer) error {
	path, token, ok := strings.Cut(session, ":")
	if !ok || token == "" {
		return errors.New("remote verification requires an enabled implementation or QA session")
	}
	conn, err := net.DialTimeout("unix", path, 3*time.Second)
	if err != nil {
		return errors.New("verification session unavailable")
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout + 10*time.Second))
	req.Token = token
	if err = json.NewEncoder(conn).Encode(req); err != nil {
		return err
	}
	var resp reply
	if err = json.NewDecoder(io.LimitReader(conn, 512<<10)).Decode(&resp); err != nil {
		return err
	}
	if resp.Error != "" {
		return errors.New(resp.Error)
	}
	return json.NewEncoder(stdout).Encode(resp.Receipt)
}
