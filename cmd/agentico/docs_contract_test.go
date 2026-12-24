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

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/doordash-oss/agentic-orchestrator/internal/llm/claude"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm/codex"
	"github.com/doordash-oss/agentic-orchestrator/internal/llm/opencode"
)

// Guards live docs contract: desktop app plus foreground server launch guidance.
func TestUserFacingDocsDescribeLaunchSurface(t *testing.T) {
	repoRoot := filepath.Join("..", "..")

	for _, rel := range []string{
		filepath.Join("skills", "supervisor", "user-guide", "configuration.md"),
	} {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, want := range []string{
			"agentico server [flags]",
			"--config <path>",
			"--state-dir <path>",
			"--providers <list>",
			"--refresh-models",
			"--listen",
			"--name",
			"--dangerously-skip-permissions",
			"--help",
			"--version",
		} {
			if !strings.Contains(text, want) {
				t.Fatalf("%s missing retained launch guidance %q", rel, want)
			}
		}
		if !strings.Contains(text, "agentico server") {
			t.Fatalf("%s missing server launch guidance", rel)
		}
		// The removed `agentico update` subcommand must stay removed from
		// user-facing docs: no usage line, flag row, or update section may
		// advertise it.
		if strings.Contains(text, "agentico update") {
			t.Fatalf("%s still mentions the removed `agentico update` subcommand", rel)
		}
		if strings.Contains(text, "--check") {
			t.Fatalf("%s still mentions the removed update-only --check flag", rel)
		}
	}
}

// Guards live docs contract: renamed product story across repository-facing docs.
func TestUserFacingDocsAdvertiseRenamedProduct(t *testing.T) {
	repoRoot := filepath.Join("..", "..")

	requiredByDoc := map[string][]string{
		"README.md": {
			"Agentic Orchestrator",
			"Agentico",
			"doordash-oss/agentic-orchestrator/main/docs/install.md",
			"doordash-oss/agentic-orchestrator/agentico-desktop",
		},
		filepath.Join("docs", "install.md"): {
			"Agentico",
			"doordash-oss/agentic-orchestrator/agentico-desktop",
			"opencode auth login",
		},
		filepath.Join("skills", "supervisor", "user-guide", "getting-started.md"): {
			"Agentic Orchestrator",
			"agentico",
			"github.com/doordash-oss/agentic-orchestrator/cmd/agentico",
			"go build -o bin/agentico ./cmd/agentico",
			"~/.agentic-orchestrator/",
		},
		filepath.Join("skills", "supervisor", "user-guide", "configuration.md"): {
			"Agentic Orchestrator",
			"agentico",
			"~/.agentic-orchestrator/",
			"agentico.log",
		},
		filepath.Join("skills", "supervisor", "user-guide", "permissions.md"): {
			"Agentic Orchestrator",
			"agentico",
			"~/.agentic-orchestrator/permissions/",
		},
		filepath.Join("skills", "supervisor", "user-guide", "index.md"): {
			"Agentic Orchestrator",
		},
		filepath.Join("skills", "supervisor", "SKILL.md"): {
			"Agentic Orchestrator",
			"agentico",
		},
		"AGENTS.md": {
			"agentico",
			"agentico.log",
		},
		"CONTRIBUTING.md": {
			"Agentic Orchestrator",
			"agentico",
		},
	}

	for rel, wants := range requiredByDoc {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, want := range wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s missing required renamed-product token %q", rel, want)
			}
		}
	}
}

