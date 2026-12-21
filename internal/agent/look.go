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
	"encoding/json"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/doordash-oss/agentic-orchestrator/internal/feature"
)

const (
	lookBriefFile    = "brief.md"
	lookOptionsFile  = "options.json"
	approvedLookFile = "look.md"

	maxLookScreens      = 4
	maxLookNameLen      = 60
	maxLookSummaryLen   = 200
	minLookPictureSide  = 300
	maxLookPictureBytes = 10 << 20
)

var (
	lookOptionIDs  = []string{"A", "B", "C"}
	lookScreenIDRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
)

// LookScreen is one main screen shown in every option of a round.
type LookScreen struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// LookOption is one of a round's three alternatives.
type LookOption struct {
	ID      string `json:"id"`
	Summary string `json:"summary"`
}

// LookOptions is the content of a round's options.json.
type LookOptions struct {
	Screens []LookScreen `json:"screens"`
	Options []LookOption `json:"options"`
}

// LookRoundDir returns the directory of one round of mockups. An empty runDir
// gives the path relative to the run directory.
func LookRoundDir(runDir string, round int) string {
	return filepath.Join(runDir, feature.PhaseLook.DirName(), fmt.Sprintf("round-%02d", round))
}

// LoadLookOptions reads the screens and options of a finished round. Every id
// it returns is safe to use in a file name.
func LoadLookOptions(roundDir string) (LookOptions, error) {
	options, reasons, err := readLookOptions(filepath.Join(roundDir, lookOptionsFile))
	if err != nil {
		return LookOptions{}, fmt.Errorf("reading look options: %w", err)
	}
	if len(reasons) > 0 {
		return LookOptions{}, fmt.Errorf("invalid look options: %s", strings.Join(reasons, "; "))
	}
	return options, nil
}

// PicturePath returns the picture of one screen of one option. ok is false
// when the round has no such option, screen, or usable picture. The path is
// built only from ids found in the round's own options.
func (o LookOptions) PicturePath(roundDir, optionID, screenID string) (path string, ok bool) {
	i := slices.IndexFunc(o.Options, func(opt LookOption) bool { return opt.ID == optionID })
	j := slices.IndexFunc(o.Screens, func(s LookScreen) bool { return s.ID == screenID })
	if i < 0 || j < 0 {
		return "", false
	}
	path = lookFilePath(roundDir, o.Options[i].ID, o.Screens[j].ID, ".png")
	return path, lookPictureProblem(path) == ""
}

// WriteApprovedLook replaces the run's approved look with one option of a
// finished round and returns the path of its look.md.
func WriteApprovedLook(runDir string, round int, optionID, notes string) (string, error) {
	roundDir := LookRoundDir(runDir, round)
	options, err := LoadLookOptions(roundDir)
	if err != nil {
		return "", err
	}
	if !slices.ContainsFunc(options.Options, func(opt LookOption) bool { return opt.ID == optionID }) {
		return "", fmt.Errorf("round %d has no option %q", round, optionID)
	}
	if reasons := lookFileViolations(roundDir, options); len(reasons) > 0 {
		return "", fmt.Errorf("round %d is no longer complete: %s", round, strings.Join(reasons, "; "))
	}

	lookDir := filepath.Dir(roundDir)
	tmpDir, err := os.MkdirTemp(lookDir, ".approved-*")
	if err != nil {
		return "", fmt.Errorf("creating approved look directory: %w", err)
	}
	defer os.RemoveAll(tmpDir)
	if err := os.Chmod(tmpDir, 0o755); err != nil {
		return "", fmt.Errorf("setting approved look directory mode: %w", err)
	}
	for _, screen := range options.Screens {
		for _, ext := range []string{".html", ".png"} {
			data, err := os.ReadFile(lookFilePath(roundDir, optionID, screen.ID, ext))
			if err != nil {
				return "", fmt.Errorf("reading picked mockup: %w", err)
			}
			if err := os.WriteFile(filepath.Join(tmpDir, screen.ID+ext), data, 0o644); err != nil {
				return "", fmt.Errorf("copying picked mockup: %w", err)
			}
		}
	}
	doc := approvedLookDocument(options.Screens, round, optionID, notes)
	if err := os.WriteFile(filepath.Join(tmpDir, approvedLookFile), []byte(doc), 0o644); err != nil {
		return "", fmt.Errorf("writing approved look: %w", err)
	}

	approvedDir := filepath.Join(lookDir, "approved")
	if err := os.RemoveAll(approvedDir); err != nil {
		return "", fmt.Errorf("replacing approved look: %w", err)
	}
	if err := os.Rename(tmpDir, approvedDir); err != nil {
		return "", fmt.Errorf("publishing approved look: %w", err)
	}
	return filepath.Join(approvedDir, approvedLookFile), nil
}

