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
	"fmt"
	"path/filepath"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent/prompts"
)

// implementSystemPromptInput carries runtime values for the
// RoleSpec-backed implement system prompt.
type implementSystemPromptInput struct {
	IterationDir   string
	SkillsDir      string
	GuidelinesDir  string
	AskingClause   string
	CompletionTool string
}

// roleSystemPromptInput carries runtime values for a RoleSpec-backed
// system prompt.
type roleSystemPromptInput struct {
	Spec           roleSpec
	IterationDir   string
	SkillsDir      string
	GuidelinesDir  string
	AskingClause   string
	CompletionTool string
	// SuppressSubagents omits the sub-agent calling-convention clause. Set for
	// bounded helpers, which run with no configured sub-agents. Defaults false
	// so every other session keeps the clause.
	SuppressSubagents bool
}

// buildImplementSystemPrompt renders the RoleSpec-backed system prompt for
// one implement iteration.
func buildImplementSystemPrompt(in implementSystemPromptInput) string {
	return buildRoleSystemPrompt(roleSystemPromptInput{
		Spec:           implementRoleSpec,
		IterationDir:   in.IterationDir,
		SkillsDir:      in.SkillsDir,
		GuidelinesDir:  in.GuidelinesDir,
		AskingClause:   in.AskingClause,
		CompletionTool: in.CompletionTool,
	})
}

// buildRoleSystemPrompt renders the generic RoleSpec-backed system prompt.
func buildRoleSystemPrompt(in roleSystemPromptInput) string {
	spec := in.Spec
	rt := roleRuntime{IterationDir: in.IterationDir}
	roots := spec.outputRootPaths(rt)
	rootViews := make([]prompts.OutputRootView, 0, len(spec.OutputRoots))
	for _, root := range spec.OutputRoots {
		rootViews = append(rootViews, prompts.OutputRootView{
			Name:        root.Name,
			Path:        roots[root.Name],
			Description: root.Description,
		})
	}

	skillPath := ""
	if in.SkillsDir != "" && spec.SkillName != "" {
		skillPath = filepath.Join(in.SkillsDir, spec.SkillName, "SKILL.md")
	}

	return prompts.MustRender(prompts.TemplateSystem, prompts.RoleSystemInput{
		OutputRoots:          rootViews,
		SkillPath:            skillPath,
		ArtifactPreflight:    artifactPreflightCommand(spec, in.IterationDir),
		Preflight:            buildPreflightInput(spec.Phase, in.SkillsDir, in.GuidelinesDir),
		ReadOnlyOutsideRoots: spec.ReadOnlyOutsideRoots,
		SubagentsAvailable:   !in.SuppressSubagents,
		RetryOutcomeAllowed:  spec.AllowsRetry,
		AskingClause:         in.AskingClause,
		CompletionTool:       in.CompletionTool,
	})
}

// artifactPreflightCommand returns "" for a role with no artifact the
// harness validates.
func artifactPreflightCommand(spec roleSpec, iterationDir string) string {
	if spec.Role == "" || iterationDir == "" || !spec.hasValidatedArtifact() {
		return ""
	}
	// Some harnesses strip quotes wrapping a whole command, so don't end in one.
	return fmt.Sprintf(`"$AGENTICO_BIN" validate-artifacts --dir %q --phase %s --role %s`,
		iterationDir,
		spec.Phase.DirName(),
		string(spec.Role),
	)
}
