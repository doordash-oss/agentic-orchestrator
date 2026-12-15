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
 * The shared create form's Phase 9 rules: a previewed target, consent bound
 * to the server, root and name it was given for, one request per
 * activation, and recovery from a lost reply without assuming success.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CreateRepositoryForm, childNameProblem, type CreateConsentTarget } from './createViews';
import {
  createRepositoryResult,
  installAgenticoMock,
  readySnapshot,
  type AgenticoMock,
} from '../test/agenticoMock';
import type { ConnectionState, CreateRepositoryResult, RepositoryState } from '../../../shared/ipc';

afterEach(cleanup);

let mock: AgenticoMock;

function connection(serverKey: string): ConnectionState {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Connected.',
    ownership: 'external',
    kind: 'local',
    serverKey,
    serverName: 'local server',
  };
}

const roots = [
  { path: '/work/a', valid: true, cloneEligible: true },
  { path: '/work/b', valid: true, cloneEligible: true },
];

function lost(): Error {
  return Object.assign(new Error('lost'), {
    canonical: {
      code: 'E_REQUEST_TIMEOUT',
      class: 'warning',
      title: 'Request timed out',
      summary: 'The server did not answer in time.',
    },
  });
}

function renderForm(
  props: Partial<Parameters<typeof CreateRepositoryForm>[0]> = {},
  serverKey = 'local-1',
) {
  const onCreate =
    props.onCreate ??
    vi.fn((): Promise<CreateRepositoryResult> => Promise.resolve(createRepositoryResult()));
  const view = render(
    <CreateRepositoryForm
      workspaceRoots={roots}
      connection={connection(serverKey)}
      idPrefix="t"
      onCreate={onCreate}
      {...props}
    />,
  );
  return { view, onCreate };
}

beforeEach(() => {
  mock = installAgenticoMock({ readiness: readySnapshot({ workspaceRoots: roots }) });
});

describe('child name rules', () => {
  it.each([
    ['', /required/],
    ['.', /single new folder name/],
    ['..', /single new folder name/],
    ['a/b', /single new folder name/],
    ['-x', /single new folder name/],
    ['x'.repeat(129), /128 characters/],
  ])('refuses %j', (name, message) => {
    expect(childNameProblem(name)).toMatch(message);
  });

  it('accepts a plain name', () => {
    expect(childNameProblem('widget')).toBeNull();
  });
});

