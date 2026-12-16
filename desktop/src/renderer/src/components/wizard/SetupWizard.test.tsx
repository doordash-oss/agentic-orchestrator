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

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeReadinessSnapshot } from '../../../../shared/ipc';
import {
  installAgenticoMock,
  ipcError,
  readySnapshot,
  unreadySnapshot,
} from '../../test/agenticoMock';
import { matchMediaState } from '../../test/setup';
import { SetupWizard } from './SetupWizard';

beforeEach(() => {
  matchMediaState.darkScheme = true;
  matchMediaState.reducedMotion = false;
});

/** Renders the wizard the way the gate does: snapshot state fed by actions. */
function Harness({ initial }: { initial: RuntimeReadinessSnapshot }) {
  const [snapshot, setSnapshot] = useState(initial);
  return <SetupWizard snapshot={snapshot} onSnapshot={setSnapshot} />;
}

/** Providers satisfied, models still outstanding. */
const modelsStep = () =>
  unreadySnapshot({ providers: [{ name: 'claude', installed: true, ready: true }] });

/** The provider list item that names the given provider. */
const providerRow = (name: string): HTMLElement =>
  screen.getAllByRole('listitem').find((item) => within(item).queryByText(name) !== null)!;

describe('SetupWizard provider step', () => {
  it('renders server-reported executable, version, and authentication state per provider', async () => {
    installAgenticoMock();
    render(<Harness initial={unreadySnapshot()} />);

    const claude = screen.getByText('claude').closest('li')!;
    expect(within(claude).getByText('installed')).toBeInTheDocument();
    expect(within(claude).getByText('2.1.0')).toBeInTheDocument();
    expect(within(claude).getByText('not signed in')).toBeInTheDocument();
    expect(within(claude).getByText(/needs attention/i)).toBeInTheDocument();

    const codex = screen.getByText('codex').closest('li')!;
    expect(within(codex).getByText('not found')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('group', { name: /setup progress/i })).toBeInTheDocument(),
    );
  });

  it('shows the provider CLI remediation as copyable code and announces the copy', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    render(<Harness initial={unreadySnapshot()} />);

    expect(screen.getByText('claude login')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /copy the claude command/i }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/copied the claude command/i),
    );
    await expect(window.navigator.clipboard.readText()).resolves.toBe('claude login');
  });

  it('"Check again" refreshes from the server and advances to the derived step', async () => {
    const mock = installAgenticoMock();
    mock.api.refreshRuntimeReadiness.mockResolvedValue(modelsStep());
    render(<Harness initial={unreadySnapshot()} />);

    await userEvent.click(screen.getByRole('button', { name: /check again/i }));
    expect(mock.api.refreshRuntimeReadiness).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: /model availability/i })).toBeInTheDocument(),
    );
  });

  it('moves focus to a safe error region when the recheck fails', async () => {
    const mock = installAgenticoMock();
    mock.api.refreshRuntimeReadiness.mockRejectedValue(
      ipcError('E_NOT_CONNECTED', 'The app is not connected to an Agentico runtime.'),
    );
    render(<Harness initial={unreadySnapshot()} />);

    await userEvent.click(screen.getByRole('button', { name: /check again/i }));
    // The step error renders as a compact ErrorSurface that takes focus;
    // the provider rows' issue surfaces stay unfocused alerts.
    await waitFor(() => expect(document.activeElement).toHaveAttribute('role', 'alert'));
    expect(document.activeElement).toHaveTextContent('E_NOT_CONNECTED');
    expect(document.activeElement).toHaveFocus();
    // The step and its retry action remain actionable.
    expect(screen.getByRole('button', { name: /check again/i })).toBeEnabled();
  });

  it('shows endpoint reachability and its advisory warning on the provider row', () => {
    installAgenticoMock();
    const snapshot = unreadySnapshot();
    const claude = snapshot.providers[0]!;
    render(
      <Harness
        initial={{
          ...snapshot,
          providers: [
            {
              ...claude,
              endpointReachable: false,
              warning: {
                code: 'provider_endpoint_unreachable',
                class: 'warning',
                title: 'Provider endpoint unreachable',
                summary:
                  'Provider endpoint gw.example.team (claude) is unreachable; claude sessions will fail until it can be reached.',
              },
            },
          ],
        }}
      />,
    );

    const row = screen.getByText('claude').closest('li')!;
    expect(within(row).getByText('unreachable')).toBeInTheDocument();
    const warning = within(row).getByRole('status');
    expect(within(warning).getByText('provider_endpoint_unreachable')).toBeInTheDocument();
    expect(within(warning).getByText('Provider endpoint unreachable')).toBeInTheDocument();
  });

  it('renders each provider issue through a compact ErrorSurface with the code tag', () => {
    installAgenticoMock();
    render(<Harness initial={unreadySnapshot()} />);

    expect(
      within(within(providerRow('claude')).getByRole('alert')).getByText('unauthenticated'),
    ).toBeInTheDocument();
    expect(
      within(within(providerRow('codex')).getByRole('alert')).getByText('missing_executable'),
    ).toBeInTheDocument();
  });

  it('copies the missing-executable install command from the provider surface', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    render(<Harness initial={unreadySnapshot()} />);

    await user.click(screen.getByRole('button', { name: /copy the codex command/i }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/copied the codex command/i),
    );
    await expect(window.navigator.clipboard.readText()).resolves.toBe(
      'npm install -g @openai/codex',
    );
  });

  it('renders an actionable empty state when the server reports no providers', () => {
    installAgenticoMock();
    render(<Harness initial={unreadySnapshot({ providers: [] })} />);
    expect(screen.getByText(/reported no providers/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /check again/i })).toBeEnabled();
  });
});

