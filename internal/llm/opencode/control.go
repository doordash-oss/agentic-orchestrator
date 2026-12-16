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

package opencode

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm/askuser"
)

// syntheticAskUserPrefix marks AskUserQuestion request ids the tracer
// synthesizes from plain assistant text. Such questions have no native ACP
// request to answer, so the answer is delivered as a framed follow-up turn
// rather than a session/request_permission outcome.
const syntheticAskUserPrefix = "opencode-synthetic-"

// handleRequestPermission translates a session/request_permission request into a
// shared control request: a tool permission prompt (Bash/Write/WebFetch/...) or,
// when OpenCode is asking the user a question, an AskUserQuestion. It records the
// option ids the eventual answer selects, then returns the control SDKMessage.
//
// Once a terminal result has been emitted the turn is sealed: a late control
// request gets a "cancelled" outcome so OpenCode unblocks without running the
// action, and no new control request is surfaced to the session.
func (p *Protocol) handleRequestPermission(rawID json.RawMessage, params json.RawMessage) (llm.SDKMessage, bool) {
	id, err := parseID(rawID)
	if err != nil {
		return llm.SDKMessage{}, false
	}

	if p.terminalEmitted() {
		// This turn already has its outcome; release OpenCode without surfacing
		// a new prompt the completed turn would never answer.
		_ = p.writePermissionOutcome(id, OutcomeCancelled, "")
		return llm.SDKMessage{}, false
	}

	var pp requestPermissionParams
	if jerr := json.Unmarshal(params, &pp); jerr != nil {
		_ = p.writePermissionOutcome(id, OutcomeCancelled, "")
		return llm.SDKMessage{}, false
	}

	reqID := strconv.Itoa(id)
	var msg llm.SDKMessage
	if pp.ToolCall.Kind == ToolKindQuestion {
		msg = p.buildQuestionControl(reqID, pp)
	} else {
		msg = p.buildPermissionControl(reqID, pp)
	}
	origin := p.originForSession(pp.SessionID)
	msg.Origin = origin
	msg.OccurredAt = time.Now().UTC()
	if msg.ControlRequest != nil {
		msg.ControlRequest.Origin = origin
	}
	return msg, true
}

func (p *Protocol) originForSession(sessionID string) llm.EventOrigin {
	p.mu.Lock()
	rootSessionID := p.acpSessionID
	p.mu.Unlock()
	if sessionID != "" && rootSessionID != "" && sessionID != rootSessionID {
		return llm.EventOrigin{
			Kind:           llm.EventOriginTask,
			TaskID:         sessionID,
			ChildSessionID: sessionID,
		}
	}
	return llm.EventOrigin{Kind: llm.EventOriginRoot}
}

// buildPermissionControl normalizes a tool-permission request into a
// can_use_tool control request and records the allow/reject option ids so an
// approve/deny decision resolves to the right ACP outcome.
func (p *Protocol) buildPermissionControl(reqID string, pp requestPermissionParams) llm.SDKMessage {
	toolName, input := normalizePermissionInput(pp.ToolCall)

	allowID, rejectID := classifyOptionIDs(pp.Options)
	p.mu.Lock()
	if p.pendingPerms == nil {
		p.pendingPerms = make(map[string]permissionOptions)
	}
	p.pendingPerms[reqID] = permissionOptions{allowID: allowID, alwaysID: alwaysOptionID(pp.Options), rejectID: rejectID}
	p.mu.Unlock()

	return llm.SDKMessage{
		Type:    "control_request",
		Subtype: "can_use_tool",
		ControlRequest: &llm.ControlRequestMessage{
			Type:      "control_request",
			RequestID: reqID,
			Request: llm.ControlRequest{
				Subtype:  "can_use_tool",
				ToolName: toolName,
				Input:    input,
			},
		},
	}
}

