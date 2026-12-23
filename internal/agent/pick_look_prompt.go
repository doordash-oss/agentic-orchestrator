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
	"github.com/doordash-oss/agentic-orchestrator/internal/agent/prompts"
)

// pickLookUserInput is the data passed to pick_look.user.tmpl.
type pickLookUserInput struct {
	Name                 string
	Description          string
	Images               []string
	Attachments          []string
	Repos                []prompts.RepoView
	ResearchArtifactPath string
	QAFiles              prompts.QAFilesInput
	Round                int
	// Notes are what the user asked for in this round. Empty in round 1.
	Notes string
	// PreviousRounds are the directories of the rounds the user already saw.
	PreviousRounds []string
}

// buildPickLookPrompt constructs the user message for one round of the Pick a
// look step. The prose lives in
// internal/agent/prompts/templates/pick_look.user.tmpl.
func buildPickLookPrompt(in pickLookUserInput) string {
	return prompts.MustRender(prompts.TemplatePickLookUser, in)
}
