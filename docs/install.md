# Install Agentico

This guide is written for a coding agent that is installing Agentico for someone. People can follow it too.

## Ground rules

- Look first. Then tell the user what you will install, and wait for a yes before you change anything.
- Never ask for, read or type a password or token. When something needs a sign-in, give the user the command to run in their own terminal, then check again.
- Ask before using `sudo`.
- If a step fails, stop and show the error. Never skip a failed checksum.

## 1. See what is already there

```bash
uname -sm
ls -d /Applications/Agentico.app ~/Applications/Agentico.app ~/.local/bin/Agentico.AppImage 2>/dev/null
for tool in brew git gh claude codex opencode; do
  if command -v "$tool" >/dev/null; then echo "$tool: $("$tool" --version 2>/dev/null | head -1)"; else echo "$tool: missing"; fi
done
```

If Agentico is already installed, still check the sign-ins below, then go to step 4. The app finds its own updates in **Settings**.

Agentico needs `git`, the GitHub CLI, and **one** of the three agents. You are probably running inside one of them now.

| Tool        | Minimum version | Check the sign-in    | Sign in               | Install                                                  |
| ----------- | --------------- | -------------------- | --------------------- | -------------------------------------------------------- |
| `git`       | any             |                      |                       | [git-scm.com](https://git-scm.com/downloads)             |
| `gh`        | any             | `gh auth status`     | `gh auth login`       | [cli.github.com](https://cli.github.com)                 |
| Claude Code | 2.1.81          | `claude auth status` | `claude auth login`   | [Setup](https://code.claude.com/docs/en/getting-started) |
| Codex       | 0.153.2         | `codex login status` | `codex login`         | [Setup](https://developers.openai.com/codex/cli)         |
| OpenCode    | 1.17.9          | `opencode models`    | `opencode auth login` | [opencode.ai](https://opencode.ai)                       |

OpenCode is ready when `opencode models` lists at least one model.

## 2. Install what is missing

Tell the user which tools you will add and which sign-ins they need to do. Install only those. An agent that is missing or out of date is fine as long as another one is ready.

Use the package manager they already have, for example `brew install gh`. If there is none, or it has no such package, follow the install link in the table.

## 3. Install the app

### macOS with Homebrew

```bash
brew install --cask doordash-oss/agentic-orchestrator/agentico-desktop
```

### macOS without Homebrew

```bash
cd "$(mktemp -d)"
base=https://github.com/doordash-oss/agentic-orchestrator/releases/latest/download
curl -fsSL --remote-name-all "$base/Agentico-mac-universal.dmg" "$base/checksums.txt"
grep ' Agentico-mac-universal.dmg$' checksums.txt | shasum -a 256 -c - &&
  hdiutil attach -nobrowse -readonly -mountpoint "$PWD/mnt" Agentico-mac-universal.dmg &&
  { cp -R mnt/Agentico.app /Applications/; hdiutil detach "$PWD/mnt"; }
```

Nothing more is needed after either install. Only if the user downloaded the DMG in a browser will macOS block the app, because releases are not notarized by Apple yet. `xattr -dr com.apple.quarantine /Applications/Agentico.app` unblocks it. Explain that this skips Apple's check, and let them decide.

### Linux

```bash
cd "$(mktemp -d)"
arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
base=https://github.com/doordash-oss/agentic-orchestrator/releases/latest/download
curl -fsSL --remote-name-all "$base/Agentico-$arch.AppImage" "$base/checksums.txt"
grep " Agentico-$arch.AppImage\$" checksums.txt | sha256sum -c - &&
  install -D -m 755 "Agentico-$arch.AppImage" ~/.local/bin/Agentico.AppImage
```

If the AppImage does not start because FUSE is missing, offer the `.deb` from the [latest release](https://github.com/doordash-oss/agentic-orchestrator/releases/latest) instead. It needs `sudo`, and it updates through the package manager.

## 4. Open it

```bash
open /Applications/Agentico.app                          # macOS
nohup ~/.local/bin/Agentico.AppImage >/dev/null 2>&1 &   # Linux
```

If something is still missing, the app shows what it is and how to fix it.

Then tell the user, in a few lines:

- what you installed, and any sign-in still left for them to do;
- that they can start by telling the Supervisor what they want to build and where the repository is. If they have no idea ready, suggest: "Look at ~/code/my-app and propose three small features."

## A server without a screen

To run Agentico on a remote machine and control it from the desktop app, install only the `agentico` command there. It has the same requirements as the app.

On macOS:

```bash
brew install --cask doordash-oss/agentic-orchestrator/agentico
```

On Linux, or on macOS without Homebrew:

```bash
cd "$(mktemp -d)"
os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
repo=https://github.com/doordash-oss/agentic-orchestrator
version=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$repo/releases/latest" | sed 's@.*/v@@')
file="agentic-orchestrator_${version}_${os}_${arch}.tar.gz"
base="$repo/releases/download/v$version"
curl -fsSL --remote-name-all "$base/$file" "$base/checksums.txt"
grep " $file\$" checksums.txt | { sha256sum -c - 2>/dev/null || shasum -a 256 -c -; } &&
  mkdir -p ~/.local/bin && tar -xzf "$file" -C ~/.local/bin agentico
~/.local/bin/agentico --version
```

Then follow [Connecting the desktop app to a server on another machine](https://github.com/doordash-oss/agentic-orchestrator/blob/main/docs/desktop/remote-servers.md).