// normalizePermissionInput maps an ACP tool call to the normalized tool name and
// input shape the existing permission UI and cache expect. Known kinds carry the
// detail field clients render (command for Bash, file_path for Write); unknown
// kinds still surface as a permission prompt with a best-effort detail so the
// user can decide rather than the tracer failing closed.
func normalizePermissionInput(tc permissionToolCall) (string, json.RawMessage) {
	switch tc.Kind {
	case ToolKindExecute:
		return "Bash", inputObject("command", firstStringField(tc.RawInput, tc.Title, "command", "cmd", "script"))
	case ToolKindEdit:
		// OpenCode's write tool reports "filePath" (camelCase) while its edit tool
		// reports "filepath" (lowercase); accept both so an edit to a declared
		// artifact is not mistaken for the tool title and denied.
		return "Write", inputObject("file_path", firstStringField(tc.RawInput, tc.Title, "filePath", "filepath", "file_path", "path"))
	case ToolKindFetch:
		return "WebFetch", inputObject("url", firstStringField(tc.RawInput, tc.Title, "url", "uri"))
	case ToolKindSearch:
		return "WebSearch", inputObject("query", firstStringField(tc.RawInput, tc.Title, "query", "q", "search"))
	case ToolKindRead:
		return "ExternalDirectory", inputObject("path", firstStringField(tc.RawInput, tc.Title, "path", "directory", "dir"))
	case ToolKindThink:
		// OpenCode's task (subagent-spawn) permission. Surface it under the
		// canonical "Agent" tool name so the shared permission handlers
		// auto-approve subagent spawning (subagents are sandboxed) instead of
		// prompting on an opaque "think" name. The native input already carries
		// description/subagent_type, so it is passed through for display when
		// present.
		if len(tc.RawInput) > 0 {
			return "Agent", tc.RawInput
		}
		return "Agent", inputObject("subagent_type", tc.Title)
	case ToolKindOther:
		if command := firstStringField(tc.RawInput, "", "command", "cmd", "script"); command != "" {
			return "Bash", inputObject("command", command)
		}
		if tc.Title == "external_directory" {
			return "ExternalDirectory", inputObject("path", firstStringField(tc.RawInput, tc.Title, "path", "filepath", "filePath", "directory", "dir", "parentDir"))
		}
		if parentDir := firstStringField(tc.RawInput, "", "parentDir", "directory", "dir"); parentDir != "" {
			return "ExternalDirectory", inputObject("path", parentDir)
		}
		return unknownPermissionInput(tc)
	default:
		// An unrecognized permission kind is still a permission the user should
		// decide on. Preserve the raw input when present so the prompt carries
		// whatever detail OpenCode supplied.
		return unknownPermissionInput(tc)
	}
}

func unknownPermissionInput(tc permissionToolCall) (string, json.RawMessage) {
	name := tc.Kind
	if name == "" {
		name = "Tool"
	}
	if len(tc.RawInput) > 0 {
		return name, tc.RawInput
	}
	return name, inputObject("detail", tc.Title)
}

// inputObject marshals a single-field detail object for a normalized permission
// input. An empty value still yields a valid (empty-valued) object.
func inputObject(key, value string) json.RawMessage {
	b, _ := json.Marshal(map[string]string{key: value})
	return b
}

// firstStringField returns the first non-empty string value among the named keys
// of a JSON object, falling back to fallback when none are present. It tolerates
// absent or non-object raw input.
func firstPositiveNumberField(raw json.RawMessage, keys ...string) int64 {
	if len(raw) > 0 {
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err == nil {
			for _, k := range keys {
				if v, ok := obj[k].(float64); ok && v > 0 {
					return int64(v)
				}
			}
		}
	}
	return 0
}

func firstStringField(raw json.RawMessage, fallback string, keys ...string) string {
	if len(raw) > 0 {
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err == nil {
			for _, k := range keys {
				if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
					return v
				}
			}
		}
	}
	return fallback
}

// classifyOptionIDs picks the option ids an approve and a deny decision select.
// It prefers the once-scoped variants and matches on the ACP option kind prefix
// (allow_*/reject_*); a missing kind leaves that direction empty so the response
// path falls back to a cancelled outcome.
func classifyOptionIDs(options []permissionOption) (allowID, rejectID string) {
	for _, o := range options {
		switch {
		case strings.HasPrefix(o.Kind, "allow"):
			if allowID == "" || o.Kind == OptionKindAllowOnce {
				allowID = o.OptionID
			}
		case strings.HasPrefix(o.Kind, "reject"):
			if rejectID == "" || o.Kind == OptionKindRejectOnce {
				rejectID = o.OptionID
			}
		}
	}
	return allowID, rejectID
}

// alwaysOptionID returns the allow_always option id, or "" when none is
// offered.
func alwaysOptionID(options []permissionOption) string {
	for _, o := range options {
		if o.Kind == OptionKindAllowAlways {
			return o.OptionID
		}
	}
	return ""
}

// RespondToControl answers a permission request as an ACP outcome: approval
// selects an allow-kind option and denial selects a reject-kind option. A denial
// with no reject option (or an unknown request) is answered "cancelled" so the
// action does not run and OpenCode still unblocks. originalInput and reason are
// accepted for interface parity; OpenCode's outcome carries neither.
func (p *Protocol) RespondToControl(requestID string, allow bool, _ json.RawMessage, _ string) error {
	if isBridgedRequestID(requestID) {
		reply := replyReject
		if allow {
			if strings.HasPrefix(requestID, bridgedQuestionPrefix) {
				return fmt.Errorf("opencode question %q must be answered with RespondToAskUser", requestID)
			}
			reply = replyOnce
		}
		return p.respondBridged(requestID, reply, nil)
	}
	return p.respondToControl(requestID, allow, false)
}

