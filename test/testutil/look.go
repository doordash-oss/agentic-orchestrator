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

package testutil

import (
	"bytes"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

// LookOptionsJSON lists the screens and options of WriteLookRound.
const LookOptionsJSON = `{
  "screens": [
    { "id": "game-setup", "name": "Game setup" },
    { "id": "board", "name": "Board" }
  ],
  "options": [
    { "id": "A", "summary": "Calm and paper-like." },
    { "id": "B", "summary": "Bold tournament board." },
    { "id": "C", "summary": "Dense and quiet." }
  ]
}
`

// WriteLookRound writes a complete round of Pick a look mockups to roundDir.
func WriteLookRound(t *testing.T, roundDir string) {
	t.Helper()
	picture := LookPicture(t, 320, 320)
	write := func(rel string, data []byte) {
		path := filepath.Join(roundDir, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("mkdir for %s: %v", rel, err)
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	write("brief.md", []byte("# Brief\n\nA board game for two.\n"))
	write("options.json", []byte(LookOptionsJSON))
	for _, option := range []string{"A", "B", "C"} {
		for _, screen := range []string{"game-setup", "board"} {
			write(filepath.Join(option, screen+".html"), []byte("<p>"+option+" "+screen+"</p>\n"))
			write(filepath.Join(option, screen+".png"), picture)
		}
	}
}

// LookPicture returns a blank PNG of the given size.
func LookPicture(t *testing.T, width, height int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, width, height))); err != nil {
		t.Fatalf("encode picture: %v", err)
	}
	return buf.Bytes()
}
