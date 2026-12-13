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

import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  persistAppLogs,
  setTheme,
  type AppHandle,
} from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  readDiscovery,
  type JourneyWorld,
  waitFor,
} from '../helpers/world';
import { replaceTopLevelBlock, upsertYamlScalar } from '../helpers/yaml';

type AttentionItems = Awaited<ReturnType<Window['agentico']['getAttention']>>['items'];
type AttentionItem = AttentionItems[number];

/** The pinned home row; exact so a feature row naming the supervisor never matches. */
function supervisorRow(page: Page): Locator {
  return page.getByRole('option', { name: 'Supervisor', exact: true });
}

test('packaged inbox and cockpit resolve real attention classes from the bundled server', async ({}, testInfo) => {
  const transcript = new Transcript(
    'attention-resolution',
    'Prompt-class attention resolution via packaged inbox and cockpit',
  );
  const world = createWorld('attention-resolution', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    attentionProvider: true,
  });
  createRepo(world, 'attention-lab', { commit: true });
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'attention-resolution' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.section('Create one isolated feature for blocking-control prompts');
    let cockpit = await createFeatureViaForm(handle, {
      name: 'Packaged Attention Resolution',
      description: 'Fixture-backed blocking prompt classes through the real bundled server.',
      repoPatterns: [/attention-lab/],
      waitForReady: true,
    });
    const attentionFeature = await waitForFeatureNamed(
      handle.page,
      'Packaged Attention Resolution',
    );
    await handle.page.getByRole('button', { name: 'Start', exact: true }).click();

    transcript.section('Global inbox badge and allow-once resolution');
    await waitForAttentionItem(handle.page, 'perm-allow-once');
    await expect(attentionBell(handle.page)).toHaveAccessibleName(/Attention inbox, 1 pending/);
    await supervisorRow(handle.page).click();
    // The old tab strip rendered every open tab's own badge alongside the
    // Home dashboard's, so the same status text appeared twice at once. The
    // sidebar has no such second, always-rendered surface — the equivalent
    // signal is the feature's own waiting-lane row sub-line, which carries
    // the pending-approval summary instead of a separate badge, and stays
    // visible from the Supervisor page.
    await expect(
      handle.page
        .getByRole('option', { name: /Packaged Attention Resolution/ })
        .locator('.sidebar__row-subline'),
    ).toHaveText('Approve 1 request');
    await expect(
      handle.page.locator('.sidebar__row-subline', { hasText: 'Approve 1 request' }),
    ).toHaveCount(1);
    await evidenceShot(handle, 'attention-badges-dashboard-tab-light-wide');
    await handle.page.getByRole('option', { name: /Packaged Attention Resolution/ }).click();
    let inbox = await openInbox(handle);
    let attentionDetail = await expandInboxItem(handle, inbox, /Permission/);
    await expect(attentionDetail.getByText('Bash', { exact: true })).toBeVisible();
    await expect(attentionDetail.getByLabel('Command', { exact: true })).toHaveText(
      'printf allow-once',
    );
    await evidenceShot(handle, 'attention-permission-allow-once');
    await evidenceShot(handle, 'attention-permission-allow-once-light');
    await closeInbox(handle.page);
    await setTheme(handle, 'dark');
    inbox = await openInbox(handle);
    attentionDetail = await expandInboxItem(handle, inbox, /Permission/);
    await expect(attentionDetail.getByText('Bash', { exact: true })).toBeVisible();
    await expect(attentionDetail.getByLabel('Command', { exact: true })).toHaveText(
      'printf allow-once',
    );
    await evidenceShot(handle, 'attention-permission-allow-once-dark');
    await closeInbox(handle.page);
    await setTheme(handle, 'light');
    inbox = await openInbox(handle);
    attentionDetail = await expandInboxItem(handle, inbox, /Permission/);
    await attentionDetail.getByRole('button', { name: 'Allow once' }).click();
    await waitForProviderLog(world, 'response:perm-allow-once:');
    await waitForAttentionMissing(handle.page, 'perm-allow-once');
    await closeInbox(handle.page);
    transcript.step('allow-once permission was exposed in the inbox and answered through IPC');

    transcript.section('Already-resolved stale path stays calm');
    const staleItem = await waitForAttentionItem(handle.page, 'perm-stale');
    if (staleItem.kind !== 'permission') {
      throw new Error(`perm-stale resolved to unexpected attention kind: ${staleItem.kind}`);
    }
    inbox = await openInbox(handle);
    attentionDetail = await expandInboxItem(handle, inbox, /Permission/);
    await expect(attentionDetail.getByText(/stale-resolution/).first()).toBeVisible();
    await serverPost(world, '/api/v1/permissions/answer', {
      request_id: 'perm-stale',
      ...(staleItem.sessionId === undefined ? {} : { session_id: staleItem.sessionId }),
      decision: 'allow_once',
    });
    const staleResult = await handle.page.evaluate(
      ({ sessionId }) =>
        window.agentico.answerPermission({
          requestId: 'perm-stale',
          ...(sessionId === undefined ? {} : { sessionId }),
          decision: 'allow_once',
        }),
      { sessionId: staleItem.sessionId },
    );
    expect(staleResult.alreadyResolved).toBe(true);
    expect(staleResult.notice).toMatch(/already resolved/i);
    await waitForAttentionMissing(handle.page, 'perm-stale');
    await evidenceShot(handle, 'attention-already-resolved-stale-refresh');
    await closeInbox(handle.page);
    transcript.step('a stale permission answer converged to the refreshed server snapshot');

    transcript.section('Inline cockpit resolution for feature-scoped attention');
    await waitForAttentionItem(handle.page, 'perm-deny');
    await closeInbox(handle.page);
    await supervisorRow(handle.page).click();
    await handle.page.getByRole('option', { name: /Packaged Attention Resolution/ }).click();
    cockpit = handle.page.getByLabel('Feature Packaged Attention Resolution');
    const inlineAttention = cockpit.getByRole('region', { name: 'Agent request' });
    await expect(inlineAttention).toBeVisible({ timeout: 30_000 });
    await expect(inlineAttention.getByText(/printf deny-me/).first()).toBeVisible();
    await evidenceShot(handle, 'attention-inline-permission-deny');
    await inlineAttention.getByRole('button', { name: 'Deny', exact: true }).click();
    await waitForProviderLog(world, 'response:perm-deny:');
    await waitForAttentionMissing(handle.page, 'perm-deny');
    transcript.step('feature cockpit inline attention rendered the same server item and denied it');

    transcript.section('Remembered permission preview, redacted audit, and auto-approval');
    await waitForAttentionItem(handle.page, 'perm-remember');
    inbox = await openInbox(handle);
    attentionDetail = await expandInboxItem(handle, inbox, /Permission/);
    await expect(attentionDetail.getByText(/npm test/).first()).toBeVisible();
    await expect(attentionDetail.getByRole('button', { name: /Allow and remember/ })).toHaveCount(
      0,
    );
    await attentionDetail.getByRole('button', { name: 'More options' }).click();
    const rememberButton = attentionDetail.getByRole('button', {
      name: /Allow and remember Bash\(npm test \*\)/,
    });
    await expect(rememberButton).toBeVisible();
    await evidenceShot(handle, 'attention-permission-remember-preview');
    await rememberButton.click();
    await waitForProviderLog(world, 'response:perm-remember:');
    await waitForProviderLog(world, 'response:perm-remember-followup:');
    await waitForAttentionMissing(handle.page, 'perm-remember-followup');
    await closeInbox(handle.page);
    const auditPath = path.join(world.runtimeDir, 'permissions', 'remember-audit.jsonl');
    await waitFor(() => fs.existsSync(auditPath), 'permission remember audit log', 15_000);
    const audit = fs.readFileSync(auditPath, 'utf8');
    expect(audit).toContain('"pattern":"Bash(npm test *)"');
    expect(audit).toContain('[redacted]');
    expect(audit).not.toContain('private-token');
    transcript.codeBlock('permission remember audit log', audit);
    transcript.step('second matching Bash request was auto-approved and did not become inbox work');

    transcript.section('AskUser bundle routed from the inbox and resolved from the cockpit');
    await waitForAttentionItem(handle.page, 'ask-bundle');

    // While the question is pending on a still-executing run, the rail
    // substitutes the attention-colored Waiting readout for the plain trio —
    // the same hold the cockpit's own surfaces key on.
    await handle.page.getByRole('option', { name: /Packaged Attention Resolution/ }).click();
    cockpit = handle.page.getByLabel('Feature Packaged Attention Resolution');
    const questionRail = cockpit.locator('.phase-rail');
    await expect(questionRail).toBeVisible({ timeout: 30_000 });
    const waitingEntry = questionRail.locator('.phase-rail__trio-entry[data-attention="true"]');
    await expect(waitingEntry).toHaveCount(1, { timeout: 30_000 });
    await expect(waitingEntry.locator('dt')).toHaveText('Waiting');
    await expect(waitingEntry.locator('dd')).toHaveText(/^(<1m|\d+[mhd])$/);
    await evidenceShot(handle, 'attention-question-rail-waiting');
    transcript.step('the rail read the attention-colored Waiting hold while the question waited');

    inbox = await openInbox(handle);
    // Feature-scoped questions route to the cockpit, where the prompt and
    // options render as the agent's conversation turn and the answer is sent
    // from the composer strip.
    await expandInboxItem(handle, inbox, /Questions/);
    const questionPreview = handle.page.getByRole('dialog', { name: 'Live agent preview' });
    const questionTurn = questionPreview.getByRole('group', { name: 'Agent question' });
    await expect(
      questionTurn.getByText('Which verification tracks should be included?'),
    ).toBeVisible();
    await expect(
      questionTurn.getByText('Exercise renderer and server contracts.').first(),
    ).toBeVisible();
    await questionTurn.getByText('Unit tests', { exact: true }).click();
    await questionTurn.getByText('Packaged smoke', { exact: true }).click();
    await questionTurn
      .getByLabel(/Evidence note free text/)
      .fill('Attach the redacted packaged trace bundle.');
    await evidenceShot(handle, 'attention-askuser-bundle');
    await expect(questionTurn.getByRole('checkbox', { name: /Unit tests/ })).toBeChecked();
    await expect(questionTurn.getByRole('checkbox', { name: /Packaged smoke/ })).toBeChecked();
    await expect(questionTurn.getByLabel(/Evidence note free text/)).toHaveValue(
      'Attach the redacted packaged trace bundle.',
    );
    const questionComposer = questionPreview.getByRole('region', { name: 'Agent request' });
    await questionComposer.getByRole('button', { name: /^Send/ }).click();
    await waitForProviderLog(world, 'response:ask-bundle:');
    const providerLogAfterAsk = readProviderLog(world);
    expect(providerLogAfterAsk).toContain('Unit tests, Packaged smoke');
    expect(providerLogAfterAsk).toContain('Attach the redacted packaged trace bundle.');
    await waitForAttentionMissing(handle.page, 'ask-bundle');
    transcript.step('AskUser multi-select and free-text drafts survived cross-surface submission');

    transcript.section('Feature-scoped help request resolved from the cockpit');
    await closeApp(handle);
    handle = null;
    await assertNoLeakedProcessesEventually(world);
    const helpQueuePath = seedFeatureHelpQueue(world, attentionFeature.id);
    const seededFeatureYaml = fs.readFileSync(helpQueuePath, 'utf8');
    expect(seededFeatureYaml.match(/^help_queue:/gm) ?? []).toHaveLength(1);
    expect(seededFeatureYaml).toContain('Which cockpit help path should continue?');
    transcript.json('seeded feature help queue', {
      featureId: attentionFeature.id,
      featurePath: helpQueuePath,
    });

    handle = await launchApp(world, testInfo, { traceName: 'attention-feature-help-seeded' });
    await expect(handle.page.getByRole('navigation', { name: 'Feature sidebar' })).toBeVisible({
      timeout: 60_000,
    });
    await waitForServerPromptText(world, 'Which cockpit help path should continue?');
    const featureHelpItem = await waitForAttentionKind(handle.page, 'help');
    await handle.page.getByRole('option', { name: /Packaged Attention Resolution/ }).click();
    cockpit = handle.page.getByLabel('Feature Packaged Attention Resolution');
    const inlineHelp = cockpit.getByRole('region', { name: 'Agent request' });
    await expect(inlineHelp.getByText('Which cockpit help path should continue?')).toBeVisible();
    await expect(inlineHelp.getByLabel('Help reply')).toBeVisible({ timeout: 30_000 });
    await inlineHelp
      .getByLabel('Help reply')
      .fill('Continue with the cockpit-sourced packaged evidence path.');
    await evidenceShot(handle, 'attention-inline-help-reply');
    await inlineHelp.getByRole('button', { name: 'Send reply' }).click();
    await waitForAttentionMissing(handle.page, featureHelpItem.id);
    await waitFor(
      () =>
        fs
          .readFileSync(helpQueuePath, 'utf8')
          .includes('Continue with the cockpit-sourced packaged evidence path.'),
      'feature help queue answer persisted',
      15_000,
    );
    transcript.step('feature-scoped queued help resolved from the cockpit inline region');

    persistAppLogs(handle, 'attention-resolution-app-server');
    transcript.codeBlock('provider control-response log', readProviderLog(world), 120);
    transcript.write(testInfo);
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    await assertNoLeakedProcessesEventually(world);
    destroyWorld(world);
  }
});

