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
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm"
	"github.com/doordash-oss/agentic-orchestrator/internal/observe"
	"github.com/doordash-oss/agentic-orchestrator/internal/permission"
	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

// reviewHelperConfig configures a bounded review or validation run that uses
// the bounded-helper artifact protocol: the helper is granted scoped write
// permission only for declared helper-owned artifacts, and the harness routes
// on ParseReviewFeedback(FeedbackPath) after the turn ends. FeedbackPath,
// HelperIterDir, and Role are required.
type reviewHelperConfig struct {
	SessionID string
	FeatureID string
	Phase     feature.Phase
	// ContractPhase selects the RoleSpec and artifact contract when it differs
	// from the lifecycle phase shown for the session. It defaults to Phase.
	ContractPhase          feature.Phase
	ParentSpanCtx          observe.SpanContext
	Model                  string
	Prompt                 string
	PromptPath             string
	ResponsePath           string
	FeedbackPath           string
	HelperIterDir          string
	Role                   Role
	AllowedPaths           []string
	WorkDir                string
	RepoName               string
	AdditionalDirs         []string
	LogPath                string
	SystemPromptPrefix     string
	CompletionAskingClause string
	CompletionTool         string
	Timeout                time.Duration
	EffortLevel            llm.EffortLevel
	// EffectiveEffort, when non-empty, overrides EffortLevel in the
	// BuildSessionOpts so the provider command receives the resolved level.
	EffectiveEffort llm.EffortLevel
	EffortSource    llm.EffortSource
	// Kind classifies the helper session for desktop app and observer purposes. Defaults to
	// KindReviewHelper when unset.
	Kind ports.SessionKind
	// Label is a short context-specific sub-label (validator domain, review
	// target, …) surfaced in attach-view tabs.
	Label string
	// Posture selects the execution posture; empty is read-only.
	Posture reviewExecutionPosture
	// SharedCaches has a live-run helper build with the user's toolchain
	// caches, as the implementer does, instead of a throwaway cache root.
	SharedCaches bool
	// OnRetry, when set, is called before each retried session attempt with
	// the error that ended the previous attempt.
	OnRetry func(nextAttempt int, err error)
}

// reviewHelperResult captures the parsed verdict from a bounded helper run.
//
// Feedback holds the canonical body of the structured review-feedback.md
// (verbatim if the LLM produced a clean file and satisfied completion;
// deterministic CHANGES_REQUESTED protocol feedback otherwise). Output retains
// the helper's stdout for log surfaces (desktop app, debug) but is not part of the
// wire protocol — the file is.
type reviewHelperResult struct {
	Output   string
	Status   reviewStatus
	Feedback string
	Markers  validatorMarkers
	Usage    llm.Usage
}

// reviewHelperEffortLevel returns the effort level to pass to BuildSessionOpts:
// the resolved effective effort when set, otherwise the pipeline-driven level.
func reviewHelperEffortLevel(cfg reviewHelperConfig) llm.EffortLevel {
	if cfg.EffectiveEffort != "" {
		return cfg.EffectiveEffort
	}
	return cfg.EffortLevel
}

// setReviewHelperEffortOnOpts records the effective effort pair on sessOpts
// when effort resolution was performed.
func setReviewHelperEffortOnOpts(sessOpts *ports.SessionOpts, cfg reviewHelperConfig) {
	if sessOpts != nil && cfg.EffectiveEffort != "" {
		sessOpts.EffectiveEffort = cfg.EffectiveEffort
		sessOpts.EffortSource = cfg.EffortSource
	}
}

// Review helpers may use a different provider from their parent planner or
// implementer. Resolve the protocol for the model actually being launched.
func (pr *PhaseRunner) reviewHelperSystemPrompt(spec roleSpec, cfg reviewHelperConfig) string {
	askingClause, completionTool := cfg.CompletionAskingClause, cfg.CompletionTool
	if pr.Registry != nil {
		askingClause = pr.askingQuestionsClauseForModel(cfg.Model)
		completionTool = pr.completionToolForModel(cfg.Model)
	}
	return buildRoleSystemPrompt(roleSystemPromptInput{
		Spec:           spec,
		IterationDir:   cfg.HelperIterDir,
		SkillsDir:      pr.SkillsDir,
		GuidelinesDir:  pr.GuidelinesDir,
		AskingClause:   askingClause,
		CompletionTool: completionTool,
	})
}

// reviewExecutionPosture selects how a review helper may touch the machine.
type reviewExecutionPosture string

