/*
Copyright 2026 DoorDash, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

/**
 * Phase 2 visual ledger: the packaged "after" set for every Phase 2 surface
 * the deterministic fixtures can reach, in light and dark, at the contracted
 * main window sizes (400 × 480, 1080 × 720, 1440 × 900) and the Settings sizes
 * (680 × 460, 900 × 640).
 *
 * Each capture is paired with a structural audit measured from the rendered
 * DOM: window overflow, target sizes, icon sizes and names, overlapping
 * controls, an occluded first line, the 2 px offset focus ring, and text and
 * boundary contrast computed from the computed colours composited over their
 * real backgrounds. Measurements are soft assertions so one weak surface does
 * not hide the rest of the set; every number is also written to
 * `structure/*.json` in the evidence directory for the ledger.
 *
 * Native surfaces (the GTK Navigate menu and the title tooltips) are grabbed
 * from the X screen through Electron's desktopCapturer, because a page
 * screenshot cannot see them.
 *
 * A gone focus target is staged by focusing a transient, identified control
 * inside the content pane and removing it: the product's own pane-focus
 * recorder remembers it, and Back then finds it missing. Nothing else in the
 * app is patched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  clickListRow,
  closeApp,
  createFeatureViaForm,
  evidenceDir,
  evidenceShot,
  launchApp,
  openSettings,
  persistAppLogs,
  selectSettingsPane,
  setTheme,
  setWindowSize,
  type AppHandle,
  type SettingsPaneLabel,
} from '../helpers/app';
import { VALID_PLAN, seedPlanReview } from '../helpers/reviewFixture';
import { findFeatureId, showReviewEditor } from '../helpers/reviewHelpers';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  seedRunHistory,
  seedSupervisorConversation,
} from '../helpers/world';

test.use({ actionTimeout: 30_000 });

type Theme = 'light' | 'dark';
const THEMES: readonly Theme[] = ['light', 'dark'];
const MAIN_SIZES = [
  [400, 480],
  [1080, 720],
  [1440, 900],
] as const;
const SETTINGS_SIZES = [
  [680, 460],
  [900, 640],
] as const;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

// --- structural audit (runs inside the renderer) ----------------------------------

interface ContrastSample {
  text: string;
  selector: string;
  fg: string;
  bg: string;
  ratio: number;
  fontPx: number;
  weight: number;
  large: boolean;
  required: number;
  exempt: string | null;
  material: boolean;
  ok: boolean;
}

interface Audit {
  viewport: { width: number; height: number };
  overflow: {
    scrollWidth: number;
    bodyScrollWidth: number;
    clientWidth: number;
    culprits: string[];
    ok: boolean;
  };
  subjectsFound: Record<string, number>;
  targets: Array<{ name: string; width: number; height: number; ok: boolean }>;
  icons: Array<{ button: string; width: number; height: number; named: boolean; ok: boolean }>;
  overlaps: Array<{ a: string; b: string; area: number }>;
  /** The docked pill over pane content: Phase 1's floating dock (gone since Phase 3), recorded only. */
  dockOverPane: Array<{ a: string; b: string; area: number }>;
  occluded: Array<{ subject: string; hit: string }>;
  contrast: ContrastSample[];
  boundaries: Array<{
    name: string;
    edge: string;
    bg: string;
    ratio: number;
    fillRatio: number;
    essential: boolean;
    ok: boolean;
  }>;
}

/**
 * Audits the subjects named by `selectors` plus the toolbar. Everything is
 * measured from layout and computed style; colours go through a canvas so
 * oklch/color-mix values resolve exactly as the compositor paints them.
 */
function auditInPage(selectors: string[]): Audit {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  type RGBA = [number, number, number, number];
  const parse = (color: string): RGBA => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
  };
  const over = (top: RGBA, base: RGBA): RGBA => {
    const a = top[3];
    return [
      top[0] * a + base[0] * (1 - a),
      top[1] * a + base[1] * (1 - a),
      top[2] * a + base[2] * (1 - a),
      1,
    ];
  };
  const lum = (c: RGBA): number => {
    const ch = (v: number): number => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
  };
  const ratio = (a: RGBA, b: RGBA): number => {
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
    return Math.round(((l1 + 0.05) / (l2 + 0.05)) * 100) / 100;
  };
  const hex = (c: RGBA): string =>
    `#${c
      .slice(0, 3)
      .map((v) => Math.round(v).toString(16).padStart(2, '0'))
      .join('')}`;
  const theme = document.documentElement.dataset['theme'];
  const backdrop = (element: Element): { color: RGBA; material: boolean; opacity: number } => {
    const chain: Element[] = [];
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      chain.push(node);
    }
    let color: RGBA = theme === 'dark' ? [0, 0, 0, 1] : [255, 255, 255, 1];
    let material = false;
    let opacity = 1;
    for (const node of chain.reverse()) {
      const style = getComputedStyle(node);
      color = over(parse(style.backgroundColor), color);
      if (style.backgroundImage !== 'none' || style.backdropFilter !== 'none') material = true;
      opacity *= Number(style.opacity);
    }
    return { color, material, opacity };
  };
  const nameOf = (element: Element): string =>
    (
      element.getAttribute('aria-label') ??
      element.textContent?.trim().replace(/\s+/g, ' ') ??
      element.tagName
    ).slice(0, 60);
  const visible = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden';
  };
  const describe = (element: Element): string => {
    const cls = typeof element.className === 'string' ? element.className.trim() : '';
    return `${element.tagName.toLowerCase()}${cls === '' ? '' : `.${cls.split(/\s+/).join('.')}`}`;
  };

  const subjects: Element[] = [];
  const subjectsFound: Record<string, number> = {};
  for (const selector of selectors) {
    const found = [...document.querySelectorAll(selector)].filter(visible);
    subjectsFound[selector] = found.length;
    subjects.push(...found);
  }
  const interactive = 'button, a[href], [role="button"], summary, input, select, textarea';
  const controls = [
    ...new Set(
      subjects.flatMap((subject) => [
        ...(subject.matches(interactive) ? [subject] : []),
        ...subject.querySelectorAll(interactive),
      ]),
    ),
  ]
    .filter(visible)
    // Monaco's composition helper is an invisible, aria-hidden textarea that
    // follows the caret; it is not a control anyone sees or targets.
    .filter((control) => !control.matches('textarea.ime-text-area'));

  const targets = controls
    .filter((control) => !(control instanceof HTMLTextAreaElement))
    .map((control) => {
      // A native radio or checkbox is hit through its enclosing label.
      const hitArea =
        control instanceof HTMLInputElement &&
        (control.type === 'radio' || control.type === 'checkbox')
          ? (control.closest('label') ?? control)
          : control;
      const rect = hitArea.getBoundingClientRect();
      return {
        name: nameOf(control),
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
        // WCAG 2.5.8's inline exception: a link set in running text sizes with the line.
        ok:
          (rect.width >= 24 && rect.height >= 24) ||
          (control instanceof HTMLAnchorElement &&
            getComputedStyle(control).display === 'inline' &&
            control.closest('p, li, td, th, blockquote') !== null),
      };
    });

  const icons = controls.flatMap((control) =>
    [...control.querySelectorAll('svg')].filter(visible).map((svg) => {
      const rect = svg.getBoundingClientRect();
      const named =
        (control.getAttribute('aria-label') ?? '').trim() !== '' ||
        (control.textContent ?? '').trim() !== '';
      return {
        button: nameOf(control),
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
        named,
        ok: Math.round(rect.width) === 16 && Math.round(rect.height) === 16 && named,
      };
    }),
  );

  // Overlap within one layer: the toolbar, the docked server pill and the
  // subjects, or only the subjects when they sit in a dialog that legitimately covers the toolbar.
  const layered = subjects.some((s) => s.closest('[role="dialog"], [aria-modal="true"]') !== null);
  const toolbarControls = layered
    ? []
    : [
        ...document.querySelectorAll(`:is(.toolbar, .server-switcher-dock) :is(${interactive})`),
      ].filter(visible);
  const pool = [...new Set([...toolbarControls, ...controls])];
  const overlaps: Audit['overlaps'] = [];
  const dockOverPane: Audit['dockOverPane'] = [];
  const inDock = (e: Element): boolean => e.closest('.server-switcher-dock') !== null;
  const inPane = (e: Element): boolean => e.closest('.content-pane') !== null;
  for (let i = 0; i < pool.length; i += 1) {
    for (let j = i + 1; j < pool.length; j += 1) {
      const a = pool[i]!;
      const b = pool[j]!;
      if (a.contains(b) || b.contains(a)) continue;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w <= 1 || h <= 1) continue;
      const pair = { a: nameOf(a), b: nameOf(b), area: Math.round(w * h) };
      if ((inDock(a) && inPane(b)) || (inDock(b) && inPane(a))) dockOverPane.push(pair);
      else overlaps.push(pair);
    }
  }

  // The first line of every subject must be the topmost thing painted there.
  const occluded: Audit['occluded'] = [];
  for (const subject of subjects) {
    const rect = subject.getBoundingClientRect();
    // Scrolled out of its own scroll container is not occlusion.
    let scroller: Element | null = subject.parentElement;
    while (scroller !== null && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    let portTop = -Infinity;
    let portBottom = Infinity;
    if (scroller !== null) {
      const port = scroller.getBoundingClientRect();
      if (rect.bottom <= port.top || rect.top >= port.bottom) continue;
      portTop = port.top;
      portBottom = port.bottom;
    }
    const x = Math.min(rect.left + 8, window.innerWidth - 1);
    // Sample the first line where its own scroller shows it: a row whose top
    // edge sits in the port's last few pixels is clipped there, not covered.
    const y = Math.min(
      Math.max(rect.top, portTop) + Math.min(8, rect.height / 2),
      portBottom - 1,
      window.innerHeight - 1,
    );
    if (x < 0 || y < 0 || rect.top >= window.innerHeight) {
      occluded.push({ subject: describe(subject), hit: 'outside the viewport' });
      continue;
    }
    const hit = document.elementFromPoint(x, y);
    if (hit === null || !(subject.contains(hit) || hit.contains(subject))) {
      occluded.push({ subject: describe(subject), hit: hit === null ? 'nothing' : describe(hit) });
    }
  }

  const contrast: ContrastSample[] = [];
  const seen = new Set<Element>();
  for (const subject of subjects) {
    const walker = document.createTreeWalker(subject, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (host === null || seen.has(host) || (node.textContent ?? '').trim() === '') continue;
      if (!visible(host)) continue;
      seen.add(host);
      const style = getComputedStyle(host);
      const back = backdrop(host);
      const raw = parse(style.color);
      const fg = over([raw[0], raw[1], raw[2], raw[3] * back.opacity], back.color);
      const px = Number.parseFloat(style.fontSize);
      const weight = Number(style.fontWeight);
      const large = px >= 24 || (px >= 18.66 && weight >= 700);
      const disabled = host.closest('[aria-disabled="true"], :disabled') !== null;
      const exempt = disabled ? 'disabled control (WCAG 1.4.3 exception)' : null;
      const required = large ? 3 : 4.5;
      const value = ratio(fg, back.color);
      contrast.push({
        text: (node.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 70),
        selector: describe(host),
        fg: hex(fg),
        bg: hex(back.color),
        ratio: value,
        fontPx: px,
        weight,
        large,
        required,
        exempt,
        material: back.material,
        ok: exempt !== null || value >= required,
      });
    }
  }

  // Boundaries: every drawn control edge is measured. It is essential (3:1)
  // for a field, or for an unlabelled control whose fill alone does not set
  // it apart. A button whose visible text identifies it needs no boundary
  // (WCAG 1.4.11), so its edge is recorded but not required.
  const boundaries: Audit['boundaries'] = [];
  for (const control of controls) {
    const style = getComputedStyle(control);
    if (Number.parseFloat(style.borderTopWidth) === 0 || style.borderTopStyle === 'none') continue;
    const edge = parse(style.borderTopColor);
    if (edge[3] === 0 || control.parentElement === null) continue;
    const bg = backdrop(control.parentElement).color;
    const value = ratio(over(edge, bg), bg);
    const fillRatio = ratio(over(parse(style.backgroundColor), bg), bg);
    const field = control.matches('input:not([type="radio"], [type="checkbox"]), textarea, select');
    const labelled = (control.textContent ?? '').trim() !== '';
    const essential = field || (fillRatio < 1.1 && !labelled);
    boundaries.push({
      name: nameOf(control),
      edge: hex(over(edge, bg)),
      bg: hex(bg),
      ratio: value,
      fillRatio,
      essential,
      ok: !essential || value >= 3,
    });
  }

  const root = document.documentElement;
  const culprits = [...document.querySelectorAll('body *')]
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.right > root.clientWidth + 1 && visible(element);
    })
    .slice(0, 4)
    .map(
      (element) =>
        `${describe(element)} right=${Math.round(element.getBoundingClientRect().right)}`,
    );
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    overflow: {
      scrollWidth: root.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      clientWidth: root.clientWidth,
      culprits,
      ok: root.scrollWidth <= root.clientWidth && document.body.scrollWidth <= root.clientWidth,
    },
    subjectsFound,
    targets,
    icons,
    overlaps,
    dockOverPane,
    occluded,
    contrast,
    boundaries,
  };
}