describe('SetupWizard cross-cutting a11y and presentation', () => {
  it('is operable keyboard-only: tab order reaches help, copy, and check again', async () => {
    const mock = installAgenticoMock();
    mock.api.refreshRuntimeReadiness.mockResolvedValue(unreadySnapshot());
    const user = userEvent.setup();
    render(<Harness initial={unreadySnapshot()} />);

    await user.tab();
    expect(screen.getByRole('button', { name: /hide help/i })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: /copy the claude command/i })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: /copy the codex command/i })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: /check again/i })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(mock.api.refreshRuntimeReadiness).toHaveBeenCalledTimes(1);
  });

  it('announces action outcomes via a polite live region', async () => {
    installAgenticoMock();
    render(<Harness initial={unreadySnapshot()} />);
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
  });

  it('renders the setup progress rail track with the current step marked', () => {
    installAgenticoMock();
    render(<Harness initial={unreadySnapshot()} />);
    const track = screen.getByRole('group', { name: 'Setup progress' });
    expect(within(track).getByRole('listitem', { name: 'Providers, current' })).toHaveAttribute(
      'aria-current',
      'step',
    );
  });

  it('pairs the provider status glyph with text and hides the glyph from assistive tech', () => {
    installAgenticoMock();
    render(<Harness initial={unreadySnapshot()} />);
    const claude = providerRow('claude');
    expect(within(claude).getByText(/needs attention/i)).toBeVisible();
    expect(within(claude).getByText('✕')).toHaveAttribute('aria-hidden', 'true');
  });

  it('collapses help text and persists only the presentation preference', async () => {
    const mock = installAgenticoMock();
    render(<Harness initial={unreadySnapshot()} />);

    expect(screen.getByText(/provider clis on the connected server/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /hide help/i }));
    expect(screen.queryByText(/provider clis on the connected server/i)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        wizard: { collapsedHelp: true },
      }),
    );
  });

  it('tolerates corrupt or unavailable local preferences with defaults', async () => {
    const mock = installAgenticoMock();
    mock.api.getSettings.mockRejectedValue(ipcError('E_INTERNAL', 'settings unavailable'));
    render(<Harness initial={unreadySnapshot()} />);
    // Wizard still renders from the authoritative snapshot with default help.
    expect(await screen.findByRole('heading', { name: /set up agentico/i })).toBeInTheDocument();
    expect(screen.getByText(/provider clis on the connected server/i)).toBeInTheDocument();
  });

  it('surfaces an invalid configuration as a blocking ErrorSurface with remediation', () => {
    installAgenticoMock();
    render(
      <Harness
        initial={readySnapshot({
          ready: false,
          configuration: {
            valid: false,
            issue: {
              code: 'invalid_configuration',
              class: 'blocking',
              title: 'Invalid configuration',
              summary: 'config.yaml is unreadable.',
              remediation: { hint: 'Fix config.yaml in the runtime directory.' },
            },
          },
        })}
      />,
    );
    const banner = screen.getByRole('alert');
    expect(within(banner).getByText('invalid_configuration')).toBeInTheDocument();
    expect(banner).toHaveTextContent('Invalid configuration');
    expect(banner).toHaveTextContent(/config\.yaml is unreadable/i);
    expect(banner).toHaveTextContent(/fix config\.yaml/i);
  });
});