const (
	// reviewPostureReadOnly may write only its declared helper artifacts.
	reviewPostureReadOnly reviewExecutionPosture = "read_only"
	// reviewPostureLiveRun adds broad shell access plus harness-owned writable
	// scratch roots, while file tools stay scoped away from the reviewed
	// source tree.
	reviewPostureLiveRun reviewExecutionPosture = "live_run"
)

// runReviewHelper runs a bounded review helper under the file-based handoff
// protocol and parses ParseReviewFeedback(FeedbackPath); the harness
// deterministically routes on the structured `## Verdict` section of that
// file. The helper is read-only with respect to the worktree unless
// cfg.Posture is the live-run posture.
func (pr *PhaseRunner) runReviewHelper(ctx context.Context, cfg reviewHelperConfig) (*reviewHelperResult, error) {
	liveRun := cfg.Posture == reviewPostureLiveRun
	label := "review helper"
	if liveRun {
		label = "live-run review helper"
	}
	errPrefix := "running " + label
	if cfg.SessionID == "" {
		return nil, fmt.Errorf("%s: missing session id", errPrefix)
	}
	if cfg.Model == "" {
		return nil, fmt.Errorf("%s: missing model", errPrefix)
	}
	if cfg.Prompt == "" {
		return nil, fmt.Errorf("%s: missing prompt", errPrefix)
	}
	if cfg.WorkDir == "" {
		return nil, fmt.Errorf("%s: missing work dir", errPrefix)
	}
	if cfg.FeedbackPath == "" {
		return nil, fmt.Errorf("%s: missing feedback path (file-based handoff is required)", errPrefix)
	}
	if cfg.HelperIterDir == "" {
		return nil, fmt.Errorf("%s: missing helper iteration directory", errPrefix)
	}
	if cfg.Role == "" {
		return nil, fmt.Errorf("%s: missing helper role", errPrefix)
	}

	prompt := cfg.Prompt
	var scratch liveRunReviewScratch
	if liveRun {
		var err error
		scratch, err = prepareLiveRunReviewScratch(cfg.HelperIterDir, cfg.SharedCaches)
		if err != nil {
			return nil, err
		}
		defer func() {
			if err := scratch.release(); err != nil {
				log.Printf("live-run review %s: %v", cfg.SessionID, err)
			}
		}()
		prompt = liveRunReviewPrompt(cfg.Prompt, scratch)
	}
	if cfg.PromptPath != "" {
		if err := os.WriteFile(cfg.PromptPath, []byte(prompt), 0o644); err != nil {
			return nil, fmt.Errorf("%s: writing prompt: %w", errPrefix, err)
		}
	}

	pidDir := pr.StateDir
	if cfg.FeatureID != "" {
		pidDir = filepath.Join(pr.StateDir, cfg.FeatureID)
	}

	contractPhase := cfg.ContractPhase
	if contractPhase == 0 {
		contractPhase = cfg.Phase
	}
	spec, ok := lookupRoleSpec(contractPhase, cfg.Role)
	if !ok {
		return nil, fmt.Errorf("%s: missing RoleSpec for phase %s role %s", errPrefix, contractPhase, cfg.Role)
	}
	systemPrompt := pr.reviewHelperSystemPrompt(spec, cfg)
	allowedPaths := boundedReviewHelperAllowedPaths(cfg)
	writableRoots := allowedPaths
	var boundedHandler *permission.BoundedHelperArtifactHandler
	var permHandler ports.PermissionHandler
	if liveRun {
		writableRoots = append(append([]string(nil), allowedPaths...), scratch.roots()...)
		if cfg.SharedCaches {
			writableRoots = append(writableRoots, sharedToolchainCacheRoots(append([]string{cfg.WorkDir}, cfg.AdditionalDirs...))...)
		}
		permHandler = permission.Guarded(&permission.LiveRunReviewHandler{
			AllowedPaths:  allowedPaths,
			ScratchRoots:  scratch.roots(),
			DenyWriteHint: "live-run review may write only review-feedback.md and files under its scratch roots",
		})
	} else {
		boundedHandler = &permission.BoundedHelperArtifactHandler{AllowedPaths: allowedPaths}
		permHandler = permission.Guarded(boundedHandler)
	}
	command, env, sessOpts, err := pr.BuildSession(BuildSessionOpts{
		Role:               cfg.Role,
		Model:              cfg.Model,
		Prompt:             prompt,
		SystemPrompt:       systemPrompt,
		DisallowedTools:    boundedHelperDisallowedTools,
		AdditionalDirs:     cfg.AdditionalDirs,
		WritableRoots:      writableRoots,
		PIDDir:             pidDir,
		PermHandler:        permHandler,
		RepoName:           cfg.RepoName,
		WorkDir:            cfg.WorkDir,
		LogPath:            cfg.LogPath,
		EffortLevel:        reviewHelperEffortLevel(cfg),
		AgentNames:         explorationAgentNames(),
		Phase:              cfg.Phase,
		CompletionProtocol: true,
	})
	if err != nil {
		return nil, fmt.Errorf("%s: building session: %w", errPrefix, err)
	}
	if liveRun {
		env = mergeSessionEnv(env, scratch.env()...)
	}

	sandboxRequested := sessOpts != nil && sessOpts.UsesBoundedHelperSandbox
	if sessOpts != nil && cfg.SystemPromptPrefix != "" && cfg.PromptPath != "" {
		writeValidatorSystemPrompt(filepath.Dir(cfg.PromptPath), cfg.SystemPromptPrefix, sessOpts.DebugSystemPrompt)
	}
	if sessOpts != nil {
		setReviewHelperEffortOnOpts(sessOpts, cfg)
		if cfg.Kind != 0 {
			sessOpts.Kind = cfg.Kind
		} else {
			sessOpts.Kind = ports.KindReviewHelper
		}
		if cfg.Label != "" {
			sessOpts.Label = cfg.Label
		}
	}

	// Some helper adapters need an OS sandbox so read-only analysis can run
	// without tool-denial control flow while worktree mutation is blocked below
	// the process.
	var sandboxCleanup func()
	if sessOpts != nil {
		var sandboxed bool
		var unavailable string
		command, sandboxed, unavailable, sandboxCleanup = maybeWrapHelperSandbox(command, sandboxRequested, pr.StateDir)
		if sandboxRequested && !sandboxed && unavailable != "" {
			// Launch unconfined rather than fail to start; the bounded
			// handler falls back to tool-level write denial.
			recordSandboxUnavailable(pr.FeatureStore, cfg.FeatureID, unavailable)
		}
		if boundedHandler != nil {
			boundedHandler.Sandboxed = sandboxed
		}
	}
	if sandboxCleanup != nil {
		defer sandboxCleanup()
	}

	// requireOutput stays false: the verdict lives in FeedbackPath, not in
	// chat output, so an empty stdout body is a perfectly valid run.
	boundedResult, runErr := pr.runBoundedHelperSession(ctx, boundedHelperRunConfig{
		sessionID:     cfg.SessionID,
		featureID:     cfg.FeatureID,
		phase:         cfg.Phase,
		label:         label,
		observerPhase: "review",
		model:         cfg.Model,
		responsePath:  cfg.ResponsePath,
		repoName:      cfg.RepoName,
		workDir:       cfg.WorkDir,
		command:       command,
		env:           env,
		sessOpts:      sessOpts,
		requireOutput: false,
		completionDir: cfg.HelperIterDir,
		contractPhase: contractPhase,
		contractRole:  cfg.Role,
		parentSpanCtx: cfg.ParentSpanCtx,
		onRetry:       cfg.OnRetry,
	})
	if boundedResult == nil {
		return nil, runErr
	}

	result := &reviewHelperResult{
		Output: boundedResult.Output,
		Usage:  boundedResult.Usage,
	}

	// Parse the structured handoff file; on protocol violation, overwrite
	// it with the synthesized CHANGES_REQUESTED feedback so the on-disk
	// artifact matches the verdict the harness routed on.
	parsed, parseErr := parseReviewFeedback(cfg.FeedbackPath)
	if parseErr != nil {
		if runErr != nil {
			return result, runErr
		}
		return result, fmt.Errorf("%s: parsing review-feedback.md: %w", errPrefix, parseErr)
	}
	if parsed.ok() {
		result.Status = parsed.Verdict
		result.Feedback = strings.TrimSpace(parsed.Body)
		result.Markers = parsed.Markers
	} else {
		synth := reviewHelperProtocolViolationFeedback(parsed, runErr)
		_ = os.WriteFile(cfg.FeedbackPath, []byte(synth), 0o644)
		result.Status = reviewChangesRequested
		result.Feedback = strings.TrimSpace(synth)
	}

	if runErr != nil {
		if isProtocolViolationError(runErr) && parsed.ok() {
			synth := reviewHelperProtocolViolationFeedback(parsed, runErr)
			_ = os.WriteFile(cfg.FeedbackPath, []byte(synth), 0o644)
			result.Status = reviewChangesRequested
			result.Feedback = strings.TrimSpace(synth)
			result.Markers = validatorMarkers{}
		}
		return result, runErr
	}
	return result, nil
}