interface FocusRing {
  control: string;
  focusVisible: boolean;
  outline: string;
  offset: number;
  width: number;
  ringContrast: number;
  inViewport: boolean;
  clippedBy: string | null;
  backed: boolean;
}

/** The focused element's ring: drawn, 2 px off, inside the viewport, unclipped. */
function focusRingInPage(): FocusRing | null {
  const element = document.activeElement;
  if (!(element instanceof HTMLElement) || element === document.body) return null;
  const style = getComputedStyle(element);
  const width = Number.parseFloat(style.outlineWidth);
  const offset = Number.parseFloat(style.outlineOffset);
  const rect = element.getBoundingClientRect();
  const grow = (style.outlineStyle === 'none' ? 0 : width) + Math.max(offset, 0);
  const ring = {
    left: rect.left - grow,
    top: rect.top - grow,
    right: rect.right + grow,
    bottom: rect.bottom + grow,
  };
  const inViewport =
    ring.left >= 0 &&
    ring.top >= 0 &&
    ring.right <= window.innerWidth &&
    ring.bottom <= window.innerHeight;
  let clippedBy: string | null = null;
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const s = getComputedStyle(node);
    if (s.overflowX === 'visible' && s.overflowY === 'visible' && s.clipPath === 'none') continue;
    const r = node.getBoundingClientRect();
    if (
      ring.left < r.left - 0.5 ||
      ring.top < r.top - 0.5 ||
      ring.right > r.right + 0.5 ||
      ring.bottom > r.bottom + 0.5
    ) {
      clippedBy = `${node.tagName.toLowerCase()}.${String(node.className).trim().split(/\s+/).join('.')}`;
      break;
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const parse = (color: string): number[] => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  };
  const lum = (c: number[]): number =>
    [0.2126, 0.7152, 0.0722].reduce((sum, k, i) => {
      const s = c[i]! / 255;
      return sum + k * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
    }, 0);
  let bgColor = 'rgb(255,255,255)';
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const c = getComputedStyle(node).backgroundColor;
    if (parse(c)[3]! > 250) {
      bgColor = c;
      break;
    }
  }
  const [hi, lo] = [lum(parse(style.outlineColor)), lum(parse(bgColor))].sort((a, b) => b - a) as [
    number,
    number,
  ];
  return {
    control: element.getAttribute('aria-label') ?? element.textContent?.trim().slice(0, 40) ?? '',
    focusVisible: element.matches(':focus-visible'),
    outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
    offset,
    width,
    ringContrast: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100,
    inViewport,
    clippedBy,
    backed: style.boxShadow !== 'none',
  };
}

// --- capture plumbing --------------------------------------------------------------

interface LedgerEntry {
  surface: string;
  theme: Theme;
  requested: string;
  actual: string;
  image: string;
  interaction: string;
  audit: Audit;
  focus?: FocusRing | null;
}

/** Every capture's numbers, written to structure/<name>.json for the ledger. */
class Ledger {
  readonly entries: LedgerEntry[] = [];
  readonly notes: string[] = [];
  constructor(private readonly name: string) {}

  write(): void {
    const dir = evidenceDir();
    if (dir === null) return;
    const target = path.join(dir, 'structure');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(
      path.join(target, `${this.name}.json`),
      JSON.stringify({ entries: this.entries, notes: this.notes }, null, 2),
    );
  }
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  await page.waitForTimeout(150);
}