// TestUserFacingDocsDescribeOpenCodeProviderPath guards the live docs contract
// that OpenCode is documented as a co-equal, supported provider path — install,
// authenticate, minimum version, model-ID semantics, permission mediation,
// managed-session isolation, zero-cost pricing fallback, and troubleshooting —
// and that the user guide no longer presents Claude or Codex as
// the only supported provider path.
func TestUserFacingDocsDescribeOpenCodeProviderPath(t *testing.T) {
	repoRoot := filepath.Join("..", "..")

	requiredByDoc := map[string][]string{
		filepath.Join("skills", "supervisor", "user-guide", "configuration.md"): {
			"Provider Selection",
			"opencode:anthropic/claude-sonnet-4-5",
			"opencode models --verbose",
			"Managed-session isolation",
			"opencode auth login",
			"--providers opencode",
			"1.17.9",
			"zero cost",
			"Supervisor conversation on OpenCode",
			"Sub-agent permission bridge",
			"OPENCODE_ENABLE_QUESTION_TOOL",
			"noReply",
		},
		filepath.Join("skills", "supervisor", "user-guide", "permissions.md"): {
			"OpenCode tool mediation",
			"session/request_permission",
			"--dangerously-skip-permissions",
			"still pauses for you",
			"managed per-session config",
			"sub-agent permission bridge",
		},
		filepath.Join("skills", "supervisor", "user-guide", "getting-started.md"): {
			"co-equal",
			"opencode` CLI >= 1.17.9",
			"opencode auth login",
		},
	}

	for rel, wants := range requiredByDoc {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, want := range wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s missing required OpenCode provider-path token %q", rel, want)
			}
		}
	}

	// The getting-started prerequisites must not frame a single provider as the
	// sole/primary supported backend.
	bannedSoleProviderFraming := map[string][]string{
		filepath.Join("skills", "supervisor", "user-guide", "getting-started.md"): {
			"the primary AI agent backend",
		},
	}
	for rel, banned := range bannedSoleProviderFraming {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, token := range banned {
			if strings.Contains(text, token) {
				t.Errorf("%s still frames a single provider as the only supported path: %q", rel, token)
			}
		}
	}

	// Model-ID semantics must distinguish the three selection forms a user can
	// type: a plain alias (resolves to a native provider, never OpenCode), the
	// explicit opencode: prefix, and a bare slash-form backend id (resolves to
	// OpenCode and is what provider-neutral defaults persist when OpenCode is the
	// only ready provider). See main_test.go
	// (TestApplyCatalogModelDefaultsToConfig_OpenCodeOnlyPersistsBareBackendIDs)
	// and provider_test.go (TestFallbackRouting_RegistryLevel) for the behavior.
	requiredModelIDSemantics := map[string][]string{
		filepath.Join("skills", "supervisor", "user-guide", "configuration.md"): {
			"plain alias",
			"bare slash-form",
			"provider-neutral per-phase defaults",
		},
	}
	for rel, wants := range requiredModelIDSemantics {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, want := range wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s missing required OpenCode model-ID semantics token %q (must distinguish plain aliases from bare OpenCode backend ids and provider-neutral defaults)", rel, want)
			}
		}
	}

	// The docs must not reassert the inaccurate model-ID claims that OpenCode is
	// reachable only via the explicit prefix or that a bare id can never be an
	// OpenCode default — both contradict single-provider OpenCode configs and
	// bare slash-form resolution.
	bannedModelIDClaims := map[string][]string{
		filepath.Join("skills", "supervisor", "user-guide", "configuration.md"): {
			"selected only through the explicit",
			"never routes to OpenCode",
			"can never be picked silently",
		},
	}
	for rel, banned := range bannedModelIDClaims {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, token := range banned {
			if strings.Contains(text, token) {
				t.Errorf("%s still contains inaccurate OpenCode model-ID claim %q", rel, token)
			}
		}
	}
}

// The install docs must state the CLI versions the providers require.
func TestInstallDocsStateProviderMinimumVersions(t *testing.T) {
	versions := map[string][3]int{
		"claude":   (&claude.Provider{}).MinVersion(),
		"codex":    (&codex.Provider{}).MinVersion(),
		"opencode": (&opencode.Provider{}).MinVersion(),
	}
	for _, rel := range []string{
		filepath.Join("docs", "install.md"),
		filepath.Join("skills", "supervisor", "user-guide", "configuration.md"),
		filepath.Join("skills", "supervisor", "user-guide", "getting-started.md"),
	} {
		body, err := os.ReadFile(filepath.Join("..", "..", rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		for provider, v := range versions {
			want := fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2])
			if !strings.Contains(string(body), want) {
				t.Errorf("%s does not state the minimum %s version %s", rel, provider, want)
			}
		}
	}
}

// Guards live smoke-shell launch path: renamed binary path and help text.
func TestSmokeScriptDocsRetainRenamedSurface(t *testing.T) {
	repoRoot := filepath.Join("..", "..")
	body, err := os.ReadFile(filepath.Join(repoRoot, "test", "e2e", "smoke.sh"))
	if err != nil {
		t.Fatalf("ReadFile(smoke.sh): %v", err)
	}
	text := string(body)
	for _, want := range []string{
		"./bin/agentico",
		"./cmd/agentico",
		"Agentic Orchestrator",
		"~/.agentic-orchestrator/",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("smoke.sh missing required renamed-surface token %q", want)
		}
	}
	for _, bad := range []string{
		"./bin/agentic ",
		"./bin/agentic\"",
		"./cmd/agentic ",
		"./cmd/agentic\"",
	} {
		if strings.Contains(text, bad) {
			t.Errorf("smoke.sh still references retired binary path %q", bad)
		}
	}
}