async function openInbox(handle: AppHandle): Promise<Locator> {
  const inbox = handle.page.getByRole('complementary', { name: 'Attention inbox' });
  if ((await inbox.count()) === 0) {
    await attentionBell(handle.page).click();
  }
  await expect(inbox).toBeVisible();
  return inbox;
}

async function closeInbox(page: Page): Promise<void> {
  const inbox = page.getByRole('complementary', { name: 'Attention inbox' });
  if ((await inbox.count()) === 0) {
    const preview = page.getByRole('dialog', { name: 'Live agent preview' });
    if (await preview.isVisible()) {
      await preview.getByRole('button', { name: 'Close live preview' }).click();
      await expect(preview).toHaveCount(0);
    }
    return;
  }
  await page.keyboard.press('Escape');
  await expect(inbox).toHaveCount(0);
}

async function expandInboxItem(handle: AppHandle, inbox: Locator, name: RegExp): Promise<Locator> {
  const button = inbox.getByRole('button', { name }).first();
  await expect(button).toBeVisible();
  const expandable = (await button.getAttribute('aria-expanded')) !== null;
  await button.click();
  if (expandable) {
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    return inbox;
  }
  const request = handle.page.getByRole('region', { name: 'Agent request' }).last();
  await expect(request).toBeVisible();
  return request;
}

