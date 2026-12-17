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

import { act, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DOCK_MIN_PX,
  READABLE_MAIN_MIN_PX,
  captureFocusCarry,
  presentationForWidth,
  restoreFocusCarry,
  useInspectorPresentation,
} from './inspectorPresentation';

type Callback = (entries: Array<{ contentRect: { width: number } }>) => void;

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  observed: Element[] = [];
  disconnected = false;
  constructor(readonly callback: Callback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(node: Element) {
    this.observed.push(node);
  }
  disconnect() {
    this.disconnected = true;
  }
  resize(width: number) {
    this.callback([{ contentRect: { width } }]);
  }
}

function rootOfWidth(width: number): HTMLElement {
  const node = document.createElement('section');
  node.getBoundingClientRect = () => ({ width }) as DOMRect;
  return node;
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeResizeObserver.instances = [];
});

describe('presentationForWidth', () => {
  it('docks only when readable work and the dock both fit', () => {
    const threshold = READABLE_MAIN_MIN_PX + DOCK_MIN_PX;
    expect(presentationForWidth(threshold)).toBe('dock');
    expect(presentationForWidth(threshold - 1)).toBe('drawer');
    // A width not yet laid out is not evidence of a narrow window.
    expect(presentationForWidth(0)).toBe('dock');
  });
});

describe('useInspectorPresentation', () => {
  it('measures the space left for work, not the viewport', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const root = rootOfWidth(700);
    const transitions: string[] = [];
    const { result } = renderHook(() =>
      useInspectorPresentation(root, (next) => transitions.push(next)),
    );
    expect(result.current).toBe('drawer');
    const observer = FakeResizeObserver.instances[0]!;
    expect(observer.observed).toEqual([root]);

    act(() => observer.resize(1200));
    expect(result.current).toBe('dock');
    // A same-presentation resize is not a transition.
    act(() => observer.resize(1300));
    expect(transitions).toEqual(['dock']);

    act(() => observer.resize(600));
    expect(result.current).toBe('drawer');
    expect(transitions).toEqual(['dock', 'drawer']);
  });

  it('disconnects on unmount', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const { unmount } = renderHook(() => useInspectorPresentation(rootOfWidth(1200)));
    unmount();
    expect(FakeResizeObserver.instances[0]!.disconnected).toBe(true);
  });
});

describe('focus carry', () => {
  it('moves focus and reading position to the corresponding control', () => {
    const { container } = render(
      <div>
        <aside data-testid="from">
          <button type="button">One</button>
          <a href="#two">Two</a>
        </aside>
        <aside data-testid="to">
          <button type="button">One</button>
          <a href="#two">Two</a>
        </aside>
      </div>,
    );
    const [from, to] = container.querySelectorAll('aside');
    from!.scrollTop = 40;
    from!.querySelector('a')!.focus();
    const carry = captureFocusCarry(from!);
    expect(carry).toEqual({ index: 1, scrollTop: 40 });
    expect(restoreFocusCarry(to!, carry!)).toBe(true);
    expect(document.activeElement).toBe(to!.querySelector('a'));
  });

  it('captures nothing when focus is elsewhere and reports a missing target', () => {
    const { container } = render(
      <aside>
        <button type="button">One</button>
      </aside>,
    );
    expect(captureFocusCarry(container.querySelector('aside'))).toBeNull();
    expect(restoreFocusCarry(document.createElement('div'), { index: 3, scrollTop: 0 })).toBe(
      false,
    );
  });
});
