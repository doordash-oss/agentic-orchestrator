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

package orchestrator

import (
	"context"
	"fmt"
	"path/filepath"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
)

// commitSingleShotOutcome resolves the phase contract, enforces read-only
// repository boundaries, validates the artifacts, and finally publishes the
// harness-owned completion receipt.
func (o *Orchestrator) commitSingleShotOutcome(
	featureID string,
	sessionID string,
	phase feature.Phase,
	intent llm.CompletionIntent,
) ([]agent.ProtocolViolation, error) {
	f, err := o.deps.Store.Load(featureID)
	if err != nil {
		return nil, fmt.Errorf("committing %s outcome: loading feature: %w", phase, err)
	}

	role, artifactDir, err := o.singleShotCompletionContract(f, phase)
	if err != nil {
		return nil, err
	}
	mutationViolations, err := agent.EnforceReadOnlyRepoMutations(
		context.Background(),
		o.deps.CmdRunner,
		f,
		phase,
		artifactDir,
	)
	if err != nil {
		return nil, fmt.Errorf("committing %s outcome: enforcing read-only repositories: %w", phase, err)
	}
	if len(mutationViolations) > 0 {
		return mutationViolations, nil
	}

	_, _, violations, err := agent.CommitPhaseOutcome(agent.CompletionCommitInput{
		Phase:       phase,
		Role:        role,
		ArtifactDir: artifactDir,
		SessionID:   sessionID,
		Intent:      intent,
	})
	return violations, err
}

func (o *Orchestrator) singleShotCompletionContract(f *feature.Feature, phase feature.Phase) (agent.Role, string, error) {
	baseDir := o.stateDir()
	if baseDir == "" {
		return "", "", fmt.Errorf("resolving %s completion contract: state directory is empty", phase)
	}
	switch phase {
	case feature.PhaseInquire, feature.PhaseResearch, feature.PhaseDesign:
		role, ok := artifactPhaseRole(phase)
		if !ok {
			return "", "", fmt.Errorf("resolving %s completion contract: role is not registered", phase)
		}
		return role, filepath.Join(agent.ActiveRunDir(baseDir, f), phase.DirName()), nil
	case feature.PhaseLook:
		if f.Look == nil {
			return "", "", fmt.Errorf("resolving %s completion contract: no round is being made", phase)
		}
		return agent.RoleLookMaker, agent.LookRoundDir(agent.ActiveRunDir(baseDir, f), f.Look.Round), nil
	default:
		return "", "", fmt.Errorf("resolving completion contract: phase %s is not single-shot", phase)
	}
}
