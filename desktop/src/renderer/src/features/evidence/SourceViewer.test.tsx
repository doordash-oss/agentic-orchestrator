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

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { SourceViewer, type SourceViewerSource } from './SourceViewer';
import { createPositionStore, type SourcePositionStore } from './sourcePaging';

const FEATURE = 'abcd1234ef567890';
const PAGE = 65_536;

interface ContentRequest {
  featureId: string;
  runNumber: number;
  artifactId?: string;
  logId?: string;
  offset?: number;
  limit?: number;
}

/** Serves byte windows of a file of `size` bytes; text names the window. */
function serveFile(size: number, id: string) {
  return (request: ContentRequest) => {
    const offset = request.offset ?? 0;
    const limit = request.limit ?? PAGE;
    return Promise.resolve({
      id,
      offset,
      limit,
      size,
      text: `window ${offset}`,
      truncated: offset + limit < size,
    });
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const artifact: SourceViewerSource = {
  kind: 'artifact',
  id: 'plan.md',
  label: 'plan.md',
  size: 210_000,
  modifiedAt: '2026-12-01T10:00:00Z',
};

const log: SourceViewerSource = {
  kind: 'log',
  id: 'agent',
  label: 'logs/agent.log',
  size: 210_000,
  modifiedAt: '2026-12-01T10:00:00Z',
};

let store: SourcePositionStore;

beforeEach(() => {
  store = createPositionStore(50);
});
afterEach(cleanup);

function viewer(source: SourceViewerSource, onClose = vi.fn()) {
  return (
    <SourceViewer
      serverKey="local"
      ownerLabel="Checkout redesign"
      featureId={FEATURE}
      runNumber={4}
      source={source}
      onClose={onClose}
      positionStore={store}
    />
  );
}

describe('SourceViewer', () => {
  it('names the viewer and shows owner, run, source, range and size', async () => {
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(210_000, 'plan.md'));
    render(viewer(artifact));

    const region = screen.getByRole('region', { name: 'Artifact viewer: plan.md' });
    expect(region).toBeVisible();
    expect(await screen.findByText('Bytes 0–65,536 of 210,000')).toBeVisible();
    expect(screen.getByText('Checkout redesign')).toBeVisible();
    expect(screen.getByText('Run 4')).toBeVisible();
    expect(screen.getByText('210,000 bytes (205.1 KB)')).toBeVisible();
    expect(screen.getByText('Beginning of file')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Earlier' })).toBeDisabled();
  });

  it('passes a 64 KiB limit on every read and pages Earlier/Later by bytes', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(210_000, 'plan.md'));
    render(viewer(artifact));
    await screen.findByText('window 0');

    for (const expected of [65_536, 131_072, 196_608]) {
      await user.click(screen.getByRole('button', { name: 'Later' }));
      await screen.findByText(`window ${expected}`);
    }
    expect(screen.getByText('End of file')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled();
    expect(screen.getByText('Bytes 196,608–210,000 of 210,000')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Earlier' }));
    await screen.findByText('window 131072');

    const calls = mock.api.getRunArtifactContent.mock.calls.map(
      ([request]) => request as ContentRequest,
    );
    expect(calls.map((request) => request.offset)).toEqual([0, 65_536, 131_072, 196_608, 131_072]);
    for (const request of calls) {
      expect(request).toMatchObject({ featureId: FEATURE, runNumber: 4, artifactId: 'plan.md' });
      expect(request.limit).toBe(PAGE);
    }
  });

  it('opens a log at its tail with Earlier enabled and an explicit end of file', async () => {
    const mock = installAgenticoMock();
    mock.api.getRunLogContent.mockImplementation(serveFile(210_000, 'agent'));
    render(viewer(log));
    await screen.findByText(`window ${210_000 - PAGE}`);
    expect(mock.api.getRunLogContent).toHaveBeenCalledWith({
      featureId: FEATURE,
      runNumber: 4,
      logId: 'agent',
      offset: 210_000 - PAGE,
      limit: PAGE,
    });
    expect(screen.getByRole('button', { name: 'Earlier' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled();
    expect(screen.getByText('End of file')).toBeVisible();
  });

  it('keeps the last section on a failed read and retries the same range', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent
      .mockImplementationOnce(serveFile(210_000, 'plan.md'))
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'read failed'))
      .mockImplementation(serveFile(210_000, 'plan.md'));
    render(viewer(artifact));
    await screen.findByText('window 0');

    await user.click(screen.getByRole('button', { name: 'Later' }));
    expect(await screen.findByText('read failed')).toBeVisible();
    expect(screen.getByText('window 0')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('window 65536');
    const calls = mock.api.getRunArtifactContent.mock.calls.map(
      ([request]) => request as ContentRequest,
    );
    expect(calls.map((request) => request.offset)).toEqual([0, 65_536, 65_536]);
    expect(calls[2]?.limit).toBe(PAGE);
  });

  it('drops an older response that resolves after a newer one', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    const earlier = deferred<unknown>();
    const later = deferred<unknown>();
    mock.api.getRunArtifactContent
      .mockImplementationOnce(serveFile(210_000, 'plan.md'))
      .mockImplementationOnce(serveFile(210_000, 'plan.md'))
      .mockImplementationOnce(() => earlier.promise)
      .mockImplementationOnce(() => later.promise);
    render(viewer(artifact));
    await screen.findByText('window 0');
    await user.click(screen.getByRole('button', { name: 'Later' }));
    await screen.findByText('window 65536');

    await user.click(screen.getByRole('button', { name: 'Earlier' }));
    await user.click(screen.getByRole('button', { name: 'Later' }));
    const window = { id: 'plan.md', limit: PAGE, size: 210_000, truncated: true };
    await act(async () => {
      later.resolve({ ...window, offset: 131_072, text: 'newer' });
      await later.promise;
    });
    await act(async () => {
      earlier.resolve({ ...window, offset: 0, text: 'older' });
      await earlier.promise;
    });
    expect(screen.getByText('newer')).toBeVisible();
    expect(screen.queryByText('older')).toBeNull();
    expect(screen.getByText('Bytes 131,072–196,608 of 210,000')).toBeVisible();
  });

  it('drops a response that arrives after unmount', async () => {
    const mock = installAgenticoMock();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    mock.api.getRunArtifactContent
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const view = render(viewer(artifact));
    // Close and reopen the same source: the first body's request is retired.
    view.unmount();
    render(viewer(artifact));
    await act(async () => {
      second.resolve({
        id: 'plan.md',
        offset: 0,
        limit: PAGE,
        size: 210_000,
        text: 'newer',
        truncated: true,
      });
      await second.promise;
    });
    await act(async () => {
      first.resolve({
        id: 'plan.md',
        offset: 0,
        limit: PAGE,
        size: 210_000,
        text: 'older',
        truncated: true,
      });
      await first.promise;
    });
    expect(screen.getByText('newer')).toBeVisible();
    expect(screen.queryByText('older')).toBeNull();
  });

  it('never shows text answered for a different source id', async () => {
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(210_000, 'other.md'));
    render(viewer(artifact));
    expect(await screen.findByText('Source changed')).toBeVisible();
    expect(screen.queryByText('window 0')).toBeNull();
  });

  it('resumes the last range and scroll position of an unchanged file', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(210_000, 'plan.md'));
    const first = render(viewer(artifact));
    await screen.findByText('window 0');
    await user.click(screen.getByRole('button', { name: 'Later' }));
    const content = await screen.findByText('window 65536');
    content.scrollTop = 120;
    fireEvent.scroll(content);
    first.unmount();

    render(viewer(artifact));
    const resumed = await screen.findByText('window 65536');
    expect(resumed.scrollTop).toBe(120);
    const offsets = mock.api.getRunArtifactContent.mock.calls.map(
      ([request]) => (request as ContentRequest).offset,
    );
    expect(offsets).toEqual([0, 65_536, 65_536]);
  });

  it('opens from the start when the remembered file changed', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(210_000, 'plan.md'));
    const first = render(viewer(artifact));
    await screen.findByText('window 0');
    await user.click(screen.getByRole('button', { name: 'Later' }));
    await screen.findByText('window 65536');
    first.unmount();

    mock.api.getRunArtifactContent.mockImplementation(serveFile(220_000, 'plan.md'));
    render(viewer({ ...artifact, size: 220_000, modifiedAt: '2026-12-02T00:00:00Z' }));
    await screen.findByText('window 0');
  });

  it('reports log growth without moving the section and fetches the tail on Latest', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getRunLogContent.mockImplementation(serveFile(210_000, 'agent'));
    const view = render(viewer(log));
    await screen.findByText(`window ${210_000 - PAGE}`);

    mock.api.getRunLogContent.mockImplementation(serveFile(230_480, 'agent'));
    view.rerender(viewer({ ...log, size: 230_480, modifiedAt: '2026-12-01T10:05:00Z' }));
    expect(await screen.findByText(/Log grew by 20\.0 KB/)).toBeVisible();
    expect(screen.getByText(`window ${210_000 - PAGE}`)).toBeVisible();
    expect(mock.api.getRunLogContent).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Latest' }));
    await screen.findByText(`window ${230_480 - PAGE}`);
    expect(screen.queryByText(/Log grew by/)).toBeNull();
  });

  it('marks a rewritten artifact out of date and suspends paging', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(210_000, 'plan.md'));
    const view = render(viewer(artifact));
    await screen.findByText('window 0');

    view.rerender(viewer({ ...artifact, modifiedAt: '2026-12-01T11:00:00Z' }));
    expect(await screen.findByText(/Out of date/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Earlier' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Reload from start' }));
    await screen.findByText('window 0');
    expect(screen.queryByText(/Out of date/)).toBeNull();
    expect(mock.api.getRunArtifactContent).toHaveBeenCalledTimes(2);
  });

  it('renders hostile markup inert and strips terminal escapes', async () => {
    const mock = installAgenticoMock();
    mock.api.getRunLogContent.mockResolvedValue({
      id: 'agent',
      offset: 0,
      limit: PAGE,
      size: 80,
      text: 'before <img src=x onerror=alert(1)> \u001b]8;;http://evil\u0007link\u001b]8;;\u0007 \u001b[31mred\u001b[0m',
      truncated: false,
    });
    const { container } = render(viewer({ ...log, size: 80 }));
    const content = await screen.findByText(/before/);
    expect(content.tagName).toBe('PRE');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(content.textContent).toBe('before <img src=x onerror=alert(1)> link red');
    expect(content).toHaveAttribute('tabindex', '0');
  });

  it('shows the empty and unavailable states', async () => {
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(0, 'plan.md'));
    const view = render(viewer({ ...artifact, size: 0 }));
    expect(await screen.findByText('This artifact is empty.')).toBeVisible();
    view.unmount();

    render(viewer({ ...artifact, id: 'gone.bin', label: 'gone.bin', contentAvailable: false }));
    expect(screen.getByText('Content unavailable.')).toBeVisible();
    expect(mock.api.getRunArtifactContent).toHaveBeenCalledTimes(1);
  });

  it('calls onClose on Escape and on Close', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getRunArtifactContent.mockImplementation(serveFile(210_000, 'plan.md'));
    const onClose = vi.fn();
    render(viewer(artifact, onClose));
    const content = await screen.findByText('window 0');
    content.focus();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
