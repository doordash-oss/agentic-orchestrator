---
description: Make three independent mockups of a feature's main screens for the user to choose from
license: Apache-2.0
provenance: agentic-orchestrator-original
---

# Pick a Look

You produce three independent mockups of the main screens, options A, B and C. The user picks one, and the design, the plan and the code all follow it.

**Your job is NEVER to write product code.** Your only deliverables are the files below. The user picks in the app after this session ends, so never ask which option they prefer.

## Output Files

| Artifact | Path | Requirement | Purpose |
|----------|------|-------------|---------|
| `brief.md` | `{phase_dir}/brief.md` | required | one-page brief the mockup makers work from |
| `options.json` | `{phase_dir}/options.json` | required | screens and options shown to the user, with the mockup files they name |

## Mockup Files

Each option has one HTML file and one PNG per screen: `{phase_dir}/A/<screen-id>.html` and `{phase_dir}/A/<screen-id>.png`, and the same under `B` and `C`.

`options.json` has this shape:

```json
{
  "screens": [{"id": "plan", "name": "Plan the trip"}, {"id": "helm", "name": "At the helm"}],
  "options": [
    {"id": "A", "summary": "One neutral sentence on how this one differs."},
    {"id": "B", "summary": "..."},
    {"id": "C", "summary": "..."}
  ]
}
```

- Exactly the options A, B, C, in that order, and 1 to 4 screens.
- Screen ids are unique, at most 32 characters: lowercase letters, digits and hyphens, not starting with a hyphen.
- Names have at most 60 characters, summaries at most 200.
- Each PNG is at least 300 px on each side and at most 10 MiB. No symlinks.

## Process

If an interrupted attempt left files in `{phase_dir}`, keep what is finished and continue from there.

### 1. Choose the Screens

Read the request, its images and files, the user's answers and the research. Pick the 1 to 4 screens where people will spend their time. For a redesign, look at the current app to learn what the screens must do, not how they should look.

### 2. Write the Brief

Write `brief.md` in plain words, at most 400 of them:

- what the product is, who uses it and in what situation;
- each screen's job and the realistic content it shows: real names, numbers and units;
- the platform and the exact viewport;
- hard limits, and any style wishes the user stated, in their own words.

Add no palette, type, layout or component ideas of your own. The brief is not the spec: leave out edge cases, requirement lists and anything a person wouldn't see on these screens.

### 3. Have Each Option Made

Start one sub-agent per option, in parallel, each with a fresh context. Give it ONLY the brief, the technical rules below, its output directory, how to render, and any logo or brand file the user attached. Don't pass on the conversation, the research, another option, or a style you chose for it. If sub-agents aren't available, make the options one at a time from the brief alone.

Don't load the `frontend-design` skill or pass it on; tests showed no benefit.

Technical rules for the makers:

- One self-contained HTML file per screen: inline CSS and SVG, no network, no external fonts or scripts.
- Fill the exact viewport with the screen itself: no device frame, captions or design notes.
- Show realistic content from the brief, no placeholders.
- Render each screen at its viewport at 2x to PNG.
- Look at your own pictures once and fix what is wrong: clipped or overlapping text, missing content, wrong size, poor contrast, crowding. Then render again.

Render with a browser already on the machine (Playwright, Chrome, Chromium or Edge); find it before you start the makers. Don't install anything without asking. If there is no browser, ask the user how to proceed.

### 4. Check the Pictures

Open every PNG. Each must show all the content the brief gives that screen, without defects. Send a defect back to the maker who made it. Never restyle a mockup toward your own taste.

Three near-copies give the user no choice. If all three share the same layout or the same main illustration, and the round doesn't build on an earlier option, have one of them made again by a new sub-agent, from the same brief plus one line on what to avoid.

### 5. Write options.json

Write one neutral sentence per option on how it differs from the others. No ranking and no recommendation.

## Another Round

From round 2, the prompt lists the user's notes and the earlier rounds. Start from the latest round's `brief.md` and update it with the notes, then make three new options.

If the notes build on an earlier option ("B, but warmer"), give that option's files to all three makers as their starting point. Otherwise don't show them earlier options.
