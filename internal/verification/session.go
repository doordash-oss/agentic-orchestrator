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
// The agent chooses only a configured repository name. It never supplies a
// path, branch, revision, remote URL, workflow or shell command.
const SessionEnv = "AGENTICO_VERIFICATION_SESSION"
const timeout = 3 * time.Minute

type request struct{ Token, Repo string }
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
	receipt, err := verify(ctx, load, initial, req.Repo)
	resp := reply{Receipt: receipt}
	if err != nil {
		resp.Error = err.Error()
	}
	_ = json.NewEncoder(conn).Encode(resp)
}

// Request is the client side used by the verify-remote CLI. No server
// discovery credentials or GitHub authentication are passed in the request.
func Request(session, repo string, stdout io.Writer) error {
	path, token, ok := strings.Cut(session, ":")
	if !ok || token == "" {
		return errors.New("verify-remote requires an enabled implementation or QA session")
	}
	conn, err := net.DialTimeout("unix", path, 3*time.Second)
	if err != nil {
		return errors.New("verification session unavailable")
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout + 10*time.Second))
	if err = json.NewEncoder(conn).Encode(request{Token: token, Repo: repo}); err != nil {
		return err
	}
	var resp reply
	if err = json.NewDecoder(io.LimitReader(conn, 16384)).Decode(&resp); err != nil {
		return err
	}
	if resp.Error != "" {
		return errors.New(resp.Error)
	}
	return json.NewEncoder(stdout).Encode(resp.Receipt)
}