func TestAGENTSdocumentsTestIsolationRules(t *testing.T) {
	repoRoot := filepath.Join("..", "..")
	body, err := os.ReadFile(filepath.Join(repoRoot, "AGENTS.md"))
	if err != nil {
		t.Fatalf("ReadFile(AGENTS.md): %v", err)
	}
	text := string(body)

	for _, want := range []string{
		"Test isolation and parallelism",
		"package-level mutable globals",
		"process environment or working directory",
		"global config paths or shared on-disk fixtures",
		"long-running subprocess or session state",
		"pure functions",
		"read-only fixtures",
		"independent t.TempDir() per test",
		"isolated table cases",
		"t.Setenv",
		"t.TempDir",
		"t.Cleanup",
		"observable conditions",
		"per-test option overrides",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("AGENTS.md missing test isolation guidance token %q", want)
		}
	}
}

func TestVerificationDocsDescribeFastSuiteContract(t *testing.T) {
	repoRoot := filepath.Join("..", "..")
	pointerDocs := []string{
		"AGENTS.md",
		"CONTRIBUTING.md",
	}
	canonicalDocs := []string{
		filepath.Join("docs", "testing-baseline.md"),
		filepath.Join("skills", "supervisor", "user-guide", "verification.md"),
	}
	docs := append(append([]string{}, pointerDocs...), canonicalDocs...)

	for _, rel := range canonicalDocs {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, want := range []string{
			"`make test-fast`",
			"target <=30s",
			"E2E Go (process-launch / API-driven)",
			"Desktop static checks",
			"Desktop unit/component/security tests",
			"Desktop packaged E2E",
			"Desktop release audit",
		} {
			if !strings.Contains(text, want) {
				t.Errorf("%s missing canonical verification-tier token %q", rel, want)
			}
		}
	}

	for _, rel := range pointerDocs {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		if !strings.Contains(text, "testing-baseline.md") {
			t.Errorf("%s missing pointer to docs/testing-baseline.md", rel)
		}
		if strings.Contains(text, "E2E Go (process-launch / API-driven)") {
			t.Errorf("%s contains verification-tier list marker", rel)
		}
	}

	for _, rel := range docs {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		text := string(body)
		for _, banned := range []string{
			"115s, target <=30s",
			"29s, target <=30s",
			"26s, target <=30s",
			"21s, target <=30s",
			"19s, target <=30s",
			"13s, target <=30s",
			"core-package",
			"core packages",
			"FAST_CORE_PKGS",
			"GIT_FAST_RUN",
			"No build tags are required.",
			"go test ./cmd/agentic/... -count=1",
		} {
			if strings.Contains(text, banned) {
				t.Errorf("%s still contains stale fast-suite contract token %q", rel, banned)
			}
		}
	}

	specPattern := regexp.MustCompile(`[A-Za-z0-9_-]+\.spec\.ts`)
	for _, rel := range docs {
		body, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", rel, err)
		}
		for _, spec := range specPattern.FindAllString(string(body), -1) {
			found := false
			err := filepath.WalkDir(filepath.Join(repoRoot, "desktop"), func(path string, entry os.DirEntry, err error) error {
				if err != nil {
					return err
				}
				if entry.IsDir() && entry.Name() == "node_modules" {
					return filepath.SkipDir
				}
				if !entry.IsDir() && entry.Name() == spec {
					found = true
				}
				return nil
			})
			if err != nil {
				t.Fatalf("WalkDir(desktop) for %s: %v", spec, err)
			}
			if !found {
				t.Errorf("%s references missing desktop spec %q", rel, spec)
			}
		}
	}

	userGuide := filepath.Join(repoRoot, "skills", "supervisor", "user-guide", "verification.md")
	body, err := os.ReadFile(userGuide)
	if err != nil {
		t.Fatalf("ReadFile(user guide verification): %v", err)
	}
	userGuideText := string(body)
	for _, want := range []string{
		"all packages in short mode without the race detector",
		"`go vet ./...` and `go build ./...` remain required",
	} {
		if !strings.Contains(userGuideText, want) {
			t.Errorf("user-guide verification missing fast-suite guidance %q", want)
		}
	}

	makefile, err := os.ReadFile(filepath.Join(repoRoot, "Makefile"))
	if err != nil {
		t.Fatalf("ReadFile(Makefile): %v", err)
	}
	makefileText := string(makefile)
	for _, want := range []string{
		"go test ./... -short -count=1 -parallel 32",
	} {
		if !strings.Contains(makefileText, want) {
			t.Fatalf("Makefile test-fast missing all-package sharded sweep token %q", want)
		}
	}
	for _, banned := range []string{
		"FAST_CORE_PKGS",
		"GIT_FAST_RUN",
	} {
		if strings.Contains(makefileText, banned) {
			t.Errorf("Makefile still contains curated fast-suite token %q", banned)
		}
	}
}