// RespondToControlRemember implements llm.RememberingControlResponder: the
// approval is remembered by OpenCode for the rest of the session (the
// "always" reply, or the allow_always option over ACP when offered).
func (p *Protocol) RespondToControlRemember(requestID string) error {
	if strings.HasPrefix(requestID, bridgedPermissionPrefix) {
		return p.respondBridged(requestID, replyAlways, nil)
	}
	return p.respondToControl(requestID, true, true)
}

var _ llm.RememberingControlResponder = (*Protocol)(nil)

func (p *Protocol) respondToControl(requestID string, allow, remember bool) error {
	id, err := strconv.Atoi(requestID)
	if err != nil {
		return fmt.Errorf("invalid opencode request id %q: %w", requestID, err)
	}

	p.mu.Lock()
	perm, ok := p.pendingPerms[requestID]
	p.mu.Unlock()

	if !ok {
		// No recorded options (late or out-of-band response): release OpenCode
		// without running the action.
		return p.writePermissionOutcome(id, OutcomeCancelled, "")
	}

	outcome := OutcomeCancelled
	optionID := ""
	if allow {
		if remember && perm.alwaysID != "" {
			outcome = OutcomeSelected
			optionID = perm.alwaysID
		} else if perm.allowID != "" {
			outcome = OutcomeSelected
			optionID = perm.allowID
		}
	} else if perm.rejectID != "" {
		outcome = OutcomeSelected
		optionID = perm.rejectID
	}

	if err := p.writePermissionOutcome(id, outcome, optionID); err != nil {
		return err
	}

	// Consume only the permission that was answered. A newer request with the
	// same ID may have replaced it while the response was being written.
	p.mu.Lock()
	if current, exists := p.pendingPerms[requestID]; exists && current == perm {
		delete(p.pendingPerms, requestID)
	}
	p.mu.Unlock()

	return nil
}

// writePermissionOutcome sends the JSON-RPC result for a
// session/request_permission request.
func (p *Protocol) writePermissionOutcome(id int, outcome, optionID string) error {
	return p.writeJSON(permissionResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  permissionOutcomeResult{Outcome: permissionOutcome{Outcome: outcome, OptionID: optionID}},
	})
}

// --- structured questions ---

// buildQuestionControl converts a question-kind permission request into an
// AskUserQuestion control request, preserving option labels, descriptions,
// recommended markers, and confidence scores. It records the native option
// ids in presented order so the user's selection resolves to the native ACP
// outcome.
func (p *Protocol) buildQuestionControl(reqID string, pp requestPermissionParams) llm.SDKMessage {
	optionIDs := make([]string, 0, len(pp.Options))
	seen := make(map[string]int)
	opts := make([]askuser.Option, 0, len(pp.Options))
	for _, o := range pp.Options {
		label := o.Name
		if o.Recommended && !strings.Contains(label, "(Recommended)") {
			label = label + " (Recommended)"
		}
		seen[label]++
		if seen[label] > 1 {
			label = fmt.Sprintf("%s (#%d)", label, seen[label])
		}
		optionIDs = append(optionIDs, o.OptionID)
		opts = append(opts, askuser.Option{Label: label, Description: o.Description, Confidence: o.Confidence})
	}

	p.mu.Lock()
	if p.pendingQuestionOpts == nil {
		p.pendingQuestionOpts = make(map[string][]string)
	}
	p.pendingQuestionOpts[reqID] = optionIDs
	p.mu.Unlock()

	question := strings.TrimSpace(pp.ToolCall.Title)
	if question == "" {
		question = "OpenCode is asking for your input."
	}
	inputJSON := askuser.Bundle{Questions: []askuser.Question{{Question: question, Header: "Agent Question", Options: opts}}}.Encode()

	return llm.SDKMessage{
		Type:    "control_request",
		Subtype: "can_use_tool",
		ControlRequest: &llm.ControlRequestMessage{
			Type:      "control_request",
			RequestID: reqID,
			Request: llm.ControlRequest{
				Subtype:  "can_use_tool",
				ToolName: "AskUserQuestion",
				Input:    inputJSON,
			},
		},
	}
}

// RespondToAskUser delivers the user's answer to an OpenCode question. A
// structured question with a native pending request is answered through that
// request's ACP outcome (selecting the option at the position the user
// chose); a synthetic question parsed from plain text — and a free-text
// answer to a structured question — is delivered as a framed follow-up turn
// so the agent still receives the user's intent.
func (p *Protocol) RespondToAskUser(requestID string, resolved askuser.Resolved) error {
	if strings.HasPrefix(requestID, syntheticAskUserPrefix) {
		return p.sendPrompt(buildAskUserAnswerEnvelope(resolved))
	}
	if strings.HasPrefix(requestID, bridgedQuestionPrefix) {
		return p.respondBridgedAskUser(requestID, resolved)
	}

	p.mu.Lock()
	optionIDs := p.pendingQuestionOpts[requestID]
	delete(p.pendingQuestionOpts, requestID)
	p.mu.Unlock()

	id, err := strconv.Atoi(requestID)
	if err != nil {
		return fmt.Errorf("invalid opencode request id %q: %w", requestID, err)
	}

	if optionID := selectedOptionID(optionIDs, resolved); optionID != "" {
		return p.writePermissionOutcome(id, OutcomeSelected, optionID)
	}

	// A free-text answer selects no listed option. Release the native request
	// and deliver the answer as a follow-up turn so the agent still learns
	// what the user chose.
	if err := p.writePermissionOutcome(id, OutcomeCancelled, ""); err != nil {
		return err
	}
	return p.sendPrompt(buildAskUserAnswerEnvelope(resolved))
}