describe('SetupWizard repair guidance', () => {
  it('says commands run on this computer for a local server', () => {
    installAgenticoMock();
    render(
      <SetupWizard
        snapshot={unreadySnapshot()}
        onSnapshot={() => {}}
        server={{ kind: 'local', name: 'studio' }}
      />,
    );
    expect(
      screen.getByText(/in a terminal on this computer, as the same account and environment/i),
    ).toHaveTextContent('“studio”');
  });

  it('names the remote host, not this computer, for a remote server', () => {
    installAgenticoMock();
    render(
      <SetupWizard
        snapshot={unreadySnapshot()}
        onSnapshot={() => {}}
        server={{ kind: 'remote', name: 'build-box' }}
      />,
    );
    expect(
      screen.getByText(/on the remote host that runs “build-box”, not on this computer/i),
    ).toBeVisible();
  });

  it('reveals the exact remedy as selected text when the clipboard refuses, never running it', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    render(<Harness initial={unreadySnapshot()} />);
    vi.spyOn(window.navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));

    await user.click(screen.getByRole('button', { name: /copy the claude command/i }));

    const manual = await screen.findByRole('textbox', { name: /the claude command/i });
    expect(manual).toHaveValue('claude login');
    expect(manual).toHaveAttribute('readonly');
    expect(manual).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent(/copy failed/i);
    expect(mock.api.refreshRuntimeReadiness).not.toHaveBeenCalled();
  });

  it('explains model availability when none are reported, with the reason', () => {
    installAgenticoMock();
    render(
      <Harness
        initial={unreadySnapshot({
          providers: [{ name: 'claude', installed: true, ready: true }],
          models: { available: false },
          issues: [],
        })}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Model availability' })).toBeVisible();
    expect(screen.getByText(/has not discovered any from your ready providers/i)).toBeVisible();
  });

  it('explains what remains on Finish when the runtime is still unready', () => {
    installAgenticoMock();
    render(
      <Harness
        initial={readySnapshot({
          ready: false,
          issues: [
            {
              code: 'not_ready',
              class: 'needs_action',
              title: 'Runtime not ready',
              summary: 'The scheduler is still starting.',
            },
          ],
        })}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Almost there' })).toBeVisible();
    expect(screen.getByText(/still reports the issues below/i)).toBeVisible();
    expect(screen.getByText('The scheduler is still starting.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('shows the configuration remedy beside the step it blocks', () => {
    installAgenticoMock();
    render(
      <Harness
        initial={readySnapshot({
          ready: false,
          configuration: {
            valid: false,
            issue: {
              code: 'invalid_configuration',
              class: 'blocking',
              title: 'Invalid configuration',
              summary: 'config.yaml is unreadable.',
              remediation: { hint: 'Fix config.yaml in the runtime directory.' },
            },
          },
        })}
      />,
    );
    expect(screen.getByText(/configuration issue above still keeps the server/i)).toBeVisible();
    expect(screen.getByText(/fix config\.yaml/i)).toBeVisible();
  });
});

describe('SetupWizard Check again', () => {
  it('sends one request however often it is pressed, keeping the last result identified', async () => {
    const mock = installAgenticoMock();
    let resolve!: (snapshot: RuntimeReadinessSnapshot) => void;
    mock.api.refreshRuntimeReadiness.mockReturnValue(
      new Promise<RuntimeReadinessSnapshot>((res) => {
        resolve = res;
      }),
    );
    const user = userEvent.setup();
    render(
      <SetupWizard snapshot={unreadySnapshot()} onSnapshot={() => {}} checkedAt={Date.now()} />,
    );
    expect(screen.getByText(/last checked/i)).toBeVisible();

    const button = screen.getByRole('button', { name: 'Check again' });
    await user.click(button);
    await user.click(button);
    await user.keyboard('{Enter}');

    expect(mock.api.refreshRuntimeReadiness).toHaveBeenCalledTimes(1);
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    // The label stays steady; progress is spoken and the old result is marked.
    expect(button).toHaveTextContent('Check again');
    expect(screen.getByRole('status')).toHaveTextContent(/checking runtime readiness/i);
    expect(screen.getByText(/showing the previous result/i)).toBeVisible();
    // The provider rows from the last result stay until replaced.
    expect(providerRow('claude')).toBeVisible();

    resolve(modelsStep());
    await waitFor(() => expect(button).not.toHaveAttribute('aria-busy'));
    expect(screen.queryByText(/showing the previous result/i)).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/readiness rechecked/i),
    );
  });

  it('focuses the new step heading when the result arrives while focus is in setup', async () => {
    const mock = installAgenticoMock();
    mock.api.refreshRuntimeReadiness.mockResolvedValue(modelsStep());
    const user = userEvent.setup();
    render(<Harness initial={unreadySnapshot()} />);

    await user.click(screen.getByRole('button', { name: 'Check again' }));

    const heading = await screen.findByRole('heading', { name: 'Model availability' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('status')).toHaveTextContent(/readiness rechecked/i);
  });

  it('leaves focus alone when the user moved out of setup before the result', async () => {
    const mock = installAgenticoMock();
    let resolve!: (snapshot: RuntimeReadinessSnapshot) => void;
    mock.api.refreshRuntimeReadiness.mockReturnValue(
      new Promise<RuntimeReadinessSnapshot>((res) => {
        resolve = res;
      }),
    );
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Elsewhere</button>
        <Harness initial={unreadySnapshot()} />
      </>,
    );
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    elsewhere.focus();

    resolve(modelsStep());
    await screen.findByRole('heading', { name: 'Model availability' });
    expect(elsewhere).toHaveFocus();
  });
});

