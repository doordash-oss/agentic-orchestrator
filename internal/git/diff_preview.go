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

package git

import (
	"crypto/sha1"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// diffPreview is a compact, file-scoped preview of a working tree change.
type diffPreview struct {
	Path         string
	OldPath      string
	Operation    string // add, update, delete, rename
	AddedLines   int
	RemovedLines int
	Patch        string
	Fingerprint  string
}

type statusEntry struct {
	path      string
	oldPath   string
	operation string
}

// BranchDiffPreviews returns compact per-file previews for the worktree's
// branch against the base branch. The diff captures both committed
// feature-branch changes and uncommitted working-tree changes — everything
// that would be published or merged if the branch were pushed and opened as
// a PR against the base. Untracked files appear as additions. The base
// branch is resolved via resolveBase when empty.
func BranchDiffPreviews(worktreePath, baseBranch string) ([]diffPreview, error) {
	base := resolveBase(worktreePath, baseBranch)
	entries, err := branchDiffEntries(worktreePath, base)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return nil, nil
	}

	previews := make([]diffPreview, 0, len(entries))
	for _, entry := range entries {
		patch, err := branchEntryPatch(worktreePath, base, entry)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(patch) == "" {
			continue
		}
		added, removed := countPatchLineChanges(patch)
		preview := diffPreview{
			Path:         entry.path,
			OldPath:      entry.oldPath,
			Operation:    entry.operation,
			AddedLines:   added,
			RemovedLines: removed,
			Patch:        compactPatch(patch),
		}
		preview.Fingerprint = previewFingerprint(preview.Operation, preview.Path, preview.OldPath, preview.Patch)
		previews = append(previews, preview)
	}

	sort.Slice(previews, func(i, j int) bool {
		if previews[i].Path == previews[j].Path {
			return previews[i].Operation < previews[j].Operation
		}
		return previews[i].Path < previews[j].Path
	})
	return previews, nil
}

// branchDiffEntries lists files that differ between the working tree and the
// base branch (committed + uncommitted tracked changes), plus untracked
// files which git diff does not see.
func branchDiffEntries(worktreePath, base string) ([]statusEntry, error) {
	entries, err := trackedEntries(worktreePath, base)
	if err != nil {
		return nil, err
	}
	untracked, err := untrackedEntries(worktreePath)
	if err != nil {
		return nil, err
	}
	return append(entries, untracked...), nil
}

// Preview paths are filenames, never Git patterns. Keep diagnostics out of
// the machine-readable listings and the patch text.
func previewGitOutput(worktreePath string, args ...string) ([]byte, error) {
	cmd := readGitCmd(worktreePath, append([]string{"--literal-pathspecs"}, args...)...)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("git %s: %s: %w", strings.Join(args, " "), strings.TrimSpace(stderr.String()), err)
	}
	return out, nil
}

