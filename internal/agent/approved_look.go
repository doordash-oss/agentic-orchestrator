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

package agent

import (
	"os"
	"path/filepath"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent/prompts"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

// approvedLookSection renders the look the user approved. Returns "" when the
// active run has none. label completes "Before <label>, ...".
//
// The literal prose lives in
// internal/agent/prompts/partials/approved_look.tmpl.
func approvedLookSection(f *feature.Feature, label string) string {
	lookPath := f.LookArtifactPath()
	if lookPath == "" {
		return ""
	}
	dir := filepath.Dir(lookPath)
	var files []string
	// ReadDir sorts by name. A directory it can't read still leaves look.md
	// in the prompt, so the agent notices what is missing.
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		switch filepath.Ext(entry.Name()) {
		case ".png", ".html":
			files = append(files, filepath.Join(dir, entry.Name()))
		}
	}
	return prompts.MustRender(prompts.TemplateApprovedLook, prompts.ApprovedLookInput{
		LookPath: lookPath,
		Files:    files,
		Label:    label,
	})
}

// visualContextSections renders the approved look, then the user-attached
// images. Returns "" when the feature has neither.
func visualContextSections(f *feature.Feature, label string) string {
	if f == nil {
		return ""
	}
	return approvedLookSection(f, label) + visualReferencesSection(f.Images, label)
}