function attentionBell(page: Page): Locator {
  return page.getByRole('button', { name: /Attention inbox, \d+ pending/ });
}

async function waitForFeatureNamed(
  page: Page,
  name: string,
): Promise<{ id: string; name: string; status: string }> {
  let found: { id: string; name: string; status: string } | undefined;
  await waitFor(
    async () => {
      const features = (await page.evaluate(() => window.agentico.listFeatures())).features;
      found = features.find((feature) => feature.name === name);
      return found !== undefined;
    },
    `feature named ${name}`,
    30_000,
  );
  return found!;
}

function seedFeatureHelpQueue(world: JourneyWorld, featureId: string): string {
  const featurePath = path.join(world.stateDir, featureId, 'feature.yaml');
  let featureYaml = fs.readFileSync(featurePath, 'utf8');
  featureYaml = upsertYamlScalar(featureYaml, 'status', 'Published');
  featureYaml = upsertYamlScalar(featureYaml, 'current_phase', '3');
  featureYaml = replaceTopLevelBlock(featureYaml, 'help_queue', [
    'help_queue:',
    '  - question: Which cockpit help path should continue?',
    '    time: 2026-07-15T10:00:00Z',
    '    pending: true',
  ]);
  fs.writeFileSync(featurePath, featureYaml);
  return featurePath;
}