// selectedOptionID returns the native option id at the first selected
// option's position, or "" when no answer selected a listed option.
func selectedOptionID(optionIDs []string, resolved askuser.Resolved) string {
	for _, answer := range resolved.Answers {
		if !answer.Selected || len(answer.Positions) == 0 {
			continue
		}
		if pos := answer.Positions[0]; pos >= 0 && pos < len(optionIDs) {
			return optionIDs[pos]
		}
	}
	return ""
}

// terminalEmitted reports whether a terminal result has already sealed the turn.
func (p *Protocol) terminalEmitted() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.resultEmitted
}

// --- plain-text question synthesis (mirrors the Codex provider strategy) ---

// maxQuestionFormatRetries bounds the reformat-reminder turns sent for a
// plain-text question that lacked the required numbered options.
const maxQuestionFormatRetries = 2

// maybeSynthesizeQuestion inspects the final assistant text of a completed turn
// and, when it is really a user-facing question rather than a completion,
// returns a synthetic AskUserQuestion (and emit=true) instead of a success
// result. It mirrors the Codex strategy: an explicit FREE_FORM opt-out becomes
// an options-free question, numbered alternatives become structured options, and
// an unformatted question first earns one reformat-reminder turn (returning
// emit=false with no message) before falling back to a free-form question.
//
// This entire text-parsed AskUserQuestion pipeline exists only to imitate
// Claude's native AskUserQuestion tool call for a provider whose questions are
// otherwise just plain text. Interactive sessions (a human answers every turn
// directly, e.g. a conversation) get no benefit from that imitation — the human can
// read the model's question and reply with an ordinary chat message exactly as
// they would with bare OpenCode — so this always reports a clean completion
// for them and never synthesizes a picker.
//
// done=false means the text is a clean completion and the caller should emit the
// normal success result.
func (p *Protocol) maybeSynthesizeQuestion(lastText string) (msg llm.SDKMessage, emit bool, done bool) {
	if p.opts.Interactive || p.opts.DisableUserQuestions {
		p.resetFormatRetry()
		return llm.SDKMessage{}, false, false
	}

	if strings.TrimSpace(lastText) == "" {
		return llm.SDKMessage{}, false, false
	}

	if stripped, ok := trimFreeFormSentinel(lastText); ok {
		p.resetFormatRetry()
		return p.synthesizeAskUser(stripped, nil), true, true
	}

	// A numbered list is only a candidate AskUserQuestion when its stem actually
	// reads like a question or its options carry question-contract markers
	// (confidence scores / "(Recommended)"). An informational list ("Here's
	// what I found: 1. ... 2. ...") has neither and is a normal completion; it
	// must not be forced through the question-reformat pipeline just because it
	// enumerates items.
	if stem, options, ok := parseNumberedOptions(lastText); ok && (stemLooksLikeQuestion(stem) || optionsCarryQuestionContract(options)) {
		if strings.TrimSpace(stem) == "" {
			if p.sendQuestionFormatReminder(lastText) {
				return llm.SDKMessage{}, false, true
			}
			stem = "Which option should Agentico use?"
		}
		if !parsedOptionsHaveConfidence(options) {
			if p.sendQuestionFormatReminder(lastText) {
				return llm.SDKMessage{}, false, true
			}
		}
		p.resetFormatRetry()
		return p.synthesizeAskUser(stem, options), true, true
	}

	if !textLooksLikeQuestion(lastText) && !textCarriesQuestionContract(lastText) {
		p.resetFormatRetry()
		return llm.SDKMessage{}, false, false
	}

	// A question without the required options, no marker: nudge it back into the
	// one-question / three-option format once (up to maxQuestionFormatRetries)
	// before falling back to a free-form synthetic question.
	if p.sendQuestionFormatReminder(lastText) {
		return llm.SDKMessage{}, false, true
	}
	p.resetFormatRetry()
	return p.synthesizeAskUser(lastText, nil), true, true
}

func (p *Protocol) sendQuestionFormatReminder(lastText string) bool {
	p.mu.Lock()
	retry := p.formatRetryCount
	p.mu.Unlock()
	if retry >= maxQuestionFormatRetries {
		return false
	}
	if err := p.sendPrompt(questionFormatReminder(lastText)); err != nil {
		return false
	}
	p.mu.Lock()
	p.formatRetryCount++
	p.mu.Unlock()
	return true
}