type liveRunReviewScratch struct {
	EvidenceRoot   string
	BuildCacheRoot string
	TempRoot       string
	registryKey    string
}

func newLiveRunReviewScratch(helperDir string) liveRunReviewScratch {
	return liveRunReviewScratch{
		EvidenceRoot:   filepath.Join(helperDir, "evidence"),
		BuildCacheRoot: filepath.Join(helperDir, "build-cache"),
		TempRoot:       filepath.Join(helperDir, "tmp"),
	}
}

// prepareLiveRunReviewScratch holds helperDir in the scratch registry until
// release, so a concurrent prune cannot delete scratch a review is using.
// With sharedCaches there is no build cache root.
func prepareLiveRunReviewScratch(helperDir string, sharedCaches bool) (liveRunReviewScratch, error) {
	if err := os.MkdirAll(helperDir, 0o755); err != nil {
		return liveRunReviewScratch{}, fmt.Errorf("preparing live-run review dir %s: %w", helperDir, err)
	}
	scratch := newLiveRunReviewScratch(helperDir)
	if sharedCaches {
		scratch.BuildCacheRoot = ""
	}
	scratch.registryKey = acquireLiveRunScratch(helperDir)
	for _, dir := range append(scratch.roots(), scratch.cacheSubdirs()...) {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			releaseLiveRunScratch(scratch.registryKey)
			return liveRunReviewScratch{}, fmt.Errorf("preparing live-run review scratch root %s: %w", dir, err)
		}
	}
	return scratch, nil
}