func approvedLookDocument(screens []LookScreen, round int, optionID, notes string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Approved look\n\nThe user picked option %s of round %d.\n\n", optionID, round)
	b.WriteString("| Screen | Picture | Source |\n| --- | --- | --- |\n")
	for _, screen := range screens {
		name := strings.ReplaceAll(strings.Join(strings.Fields(screen.Name), " "), "|", `\|`)
		fmt.Fprintf(&b, "| %s | %s.png | %s.html |\n", name, screen.ID, screen.ID)
	}
	if notes = strings.TrimSpace(notes); notes != "" {
		b.WriteString("\n## User's notes\n\n")
		for line := range strings.Lines(notes) {
			b.WriteString(strings.TrimRight("> "+strings.TrimRight(line, "\r\n"), " ") + "\n")
		}
	}
	return b.String()
}

func readLookOptions(path string) (LookOptions, []string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return LookOptions{}, nil, err
	}
	var options LookOptions
	if err := json.Unmarshal(data, &options); err != nil {
		return LookOptions{}, []string{fmt.Sprintf("is not valid JSON: %v", err)}, nil
	}
	return options, options.violations(), nil
}

func (o LookOptions) violations() []string {
	var reasons []string
	if len(o.Screens) < 1 || len(o.Screens) > maxLookScreens {
		reasons = append(reasons, fmt.Sprintf("must list 1 to %d screens, found %d", maxLookScreens, len(o.Screens)))
	}
	seen := make(map[string]bool, len(o.Screens))
	for _, screen := range o.Screens {
		if !lookScreenIDRE.MatchString(screen.ID) {
			reasons = append(reasons, fmt.Sprintf("screen id %q must be 1 to 32 lowercase letters, digits or dashes, starting with a letter or digit", screen.ID))
		}
		if seen[screen.ID] {
			reasons = append(reasons, fmt.Sprintf("screen id %q is used more than once", screen.ID))
		}
		seen[screen.ID] = true
		if !lookTextFits(screen.Name, maxLookNameLen) {
			reasons = append(reasons, fmt.Sprintf("the name of screen %q must be 1 to %d characters", screen.ID, maxLookNameLen))
		}
	}
	ids := make([]string, 0, len(o.Options))
	for _, option := range o.Options {
		ids = append(ids, option.ID)
		if !lookTextFits(option.Summary, maxLookSummaryLen) {
			reasons = append(reasons, fmt.Sprintf("the summary of option %q must be 1 to %d characters", option.ID, maxLookSummaryLen))
		}
	}
	if !slices.Equal(ids, lookOptionIDs) {
		reasons = append(reasons, fmt.Sprintf("options must be exactly A, B and C in that order, found %q", ids))
	}
	return reasons
}

func lookTextFits(text string, limit int) bool {
	return strings.TrimSpace(text) != "" && utf8.RuneCountInString(text) <= limit
}

func lookFilePath(roundDir, optionID, screenID, ext string) string {
	return filepath.Join(roundDir, optionID, screenID+ext)
}

func lookFileViolations(roundDir string, options LookOptions) []string {
	var reasons []string
	for _, option := range options.Options {
		for _, screen := range options.Screens {
			for _, check := range []struct {
				ext     string
				problem func(string) string
			}{{".html", lookSourceProblem}, {".png", lookPictureProblem}} {
				path := lookFilePath(roundDir, option.ID, screen.ID, check.ext)
				if problem := check.problem(path); problem != "" {
					reasons = append(reasons, fmt.Sprintf("%s/%s%s %s", option.ID, screen.ID, check.ext, problem))
				}
			}
		}
	}
	return reasons
}

// lookFileProblem requires a regular file in a real directory, so a mockup
// can never point outside its round.
func lookFileProblem(path string) (os.FileInfo, string) {
	if dir, err := os.Lstat(filepath.Dir(path)); err != nil || !dir.IsDir() {
		return nil, "is missing"
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, "is missing"
	}
	if !info.Mode().IsRegular() {
		return nil, "must be a regular file"
	}
	return info, ""
}

func lookSourceProblem(path string) string {
	info, problem := lookFileProblem(path)
	if problem == "" && info.Size() == 0 {
		return "is empty"
	}
	return problem
}

func lookPictureProblem(path string) string {
	info, problem := lookFileProblem(path)
	if problem != "" {
		return problem
	}
	if info.Size() > maxLookPictureBytes {
		return "must be at most 10 MiB"
	}
	file, err := os.Open(path)
	if err != nil {
		return "cannot be read"
	}
	defer file.Close()
	cfg, err := png.DecodeConfig(file)
	if err != nil {
		return "is not a PNG picture"
	}
	if cfg.Width < minLookPictureSide || cfg.Height < minLookPictureSide {
		return fmt.Sprintf("is %dx%d pixels; each side must be at least %d", cfg.Width, cfg.Height, minLookPictureSide)
	}
	return ""
}