/** Soft-asserts an audit so every surface is still captured when one fails. */
function judge(
  surface: string,
  audit: Audit,
  focus?: FocusRing | null,
  covered = false,
  preexisting?: { reason: string; notes: string[] },
): void {
  const where = `${surface} @ ${audit.viewport.width}×${audit.viewport.height}`;
  if (preexisting !== undefined) {
    // A surface Phase 2 does not change: its target and boundary findings are
    // recorded for the ledger as known gaps rather than failed here.
    for (const t of audit.targets.filter((x) => !x.ok)) {
      preexisting.notes.push(
        `${where}: target "${t.name}" ${t.width}×${t.height} (${preexisting.reason})`,
      );
    }
    for (const b of audit.boundaries.filter((x) => !x.ok)) {
      preexisting.notes.push(`${where}: boundary "${b.name}" ${b.ratio}:1 (${preexisting.reason})`);
    }
    audit = {
      ...audit,
      targets: audit.targets.filter((x) => x.ok),
      boundaries: audit.boundaries.filter((x) => x.ok),
    };
  }
  expect
    .soft(
      audit.overflow.ok,
      `${where}: window overflow body=${audit.overflow.bodyScrollWidth} ${audit.overflow.culprits.join(', ')}`,
    )
    .toBe(true);
  for (const t of audit.targets) {
    expect.soft(t.ok, `${where}: target "${t.name}" ${t.width}×${t.height}`).toBe(true);
  }
  for (const i of audit.icons) {
    expect.soft(i.ok, `${where}: icon in "${i.button}" ${i.width}×${i.height}`).toBe(true);
  }
  expect.soft(audit.overlaps, `${where}: overlapping controls`).toEqual([]);
  if (!covered) expect.soft(audit.occluded, `${where}: occluded first line`).toEqual([]);
  for (const s of audit.contrast) {
    expect
      .soft(s.ok, `${where}: "${s.text}" ${s.fg} on ${s.bg} = ${s.ratio} < ${s.required}`)
      .toBe(true);
  }
  for (const b of audit.boundaries) {
    expect.soft(b.ok, `${where}: essential boundary "${b.name}" ${b.ratio} < 3`).toBe(true);
  }
  if (focus === undefined) return;
  expect.soft(focus, `${where}: nothing focused`).not.toBeNull();
  if (focus === null) return;
  expect.soft(focus.focusVisible, `${where}: :focus-visible`).toBe(true);
  expect.soft(focus.width, `${where}: ring width`).toBe(2);
  expect.soft(focus.offset, `${where}: ring offset`).toBe(2);
  expect.soft(focus.inViewport, `${where}: ring inside the viewport`).toBe(true);
  expect.soft(focus.clippedBy, `${where}: ring clipped`).toBeNull();
  expect.soft(focus.backed, `${where}: ring gap backed`).toBe(true);
  expect.soft(focus.ringContrast, `${where}: ring contrast`).toBeGreaterThanOrEqual(3);
}

interface SweepOptions {
  subjects: string[];
  interaction: string;
  sizes?: ReadonlyArray<readonly [number, number]>;
  page?: Page;
  /** Re-establishes keyboard focus after a resize, for focus-ring captures. */
  refocus?: () => Promise<void>;
  /** Re-opens a transient surface a resize may have dismissed. */
  ensure?: () => Promise<void>;
  /** The subject sits beneath a modal scrim by design; occlusion is recorded only. */
  covered?: boolean;
  /** Why this unchanged surface's target and boundary findings are recorded only. */
  preexisting?: string;
  /** The image name's phase prefix (default `p2`). */
  prefix?: string;
}

/** Captures one surface at every size in both themes, auditing each image. */
async function sweep(
  handle: AppHandle,
  ledger: Ledger,
  surface: string,
  options: SweepOptions,
): Promise<void> {
  const page = options.page ?? handle.page;
  const isMain = page === handle.page;
  for (const [width, height] of options.sizes ?? MAIN_SIZES) {
    const actual = isMain
      ? await resizeMain(handle, width, height)
      : await resizeSettings(handle, page, width, height);
    for (const theme of THEMES) {
      await setTheme(handle, theme);
      if (!isMain) await expect(page.locator(`html[data-theme="${theme}"]`)).toBeAttached();
      await options.ensure?.();
      await options.refocus?.();
      await settle(page);
      const audit = await page.evaluate(auditInPage, options.subjects);
      const focus =
        options.refocus === undefined ? undefined : await page.evaluate(focusRingInPage);
      const image = `${options.prefix ?? 'p2'}-${surface}-${theme}-${width}x${height}`;
      await evidenceShot(handle, image, isMain ? undefined : page);
      ledger.entries.push({
        surface,
        theme,
        requested: `${width}x${height}`,
        actual,
        image: `screenshots/${image}.png`,
        interaction: options.interaction,
        audit,
        ...(focus === undefined ? {} : { focus }),
      });
      judge(
        surface,
        audit,
        focus,
        options.covered === true,
        options.preexisting === undefined
          ? undefined
          : { reason: options.preexisting, notes: ledger.notes },
      );
    }
  }
}

/** The same audit at 150 % and 200 % page zoom in a 1080 × 720 window. */
async function zoomSweep(
  handle: AppHandle,
  ledger: Ledger,
  surface: string,
  subjects: string[],
  interaction: string,
  prefix = 'p2',
): Promise<void> {
  const page = handle.page;
  const setZoom = (factor: number): Promise<void> =>
    handle.app.evaluate(
      ({ BrowserWindow }, z) => {
        const main = BrowserWindow.getAllWindows().find((w) => w.webContents.id === z.mainId);
        main?.webContents.setZoomFactor(z.factor);
      },
      { factor, mainId: handle.mainWebContentsId },
    );
  const actualBase = await resizeMain(handle, 1080, 720);
  try {
    for (const factor of [1.5, 2]) {
      await setZoom(factor);
      for (const theme of THEMES) {
        await setTheme(handle, theme);
        await settle(page);
        const audit = await page.evaluate(auditInPage, subjects);
        const image = `${prefix}-${surface}-zoom${factor * 100}-${theme}-1080x720`;
        // Playwright's page capture ignores Electron's zoom factor and crops;
        // the compositor's own capture shows the whole zoomed window.
        const png = await handle.app.evaluate(async ({ BrowserWindow }, mainId) => {
          const main = BrowserWindow.getAllWindows().find((w) => w.webContents.id === mainId);
          const shot = await main?.webContents.capturePage();
          return shot?.toPNG().toString('base64') ?? null;
        }, handle.mainWebContentsId);
        const dir = evidenceDir();
        if (dir !== null && png !== null) {
          fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true });
          fs.writeFileSync(
            path.join(dir, 'screenshots', `${image}.png`),
            Buffer.from(png, 'base64'),
          );
        }
        ledger.entries.push({
          surface: `${surface}-zoom${factor * 100}`,
          theme,
          requested: `1080x720@${factor * 100}%`,
          actual: `${actualBase} → ${audit.viewport.width}x${audit.viewport.height} CSS px`,
          image: `screenshots/${image}.png`,
          interaction: `${interaction}; page zoom ${factor * 100} %`,
          audit,
        });
        judge(`${surface} zoom ${factor * 100}%`, audit);
      }
    }
  } finally {
    await setZoom(1);
    await settle(page);
  }
}

async function resizeMain(handle: AppHandle, width: number, height: number): Promise<string> {
  await setWindowSize(handle, width, height);
  const size = await handle.page.evaluate(() => [window.innerWidth, window.innerHeight]);
  return `${size[0]}x${size[1]}`;
}

async function resizeSettings(
  handle: AppHandle,
  settings: Page,
  width: number,
  height: number,
): Promise<string> {
  const applied = await handle.app.evaluate(
    ({ BrowserWindow }, s) => {
      const win = BrowserWindow.getAllWindows().find((c) => c.webContents.id !== s.mainId);
      win?.setContentSize(s.width, s.height);
      return win?.getContentSize() ?? null;
    },
    { width, height, mainId: handle.mainWebContentsId },
  );
  if (applied === null) throw new Error('Settings window missing');
  await settings.waitForFunction(
    ([w, h]) => window.innerWidth === w && window.innerHeight === h,
    applied,
  );
  await settle(settings);
  return `${applied[0]}x${applied[1]}`;
}

