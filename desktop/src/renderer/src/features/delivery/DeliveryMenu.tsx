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
 * The compact Delivery menu for narrow windows: the same four verbs as the
 * summary, in Publish → Merge → Mark done → Clean up order, with the same
 * labels and first disabled reasons, reachable from the keyboard (Enter or
 * Space opens it, arrow keys move between items, Escape closes it and
 * returns focus to the trigger). The trigger keeps the first repository that
 * still needs attention in view, so the compact header never hides it.
 */
import { useRef, type KeyboardEvent } from 'react';
import { useDetailsDismiss } from '../../components/useDetailsDismiss';
import type { DeliveryVerb } from './deliveryRepos';
import type { DeliveryVerbModel } from './deliveryGate';

export function DeliveryMenu({
  verbs,
  attentionRepo = null,
  onSelect,
}: {
  verbs: readonly DeliveryVerbModel[];
  /** The first repository with outstanding delivery work, from `attentionRepoOf`. */
  attentionRepo?: string | null;
  onSelect(verb: DeliveryVerb): void;
}) {
  const menuRef = useRef<HTMLDetailsElement>(null);
  useDetailsDismiss(menuRef, '.delivery-menu__summary');
  if (verbs.length === 0) return null;
  const primary = verbs.find((verb) => verb.primary);

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ];
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    items[(index + step + items.length) % items.length]?.focus();
  };

  return (
    <details ref={menuRef} className="delivery-menu">
      <summary
        className="delivery-menu__summary"
        aria-label="Delivery"
        aria-describedby={attentionRepo === null ? undefined : 'delivery-menu-attention'}
      >
        <span className="delivery-menu__label-text">
          {primary === undefined ? 'Delivery' : `Delivery: ${primary.label}`}
        </span>{' '}
        {attentionRepo === null ? null : (
          <span id="delivery-menu-attention" className="delivery-menu__attention">
            {attentionRepo}
          </span>
        )}
        <span aria-hidden="true">▾</span>
      </summary>
      <div className="delivery-menu__list" role="menu" aria-label="Delivery" onKeyDown={moveFocus}>
        {verbs.map((verb) => {
          const reasonId = `delivery-menu-reason-${verb.verb}`;
          return (
            <button
              key={verb.verb}
              type="button"
              role="menuitem"
              className="delivery-menu__item"
              data-primary={verb.primary || undefined}
              aria-disabled={!verb.enabled || undefined}
              aria-describedby={verb.reason === undefined ? undefined : reasonId}
              onClick={() => {
                if (!verb.enabled) return;
                if (menuRef.current !== null) menuRef.current.open = false;
                onSelect(verb.verb);
              }}
            >
              <span className="delivery-menu__label">{verb.label}</span>
              {verb.reason === undefined ? null : (
                <span id={reasonId} className="delivery-menu__reason">
                  {verb.reason}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </details>
  );
}