describe('SetupWizard help preference', () => {
  it('keeps a toggle made before the saved preference loads', async () => {
    const mock = installAgenticoMock();
    let resolveSettings!: (value: unknown) => void;
    const settings = (await window.agentico.getSettings()) as Awaited<
      ReturnType<typeof window.agentico.getSettings>
    >;
    mock.api.getSettings.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSettings = res;
        }),
    );
    const user = userEvent.setup();
    render(<Harness initial={unreadySnapshot()} />);
    await user.click(screen.getByRole('button', { name: 'Hide help' }));
    resolveSettings({ ...settings, wizard: { ...settings.wizard, collapsedHelp: false } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show help' })).toBeVisible());
  });

  it('never blocks setup when the preference cannot be saved', async () => {
    const mock = installAgenticoMock();
    mock.api.updateSettings.mockRejectedValue(ipcError('E_INTERNAL', 'disk full'));
    const user = userEvent.setup();
    render(<SetupWizard host="sheet" snapshot={unreadySnapshot()} onSnapshot={() => {}} />);
    const sheet = screen.getByRole('dialog', { name: 'Set up Agentico' });
    await user.click(within(sheet).getByRole('button', { name: 'Hide help' }));
    expect(within(sheet).getByRole('button', { name: 'Show help' })).toBeVisible();
    expect(within(sheet).getByRole('button', { name: 'Check again' })).toBeEnabled();
  });
});