describe('CreateRepositoryForm', () => {
  it('previews the server and full path and explains an existing destination at the field', async () => {
    const user = userEvent.setup();
    const existing = {
      name: 'taken',
      path: '/work/a/taken',
      valid: true,
      featureReady: true,
    } as RepositoryState;
    const { onCreate } = renderForm({ repositories: [existing] });
    await user.type(screen.getByLabelText('Repository folder name'), 'taken');
    expect(screen.getByText(/Will create at/)).toHaveTextContent(
      'Will create at /work/a/taken on this computer (local server).',
    );
    await user.click(screen.getByRole('checkbox', { name: /initial empty commit/i }));
    await user.click(screen.getByRole('button', { name: 'Create repository' }));
    expect(screen.getByText(/Something already exists at \/work\/a\/taken/)).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Repository folder name')).toHaveValue('taken');
  });

  it('starts unchecked and clears the acknowledgment when the name or root changes', async () => {
    const user = userEvent.setup();
    renderForm();
    const consent = screen.getByRole('checkbox', { name: /initial empty commit/i });
    expect(consent).not.toBeChecked();
    await user.type(screen.getByLabelText('Repository folder name'), 'widget');
    await user.click(consent);
    expect(consent).toBeChecked();
    await user.type(screen.getByLabelText('Repository folder name'), 's');
    expect(consent).not.toBeChecked();
    // Returning to the original name does not bring it back.
    await user.type(screen.getByLabelText('Repository folder name'), '{Backspace}');
    expect(consent).not.toBeChecked();
    await user.click(consent);
    await user.selectOptions(screen.getByLabelText('Destination root'), '/work/b');
    expect(consent).not.toBeChecked();
  });

  it('clears the acknowledgment when the server changes', async () => {
    const user = userEvent.setup();
    const { view, onCreate } = renderForm();
    await user.type(screen.getByLabelText('Repository folder name'), 'widget');
    await user.click(screen.getByRole('checkbox', { name: /initial empty commit/i }));
    view.rerender(
      <CreateRepositoryForm
        workspaceRoots={roots}
        connection={connection('other')}
        idPrefix="t"
        onCreate={onCreate}
      />,
    );
    expect(screen.getByRole('checkbox', { name: /initial empty commit/i })).not.toBeChecked();
  });

  it('restores an acknowledgment only for the same server and target', () => {
    const restored: CreateConsentTarget = {
      serverKey: 'local-1',
      rootPath: '/work/b',
      destination: 'widget',
    };
    renderForm({ restoredConsent: restored });
    expect(screen.getByLabelText('Repository folder name')).toHaveValue('widget');
    expect(screen.getByLabelText('Destination root')).toHaveValue('/work/b');
    expect(screen.getByRole('checkbox', { name: /initial empty commit/i })).toBeChecked();
    cleanup();
    renderForm({ restoredConsent: { ...restored, serverKey: 'elsewhere' } });
    expect(screen.getByRole('checkbox', { name: /initial empty commit/i })).not.toBeChecked();
  });

  it('sends one request per activation even on a fast double click', async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const onCreate = vi.fn(
      () =>
        new Promise<CreateRepositoryResult>((resolve) => {
          release = () => resolve(createRepositoryResult());
        }),
    );
    renderForm({ onCreate });
    await user.type(screen.getByLabelText('Repository folder name'), 'widget');
    await user.click(screen.getByRole('checkbox', { name: /initial empty commit/i }));
    await user.dblClick(screen.getByRole('button', { name: 'Create repository' }));
    expect(onCreate).toHaveBeenCalledTimes(1);
    release?.();
    await waitFor(() => expect(screen.getByLabelText('Repository folder name')).toHaveValue(''));
  });

  it('after a lost reply offers a possible match for manual selection and never selects it', async () => {
    const user = userEvent.setup();
    const match = {
      name: 'widget',
      path: '/work/a/widget',
      valid: true,
      featureReady: true,
    } as RepositoryState;
    mock.api.getReadiness.mockResolvedValue(
      readySnapshot({ workspaceRoots: roots, repositories: [match] }),
    );
    const onPossibleMatch = vi.fn();
    const onReadinessChanged = vi.fn();
    const onUncertain = vi.fn();
    const onCreate = vi.fn(() => Promise.reject(lost()));
    renderForm({ onCreate, onPossibleMatch, onReadinessChanged, onUncertain });
    await user.type(screen.getByLabelText('Repository folder name'), 'widget');
    await user.click(screen.getByRole('checkbox', { name: /initial empty commit/i }));
    await user.click(screen.getByRole('button', { name: 'Create repository' }));
    expect(await screen.findByText(/Possible match/)).toHaveTextContent(/can’t prove/);
    expect(onReadinessChanged).toHaveBeenCalled();
    expect(onUncertain).toHaveBeenCalledTimes(1);
    expect(onPossibleMatch).not.toHaveBeenCalled();
    // The form keeps what was sent.
    expect(screen.getByLabelText('Repository folder name')).toHaveValue('widget');
    await user.click(screen.getByRole('button', { name: 'Select widget' }));
    expect(onPossibleMatch).toHaveBeenCalledWith(match);
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('after a lost reply with no candidate offers a deliberate retry with the same key', async () => {
    const user = userEvent.setup();
    mock.api.getReadiness.mockResolvedValue(
      readySnapshot({ workspaceRoots: roots, repositories: [] }),
    );
    const onCreate = vi
      .fn<
        (
          input: Parameters<Parameters<typeof CreateRepositoryForm>[0]['onCreate']>[0],
        ) => Promise<CreateRepositoryResult>
      >()
      .mockRejectedValueOnce(lost())
      .mockResolvedValueOnce(createRepositoryResult({ repoKey: 'widget' }));
    renderForm({ onCreate });
    await user.type(screen.getByLabelText('Repository folder name'), 'widget');
    await user.click(screen.getByRole('checkbox', { name: /initial empty commit/i }));
    await user.click(screen.getByRole('button', { name: 'Create repository' }));
    const retry = await screen.findByRole('button', { name: 'Try again with the same request' });
    // Nothing is resent automatically.
    expect(onCreate).toHaveBeenCalledTimes(1);
    await user.click(retry);
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect(onCreate.mock.calls[1]?.[0]).toEqual(onCreate.mock.calls[0]?.[0]);
  });

  it('when the check itself fails, says so and offers Check again', async () => {
    const user = userEvent.setup();
    mock.api.getReadiness.mockRejectedValueOnce(lost());
    renderForm({ onCreate: vi.fn(() => Promise.reject(lost())) });
    await user.type(screen.getByLabelText('Repository folder name'), 'widget');
    await user.click(screen.getByRole('checkbox', { name: /initial empty commit/i }));
    await user.click(screen.getByRole('button', { name: 'Create repository' }));
    expect(await screen.findByText(/couldn’t read the current repositories/)).toBeInTheDocument();
    mock.api.getReadiness.mockResolvedValueOnce(
      readySnapshot({ workspaceRoots: roots, repositories: [] }),
    );
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(
      await screen.findByRole('button', { name: 'Try again with the same request' }),
    ).toBeInTheDocument();
  });
});
