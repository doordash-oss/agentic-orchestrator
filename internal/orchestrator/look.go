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
	"errors"
	"fmt"
	"os"

	"github.com/doordash-oss/agentic-orchestrator/internal/agent"
	"github.com/doordash-oss/agentic-orchestrator/internal/errcat"
	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

// Decisions a user can make on a finished round of mockups.
const (
	LookDecisionPick         = "pick"
	LookDecisionAnotherRound = "another_round"
	LookDecisionSkip         = "skip"
)

// LookDecision is the user's answer to a finished round of mockups.
type LookDecision struct {
	Round    int
	Decision string
	Option   string // the picked option; empty for every other decision
	Notes    string
}

// pendingLook returns the look round to make or to wait on before Design can
// start, or nil when Design itself is next.
func (o *Orchestrator) pendingLook(f *feature.Feature) (*feature.LookState, error) {
	if f.Look != nil {
		switch f.Look.State {
		case feature.LookReady:
			return f.Look, nil
		case feature.LookMaking:
			// A session still making the round would run beside Design.
			if f.Checkpoints.PickLook || o.activePhaseSessionID(f.ID, feature.PhaseLook) != "" {
				return f.Look, nil
			}
			// The user turned the gate off instead of retrying the round.
			if err := o.deps.Manager.AbandonLookRound(f.ID); err != nil {
				return nil, fmt.Errorf("abandon look round: %w", err)
			}
		}
		return nil, nil
	}
	if !f.Checkpoints.PickLook || f.IsChild() || o.activePhaseSessionID(f.ID, feature.PhaseDesign) != "" {
		return nil, nil
	}
	questionsPath := o.resolveArtifactPath(f, "inquire")
	if questionsPath == "" {
		return nil, nil
	}
	questions, err := os.ReadFile(questionsPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("reading inquire artifact: %w", err)
	}
	if needed, _ := agent.LookNeeded(string(questions)); !needed {
		return nil, nil
	}
	return &feature.LookState{State: feature.LookMaking, Round: 1}, nil
}

// openLookGate pauses the feature until the user decides on the finished
// round.
func (o *Orchestrator) openLookGate(featureID string) error {
	if err := o.deps.Manager.NeedsLookReview(featureID); err != nil {
		return fmt.Errorf("mark needs look review: %w", err)
	}
	o.emitEventBlocking(ports.Event{
		Type:      ports.ReviewRequired,
		FeatureID: featureID,
		Phase:     feature.PhaseLook,
	})
	if o.hooks.OnReviewRequired != nil {
		o.hooks.OnReviewRequired(featureID, feature.PhaseLook)
	}
	return nil
}

// onLookCompleted validates a finished round of mockups and opens the gate.
func (o *Orchestrator) onLookCompleted(featureID string, input PhaseCompletionInput) error {
	if !input.Success {
		return o.onArtifactPhaseSessionFailed(featureID, input)
	}
	f, err := o.deps.Store.Load(featureID)
	if err != nil {
		return fmt.Errorf("load feature: %w", err)
	}
	if isTerminalForCompletion(f) || f.Look == nil || f.Look.State != feature.LookMaking {
		return nil
	}
	role, roundDir, err := o.singleShotCompletionContract(f, input.Phase)
	if err != nil {
		return err
	}
	_, violations, err := agent.Validate(input.Phase, role, roundDir)
	if err != nil {
		return fmt.Errorf("validating look contract: %w", err)
	}
	if len(violations) > 0 {
		errMsg := formatSingleShotProtocolViolationError(role, roundDir, violations)
		o.emitPhaseCompleted(featureID, input.Phase, errors.New(errMsg))
		return o.markFailedWithEvent(featureID, failureRecord(errcat.ProtocolViolation, input.Phase, errMsg))
	}
	// Later rounds and Design read these, so the user isn't asked twice.
	_ = o.writeQAFile(input.SessionID, roundDir)
	o.emitPhaseCompleted(featureID, input.Phase, nil)
	return o.openLookGate(featureID)
}

// DecideLook records the user's decision on a finished round and starts what
// follows: Design after a pick or a skip, the next round otherwise. A decision
// on a feature that is not waiting, or on an older round, returns
// feature.ErrLookNotWaiting, so a repeated submit never starts a second
// session.
func (o *Orchestrator) DecideLook(featureID string, d LookDecision) error {
	startMu := o.featureStartControl(featureID)
	startMu.Lock()
	defer startMu.Unlock()
	unlock := o.lockRelationshipRead()
	defer unlock()
	if err := o.relationshipGuard(featureID, mutationReviewDecision); err != nil {
		return err
	}
	f, err := o.deps.Store.Load(featureID)
	if err != nil {
		return fmt.Errorf("loading feature: %w", err)
	}
	if !f.WaitingForLook(d.Round) {
		return feature.ErrLookNotWaiting
	}
	// Reserve admission before the decision is recorded: a server that is
	// closing for an update must refuse it and leave the gate open.
	if err := o.admissionLaunch(featureID); err != nil {
		return err
	}
	if err := o.recordLookDecision(f, d); err != nil {
		o.admissionSettleIfQuiet(featureID)
		return err
	}

	startedPhase, started, err := o.startPhase(featureID, feature.PhaseDesign)
	if err != nil {
		errMsg := fmt.Sprintf("start phase %s: %v", feature.PhaseDesign, err)
		if markErr := o.markFailedWithEvent(featureID, failureRecord(errcat.InfrastructureFailure, feature.PhaseDesign, errMsg)); markErr != nil {
			return fmt.Errorf("%w; additionally: %v", err, markErr)
		}
		return err
	}
	if started {
		o.emitEvent(ports.Event{Type: ports.FeatureAdvanced, FeatureID: featureID, Phase: startedPhase})
	}
	return nil
}

func (o *Orchestrator) recordLookDecision(f *feature.Feature, d LookDecision) error {
	runDir := agent.ActiveRunDir(o.stateDir(), f)
	switch d.Decision {
	case LookDecisionPick:
		artifact, err := agent.WriteApprovedLook(runDir, d.Round, d.Option, d.Notes)
		if err != nil {
			return err
		}
		return o.deps.Manager.ResolveLook(f.ID, d.Round, feature.LookState{
			State: feature.LookPicked, Round: d.Round, Option: d.Option, Notes: d.Notes,
		}, artifact)
	case LookDecisionAnotherRound:
		next := d.Round + 1
		// A rewind can carry an unfinished later round; start it clean.
		if err := os.RemoveAll(agent.LookRoundDir(runDir, next)); err != nil {
			return fmt.Errorf("clearing look round %d: %w", next, err)
		}
		return o.deps.Manager.ResolveLook(f.ID, d.Round, feature.LookState{
			State: feature.LookMaking, Round: next, Notes: d.Notes,
		}, "")
	case LookDecisionSkip:
		return o.deps.Manager.ResolveLook(f.ID, d.Round, feature.LookState{
			State: feature.LookSkipped, Round: d.Round,
		}, "")
	default:
		return fmt.Errorf("unknown look decision %q", d.Decision)
	}
}