func (s liveRunReviewScratch) roots() []string {
	if s.BuildCacheRoot == "" {
		return []string{s.EvidenceRoot, s.TempRoot}
	}
	return []string{s.EvidenceRoot, s.BuildCacheRoot, s.TempRoot}
}

// release deletes the cache and temp roots, which can reach tens of GiB per
// review. Evidence stays with the review artifacts.
func (s liveRunReviewScratch) release() error {
	defer releaseLiveRunScratch(s.registryKey)
	return s.removeDisposableRoots()
}

func (s liveRunReviewScratch) removeDisposableRoots() error {
	var errs []error
	for _, dir := range []string{s.BuildCacheRoot, s.TempRoot} {
		if dir == "" {
			continue
		}
		if err := feature.RemoveAllResilient(dir); err != nil {
			errs = append(errs, fmt.Errorf("removing live-run review scratch %s: %w", dir, err))
		}
	}
	return errors.Join(errs...)
}

func (s liveRunReviewScratch) cacheSubdirs() []string {
	if s.BuildCacheRoot == "" {
		return nil
	}
	return []string{
		filepath.Join(s.BuildCacheRoot, "go-build"),
		filepath.Join(s.BuildCacheRoot, "go-mod"),
		filepath.Join(s.BuildCacheRoot, "xdg"),
		filepath.Join(s.BuildCacheRoot, "npm"),
		filepath.Join(s.BuildCacheRoot, "yarn"),
		filepath.Join(s.BuildCacheRoot, "pnpm"),
		filepath.Join(s.BuildCacheRoot, "pip"),
		filepath.Join(s.BuildCacheRoot, "cargo"),
		filepath.Join(s.BuildCacheRoot, "rustup"),
	}
}

func (s liveRunReviewScratch) env() []string {
	temp := []string{
		"TMPDIR=" + s.TempRoot,
		"TMP=" + s.TempRoot,
		"TEMP=" + s.TempRoot,
	}
	if s.BuildCacheRoot == "" {
		return temp
	}
	return append(temp,
		"XDG_CACHE_HOME="+filepath.Join(s.BuildCacheRoot, "xdg"),
		"GOCACHE="+filepath.Join(s.BuildCacheRoot, "go-build"),
		"GOMODCACHE="+filepath.Join(s.BuildCacheRoot, "go-mod"),
		"npm_config_cache="+filepath.Join(s.BuildCacheRoot, "npm"),
		"YARN_CACHE_FOLDER="+filepath.Join(s.BuildCacheRoot, "yarn"),
		"PNPM_HOME="+filepath.Join(s.BuildCacheRoot, "pnpm"),
		"PIP_CACHE_DIR="+filepath.Join(s.BuildCacheRoot, "pip"),
		"CARGO_HOME="+filepath.Join(s.BuildCacheRoot, "cargo"),
		"RUSTUP_HOME="+filepath.Join(s.BuildCacheRoot, "rustup"),
	)
}