async function waitForAttentionItem(page: Page, id: string): Promise<AttentionItem> {
  return waitForAttentionMatching(page, (item) => item.id === id);
}

async function waitForAttentionKind(
  page: Page,
  kind: AttentionItem['kind'],
): Promise<AttentionItem> {
  return waitForAttentionMatching(page, (item) => item.kind === kind);
}

async function waitForAttentionMatching(
  page: Page,
  predicate: (item: AttentionItem) => boolean,
): Promise<AttentionItem> {
  let found: AttentionItem | undefined;
  await waitForAttention(
    page,
    (items) => {
      found = items.find(predicate);
      return found !== undefined;
    },
    60_000,
  );
  if (found === undefined) throw new Error('matching attention item was not returned');
  return found;
}

async function waitForAttentionMissing(
  page: Page,
  id: string,
  kind?: AttentionItem['kind'],
): Promise<void> {
  await waitForAttention(
    page,
    (items) =>
      !items.some((item) =>
        kind === undefined
          ? item.id === id
          : item.kind === kind && item.kind !== 'recovery' && item.featureId === id,
      ),
    30_000,
  );
}

async function waitForAttention(
  page: Page,
  predicate: (items: AttentionItems) => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  await waitFor(
    async () => {
      try {
        const snapshot = await page.evaluate(() => window.agentico.getAttention());
        return predicate(snapshot.items);
      } catch (error) {
        if (error instanceof Error && error.message.includes('E_NOT_CONNECTED')) return false;
        throw error;
      }
    },
    'matching attention snapshot',
    timeoutMs,
  );
}