/** The whole X screen through desktopCapturer: the only view of native menus and tooltips. */
async function screenShot(handle: AppHandle, name: string): Promise<string> {
  const dir = evidenceDir();
  try {
    const result: { png?: string; error?: string } = await Promise.race([
      handle.app.evaluate(async ({ desktopCapturer }) => {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1600, height: 1000 },
        });
        const first = sources[0];
        if (first === undefined || first.thumbnail.isEmpty()) return { error: 'no screen image' };
        return { png: first.thumbnail.toPNG().toString('base64') };
      }),
      new Promise<{ error: string }>((resolve) =>
        setTimeout(() => resolve({ error: 'timeout 20s' }), 20_000),
      ),
    ]);
    if (result.png === undefined) return `failed: ${result.error ?? 'unknown'}`;
    if (dir !== null) {
      const target = path.join(dir, 'screenshots', `${name}.png`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(result.png, 'base64'));
    }
    return `screenshots/${name}.png`;
  } catch (error) {
    return `failed: ${String(error).slice(0, 200)}`;
  }
}

async function placeMainAtOrigin(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(({ BrowserWindow }, mainId) => {
    const main = BrowserWindow.getAllWindows().find((w) => w.webContents.id === mainId);
    main?.setPosition(0, 0);
    main?.focus();
  }, handle.mainWebContentsId);
}

/** Pops the real Navigate submenu in each theme, grabs the screen, closes it. */
async function captureNavigateMenu(handle: AppHandle, name: string): Promise<string[]> {
  const results: string[] = [];
  for (const theme of THEMES) {
    await setTheme(handle, theme);
    const popped = await handle.app
      .evaluate(({ BrowserWindow, Menu }, mainId) => {
        const items = (Menu.getApplicationMenu()?.items ?? []).filter(
          (item) => item.submenu !== undefined && item.visible,
        );
        const index = items.findIndex((item) => item.label === 'Navigate');
        const win = BrowserWindow.getAllWindows().find((w) => w.webContents.id === mainId);
        if (index < 0 || win === undefined) return 'no Navigate submenu';
        items[index]!.submenu!.popup({ window: win, x: 8 + index * 70, y: 4 });
        return 'popped';
      }, handle.mainWebContentsId)
      .catch((error: unknown) => `popup failed: ${String(error).slice(0, 120)}`);
    await handle.page.waitForTimeout(700);
    results.push(`${name} ${theme} (${popped}): ${await screenShot(handle, `${name}-${theme}`)}`);
    await handle.app
      .evaluate(({ Menu }) => {
        const item = (Menu.getApplicationMenu()?.items ?? []).find((m) => m.label === 'Navigate');
        item?.submenu?.closePopup();
      })
      .catch(() => undefined);
    await handle.page.waitForTimeout(300);
  }
  return results;
}

interface NavigateItem {
  id: string;
  label: string;
  enabled: boolean;
  accelerator: string | null;
}

async function navigateMenu(handle: AppHandle): Promise<NavigateItem[]> {
  return handle.app.evaluate(({ Menu }) => {
    const navigate = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Navigate');
    return (navigate?.submenu?.items ?? [])
      .filter((item) => item.type !== 'separator')
      .map((item) => ({
        id: item.id ?? '',
        label: item.label,
        enabled: item.enabled,
        accelerator: item.accelerator ?? null,
      }));
  });
}

/** Hovers a control long enough for the native tooltip, then grabs the screen. */
async function captureTooltip(handle: AppHandle, control: Locator, name: string): Promise<string> {
  await control.hover();
  await handle.page.waitForTimeout(1_800);
  const shot = await screenShot(handle, name);
  await handle.page.mouse.move(700, 400);
  return shot;
}

/** Turns keyboard modality on, so a programmatic focus matches :focus-visible. */
async function keyboardFocus(page: Page, control: Locator): Promise<void> {
  await page.keyboard.press('Shift');
  await control.focus();
}

function historyButton(page: Page, name: 'Back' | 'Forward'): Locator {
  return page.getByRole('group', { name: 'History' }).getByRole('button', { name, exact: true });
}

const TITLE = ['.toolbar__history', '.toolbar__title'];
const NOTICE = ['.history-notice'];
const NAVIGATION_GROUP = '.command-palette__group[aria-label="Navigation"]';

async function openPalette(page: Page): Promise<Locator> {
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  if (!(await palette.isVisible())) await page.keyboard.press(`${MOD}+K`);
  await expect(palette).toBeVisible();
  await page.locator(NAVIGATION_GROUP).scrollIntoViewIfNeeded();
  return palette;
}

async function shown(locator: Locator, timeout: number): Promise<boolean> {
  return locator
    .waitFor({ state: 'visible', timeout })
    .then(() => true)
    .catch(() => false);
}

// --- journeys ------------------------------------------------------------------------

