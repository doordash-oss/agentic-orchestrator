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

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AttentionItem } from '../../../../shared/ipc';
import { RequestSequenceHeader, useRequestSequence, type RoutedRequest } from './RequestSequence';
import { currentResult } from './attentionRead';

afterEach(cleanup);

function permission(id: string, second: number, featureId = 'feature-1'): AttentionItem {
  return {
    kind: 'permission',
    id,
    featureId,
    toolName: 'Bash',
    summary: `command ${id}`,
    waitingSince: `2026-01-01T00:00:0${second}Z`,
  };
}

const A = permission('a', 1);
const B = permission('b', 2);
const C = permission('c', 3);
const OTHER = permission('x', 4, 'feature-2');

let setItemsFromTest: (items: AttentionItem[]) => void = () => {};
let answerFromTest: (answered: AttentionItem, latest: AttentionItem[]) => void = () => {};

function Harness({
  initial,
  routed = null,
  answeredAction,
}: {
  initial: AttentionItem[];
  routed?: RoutedRequest | null;
  answeredAction?: React.ReactNode;
}) {
  const [items, setItems] = useState(initial);
  setItemsFromTest = setItems;
  const owner = items.filter((item) => 'featureId' in item && item.featureId === 'feature-1');
  const sequence = useRequestSequence(owner, routed);
  answerFromTest = (answered, latest) => {
    sequence.beginAnswer(answered);
    setItems(latest);
    sequence.afterAnswer(answered, currentResult(latest));
  };
  return (
    <section aria-label="Agent request">
      <RequestSequenceHeader
        state={sequence}
        outcomeAction={answeredAction}
        answeredAction={answeredAction}
      >
        {sequence.active === undefined ? null : (
          <button type="button">Allow {sequence.active.id}</button>
        )}
      </RequestSequenceHeader>
      <button type="button">Elsewhere</button>
    </section>
  );
}

describe('request sequence', () => {
  it('shows one form, a picker with the position, and no other owner', () => {
    render(<Harness initial={[A, B, C, OTHER]} />);
    const picker = screen.getByRole('navigation', { name: 'Waiting requests' });
    expect(within(picker).getAllByRole('button')).toHaveLength(3);
    expect(picker).toHaveTextContent('1 of 3');
    expect(screen.getAllByRole('button', { name: /^Allow/ })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('command a');
  });

  it('opens a routed non-first request and focuses its heading', async () => {
    render(<Harness initial={[A, B, C]} routed={{ requestId: 1, attentionId: 'b' }} />);
    const heading = screen.getByRole('heading', { level: 3 });
    expect(heading).toHaveTextContent('command b');
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('navigation')).toHaveTextContent('2 of 3');
  });

  it('never lands on a different kind that shares the routed id', async () => {
    const question: AttentionItem = {
      kind: 'questions',
      id: 'b',
      featureId: 'feature-1',
      waitingSince: '2026-01-01T00:00:05Z',
      questions: [
        { index: 1, question: 'Which?', header: 'Which?', multiSelect: false, options: [] },
      ],
    };
    render(
      <Harness
        initial={[A, B, question]}
        routed={{ requestId: 1, attentionId: 'b', attentionKind: 'questions' }}
      />,
    );
    const heading = screen.getByRole('heading', { level: 3 });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(heading).toHaveTextContent('Question: Which');
    expect(screen.getByRole('navigation')).toHaveTextContent('3 of 3');
  });

  it('leaves focus in the form when routed again to the request already being worked on', async () => {
    const view = render(
      <Harness initial={[A, B, C]} routed={{ requestId: 1, attentionId: 'b' }} />,
    );
    await waitFor(() => expect(screen.getByRole('heading', { level: 3 })).toHaveFocus());
    const allow = screen.getByRole('button', { name: 'Allow b' });
    allow.focus();
    view.rerender(<Harness initial={[A, B, C]} routed={{ requestId: 2, attentionId: 'b' }} />);
    await act(async () => {});
    expect(allow).toHaveFocus();
    expect(screen.getByRole('navigation')).toHaveTextContent('2 of 3');
  });

  it('explains a missing target instead of opening the first request', async () => {
    render(<Harness initial={[A, C]} routed={{ requestId: 1, attentionId: 'b' }} />);
    const outcome = screen.getByText('The request you chose is no longer waiting.');
    await waitFor(() => expect(outcome).toHaveFocus());
    expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull();
    // The reader picks deliberately.
    await userEvent.click(screen.getByRole('button', { name: /^2\. Permission/ }));
    expect(screen.getByRole('button', { name: 'Allow c' })).toBeVisible();
  });

  it('keeps the selection through arrivals and reorderings', async () => {
    render(<Harness initial={[A, B]} />);
    await userEvent.click(screen.getByRole('button', { name: /^2\. Permission/ }));
    act(() => setItemsFromTest([permission('z', 0), A, B]));
    expect(screen.getByRole('button', { name: 'Allow b' })).toBeVisible();
    expect(screen.getByRole('navigation')).toHaveTextContent('3 of 3');
  });

  it('after answering B continues to C, then wraps to A, then shows the result', async () => {
    render(<Harness initial={[A, B, C, OTHER]} routed={{ requestId: 1, attentionId: 'b' }} />);
    act(() => answerFromTest(B, [A, C, OTHER]));
    await waitFor(() => expect(screen.getByRole('heading', { level: 3 })).toHaveFocus());
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('command c');

    act(() => answerFromTest(C, [A, OTHER]));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('command a'),
    );

    act(() => answerFromTest(A, [OTHER]));
    // Another feature still waits; this owner's result takes focus.
    const result = await screen.findByText(/Nothing else is waiting here/);
    await waitFor(() => expect(result).toHaveFocus());
  });

  it('offers the answered-action beside the next request and the result, never before an answer', async () => {
    const back = <button type="button">Return to diff</button>;
    render(
      <Harness
        initial={[A, B, C]}
        routed={{ requestId: 1, attentionId: 'a' }}
        answeredAction={back}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Return to diff' })).toBeNull();
    act(() => answerFromTest(A, [B, C]));
    const heading = screen.getByRole('heading', { level: 3 });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(heading).toHaveTextContent('command b');
    // Offered, but focus stays on the next request's heading.
    expect(screen.getByRole('button', { name: 'Return to diff' })).toBeVisible();
    act(() => answerFromTest(B, [C]));
    act(() => answerFromTest(C, []));
    const result = await screen.findByText(/Nothing else is waiting here/);
    await waitFor(() => expect(result).toHaveFocus());
    expect(screen.getAllByRole('button', { name: 'Return to diff' })).toHaveLength(1);
  });

  it('never steals focus from another control after an answer', async () => {
    render(<Harness initial={[A, B]} />);
    screen.getByRole('button', { name: 'Elsewhere' }).focus();
    act(() => answerFromTest(A, [B]));
    expect(screen.getByRole('button', { name: 'Allow b' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
  });

  it('pauses at Resolved elsewhere when the chosen request vanishes on its own', () => {
    render(<Harness initial={[A, B]} routed={{ requestId: 1, attentionId: 'a' }} />);
    act(() => setItemsFromTest([B]));
    expect(screen.getByText(/Resolved elsewhere: Permission: Bash · command a/)).toBeVisible();
    // Even with another decision waiting, nothing is chosen for the reader.
    expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull();
  });
});
