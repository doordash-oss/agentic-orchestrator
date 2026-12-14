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

import { afterEach, describe, expect, it } from 'vitest';
import { capturePaneFocus, restorePaneFocus } from './paneFocus';

afterEach(() => {
  document.body.innerHTML = '';
});

function pane(): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = `
    <textarea id="composer">first line
second line
third line</textarea>
    <button id="send" type="button">Send</button>
    <button type="button">Anonymous</button>`;
  document.body.appendChild(root);
  return root;
}

describe('capturePaneFocus', () => {
  it('records a text control by id with its selection endpoints, direction and scroll', () => {
    const root = pane();
    const composer = root.querySelector<HTMLTextAreaElement>('#composer')!;
    composer.focus();
    composer.setSelectionRange(3, 15, 'backward');
    composer.scrollTop = 12;

    expect(capturePaneFocus(root, composer)).toEqual({
      key: 'composer',
      selection: { start: 3, end: 15, direction: 'backward' },
      scrollTop: 12,
    });
  });

  it('records a plain control by id, and nothing for elements outside or without an id', () => {
    const root = pane();
    expect(capturePaneFocus(root, root.querySelector('#send'))).toEqual({ key: 'send' });
    expect(capturePaneFocus(root, root.querySelector('button:not([id])'))).toBeNull();
    const outside = document.createElement('button');
    outside.id = 'outside';
    document.body.appendChild(outside);
    expect(capturePaneFocus(root, outside)).toBeNull();
    expect(capturePaneFocus(root, null)).toBeNull();
  });
});

describe('restorePaneFocus', () => {
  it('restores selection and scroll first, then focuses without scrolling', () => {
    const root = pane();
    const composer = root.querySelector<HTMLTextAreaElement>('#composer')!;
    const snapshot = {
      key: 'composer',
      selection: { start: 3, end: 15, direction: 'backward' as const },
      scrollTop: 12,
    };
    expect(restorePaneFocus(root, snapshot, { focus: true })).toBe('restored');
    expect(composer).toHaveFocus();
    expect([composer.selectionStart, composer.selectionEnd, composer.selectionDirection]).toEqual([
      3,
      15,
      'backward',
    ]);
    expect(composer.scrollTop).toBe(12);
  });

  it('clamps a selection past shortened text and can restore geometry without focus', () => {
    const root = pane();
    const composer = root.querySelector<HTMLTextAreaElement>('#composer')!;
    composer.value = 'short';
    const result = restorePaneFocus(
      root,
      { key: 'composer', selection: { start: 3, end: 40, direction: 'forward' } },
      { focus: false },
    );
    expect(result).toBe('restored');
    expect(composer).not.toHaveFocus();
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([3, 5]);
  });

  it('reports a missing or disabled target without moving focus', () => {
    const root = pane();
    expect(restorePaneFocus(root, { key: 'gone' }, { focus: true })).toBe('missing');
    const send = root.querySelector<HTMLButtonElement>('#send')!;
    send.disabled = true;
    expect(restorePaneFocus(root, { key: 'send' }, { focus: true })).toBe('missing');
    expect(document.activeElement).toBe(document.body);
  });
});
