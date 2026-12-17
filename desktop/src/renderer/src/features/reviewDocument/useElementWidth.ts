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

import { useLayoutEffect, useState } from 'react';

/**
 * An element's rendered width in CSS px, following resizes, rails opening
 * beside it and zoom. Attach `ref` to the element; it may mount later than
 * its owner. The width is null until measured, or where layout is
 * unavailable (a zero-width test layout).
 */
export function useElementWidth(): { width: number | null; ref(node: HTMLElement | null): void } {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (node === null) return;
    const measure = (): void => {
      const next = node.getBoundingClientRect().width;
      setWidth(next > 0 ? Math.round(next) : null);
    };
    measure();
    // Window resizes and zoom also arrive where ResizeObserver is missing.
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [node]);
  return { width, ref: setNode };
}