func (p *Protocol) resetFormatRetry() {
	p.mu.Lock()
	p.formatRetryCount = 0
	p.mu.Unlock()
}

// synthesizeAskUser builds an AskUserQuestion control request from a plain-text
// question and any parsed options, tagged with a synthetic request id so the
// answer is delivered as a follow-up turn.
func (p *Protocol) synthesizeAskUser(text string, options []parsedOption) llm.SDKMessage {
	p.mu.Lock()
	p.synthSeq++
	seq := p.synthSeq
	p.mu.Unlock()

	opts := make([]askuser.Option, 0, len(options))
	for _, o := range options {
		opts = append(opts, askuser.Option{Label: o.Label, Description: o.Description, Confidence: o.Confidence})
	}
	inputJSON := askuser.Bundle{Questions: []askuser.Question{{Question: stripStrong(text), Header: "Agent Question", Options: opts}}}.Encode()

	return llm.SDKMessage{
		Type:    "control_request",
		Subtype: "can_use_tool",
		ControlRequest: &llm.ControlRequestMessage{
			Type:      "control_request",
			RequestID: fmt.Sprintf("%s%d", syntheticAskUserPrefix, seq),
			Request: llm.ControlRequest{
				Subtype:  "can_use_tool",
				ToolName: "AskUserQuestion",
				Input:    inputJSON,
			},
		},
	}
}

// textLooksLikeQuestion reports whether text's final utterance is a question.
// It checks the trailing character rather than scanning for '?' anywhere, so a
// completion that merely mentions a "?" mid-answer (or a follow-up offer tacked
// onto an otherwise-finished answer) is not misread as a blocking question.
func textLooksLikeQuestion(text string) bool {
	text = strings.TrimSpace(text)
	if text == "" {
		return false
	}
	return strings.HasSuffix(text, "?")
}

// stemLooksLikeQuestion reports whether any sentence in a numbered-options
// stem ends with '?'. The question contract allows a short stem where the
// question leads and a declarative clarifier follows, so unlike
// textLooksLikeQuestion the '?' need not be the stem's final character.
func stemLooksLikeQuestion(stem string) bool {
	stem = strings.TrimSpace(stem)
	return strings.HasSuffix(stem, "?") ||
		strings.Contains(stem, "? ") ||
		strings.Contains(stem, "?\n")
}

// optionsCarryQuestionContract reports whether parsed options carry markers
// only the question contract produces — confidence scores or a
// "(Recommended)" label — which mark the list as a question regardless of
// stem punctuation.
func optionsCarryQuestionContract(options []parsedOption) bool {
	for _, o := range options {
		if o.Confidence != nil || labelHasRecommended(o.Label) {
			return true
		}
	}
	return false
}

var confidenceMarkerRe = regexp.MustCompile(`(?i)\[confidence:\s*(?:0(?:\.\d+)?|1(?:\.0+)?)\]`)

// textCarriesQuestionContract reports whether final text that failed option
// parsing still carries question-contract confidence markers; such a turn is
// a malformed question and should get a reformat reminder rather than being
// misread as a silent completion.
func textCarriesQuestionContract(text string) bool {
	return confidenceMarkerRe.MatchString(text)
}

// parsedOption holds one numbered alternative extracted from a plain-text
// question.
type parsedOption struct {
	Label       string
	Description string
	Confidence  *float64
}

var numberedOptionRe = regexp.MustCompile(`^\d+\.\s+(.+)$`)
var confidenceSuffixRe = regexp.MustCompile(`(?i)\s+\[confidence:\s*(0(?:\.\d+)?|1(?:\.0+)?)\]\s*$`)
var trailingRecommendedRe = regexp.MustCompile(`(?i)\s+\(recommended\)\s*$`)

