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
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

// RoleLookMaker is the single-shot Pick a look session that makes one round
// of mockups for the user to choose from.
const RoleLookMaker Role = "look_maker"

var lookMakerRoleSpec = roleSpec{
	Phase:     feature.PhaseLook,
	Role:      RoleLookMaker,
	SkillName: "pick-look",
	OutputRoots: []outputRootSpec{
		iterationOutputRoot("phase_dir", "Directory of this round of mockups."),
	},
	Artifacts: []roleArtifactSpec{
		{
			Name:         "brief",
			DisplayPath:  lookBriefFile,
			RootName:     "phase_dir",
			RelativePath: lookBriefFile,
			Description:  "one-page brief the mockup makers work from",
			Validate:     validateLookBriefArtifact,
		},
		{
			Name:         "options",
			DisplayPath:  lookOptionsFile,
			RootName:     "phase_dir",
			RelativePath: lookOptionsFile,
			Description:  "screens and options shown to the user, with the mockup files they name",
			Validate:     validateLookOptionsArtifact,
		},
	},
	ReadOnlyOutsideRoots: true,
}

func validateLookBriefArtifact(artifact roleArtifactSpec, _ string, path string, _ *Outcome) ([]ProtocolViolation, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []ProtocolViolation{{Artifact: artifact.DisplayPath, Reason: missingArtifactReason(artifact.DisplayPath, filepath.Dir(path))}}, nil
		}
		return nil, fmt.Errorf("reading %s: %w", artifact.DisplayPath, err)
	}
	if strings.TrimSpace(string(data)) == "" {
		return []ProtocolViolation{{Artifact: artifact.DisplayPath, Reason: artifact.DisplayPath + " is empty"}}, nil
	}
	return nil, nil
}

func validateLookOptionsArtifact(artifact roleArtifactSpec, _ string, path string, _ *Outcome) ([]ProtocolViolation, error) {
	roundDir := filepath.Dir(path)
	options, reasons, err := readLookOptions(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []ProtocolViolation{{Artifact: artifact.DisplayPath, Reason: missingArtifactReason(artifact.DisplayPath, roundDir)}}, nil
		}
		return nil, fmt.Errorf("reading %s: %w", artifact.DisplayPath, err)
	}
	if len(reasons) == 0 {
		reasons = lookFileViolations(roundDir, options)
	}
	var violations []ProtocolViolation
	for _, reason := range reasons {
		violations = append(violations, ProtocolViolation{Artifact: artifact.DisplayPath, Reason: reason})
	}
	return violations, nil
}