// Use NUL-delimited paths in both listings. Git otherwise quotes some names
// for display, and a quoted name cannot be passed back to Git or os.ReadFile.
func trackedEntries(worktreePath, base string, paths ...string) ([]statusEntry, error) {
	args := []string{"diff", "--find-renames", "--no-ext-diff", "--name-status", "-z", base, "--"}
	out, err := previewGitOutput(worktreePath, append(args, paths...)...)
	if err != nil {
		return nil, err
	}
	var entries []statusEntry
	fields := strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
	for len(fields) >= 2 {
		status, path := fields[0], fields[1]
		fields = fields[2:]
		entry := statusEntry{path: path, operation: "update"}
		switch {
		case strings.HasPrefix(status, "R"), strings.HasPrefix(status, "C"):
			if len(fields) == 0 {
				return nil, fmt.Errorf("missing destination for %s %q", status, path)
			}
			entry.oldPath, entry.path = path, fields[0]
			fields = fields[1:]
			entry.operation = "rename"
		case status == "D":
			entry.operation = "delete"
		case status == "A":
			entry.operation = "add"
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

func untrackedEntries(worktreePath string, paths ...string) ([]statusEntry, error) {
	// Unlike status, ls-files lists files inside new directories individually.
	args := []string{"ls-files", "--others", "--exclude-standard", "-z", "--"}
	out, err := previewGitOutput(worktreePath, append(args, paths...)...)
	if err != nil {
		return nil, err
	}
	var entries []statusEntry
	for path := range strings.SplitSeq(string(out), "\x00") {
		if path != "" {
			entries = append(entries, statusEntry{path: path, operation: "add"})
		}
	}
	return entries, nil
}

func branchEntryPatch(worktreePath, base string, entry statusEntry) (string, error) {
	if entry.operation == "add" && entry.oldPath == "" {
		if untracked, err := untrackedFilePatch(worktreePath, entry.path); err == nil && untracked != "" {
			return untracked, nil
		}
	}
	args := []string{"diff", "--find-renames", "--no-ext-diff", "--unified=3", base, "--"}
	if entry.oldPath != "" {
		args = append(args, entry.oldPath)
	}
	args = append(args, entry.path)
	out, err := previewGitOutput(worktreePath, args...)
	return string(out), err
}

func untrackedFilePatch(worktreePath, relPath string) (string, error) {
	path := filepath.Join(worktreePath, relPath)
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	var content []byte
	mode := "100644"
	switch {
	case info.Mode().IsRegular():
		content, err = os.ReadFile(path)
	case info.Mode()&os.ModeSymlink != 0:
		// Newly discovered links should show their target name, not its contents.
		mode = "120000"
		var target string
		target, err = os.Readlink(path)
		content = []byte(target)
	default:
		return "", nil
	}
	if err != nil {
		return "", err
	}
	lines := strings.Split(string(content), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	var diff strings.Builder
	fmt.Fprintf(&diff, "diff --git a/%s b/%s\n", relPath, relPath)
	fmt.Fprintf(&diff, "new file mode %s\n", mode)
	diff.WriteString("--- /dev/null\n")
	fmt.Fprintf(&diff, "+++ b/%s\n", relPath)
	fmt.Fprintf(&diff, "@@ -0,0 +1,%d @@\n", len(lines))
	for _, line := range lines {
		diff.WriteString("+" + line + "\n")
	}
	return diff.String(), nil
}

func countPatchLineChanges(patch string) (added, removed int) {
	for _, line := range strings.Split(patch, "\n") {
		switch {
		case strings.HasPrefix(line, "+++"), strings.HasPrefix(line, "---"):
			continue
		case strings.HasPrefix(line, "+"):
			added++
		case strings.HasPrefix(line, "-"):
			removed++
		}
	}
	return added, removed
}

// SingleFileDiffPreview returns a compact diff preview for a single file
// compared to the base branch. The relPath must be relative to the worktree
// root. Returns (nil, nil) if the file has no changes vs base.
func SingleFileDiffPreview(worktreePath, baseBranch, relPath string) (*diffPreview, error) {
	base := resolveBase(worktreePath, baseBranch)
	entry, err := singleFileBranchStatus(worktreePath, base, relPath)
	if err != nil {
		return nil, err
	}
	if entry == nil {
		return nil, nil
	}
	patch, err := branchEntryPatch(worktreePath, base, *entry)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(patch) == "" {
		return nil, nil
	}
	added, removed := countPatchLineChanges(patch)
	compact := compactPatch(patch)
	if compact == "" {
		return nil, nil
	}
	return &diffPreview{
		Path:         entry.path,
		OldPath:      entry.oldPath,
		Operation:    entry.operation,
		AddedLines:   added,
		RemovedLines: removed,
		Patch:        compact,
		Fingerprint:  previewFingerprint(entry.operation, entry.path, entry.oldPath, compact),
	}, nil
}

// singleFileBranchStatus checks whether a specific file differs from the base
// branch (tracked) or is untracked. Returns nil if the file has no changes.
func singleFileBranchStatus(worktreePath, base, relPath string) (*statusEntry, error) {
	entries, err := trackedEntries(worktreePath, base, relPath)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		entries, err = untrackedEntries(worktreePath, relPath)
		if err != nil {
			return nil, err
		}
	}
	for _, entry := range entries {
		if entry.path == relPath {
			return &entry, nil
		}
	}
	return nil, nil
}

func previewFingerprint(operation, path, oldPath, patch string) string {
	sum := sha1.Sum([]byte(operation + "\x00" + path + "\x00" + oldPath + "\x00" + patch))
	return fmt.Sprintf("%x", sum[:])
}

func compactPatch(patch string) string {
	if strings.TrimSpace(patch) == "" {
		return ""
	}
	lines := strings.Split(patch, "\n")
	kept := make([]string, 0, len(lines))
	hunksSeen := 0
	for _, line := range lines {
		switch {
		case strings.HasPrefix(line, "diff --git"),
			strings.HasPrefix(line, "index "),
			strings.HasPrefix(line, "new file mode "),
			strings.HasPrefix(line, "deleted file mode "),
			strings.HasPrefix(line, "similarity index "),
			strings.HasPrefix(line, "rename from "),
			strings.HasPrefix(line, "rename to "):
			continue
		case strings.HasPrefix(line, "@@"):
			hunksSeen++
			if hunksSeen > 4 {
				kept = append(kept, "...")
				return strings.TrimSpace(strings.Join(kept, "\n"))
			}
		}
		kept = append(kept, line)
		if len(kept) >= 30 {
			kept = append(kept, "...")
			break
		}
	}
	return strings.TrimSpace(strings.Join(kept, "\n"))
}
