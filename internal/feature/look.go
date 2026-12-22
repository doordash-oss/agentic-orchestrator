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

package feature

import "errors"

// LookStep is where a run stands in the Pick a look step.
type LookStep string

const (
	// LookMaking means a session is making the mockups of Round.
	LookMaking LookStep = "making"
	// LookReady means Round is finished and waits for the user.
	LookReady LookStep = "ready"
	// LookPicked means the user picked Option of Round.
	LookPicked LookStep = "picked"
	// LookSkipped means the user continues without a look.
	LookSkipped LookStep = "skipped"
)

// LookState tracks the Pick a look step of a run.
type LookState struct {
	State  LookStep `yaml:"state"`            // making, ready, picked, skipped
	Round  int      `yaml:"round"`            // 1-based
	Option string   `yaml:"option,omitempty"` // the option picked in Round
	Notes  string   `yaml:"notes,omitempty"`  // the user's notes for the round being made, or for the pick
}

// ErrLookNotWaiting reports a look decision for a feature that is not waiting
// for one, or for a round that is no longer the current one.
var ErrLookNotWaiting = errors.New("the feature is not waiting for a pick on this round")

// WaitingForLook reports whether the feature waits for the user's decision on
// the given round.
func (f *Feature) WaitingForLook(round int) bool {
	return f.Status == StatusLookNeedsReview && f.Look != nil && f.Look.State == LookReady && f.Look.Round == round
}

// StartLook marks the given round as being made. The feature shows as
// Designing, with time and cost recorded under the look's own key.
func (m *Manager) StartLook(featureID string, look LookState) error {
	look.State = LookMaking
	return m.Store.Modify(featureID, func(f *Feature) error {
		return f.enterDesigning(look, PhaseLook)
	})
}

// ResolveLook records the user's decision on a finished round and moves the
// feature on in the same write, so a second decision on that round is refused.
// artifact is the approved look's path, set only for a pick.
func (m *Manager) ResolveLook(featureID string, round int, next LookState, artifact string) error {
	return m.Store.Modify(featureID, func(f *Feature) error {
		if !f.WaitingForLook(round) {
			return ErrLookNotWaiting
		}
		delete(f.Artifacts, LookArtifactKey)
		if artifact != "" {
			if f.Artifacts == nil {
				f.Artifacts = make(map[string]string)
			}
			f.Artifacts[LookArtifactKey] = artifact
		}
		timing := PhaseDesign
		if next.State == LookMaking {
			timing = PhaseLook
		}
		return f.enterDesigning(next, timing)
	})
}

// NeedsLookReview records the current round as finished and pauses the
// feature until the user decides. A round that was already finished reopens
// from any status Design can start from.
func (m *Manager) NeedsLookReview(featureID string) error {
	return m.Store.Modify(featureID, func(f *Feature) error {
		if f.Look == nil {
			return ErrLookNotWaiting
		}
		if f.Look.State == LookReady && f.Status != StatusDesigning {
			if err := f.Transition(StatusDesigning); err != nil {
				return err
			}
			f.CurrentPhase = PhaseDesign
		}
		if err := f.Transition(StatusLookNeedsReview); err != nil {
			return err
		}
		look := *f.Look
		look.State = LookReady
		f.Look = &look
		clearPendingFeatureAttention(f)
		return nil
	})
}

func (f *Feature) enterDesigning(look LookState, timing Phase) error {
	if f.Status != StatusDesigning {
		if err := f.Transition(StatusDesigning); err != nil {
			return err
		}
	}
	f.CurrentPhase = PhaseDesign
	f.Look = &look
	f.accumulateActiveTime()
	f.ActiveTimingKey = timing.DirName()
	stampPhaseStart(f)
	return nil
}

// AbandonLookRound drops the round being made because the user turned the
// Pick a look gate off. Finished rounds stay available to a later rewind.
func (m *Manager) AbandonLookRound(featureID string) error {
	return m.Store.Modify(featureID, func(f *Feature) error {
		look := carryForwardLook(f.Look, PhaseDesign)
		if look != nil {
			look.State = LookSkipped
		}
		f.Look = look
		return nil
	})
}

// carryForwardLook returns the look state a rewind to target starts from, or
// nil when nothing about the look is carried. A rewind to Design reopens the
// last finished round, keeping an earlier pick visible.
func carryForwardLook(look *LookState, target Phase) *LookState {
	if look == nil {
		return nil
	}
	carried := *look
	switch target {
	case PhaseDesign:
		if carried.State == LookMaking {
			carried = LookState{Round: carried.Round - 1}
		}
		if carried.Round < 1 {
			return nil
		}
		carried.State = LookReady
		return &carried
	case PhasePlan, PhaseImplement, PhaseFinalReview:
		return &carried
	default:
		return nil
	}
}

func (c Checkpoints) withPickLook(on bool) Checkpoints {
	c.PickLook = on
	return c
}