// parseNumberedOptions extracts a question stem and its numbered alternatives
// from plain text. It returns ok=false when fewer than two options are present
// or when every option itself contains "?" (a bundle of questions, not a
// stem-plus-choices).
func parseNumberedOptions(text string) (string, []parsedOption, bool) {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	stem := make([]string, 0, len(lines))
	raw := make([]string, 0, 4)
	trailingStem := make([]string, 0, 2)
	inOptions := false
	inTrailingStem := false
	sawBlankAfterOptions := false

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			if inTrailingStem {
				if len(trailingStem) > 0 && trailingStem[len(trailingStem)-1] != "" {
					trailingStem = append(trailingStem, "")
				}
				continue
			}
			if inOptions {
				if len(raw) > 0 {
					sawBlankAfterOptions = true
				}
				continue
			}
			if len(stem) > 0 && stem[len(stem)-1] != "" {
				stem = append(stem, "")
			}
			continue
		}
		if !inTrailingStem {
			if m := numberedOptionRe.FindStringSubmatch(trimmed); m != nil {
				inOptions = true
				sawBlankAfterOptions = false
				raw = append(raw, strings.TrimSpace(m[1]))
				continue
			}
		}
		if inTrailingStem {
			trailingStem = append(trailingStem, trimmed)
			continue
		}
		if inOptions {
			if sawBlankAfterOptions && looksLikeTrailingQuestion(trimmed) {
				inTrailingStem = true
				trailingStem = append(trailingStem, trimmed)
				continue
			}
			if len(raw) > 0 {
				raw[len(raw)-1] += " " + trimmed
			}
			sawBlankAfterOptions = false
			continue
		}
		stem = append(stem, trimmed)
	}

	if len(raw) < 2 {
		return "", nil, false
	}
	questionLines := 0
	for _, r := range raw {
		if strings.Contains(r, "?") {
			questionLines++
		}
	}
	if questionLines == len(raw) {
		return "", nil, false
	}

	options := make([]parsedOption, 0, len(raw))
	for _, r := range raw {
		trimmed, confidence, trailingRecommended := splitOptionConfidence(r)
		label, desc := splitOptionLabelDesc(trimmed)
		if trailingRecommended && !labelHasRecommended(label) {
			label += " (Recommended)"
		}
		if label == "" {
			return "", nil, false
		}
		options = append(options, parsedOption{Label: label, Description: desc, Confidence: confidence})
	}

	cleaned := strings.TrimSpace(strings.Join(stem, "\n"))
	trailing := strings.TrimSpace(strings.Join(trailingStem, "\n"))
	return questionText(cleaned, trailing), options, true
}

// questionText combines a stem and its post-options trailing text without
// losing the stem's question: trailing text is appended unless it only
// restates a question the stem body already asks. A bold heading is kept.
func questionText(stem, trailing string) string {
	if trailing == "" {
		return stem
	}
	heading, body := splitStemHeading(stem)
	q := strings.TrimSpace(body + "\n\n" + trailing)
	if s := lastQuestionSentence(body); s != "" && trailingIsRedundant(lastQuestionSentence(trailing), body) {
		q = s
	}
	if heading == "" || strings.Contains(q, heading) {
		return q
	}
	return heading + "\n\n" + q
}

// splitStemHeading returns the last line-leading bold span of stem and the
// text after it. Without a heading, body is the whole stem.
func splitStemHeading(stem string) (heading, body string) {
	lines := strings.Split(stem, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := lines[i]
		if !strings.HasPrefix(line, "**") {
			continue
		}
		end := strings.Index(line[2:], "**")
		if end <= 0 {
			continue
		}
		heading = strings.TrimSpace(line[2 : 2+end])
		rest := append([]string{line[2+end+2:]}, lines[i+1:]...)
		return heading, strings.TrimSpace(strings.Join(rest, "\n"))
	}
	return "", stem
}

var sentenceAbbreviations = map[string]bool{"e.g": true, "i.e": true, "etc": true, "vs": true, "cf": true}

// lastQuestionSentence returns the last sentence of text ending in '?'
// outside inline code, or "".
func lastQuestionSentence(text string) string {
	last := ""
	start := 0
	inCode := false
	for i := 0; i < len(text); i++ {
		c := text[i]
		if c == '`' {
			inCode = !inCode
			continue
		}
		if inCode {
			continue
		}
		atBreak := i+1 == len(text) || text[i+1] == ' ' || text[i+1] == '\n'
		switch {
		case c == '\n' && i+1 < len(text) && text[i+1] == '\n':
			start = i + 1
		case c == '?' && atBreak:
			last = strings.Join(strings.Fields(text[start:i+1]), " ")
			start = i + 1
		case (c == '.' || c == '!') && atBreak && startsSentence(text[i+1:]) && !endsWithAbbreviation(text[start:i]):
			start = i + 1
		}
	}
	return last
}

func startsSentence(s string) bool {
	s = strings.TrimLeft(s, " \n")
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeRuneInString(s)
	return unicode.IsUpper(r) || strings.ContainsRune("`*_\"", r)
}

func endsWithAbbreviation(s string) bool {
	fields := strings.Fields(s)
	if len(fields) == 0 {
		return false
	}
	return sentenceAbbreviations[strings.ToLower(strings.TrimLeft(fields[len(fields)-1], "(["))]
}

var genericQuestionWords = map[string]bool{
	"which": true, "what": true, "how": true, "one": true, "option": true, "options": true,
	"do": true, "does": true, "would": true, "will": true, "should": true, "shall": true,
	"can": true, "could": true, "you": true, "we": true, "i": true, "me": true, "it": true,
	"pick": true, "choose": true, "prefer": true, "want": true, "like": true, "go": true,
	"select": true, "decide": true, "think": true, "proceed": true, "take": true, "use": true,
	"with": true, "for": true, "to": true, "the": true, "a": true, "of": true, "or": true,
	"these": true, "those": true, "above": true, "is": true, "your": true, "choice": true,
	"preference": true, "sound": true, "sounds": true, "good": true, "ok": true, "okay": true,
}

