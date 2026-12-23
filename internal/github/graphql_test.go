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

package github_test

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/github"
	"github.com/doordash-oss/agentic-orchestrator/test/testutil"
)

const firstReviewThreadPage = `{"data":{"repository":{"pullRequest":{"reviewThreads":{
	"pageInfo":{"hasNextPage":true,"endCursor":"next"},
	"nodes":[{"id":"PRRT_abc","isResolved":false,"comments":{"nodes":[{"databaseId":100}]}}]
}}}}}`

func TestReviewThreadMapReturnsUnresolvedThreadsAcrossPages(t *testing.T) {
	fake := testutil.InstallFakeGitHubAPI(t)
	fake.Mux.HandleFunc("/graphql", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Query     string
			Variables struct{ After string }
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decoding request: %v", err)
			return
		}
		if fake.RequestCount("POST /graphql") == 1 {
			fmt.Fprint(w, firstReviewThreadPage)
			return
		}
		if req.Variables.After != "next" || !strings.Contains(req.Query, "after: $after") {
			t.Errorf("expected query to follow the first page cursor, got %+v", req)
		}
		fmt.Fprint(w, `{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[
			{"id":"PRRT_def","isResolved":true,"comments":{"nodes":[{"databaseId":200}]}},
			{"id":"PRRT_ghi","isResolved":false,"comments":{"nodes":[{"databaseId":300}]}}
		]}}}}}`)
	})

	client, _ := github.ForHost("github.com")
	threads, err := client.ReviewThreadMap("acme", "widgets", 7)
	if err != nil {
		t.Fatalf("ReviewThreadMap() error = %v", err)
	}
	if len(threads) != 2 || threads[100] != "PRRT_abc" || threads[300] != "PRRT_ghi" {
		t.Fatalf("threads = %v; want only unresolved threads from both pages", threads)
	}
}

func TestReviewThreadMapDiscardsPartialResultsOnError(t *testing.T) {
	fake := testutil.InstallFakeGitHubAPI(t)
	fake.Mux.HandleFunc("/graphql", func(w http.ResponseWriter, r *http.Request) {
		if fake.RequestCount("POST /graphql") > 1 {
			http.Error(w, "second page unavailable", http.StatusBadGateway)
			return
		}
		fmt.Fprint(w, firstReviewThreadPage)
	})

	client, _ := github.ForHost("github.com")
	threads, err := client.ReviewThreadMap("acme", "widgets", 7)
	if err == nil || threads != nil {
		t.Fatalf("ReviewThreadMap() = %v, %v; want nil map and an error", threads, err)
	}
}

func TestResolveReviewThreadSendsMutation(t *testing.T) {
	fake := testutil.InstallFakeGitHubAPI(t)
	fake.Mux.HandleFunc("/graphql", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "resolveReviewThread") || !strings.Contains(string(body), "PRRT_abc") {
			t.Errorf("mutation body = %s; want resolveReviewThread for PRRT_abc", body)
		}
		fmt.Fprint(w, `{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}`)
	})

	client, _ := github.ForHost("github.com")
	if err := client.ResolveReviewThread("PRRT_abc"); err != nil {
		t.Fatalf("ResolveReviewThread() error = %v", err)
	}
}
