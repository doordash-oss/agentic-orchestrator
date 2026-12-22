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
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSnapshotCompression(t *testing.T) {
	t.Parallel()
	h := &apiHandler{}
	large := strings.Repeat("a transcript line with repeated fields\n", 2500)
	read := func(accept, etag, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, apiPathFeatures, nil)
		r.Header.Set("Accept-Encoding", accept)
		r.Header.Set("If-None-Match", etag)
		w := httptest.NewRecorder()
		h.writeRevisionedJSON(w, r, "rev", body)
		return w
	}
	plain := read("", "", large)
	encoded := read("br, GZip; q=0.8", "", large)
	if encoded.Header().Get("Content-Encoding") != "gzip" || encoded.Body.Len() >= plain.Body.Len() {
		t.Fatal("expected a smaller gzip response")
	}
	t.Logf("plain %d bytes, gzip %d bytes", plain.Body.Len(), encoded.Body.Len())
	gz, err := gzip.NewReader(encoded.Body)
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	data, err := io.ReadAll(gz)
	if err != nil || !bytes.Equal(data, plain.Body.Bytes()) {
		t.Fatalf("gzip round trip changed the JSON: %v", err)
	}
	tag := encoded.Header().Get("ETag")
	cached := read("gzip", tag, large)
	if tag != `W/"rev"` || cached.Code != http.StatusNotModified || cached.Body.Len() != 0 || cached.Header().Get("Content-Encoding") != "" {
		t.Fatal("compressed snapshot failed conditional revalidation")
	}
	for _, w := range []*httptest.ResponseRecorder{plain, encoded, cached} {
		if w.Header().Get("Vary") != "Accept-Encoding" {
			t.Fatal("missing Vary")
		}
	}
	for _, w := range []*httptest.ResponseRecorder{plain, read("gzip;q=0, *", "", large), read("br", "", large), read("gzip", "", "small")} {
		if w.Header().Get("Content-Encoding") != "" {
			t.Fatal("unexpected compression")
		}
	}
}