func liveRunReviewPrompt(prompt string, scratch liveRunReviewScratch) string {
	var b strings.Builder
	b.WriteString("## Live-Run Scratch Roots\n\n")
	fmt.Fprintf(&b, "Evidence root: %s\n", scratch.EvidenceRoot)
	if scratch.BuildCacheRoot != "" {
		fmt.Fprintf(&b, "Build cache root: %s\n", scratch.BuildCacheRoot)
	}
	fmt.Fprintf(&b, "Temp root: %s\n\n", scratch.TempRoot)
	if scratch.BuildCacheRoot != "" {
		b.WriteString("Cache and temp environment variables are already pointed at these roots. ")
		b.WriteString("The build cache and temp roots are deleted when the review ends; only the evidence root is kept. ")
	} else {
		b.WriteString("Temp environment variables are already pointed at the temp root; builds use the shared toolchain caches. ")
		b.WriteString("The temp root is deleted when the review ends; only the evidence root is kept. ")
	}
	b.WriteString("Write screenshots, recordings, command logs, and other QA evidence under the evidence root. ")
	b.WriteString("Do not write into the reviewed source tree.\n\n")
	b.WriteString(prompt)
	return b.String()
}

// sharedToolchainCacheRoots lists the user's existing toolchain cache
// directories, the ones an implementer's builds write, leaving out any that
// overlaps a protected path. Only cache directories are listed, never a
// tool's home, which can hold configuration.
func sharedToolchainCacheRoots(protected []string) []string {
	candidates := []string{os.Getenv("GOCACHE"), os.Getenv("GOMODCACHE")}
	if cache, err := os.UserCacheDir(); err == nil {
		for _, rel := range []string{"go-build", "pip", "Yarn", "yarn", "pnpm", "node-gyp", "ms-playwright", "Cypress", "bazel"} {
			candidates = append(candidates, filepath.Join(cache, rel))
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		for _, rel := range []string{
			filepath.Join("go", "pkg", "mod"),
			".npm", ".pnpm-store", filepath.Join(".yarn", "berry", "cache"),
			filepath.Join(".bun", "install", "cache"),
			filepath.Join(".cargo", "registry"), filepath.Join(".cargo", "git"),
			filepath.Join(".gradle", "caches"), filepath.Join(".gradle", "wrapper"),
			filepath.Join(".m2", "repository"), filepath.Join(".nuget", "packages"),
			filepath.Join(".ivy2", "cache"), filepath.Join(".pub-cache", "hosted"),
		} {
			candidates = append(candidates, filepath.Join(home, rel))
		}
		candidates = append(candidates, filepath.Join("/private/var/tmp", "_bazel_"+filepath.Base(home)))
	}
	var roots []string
	for _, root := range candidates {
		if root == "" {
			continue
		}
		root = filepath.Clean(root)
		if info, err := os.Stat(root); err != nil || !info.IsDir() || slices.Contains(roots, root) {
			continue
		}
		if slices.ContainsFunc(protected, func(p string) bool { return p != "" && (pathWithin(root, p) || pathWithin(p, root)) }) {
			continue
		}
		roots = append(roots, root)
	}
	return roots
}

// pathWithin reports whether path is dir or inside it.
func pathWithin(dir, path string) bool {
	dir, path = filepath.Clean(dir), filepath.Clean(path)
	return path == dir || strings.HasPrefix(path, dir+string(filepath.Separator))
}

func mergeSessionEnv(env []string, overrides ...string) []string {
	out := append([]string(nil), env...)
	index := make(map[string]int, len(out))
	for i, entry := range out {
		key, _, ok := strings.Cut(entry, "=")
		if ok {
			index[key] = i
		}
	}
	for _, entry := range overrides {
		key, _, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			continue
		}
		if i, exists := index[key]; exists {
			out[i] = entry
			continue
		}
		index[key] = len(out)
		out = append(out, entry)
	}
	return out
}

func reviewHelperProtocolViolationFeedback(parsed *parsedReviewFeedback, runErr error) string {
	var findings []string
	if parsed != nil {
		for _, violation := range parsed.ProtocolViolations {
			findings = append(findings, fmt.Sprintf("- **Critical**: %s", violation))
		}
	}
	if runErr != nil && isProtocolViolationError(runErr) {
		findings = append(findings, fmt.Sprintf("- **Critical**: review helper completion protocol violation: %v", runErr))
	}
	return formatStructuredReviewFeedback(
		"Review Helper — Handoff Protocol Violation",
		strings.Join(findings, "\n"),
		"",
		reviewChangesRequested,
	)
}

func boundedReviewHelperAllowedPaths(cfg reviewHelperConfig) []string {
	allowed := []string{cfg.FeedbackPath}
	allowed = append(allowed, cfg.AllowedPaths...)
	return allowed
}