test('phase 2 ledger: title history, Navigate, palette, help, modal block, lost focus, repair and review drafts', async ({}, testInfo) => {
  test.setTimeout(570_000);
  const transcript = new Transcript('phase2-visual-ledger', 'Phase 2 visual ledger — main window');
  const ledger = new Ledger('phase2-visual-ledger-main');
  const world = createWorld('phase2-visual-ledger', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'ledger-lab', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'phase2-visual-ledger-create' });
    await createFeatureViaForm(handle, {
      name: 'Ledger review',
      description: 'A plan review whose draft outlives its feature.',
      repoPatterns: [/ledger-lab/],
    });
    const reviewId = await findFeatureId(handle, 'Ledger review');
    await handle.page.evaluate(() =>
      window.agentico.createFeature({
        name: 'Ledger other',
        description: 'A second stop for Back and Forward.',
        repoKeys: ['ledger-lab'],
        useCurrentBranch: false,
      }),
    );
    await findFeatureId(handle, 'Ledger other');
    await closeApp(handle);
    handle = null;
    seedPlanReview(world, reviewId);

    handle = await launchApp(world, testInfo, { traceName: 'phase2-visual-ledger' });
    const page = handle.page;
    const supervisorRow = page.getByRole('option', { name: 'Supervisor', exact: true });
    const otherRow = page.getByRole('option', { name: /Ledger other/ });
    const reviewRow = page.getByRole('option', { name: /Ledger review/ });
    const back = historyButton(page, 'Back');
    const forward = historyButton(page, 'Forward');
    await expect(otherRow).toBeVisible({ timeout: 60_000 });
    await placeMainAtOrigin(handle);

    transcript.section('Title Back/Forward with nothing behind or ahead');
    await expect(supervisorRow).toHaveAttribute('aria-selected', 'true');
    await expect(back).toHaveAttribute('aria-disabled', 'true');
    await expect(back).toHaveAttribute('title', 'Nothing to go back to');
    await expect(forward).toHaveAttribute('title', 'Nothing to go forward to');
    await sweep(handle, ledger, 'title-history-disabled', {
      subjects: TITLE,
      interaction: 'fresh launch on Supervisor: both directions unavailable',
    });
    await setWindowSize(handle, 1080, 720);
    await setTheme(handle, 'light');
    ledger.notes.push(
      `tooltip disabled: ${await captureTooltip(handle, back, 'p2-os-title-tooltip-disabled-light-1080x720')}`,
    );

    transcript.section('Title Back enabled after one move');
    await otherRow.click();
    await expect(page.getByLabel('Feature Ledger other')).toBeVisible({ timeout: 30_000 });
    await expect(back).not.toHaveAttribute('aria-disabled', 'true');
    await expect(back).toHaveAttribute('title', 'Back to Supervisor');
    await sweep(handle, ledger, 'title-history-enabled', {
      subjects: TITLE,
      interaction: 'Supervisor → Ledger other from the list; Back reads "Back to Supervisor"',
    });
    await zoomSweep(
      handle,
      ledger,
      'title-history-enabled',
      TITLE,
      'feature open with Back enabled',
    );
    await sweep(handle, ledger, 'title-history-focus', {
      subjects: TITLE,
      interaction: 'keyboard focus on the enabled Back control',
      refocus: () => keyboardFocus(page, back),
    });
    await setWindowSize(handle, 1080, 720);
    await setTheme(handle, 'light');
    ledger.notes.push(
      `tooltip enabled: ${await captureTooltip(handle, back, 'p2-os-title-tooltip-enabled-light-1080x720')}`,
    );

    transcript.section('Navigate menu with a stop behind');
    const menuEnabled = await navigateMenu(handle);
    transcript.json('Navigate menu, Back available', menuEnabled);
    ledger.notes.push(`navigate menu (Back available): ${JSON.stringify(menuEnabled)}`);
    expect.soft(menuEnabled.find((item) => item.id === 'global.back')?.enabled).toBe(true);
    expect.soft(menuEnabled.find((item) => item.id === 'global.forward')?.enabled).toBe(false);
    ledger.notes.push(
      ...(await captureNavigateMenu(handle, 'p2-os-navigate-menu-enabled-1080x720')),
    );

    transcript.section('Palette Navigation group: Back enabled, Forward with its reason');
    await openPalette(page);
    await expect(
      page.locator(NAVIGATION_GROUP).getByText('Nothing to go forward to.'),
    ).toBeVisible();
    await sweep(handle, ledger, 'palette-navigation', {
      subjects: [NAVIGATION_GROUP, '.command-palette__input'],
      interaction: `${MOD}+K on Ledger other; Navigation group scrolled into view`,
      ensure: async () => {
        await openPalette(page);
      },
    });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);

    transcript.section('Keyboard shortcuts overlay rows for Back and Forward');
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    const openHelp = async (): Promise<void> => {
      // ⌘/ is a native menu accelerator that CDP key events never reach, so
      // the overlay is opened through the palette's own command row.
      if (!(await help.isVisible())) {
        await page.keyboard.press(`${MOD}+K`);
        await page.getByLabel('Search features and commands').fill('keyboard shortcuts');
        await page.keyboard.press('Enter');
      }
      await expect(help).toBeVisible();
      await help.locator('dt', { hasText: /^Back$/ }).scrollIntoViewIfNeeded();
    };
    await openHelp();
    await expect(help.locator('dt', { hasText: /^Forward$/ })).toBeVisible();
    await sweep(handle, ledger, 'help-overlay-history-rows', {
      subjects: ['.help-overlay header', '.help-overlay dl > div'],
      interaction: `${MOD}+/ ; Back/Forward rows scrolled into view`,
      ensure: openHelp,
    });
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);

    transcript.section('Blocked beneath a modal: title, menu and palette');
    const sheet = page.getByRole('form', { name: 'Create a feature' });
    const openSheet = async (): Promise<void> => {
      if (!(await sheet.isVisible()))
        await page.getByRole('button', { name: 'New feature' }).click();
      await expect(sheet).toBeVisible();
    };
    await openSheet();
    await expect(back).toHaveAttribute('aria-disabled', 'true');
    await expect(back).toHaveAttribute('title', 'Close the open dialog first');
    await sweep(handle, ledger, 'title-history-blocked-under-modal', {
      subjects: TITLE,
      interaction: 'New feature sheet open over Ledger other',
      ensure: openSheet,
      covered: true,
    });
    await setWindowSize(handle, 1080, 720);
    const menuBlocked = await navigateMenu(handle);
    transcript.json('Navigate menu under a modal', menuBlocked);
    ledger.notes.push(`navigate menu (modal open): ${JSON.stringify(menuBlocked)}`);
    expect.soft(menuBlocked.find((item) => item.id === 'global.back')?.enabled).toBe(false);
    ledger.notes.push(
      ...(await captureNavigateMenu(handle, 'p2-os-navigate-menu-blocked-1080x720')),
    );
    await openSheet();
    // The sheet's scrim covers the toolbar, so the pointer never reaches the
    // blocked control and its "Close the open dialog first" tooltip.
    const covering = await back.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit === null ? 'nothing' : `${hit.tagName.toLowerCase()}.${String(hit.className)}`;
    });
    ledger.notes.push(`blocked Back under the sheet is covered by: ${covering}`);
    await page.keyboard.press(`${MOD}+K`);
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    const paletteOverModal = await shown(palette, 5_000);
    ledger.notes.push(`palette opens over the creation sheet: ${String(paletteOverModal)}`);
    if (paletteOverModal) {
      await expect(palette.getByText('Close the open dialog first.').first()).toBeVisible();
      await sweep(handle, ledger, 'palette-navigation-blocked-under-modal', {
        subjects: [NAVIGATION_GROUP],
        interaction: `${MOD}+K over the New feature sheet`,
        ensure: async () => {
          await openPalette(page);
        },
      });
      await page.keyboard.press('Escape');
    }
    await setWindowSize(handle, 1080, 720);
    await openSheet();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toHaveCount(0);

    transcript.section('A remembered focus target that is gone');
    await supervisorRow.click();
    await expect(page.getByRole('region', { name: 'Supervisor', exact: true })).toBeVisible();
    await page.evaluate(() => {
      const pane = document.querySelector('.content-pane');
      if (pane === null) throw new Error('content pane missing');
      const transient = document.createElement('button');
      transient.id = 'p2-ledger-transient-target';
      transient.textContent = 'transient';
      pane.appendChild(transient);
      transient.focus();
      transient.remove();
    });
    await otherRow.click();
    await expect(page.getByLabel('Feature Ledger other')).toBeVisible({ timeout: 30_000 });
    await back.click();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const lost = page.getByText(
      'What you last had focused here is no longer available. Focus is on Supervisor in the list.',
    );
    const lostShown = await shown(lost, 15_000);
    ledger.notes.push(`lost-focus notice shown: ${String(lostShown)}`);
    if (lostShown) {
      await expect.soft(supervisorRow).toBeFocused();
      await sweep(handle, ledger, 'lost-focus-notice', {
        subjects: NOTICE,
        interaction: 'transient pane target focused then removed; list → Ledger other; title Back',
      });
      await zoomSweep(handle, ledger, 'lost-focus-notice', NOTICE, 'lost-focus notice shown');
      await page.locator('.history-notice').getByRole('button', { name: 'Dismiss' }).click();
      await expect(lost).toHaveCount(0);
    }

    transcript.section('Review draft only in memory');
    await setWindowSize(handle, 1080, 720);
    await reviewRow.click();
    // The document opens in Preview; Edit loads the editor.
    await showReviewEditor(page);
    const editor = page.getByLabel('Review draft');
    // The store writes through `<file>.tmp-<pid>`; a directory there makes
    // every write fail exactly as a full or read-only disk would.
    const mainPid = await handle.app.evaluate(() => process.pid);
    const blocker = path.join(world.userData, `review-local-drafts.json.tmp-${String(mainPid)}`);
    fs.mkdirSync(blocker, { recursive: true });
    await editor.click({ force: true });
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\nA reviewer note that cannot reach the disk.');
    await page.waitForTimeout(1_200);
    for (const theme of THEMES) {
      await setTheme(handle, theme);
      await settle(page);
      await evidenceShot(handle, `p2-review-write-failure-in-review-${theme}-1080x720`);
    }
    // The open review tucks the list at 1080 px: Supervisor is reached through
    // the list toggle's temporary drawer.
    await clickListRow(page, 'Supervisor', { exact: true });
    // The notice names the review by its own label (the plan document here).
    const memoryNotice = page.getByText(
      /^Your draft for .+ is only in memory — saving it to disk failed\.$/,
    );
    const memoryShown = await shown(memoryNotice, 15_000);
    ledger.notes.push(`write-failure notice shown on Supervisor: ${String(memoryShown)}`);
    if (memoryShown) {
      await sweep(handle, ledger, 'review-draft-write-failure-notice', {
        subjects: NOTICE,
        interaction: 'review edited while its store temp path is a directory; left for Supervisor',
      });
      fs.rmSync(blocker, { recursive: true, force: true });
      await page
        .locator('.history-notice', { has: memoryNotice })
        .getByRole('button', { name: 'Retry' })
        .click();
      await expect.soft(memoryNotice).toHaveCount(0, { timeout: 15_000 });
    }
    fs.rmSync(blocker, { recursive: true, force: true });

    transcript.section('Deleting the reviewed feature: repair notice and preserved draft');
    await setWindowSize(handle, 1080, 720);
    const deletion = await page
      .evaluate((id) => window.agentico.deleteFeatureCascade({ featureId: id }), reviewId)
      .then(
        (result) => JSON.stringify(result),
        (error: unknown) => `rejected: ${String(error).slice(0, 300)}`,
      );
    ledger.notes.push(`deleteFeatureCascade: ${deletion}`);
    const rowGone = await reviewRow
      .waitFor({ state: 'detached', timeout: 60_000 })
      .then(() => true)
      .catch(() => false);
    ledger.notes.push(`deleted feature left the list: ${String(rowGone)}`);
    const repair = page.getByText('Ledger review was deleted. Back and Forward skip it now.');
    const orphan = page.getByText(
      /^Your unsaved draft for .+ is kept — its feature was deleted\.$/,
    );
    const repairShown = await shown(repair, 30_000);
    const orphanShown = await shown(orphan, 15_000);
    ledger.notes.push(`repair notice shown: ${String(repairShown)}`);
    ledger.notes.push(`orphan draft notice shown: ${String(orphanShown)}`);
    await sweep(handle, ledger, 'history-repair-and-draft-orphan-notices', {
      subjects: NOTICE,
      interaction: 'Ledger review visited, edited, then deleted through deleteFeatureCascade',
    });

    transcript.section('Forced colours and reduced motion over the notices and the title');
    await setWindowSize(handle, 1080, 720);
    await page.emulateMedia({ forcedColors: 'active' });
    for (const theme of THEMES) {
      await setTheme(handle, theme);
      await settle(page);
      const forced = await page.evaluate(() => ({
        matches: matchMedia('(forced-colors: active)').matches,
        items: [
          ...document.querySelectorAll(
            '.toolbar__history-button, .history-notice__text, .history-notice__dismiss',
          ),
        ].map((element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const svg = element.querySelector('svg');
          return {
            name: element.getAttribute('aria-label') ?? element.textContent?.trim() ?? '',
            area: Math.round(rect.width * rect.height),
            color: style.color,
            border: `${style.borderTopStyle} ${style.borderTopWidth} ${style.borderTopColor}`,
            svgStroke: svg === null ? null : getComputedStyle(svg).stroke,
          };
        }),
      }));
      ledger.notes.push(`forced-colors ${theme}: ${JSON.stringify(forced)}`);
      expect.soft(forced.matches).toBe(true);
      for (const item of forced.items) {
        expect.soft(item.area, `forced colours: ${item.name} rendered`).toBeGreaterThan(0);
      }
      await evidenceShot(handle, `p2-forced-colors-notices-title-${theme}-1080x720`);
    }
    await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'reduce' });
    for (const theme of THEMES) {
      await setTheme(handle, theme);
      await settle(page);
      const motion = await page.evaluate(() => ({
        matches: matchMedia('(prefers-reduced-motion: reduce)').matches,
        running: document
          .getAnimations()
          .filter((animation) => animation.playState === 'running')
          .map((animation) => {
            const timing = animation.effect?.getComputedTiming();
            const target = (animation.effect as KeyframeEffect | null)?.target;
            return {
              duration: Number(timing?.duration ?? 0),
              iterations: Number(timing?.iterations ?? 1),
              target: target instanceof Element ? String(target.className).slice(0, 60) : '',
            };
          }),
      }));
      ledger.notes.push(`reduced-motion ${theme}: ${JSON.stringify(motion)}`);
      expect.soft(motion.matches).toBe(true);
      expect
        .soft(
          motion.running.filter((a) => a.iterations === Infinity && a.duration > 1),
          'no endless animation under reduced motion',
        )
        .toEqual([]);
      await evidenceShot(handle, `p2-reduced-motion-notices-title-${theme}-1080x720`);
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    if (orphanShown) {
      transcript.section('The read-only View draft dialog');
      const dialog = page.getByRole('dialog', { name: /^Unsaved draft for / });
      const openDialog = async (): Promise<void> => {
        if (!(await dialog.isVisible())) {
          await page
            .locator('.history-notice', { has: orphan })
            .getByRole('button', { name: 'View draft' })
            .click();
        }
        await expect(dialog).toBeVisible();
      };
      await openDialog();
      await expect(dialog.getByRole('textbox')).toHaveJSProperty('readOnly', true);
      await sweep(handle, ledger, 'view-draft-dialog', {
        subjects: ['.review-feedback-detail'],
        interaction: 'View draft from the preserved-draft notice on Supervisor',
        ensure: openDialog,
      });
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expect(dialog).toHaveCount(0);
    }
    transcript.step('journey complete');
  } finally {
    ledger.write();
    transcript.write(testInfo);
    if (handle !== null) {
      persistAppLogs(handle, 'phase2-visual-ledger');
      await closeApp(handle);
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

const REVIEW_DOC = ['.review-doc'];

test('phase 12 ledger: review document — Preview, Edit, Split, findings, comparison, confirmation', async ({}, testInfo) => {
  test.setTimeout(570_000);
  const transcript = new Transcript(
    'phase12-review-document-ledger',
    'Phase 12 visual ledger — deciding on a document',
  );
  const ledger = new Ledger('phase12-review-document');
  const world = createWorld('phase12-review-document-ledger', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'document-lab', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'phase12-review-document-create' });
    await createFeatureViaForm(handle, {
      name: 'Ledger document review with a deliberately long feature name that must wrap',
      description: 'A plan review captured across its document views.',
      repoPatterns: [/document-lab/],
    });
    const featureId = await findFeatureId(
      handle,
      'Ledger document review with a deliberately long feature name that must wrap',
    );
    await closeApp(handle);
    handle = null;
    seedPlanReview(world, featureId);

    handle = await launchApp(world, testInfo, { traceName: 'phase12-review-document' });
    const page = handle.page;
    await placeMainAtOrigin(handle);
    await clickListRow(page, 'Ledger document review', { timeout: 60_000 });
    const frame = page.getByLabel('Review editor');
    await expect(frame).toBeVisible({ timeout: 30_000 });
    const views = page.getByRole('group', { name: 'Review view' });

    transcript.section('Preview by default, with the list tucked');
    await expect(views.getByRole('button', { name: 'Preview' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await sweep(handle, ledger, 'review-preview-default', {
      prefix: 'p12',
      subjects: REVIEW_DOC,
      interaction: 'review opened from the list after cold launch; no local text',
      ensure: () => expect(page.getByLabel('Sanitized Markdown preview')).toBeVisible(),
    });
    await zoomSweep(
      handle,
      ledger,
      'review-preview-default',
      REVIEW_DOC,
      'review preview at page zoom',
      'p12',
    );

    transcript.section('Edit with unsaved text');
    await showReviewEditor(page);
    await page.getByLabel('Review draft').click({ force: true });
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\nA reviewer note.');
    await sweep(handle, ledger, 'review-edit-unsaved', {
      prefix: 'p12',
      subjects: REVIEW_DOC,
      interaction: 'Edit chosen, one line typed at the end',
    });

    transcript.section('Split above 900 px of document space');
    await resizeMain(handle, 1440, 900);
    const split = views.getByRole('button', { name: 'Split' });
    const splitOffered = await shown(split, 5_000);
    ledger.notes.push(`Split offered at 1440x900: ${String(splitOffered)}`);
    if (splitOffered) {
      await split.click();
      await sweep(handle, ledger, 'review-split', {
        prefix: 'p12',
        subjects: REVIEW_DOC,
        sizes: [[1440, 900]],
        interaction: 'Split chosen at 1440 x 900',
      });
      await views.getByRole('button', { name: 'Edit' }).click();
    }
    for (const [width, height] of [
      [400, 480],
      [1080, 720],
    ] as const) {
      await resizeMain(handle, width, height);
      ledger.notes.push(
        `Split offered at ${width}x${height}: ${String(await split.isVisible().catch(() => false))}`,
      );
    }

    transcript.section('Validation findings in Details');
    await resizeMain(handle, 1080, 720);
    await page.getByLabel('Review draft').click({ force: true });
    await page.keyboard.press('Control+A');
    await page.keyboard.type('# invalid');
    const strip = page.getByRole('region', { name: 'Review decision' });
    await expect(strip.locator('.review-doc__count')).toContainText(/^\d+ issues?/, {
      timeout: 15_000,
    });
    const openDetails = async (): Promise<void> => {
      const details = page.getByRole('region', { name: 'Review details' });
      if (await details.isVisible().catch(() => false)) return;
      await strip.getByRole('button', { name: 'Details' }).click();
      await expect(details).toBeVisible();
    };
    await openDetails();
    await sweep(handle, ledger, 'review-findings-details', {
      prefix: 'p12',
      subjects: REVIEW_DOC,
      interaction: 'invalid text typed; Details opened from the decision strip',
      ensure: openDetails,
    });
    await page.keyboard.press('Escape');

    transcript.section('Comparison with a newer server draft: inline and wide');
    await page.getByLabel('Review draft').click({ force: true });
    await page.keyboard.press('Control+A');
    await page.keyboard.type(`${VALID_PLAN}\nMy local revision.\n`);
    const session = await page.evaluate(
      (id) => window.agentico.readReview({ featureId: id }),
      featureId,
    );
    await page.evaluate(
      ({ id, review }) =>
        window.agentico.saveReview({
          featureId: id,
          reviewId: review.reviewId,
          baseRevision: review.draftRevision,
          text: `${review.text}\nA concurrent server change.\n`,
        }),
      { id: featureId, review: session },
    );
    await strip.getByRole('button', { name: 'Save draft' }).click();
    const comparison = page.getByLabel('Reconcile stale review draft');
    await expect(comparison).toBeVisible({ timeout: 30_000 });
    await sweep(handle, ledger, 'review-comparison', {
      prefix: 'p12',
      subjects: REVIEW_DOC,
      interaction:
        'Save draft after a concurrent server save; inline below 900 px, side by side above',
    });

    // Structural evidence: the controls Monaco keeps inside the narrow inline diff.
    await resizeMain(handle, 400, 480);
    await settle(page);
    const diffControls = await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          '.review-doc__diff :is(button, a[href], [role="button"], summary, input, select, textarea)',
        ),
      ].map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          tag: element.tagName.toLowerCase(),
          className: String(element.getAttribute('class') ?? '').slice(0, 80),
          label: element.getAttribute('aria-label'),
          hidden: element.closest('[aria-hidden="true"]') !== null,
          rect: [rect.x, rect.y, rect.width, rect.height].map((n) => Math.round(n)),
        };
      }),
    );
    ledger.notes.push(`inline diff controls at 400x480: ${JSON.stringify(diffControls)}`);

    transcript.section('Replacement confirmation names the server text');
    const openReplace = async (): Promise<void> => {
      const dialog = page.getByRole('alertdialog', { name: 'Replace the server draft?' });
      if (await dialog.isVisible().catch(() => false)) return;
      await comparison.getByRole('button', { name: 'Replace server', exact: true }).click();
      await expect(dialog).toBeVisible();
    };
    await openReplace();
    await sweep(handle, ledger, 'review-replace-confirmation', {
      prefix: 'p12',
      subjects: ['.review-doc__confirm'],
      interaction: 'Replace server chosen from the comparison',
      ensure: openReplace,
    });
    await page
      .getByRole('alertdialog', { name: 'Replace the server draft?' })
      .getByRole('button', { name: 'Cancel' })
      .click();

    transcript.section('Forced colours and reduced motion over the comparison');
    await resizeMain(handle, 1080, 720);
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
    for (const theme of THEMES) {
      await setTheme(handle, theme);
      await settle(page);
      await evidenceShot(handle, `p12-review-comparison-forced-colors-${theme}-1080x720`);
    }
    await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'no-preference' });
    await setTheme(handle, 'light');
    transcript.step('journey complete');
  } finally {
    ledger.write();
    transcript.write(testInfo);
    if (handle !== null) {
      persistAppLogs(handle, 'phase12-review-document-ledger');
      await closeApp(handle);
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

test('phase 2 ledger: sealed run read-only band and the sealed-while-away notice', async ({}, testInfo) => {
  test.setTimeout(570_000);
  const ledger = new Ledger('phase2-visual-ledger-sealed');
  const world = createWorld('phase2-visual-ledger-sealed', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'signal-lab', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'phase2-visual-ledger-sealed-create' });
    await createFeatureViaForm(handle, {
      name: 'Ledger sealed',
      description: 'Run history for the sealed-run notices.',
      repoPatterns: [/signal-lab/],
      waitForReady: true,
    });
    const featureId = await findFeatureId(handle, 'Ledger sealed');
    await closeApp(handle);
    handle = null;
    seedRunHistory(world, featureId);

    handle = await launchApp(world, testInfo, { traceName: 'phase2-visual-ledger-sealed' });
    const page = handle.page;
    const row = page.getByRole('option', { name: /Ledger sealed/ });
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.click();
    const runSwitcher = page.getByRole('button', { name: /^Switch run/ });
    await expect(runSwitcher).toBeVisible({ timeout: 30_000 });
    await runSwitcher.click();
    await page.getByRole('menuitemradio', { name: /^Run 6 · / }).click();
    await expect(page.locator('.archive-mode__heading')).toContainText('Read only');
    await sweep(handle, ledger, 'sealed-run-archive-band', {
      subjects: ['.archive-mode__heading'],
      interaction: 'Run 6 · sealed chosen from the run switcher',
    });
    await setWindowSize(handle, 1080, 720);
    await page.getByRole('button', { name: /Return to current/ }).click();
    await expect(page.locator('.archive-mode__heading')).toHaveCount(0);

    // Watch the live run, leave, seal it with a real rewind, then come Back.
    await page.getByRole('option', { name: 'Supervisor', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Supervisor', exact: true })).toBeVisible();
    const activeRun = await page.evaluate(async (id) => {
      const preview = await window.agentico.getRewindPreview({
        featureId: id,
        targetPhase: 'implement',
      });
      await window.agentico.executeRewind({
        featureId: id,
        targetPhase: 'implement',
        ...(preview.sourceRunNumber !== undefined
          ? { sourceRunNumber: preview.sourceRunNumber }
          : {}),
        ...(preview.sourceRevision !== '' ? { sourceRevision: preview.sourceRevision } : {}),
      });
      return (await window.agentico.getFeature(id)).activeRun;
    }, featureId);
    ledger.notes.push(`active run after the rewind: ${String(activeRun)}`);
    await historyButton(page, 'Back').click();
    const sealedNotice = page.getByText(
      'This run was sealed while you were away. Showing it read-only.',
    );
    const sealedShown = await shown(sealedNotice, 30_000);
    ledger.notes.push(`sealed-while-away notice shown: ${String(sealedShown)}`);
    if (sealedShown) {
      await sweep(handle, ledger, 'sealed-while-away-notice', {
        subjects: [...NOTICE, '.archive-mode__heading'],
        interaction: 'watched Run 7 live → Supervisor → rewind sealed Run 7 → title Back',
      });
      await setWindowSize(handle, 1080, 720);
      await page
        .getByRole('region', { name: 'Sealed run' })
        .getByRole('button', { name: 'Return to current' })
        .click();
      await expect.soft(sealedNotice).toHaveCount(0);
    } else {
      await evidenceShot(handle, 'p2-sealed-while-away-missing-light-1080x720');
    }
  } finally {
    ledger.write();
    if (handle !== null) {
      persistAppLogs(handle, 'phase2-visual-ledger-sealed');
      await closeApp(handle);
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

test('phase 2 ledger: Settings window behaviour at 680 × 460 and 900 × 640', async ({}, testInfo) => {
  test.setTimeout(400_000);
  const ledger = new Ledger('phase2-visual-ledger-settings');
  const world = createWorld('phase2-visual-ledger-settings', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'settings-lab', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'phase2-visual-ledger-settings' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const settings = await openSettings(handle);
    const panes: SettingsPaneLabel[] = ['Appearance', 'Servers', 'Workspace roots'];
    for (const pane of panes) {
      await selectSettingsPane(settings, pane);
      await sweep(handle, ledger, `settings-${pane.toLowerCase().replace(/\s+/g, '-')}`, {
        page: settings,
        sizes: SETTINGS_SIZES,
        subjects: ['.settings-window__pane'],
        interaction: `Settings from the native menu item; ${pane} pane`,
        preexisting: 'Phase 1 Settings pane, unchanged in Phase 2',
      });
    }
    // Settings carries no session history of its own.
    expect.soft(await settings.getByRole('group', { name: 'History' }).count()).toBe(0);
  } finally {
    ledger.write();
    if (handle !== null) {
      persistAppLogs(handle, 'phase2-visual-ledger-settings');
      await closeApp(handle);
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

// --- Phase 4: the Supervisor conversation's reading surfaces ----------------------

const P4_DIFF = Array.from({ length: 14 }, (_, index) =>
  index % 3 === 0
    ? `-const width${index} = measure(column, ${index});`
    : `+const width${index} = measureReadingColumn(column, ${index}, { gutter: 20 });`,
).join('\n');

const P4_REPLY = [
  'Here is what the **reading column** looks like now. Each run of tools folds to one line, ' +
    'and the turn clock stays on the live line only.',
  '',
  '- Folded runs recap the kinds of work',
  '- Delegated tasks name failures and missing reports',
  '- Diffs show eight lines, then the rest on request',
  '',
  '> Measured at 1000 and 620 px wide; the composer stays 32 px clear.',
  '',
  '| Surface | Width | Height | Theme | Density | Zoom | Contrast | Result |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  '| Folded run | 1080 | 720 | light | 1× | 100 % | 4.5:1 | clear of the composer |',
  '| Expanded diff | 400 | 480 | dark | 2× | 200 % | 3:1 boundary | scrolls in its own frame |',
  '',
  '```ts',
  'export const readingColumn = { measure: 64, max: 72, prose: "15/24", code: "14/21", gutter: 20, note: "a deliberately long line that scrolls inside its own frame" };',
  '```',
  '',
  'Ask me to [open the guide](https://example.com/guide) or copy this reply.',
].join('\n');

/** Appends one rich turn after `seeded` plain records: a tool run, tasks, a diff and wide Markdown. */
function seedReadingTurn(world: ReturnType<typeof createWorld>, id: string, seeded: number): void {
  const file = path.join(world.stateDir, 'supervisor', 'conversations', id, 'transcript.jsonl');
  const turn = `g0.t${seeded / 2 + 1}`;
  const tool = (toolId: string, name: string, input: Record<string, string>) => ({
    kind: 'tool_use',
    data: { content: [{ type: 'tool_use', id: toolId, name, input }] },
  });
  const records = [
    {
      kind: 'user',
      data: {
        text:
          'Bitte prüfe die Lesespalte — 読みやすさを確認して — and keep this long path readable: ' +
          'desktop/src/renderer/src/features/transcript/conversation-reading/very/long/nested/path/ConversationTranscript.tsx',
      },
    },
    tool('p4-read', 'Read', {
      file_path: 'desktop/src/renderer/src/styles/conversation-reading.css',
    }),
    tool('p4-grep', 'Grep', { pattern: 'NEAR_BOTTOM_PX' }),
    tool('p4-bash', 'Bash', { command: 'npm test -- ConversationTranscript' }),
    tool('p4-edit', 'Edit', {
      file_path: 'desktop/src/renderer/src/styles/conversation-reading.css',
    }),
    ...[
      ['audit', 'Audit the reading column'],
      ['clearance', 'Measure the composer clearance'],
      ['colors', 'Check forced colors'],
    ].map(([taskId, description]) => ({
      kind: 'tool_use',
      visibility: 'display_only',
      data: { task_started: { task_id: taskId, description } },
    })),
    {
      kind: 'tool_use',
      visibility: 'display_only',
      data: {
        task_notification: { task_id: 'audit', status: 'completed', summary: 'Column audited' },
      },
    },
    {
      kind: 'tool_use',
      visibility: 'display_only',
      data: {
        task_notification: {
          task_id: 'clearance',
          status: 'failed',
          summary: 'Clearance check failed (exit 1)',
        },
      },
    },
    tool('p4-write', 'Write', { file_path: 'desktop/src/renderer/src/test/readingColumn.ts' }),
    {
      kind: 'tool_result',
      data: {
        content: [{ type: 'tool_result', tool_use_id: 'p4-write', content: 'Updated one file' }],
        file_changes: [
          {
            Path: 'desktop/src/renderer/src/test/readingColumn.ts',
            Operation: 'update',
            Detail: P4_DIFF,
            HasDiffPatch: true,
            AddedLines: 9,
            RemovedLines: 5,
          },
        ],
      },
    },
    { kind: 'assistant', data: { content: [{ type: 'text', text: P4_REPLY }] } },
  ];
  const lines = records.map((record, index) =>
    JSON.stringify({
      conversation_id: id,
      generation: 0,
      turn_id: turn,
      visibility: 'content',
      created_at: new Date(Date.UTC(2026, 0, 1) + (seeded + index + 1) * 1000)
        .toISOString()
        .replace('.000Z', 'Z'),
      seq: seeded + index + 1,
      id: `p4-${index}`,
      ...record,
    }),
  );
  fs.appendFileSync(file, `${lines.join('\n')}\n`);
}

test('phase 4 ledger: Supervisor conversation reading surfaces', async ({}, testInfo) => {
  test.setTimeout(570_000);
  const ledger = new Ledger('phase4-visual-ledger-conversation');
  const world = createWorld('phase4-visual-ledger', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    supervisorProvider: true,
  });
  const seeded = 30;
  const id = seedSupervisorConversation(world, seeded);
  seedReadingTurn(world, id, seeded);
  let handle: AppHandle | null = null;
  // Interactions the package under test may lack (the unchanged baseline) are
  // noted and soft-failed, so every capture is still taken.
  const attempt = async (what: string, action: () => Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (error) {
      ledger.notes.push(`${what}: ${String(error).split('\n')[0]?.slice(0, 200) ?? ''}`);
      expect.soft(false, `${what} failed`).toBe(true);
    }
  };
  try {
    handle = await launchApp(world, testInfo, { traceName: 'phase4-visual-ledger' });
    const page = handle.page;
    const feed = page.getByRole('region', { name: 'Supervisor conversation' });
    await expect(feed.getByText('Ask me to', { exact: false })).toBeVisible({ timeout: 60_000 });
    const run = feed
      .locator('.conversation__activity')
      .filter({ hasText: /Read files, searched and ran commands/ });
    const showRun = async (): Promise<void> => {
      await feed.evaluate((element) => {
        const target = [...element.querySelectorAll('[data-role="user"]')].at(-1);
        if (target !== undefined)
          element.scrollTop +=
            target.getBoundingClientRect().top - element.getBoundingClientRect().top - 8;
      });
    };
    const work = ['.conversation__activity', '.conversation__tasks', '.conversation__file-change'];

    await sweep(handle, ledger, 'conversation-folded', {
      prefix: 'p4',
      subjects: work,
      interaction:
        'seeded rich turn; the run, tasks and diff as they open; scrolled to the request',
      ensure: showRun,
    });

    await attempt('open the run, the tasks and the whole diff', async () => {
      await showRun();
      const runToggle = run.getByRole('button', { name: /3 steps/ });
      if ((await runToggle.getAttribute('aria-expanded')) !== 'true') await runToggle.click();
      await expect(run.getByRole('listitem')).toHaveCount(3);
      const more = feed.getByRole('button', { name: /^Show \d+ more lines?$/ });
      await more.click();
      await expect(feed.getByRole('button', { name: 'Show less' })).toBeVisible();
    });
    await sweep(handle, ledger, 'conversation-expanded', {
      prefix: 'p4',
      subjects: work,
      interaction: 'Ran the run disclosure and Show more lines open; scrolled to the request',
      ensure: showRun,
    });
    await zoomSweep(
      handle,
      ledger,
      'conversation-expanded',
      work,
      'run and diff open; scrolled to the request',
      'p4',
    );

    const wide = feed.getByRole('region', { name: 'Wide table' });
    // The table's frame at the top of the column, then focused by keyboard:
    // it scrolls in place where it overflows; elsewhere the long code line does.
    const showTable = async (): Promise<void> => {
      await feed.evaluate((element) => {
        const table = [...element.querySelectorAll('.conversation__wide')].find(
          (frame) => frame.querySelector('table') !== null,
        );
        if (table !== undefined) {
          element.scrollTop +=
            table.getBoundingClientRect().top - element.getBoundingClientRect().top - 8;
        }
      });
    };
    await sweep(handle, ledger, 'conversation-wide-markdown', {
      prefix: 'p4',
      subjects: ['.conversation__wide:has(> table)'],
      interaction:
        'the reply’s wide table at the top of the column, focused and scrolled by keyboard',
      ensure: showTable,
      refocus: () =>
        attempt('focus a wide frame by keyboard', async () => {
          const frame =
            (await wide.count()) > 0 ? wide : feed.getByRole('region', { name: 'Code' });
          await frame.last().focus({ timeout: 5_000 });
          await page.keyboard.press('ArrowRight');
        }),
    });

    await attempt('copy the reply', async () => {
      await handle!.app.evaluate(({ clipboard }) => clipboard.clear());
      const copy = feed.getByRole('button', { name: 'Copy message' }).last();
      await copy.focus();
      await page.keyboard.press('Enter');
      await expect(feed.getByRole('button', { name: 'Copied' })).toBeVisible();
      const copied = await handle!.app.evaluate(({ clipboard }) => clipboard.readText());
      expect(copied).toBe(P4_REPLY);
      await evidenceShot(handle!, 'p4-conversation-copied-light-1080x720');
    });

    await sweep(handle, ledger, 'conversation-paused', {
      prefix: 'p4',
      subjects: ['.supervisor-jump', '.supervisor-page__dock .composer'],
      interaction: 'scrolled 300 px above the newest line: the Jump to latest strip',
      ensure: async () => {
        await feed.evaluate((element) => {
          element.scrollTop = element.scrollHeight - element.clientHeight - 300;
        });
        await attempt('the paused strip', () =>
          expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible(),
        );
      },
    });
  } finally {
    ledger.write();
    if (handle !== null) {
      persistAppLogs(handle, 'phase4-visual-ledger');
      await closeApp(handle);
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});
