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
	"os"
	"path/filepath"
	"strings"

	"github.com/doordash-oss/agentic-orchestrator/internal/ports"
)

const (
	qaAnswersFile = "qa-answers.md"
	qaFileHeader  = "# User Q&A — Phase Clarifications\n\n"
)

func qaBlock(pair ports.QAPair) string {
	block := fmt.Sprintf("## Q: %s\n\n**A:** %s\n\n", pair.Question, pair.Answer)
	if pair.AutoPicked {
		block += fmt.Sprintf("_(auto-picked, confidence: %.2f)_\n\n", pair.Confidence)
	}
	return block
}

// WriteQAFile writes accumulated Q&A pairs to a markdown file in dir.
// Returns the file path, or "" if there are no Q&A pairs.
func WriteQAFile(qaLog []ports.QAPair, dir string) (string, error) {
	if len(qaLog) == 0 {
		return "", nil
	}

	var b strings.Builder
	b.WriteString(qaFileHeader)

	for _, pair := range qaLog {
		b.WriteString(qaBlock(pair))
	}

	path := filepath.Join(dir, qaAnswersFile)
	if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
		return "", fmt.Errorf("writing qa-answers.md: %w", err)
	}
	return path, nil
}

// appendQAFile adds the pairs that dir's answers file does not hold yet, so a
// rerun or resumed session keeps what an earlier one recorded.
func appendQAFile(qaLog []ports.QAPair, dir string) error {
	path := filepath.Join(dir, qaAnswersFile)
	data, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("reading qa-answers.md: %w", err)
	}
	body := string(data)
	if body == "" {
		body = qaFileHeader
	}
	added := false
	for _, pair := range qaLog {
		if block := qaBlock(pair); !strings.Contains(body, block) {
			body += block
			added = true
		}
	}
	if !added {
		return nil
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		return fmt.Errorf("writing qa-answers.md: %w", err)
	}
	return nil
}
