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
	"compress/gzip"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"github.com/doordash-oss/agentic-orchestrator/internal/errcat"
)

// Only compress buffered reads. Streams must flush immediately, and small
// responses cost more to compress than they save on the wire. Callers set
// Vary before handling conditional requests so 304s carry it as well.
func writeReadJSON(w http.ResponseWriter, r *http.Request, v any) {
	if r.Method != http.MethodGet || !acceptsGzip(r.Header.Values("Accept-Encoding")) {
		writeJSON(w, http.StatusOK, v)
		return
	}
	data, err := json.Marshal(v)
	if err != nil {
		w.Header().Del("ETag")
		writeAPIError(w, http.StatusInternalServerError, errcat.InternalError)
		return
	}
	data = append(data, '\n')
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if len(data) < 4096 {
		_, _ = w.Write(data)
		return
	}
	// A revision identifies equivalent content across encodings, not
	// byte-identical representations.
	if tag := w.Header().Get("ETag"); tag != "" {
		w.Header().Set("ETag", "W/"+tag)
	}
	w.Header().Set("Content-Encoding", "gzip")
	gz, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
	_, _ = gz.Write(data)
	_ = gz.Close()
}

// Require explicit support. Intermediaries and older clients may omit the
// header or explicitly opt out with gzip;q=0.
func acceptsGzip(values []string) bool {
	for _, value := range values {
		for item := range strings.SplitSeq(value, ",") {
			coding, params, hasParams := strings.Cut(item, ";")
			if !strings.EqualFold(strings.TrimSpace(coding), "gzip") {
				continue
			}
			if !hasParams {
				return true
			}
			name, weight, ok := strings.Cut(params, "=")
			q, err := strconv.ParseFloat(strings.TrimSpace(weight), 64)
			return ok && strings.EqualFold(strings.TrimSpace(name), "q") && err == nil && q > 0 && q <= 1
		}
	}
	return false
}
