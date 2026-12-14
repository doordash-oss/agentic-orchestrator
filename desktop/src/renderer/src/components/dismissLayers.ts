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
 * The stack of open dismissable surfaces (sheets, dialogs, the palette, the
 * help overlay, toolbar popovers), in the order they opened. Each surface
 * listens for Escape on its own, so without a shared order one keystroke
 * would close every open layer at once; with it, only the innermost (most
 * recently opened, still open) layer dismisses, and a layer below never acts
 * on a keystroke the one above already claimed.
 */
interface Layer {
  token: symbol;
  element: () => Element | null;
}

const layers: Layer[] = [];

/**
 * Registers an open surface; returns its token and the function that
 * unregisters it. `element` locates the surface: a layer nested inside
 * another one in the DOM is the inner layer even when it mounted in the same
 * commit (child effects run first).
 */
export function openDismissLayer(element: () => Element | null = () => null): {
  token: symbol;
  close(): void;
} {
  const token = Symbol('dismiss-layer');
  layers.push({ token, element });
  return {
    token,
    close: () => {
      const index = layers.findIndex((layer) => layer.token === token);
      if (index !== -1) layers.splice(index, 1);
    },
  };
}

/**
 * True when this layer should handle the Escape `event`: it is the innermost
 * open layer and nothing has claimed the keystroke yet.
 */
export function ownsEscape(token: symbol, event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return false;
  const own = layers.find((layer) => layer.token === token);
  if (own === undefined) return false;
  const ownElement = own.element();
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index]!;
    if (layer.token === token) return true;
    // An ancestor of this surface opened "later" only because its effect ran
    // after its child's: the child is still the inner layer.
    const element = layer.element();
    if (ownElement !== null && element !== null && element.contains(ownElement)) continue;
    return false;
  }
  return false;
}