// trailingIsRedundant reports whether trailing question q names nothing the
// body does not already mention; a generic "Which do you pick?" names nothing.
func trailingIsRedundant(q, body string) bool {
	if q == "" {
		return false
	}
	inBody := make(map[string]bool)
	for _, w := range questionWords(body) {
		inBody[w] = true
	}
	for _, w := range specificWords(q) {
		if !inBody[w] {
			return false
		}
	}
	return true
}

// specificWords returns q's lowercased words that are neither generic
// question words nor numbers.
func specificWords(q string) []string {
	var out []string
	for _, w := range questionWords(q) {
		if !genericQuestionWords[w] && strings.TrimFunc(w, unicode.IsDigit) != "" {
			out = append(out, w)
		}
	}
	return out
}

func questionWords(s string) []string {
	return strings.FieldsFunc(strings.ToLower(s), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
}

func looksLikeTrailingQuestion(line string) bool {
	return strings.HasSuffix(strings.TrimSpace(line), "?")
}

func parsedOptionsHaveConfidence(options []parsedOption) bool {
	for _, opt := range options {
		if opt.Confidence == nil {
			return false
		}
	}
	return len(options) > 0
}

func labelHasRecommended(label string) bool {
	return strings.Contains(strings.ToLower(label), "(recommended)")
}

func trimTrailingRecommended(raw string) (string, bool) {
	matches := trailingRecommendedRe.FindStringSubmatch(raw)
	if matches == nil {
		return raw, false
	}
	return strings.TrimSpace(raw[:len(raw)-len(matches[0])]), true
}

// trimFreeFormSentinel recognizes the explicit "FREE_FORM:" opt-out the reformat
// reminder teaches the agent to emit when a question genuinely needs a free-text
// answer. It returns the stripped text and ok=true when the sentinel is present.
func trimFreeFormSentinel(text string) (string, bool) {
	trimmed := strings.TrimLeft(text, " \t\n\r")
	const prefix = "FREE_FORM:"
	if !strings.HasPrefix(trimmed, prefix) {
		return "", false
	}
	return strings.TrimSpace(trimmed[len(prefix):]), true
}

func splitOptionLabelDesc(raw string) (string, string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", ""
	}
	label := raw
	desc := ""
	if l, d, ok := splitBoldLabel(raw); ok {
		label, desc = l, d
	} else if start, end := labelSeparator(raw); start >= 0 {
		label, desc = raw[:start], raw[end:]
	}
	return cleanLabel(label), stripStrong(desc)
}

// splitBoldLabel splits "**Label:** desc", "**Label**: desc" and
// "**Label** — desc" after the closing bold marker.
func splitBoldLabel(raw string) (string, string, bool) {
	if !strings.HasPrefix(raw, "**") {
		return "", "", false
	}
	end := strings.Index(raw[2:], "**")
	if end <= 0 {
		return "", "", false
	}
	inner := strings.TrimSpace(raw[2 : 2+end])
	rest := strings.TrimSpace(raw[2+end+2:])
	if label, ok := strings.CutSuffix(inner, ":"); ok {
		return label, rest, true
	}
	if rest == "" {
		return inner, "", true
	}
	if desc, ok := strings.CutPrefix(rest, ":"); ok {
		return inner, strings.TrimSpace(desc), true
	}
	for _, dash := range []string{"— ", "– ", "- "} {
		if desc, ok := strings.CutPrefix(rest, dash); ok {
			return inner, strings.TrimSpace(desc), true
		}
	}
	return "", "", false
}

// labelSeparator returns the byte range of the label/description separator:
// the earlier of the first colon outside inline code and the first spaced em
// or en dash outside code and parentheses, else the first such spaced hyphen.
// It returns -1, -1 when there is none.
func labelSeparator(s string) (int, int) {
	inCode := false
	depth := 0
	colon, dash, dashW, hyphen := -1, -1, 0, -1
	for i, r := range s {
		if r == '`' {
			inCode = !inCode
			continue
		}
		if inCode {
			continue
		}
		w := utf8.RuneLen(r)
		spaced := i > 0 && s[i-1] == ' ' && i+w < len(s) && s[i+w] == ' '
		switch {
		case r == '(':
			depth++
		case r == ')' && depth > 0:
			depth--
		case r == ':' && colon < 0:
			colon = i
		case (r == '—' || r == '–') && spaced && depth == 0 && dash < 0:
			dash, dashW = i, w
		case r == '-' && spaced && depth == 0 && hyphen < 0:
			hyphen = i
		}
	}
	switch {
	case colon >= 0 && (dash < 0 || colon < dash):
		return colon, colon + 1
	case dash >= 0:
		return dash, dash + dashW
	case hyphen >= 0:
		return hyphen, hyphen + 1
	}
	return -1, -1
}