async function waitForProviderLog(world: JourneyWorld, needle: string): Promise<void> {
  await waitFor(
    () => fs.existsSync(world.providerInvocationLog) && readProviderLog(world).includes(needle),
    `provider log entry ${needle}`,
    30_000,
  );
}

async function assertNoLeakedProcessesEventually(world: JourneyWorld): Promise<void> {
  await waitFor(
    () => {
      try {
        assertNoLeakedProcesses(world);
        return true;
      } catch {
        return false;
      }
    },
    `no leaked processes for ${world.root}`,
    15_000,
  );
  assertNoLeakedProcesses(world);
}

function readProviderLog(world: JourneyWorld): string {
  try {
    return fs.readFileSync(world.providerInvocationLog, 'utf8');
  } catch {
    return '';
  }
}

async function serverPost(
  world: JourneyWorld,
  apiPath: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const discovery = readDiscovery(world);
  expect(discovery, 'server discovery record should exist').not.toBeNull();
  const response = await fetch(`${discovery!.base_url}${apiPath}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Agentico-Client': 'local',
      ...(discovery!.auth_token === undefined
        ? {}
        : { Authorization: `Bearer ${discovery!.auth_token}` }),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  return text === '' ? null : JSON.parse(text);
}

async function serverGet(world: JourneyWorld, apiPath: string): Promise<unknown> {
  const discovery = readDiscovery(world);
  expect(discovery, 'server discovery record should exist').not.toBeNull();
  const response = await fetch(`${discovery!.base_url}${apiPath}`, {
    headers: {
      Accept: 'application/json',
      'X-Agentico-Client': 'local',
      ...(discovery!.auth_token === undefined
        ? {}
        : { Authorization: `Bearer ${discovery!.auth_token}` }),
    },
  });
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  return text === '' ? null : JSON.parse(text);
}

async function waitForServerPromptText(world: JourneyWorld, text: string): Promise<void> {
  await waitFor(
    async () => {
      try {
        const prompts = await serverGet(world, '/api/v1/prompts');
        return JSON.stringify(prompts).includes(text);
      } catch {
        return false;
      }
    },
    `server prompt snapshot containing ${text}`,
    30_000,
  );
}

test('packaged automatic review explains failures and retries without granting permission', async ({}, testInfo) => {
  const world = createWorld('review-recovery', {
    auth: { loggedIn: true, authMethod: 'oauth' },
    presetWorkspaceRoot: true,
    attentionProvider: true,
  });
  // A real provider boundary with deterministic review failure/recovery.
  createRepo(world, 'review-recovery-lab', { commit: true });
  const recoveryMarker = path.join(world.stubDir, 'review-recovers');
  const stub = fs.readFileSync(world.claudeStub, 'utf8');
  const hook = [
    'for arg in "$@"; do',
    '  if [ "$arg" = "--no-session-persistence" ]; then',
    `    if [ -f "${recoveryMarker}" ]; then`,
    `      echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ALLOW"}]}}'`,
    `      echo '{"type":"result","subtype":"success"}'`,
    '    else',
    `      echo '{"type":"result","subtype":"error","is_error":true,"result":"401 unauthorized SECRET"}'`,
    '    fi',
    '    exit 0',
    '  fi',
    'done',
  ].join('\n');
  fs.writeFileSync(
    world.claudeStub,
    stub.replace(
      'IFS= read -r _agentico_prompt || exit 1',
      `IFS= read -r _agentico_prompt || exit 1\n${hook}`,
    ),
  );
  fs.appendFileSync(world.configPath, '\ndefaults:\n  automatic_review_enabled: true\n');
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'review-recovery' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    await createFeatureViaForm(handle, {
      name: 'Automatic review recovery',
      description: 'Deterministic failure and recovery through the real permission API.',
      repoPatterns: [/review-recovery-lab/],
      waitForReady: true,
    });
    await handle.page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForAttentionItem(handle.page, 'perm-allow-once');
    let inbox = await openInbox(handle);
    let detail = await expandInboxItem(handle, inbox, /Permission/);
    await expect(detail.getByRole('region', { name: 'Automatic review status' })).toContainText(
      'authentication or authorization failed',
    );
    await detail.getByRole('button', { name: 'Allow once', exact: true }).click();
    await waitForAttentionMissing(handle.page, 'perm-allow-once');
    await waitForAttentionItem(handle.page, 'perm-stale');
    await closeInbox(handle.page);
    inbox = await openInbox(handle);
    detail = await expandInboxItem(handle, inbox, /Permission/);
    await expect(detail.getByRole('region', { name: 'Automatic review status' })).toContainText(
      'Automatic review paused',
    );
    await detail.getByRole('region', { name: 'Automatic review status' }).scrollIntoViewIfNeeded();
    await evidenceShot(handle, 'automatic-review-paused');
    await detail.getByRole('button', { name: 'Retry automatic review' }).click();
    await expect(detail.getByRole('button', { name: 'Retry automatic review' })).toBeEnabled();
    await expect(detail.getByRole('region', { name: 'Automatic review status' })).toContainText(
      'Automatic review could not approve this request',
    );
    await expect(detail.getByRole('region', { name: 'Automatic review status' })).toContainText(
      'authentication or authorization failed',
    );
    expect(
      (await handle.page.evaluate(() => window.agentico.getAttention())).items.some(
        (item) => item.id === 'perm-stale',
      ),
    ).toBe(true);
    expect(readProviderLog(world)).not.toContain('response:perm-stale:');
    await evidenceShot(handle, 'automatic-review-retry-failed');
    fs.writeFileSync(recoveryMarker, 'ready');
    await detail.getByRole('button', { name: 'Retry automatic review' }).click();
    await waitForAttentionMissing(handle.page, 'perm-stale');
    await waitForProviderLog(world, 'response:perm-stale:');
    persistAppLogs(handle, 'review-recovery');
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    await assertNoLeakedProcessesEventually(world);
    destroyWorld(world);
  }
});