var (
	starEmphasisRe       = regexp.MustCompile(`(^|[\s(\["'])\*([\p{L}\p{N}](?:[^*]*[\p{L}\p{N}])?)\*($|[\s.,;:!?)\]"'])`)
	underscoreEmphasisRe = regexp.MustCompile(`(^|[\s(\["'])_([\p{L}\p{N}](?:[^_]*[\p{L}\p{N}])?)_($|[\s.,;:!?)\]"'])`)
)

// cleanLabel drops bold and emphasis markers outside inline code, then the
// code backticks themselves.
func cleanLabel(label string) string {
	s := mapOutsideCode(label, func(s string) string {
		s = strings.ReplaceAll(s, "**", "")
		for prev := ""; prev != s; {
			prev = s
			s = starEmphasisRe.ReplaceAllString(s, "$1$2$3")
			s = underscoreEmphasisRe.ReplaceAllString(s, "$1$2$3")
		}
		return s
	})
	return strings.TrimSpace(strings.ReplaceAll(s, "`", ""))
}

// stripStrong drops bold markers outside inline code, keeping the code spans.
func stripStrong(text string) string {
	return strings.TrimSpace(mapOutsideCode(text, func(s string) string {
		return strings.ReplaceAll(s, "**", "")
	}))
}

func mapOutsideCode(s string, f func(string) string) string {
	parts := strings.Split(s, "`")
	for i := 0; i < len(parts); i += 2 {
		parts[i] = f(parts[i])
	}
	return strings.Join(parts, "`")
}

func splitOptionConfidence(raw string) (string, *float64, bool) {
	raw = strings.TrimSpace(raw)
	raw, trailingRecommended := trimTrailingRecommended(raw)
	matches := confidenceSuffixRe.FindStringSubmatch(raw)
	if matches == nil {
		return raw, nil, trailingRecommended
	}
	confidence, err := strconv.ParseFloat(matches[1], 64)
	if err != nil {
		return raw, nil, trailingRecommended
	}
	trimmed := strings.TrimSpace(raw[:len(raw)-len(matches[0])])
	return trimmed, &confidence, trailingRecommended
}

// questionFormatReminder is the follow-up user turn sent when the agent emits a
// question that lacks the required numbered options.
func questionFormatReminder(violating string) string {
	return strings.Join([]string{
		"Your previous message was not in the required question format:",
		"",
		"> " + strings.ReplaceAll(strings.TrimSpace(violating), "\n", "\n> "),
		"",
		"Reformat and resend the question using exactly 3 numbered options, one marked (Recommended).",
		"Use this structure and output nothing else:",
		"",
		"<question stem ending with '?'>",
		"1. <Label> (Recommended): <one-line tradeoff> [confidence: 0.00]",
		"2. <Label>: <one-line tradeoff> [confidence: 0.00]",
		"3. <Label>: <one-line tradeoff> [confidence: 0.00]",
		"",
		"Only skip numbered options if the answer is inherently unconstrained (an exact version string, a free-form name, or an arbitrary identifier). In that case, prefix the question with the literal string 'FREE_FORM:' so the orchestrator knows it is intentional.",
	}, "\n")
}

// --- follow-up answer envelope ---

const askingFormatReminder = `[Reminder] When you ask your next question, follow the asking-questions format from your system prompt.`

// buildAskUserAnswerEnvelope frames the user's answer as a follow-up turn. A
// bare answer is indistinguishable from a fresh directive in the prompt channel,
// so it is wrapped with the original question and options for context, in
// question order.
func buildAskUserAnswerEnvelope(resolved askuser.Resolved) string {
	var sb strings.Builder
	sb.WriteString("[AskUserQuestion answer]\n")
	sb.WriteString("The user has answered your question.\n")

	for _, answer := range resolved.Answers {
		sb.WriteString("\nQuestion you asked:\n> ")
		sb.WriteString(strings.ReplaceAll(strings.TrimSpace(answer.Question), "\n", "\n> "))
		sb.WriteString("\n")
		var options []askuser.Option
		if i := answer.Index - 1; i >= 0 && i < len(resolved.Bundle.Questions) {
			options = resolved.Bundle.Questions[i].Options
		}
		if len(options) > 0 {
			sb.WriteString("\nOptions you presented:\n")
			for i, opt := range options {
				fmt.Fprintf(&sb, "  %d. %s", i+1, opt.Label)
				if opt.Description != "" {
					sb.WriteString(" — ")
					sb.WriteString(opt.Description)
				}
				sb.WriteString("\n")
			}
		}
		sb.WriteString("\nUser's selected answer: ")
		sb.WriteString(answer.Raw)
		sb.WriteString("\n")
	}
	sb.WriteString("\n")
	sb.WriteString(askingFormatReminder)
	return strings.TrimSpace(sb.String())
}
