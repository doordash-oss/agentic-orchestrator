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
 * Helpers for driving the searchable model picker in component tests.
 */
import { within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** The picker's trigger button. */
export function modelPicker(label: string, root: HTMLElement = document.body): HTMLElement {
  return within(root).getByRole('button', { name: label });
}

/** The open picker's panel, opening the picker first if needed. */
export async function openModelPicker(
  user: UserEvent,
  label: string,
  root: HTMLElement = document.body,
): Promise<HTMLElement> {
  const trigger = modelPicker(label, root);
  if (trigger.getAttribute('aria-expanded') !== 'true') await user.click(trigger);
  const panelId = trigger.getAttribute('aria-controls');
  const panel = panelId === null ? null : (document.getElementById(panelId)?.parentElement ?? null);
  if (panel === null) throw new Error(`The model picker "${String(label)}" did not open`);
  return panel;
}

/** The option values an open picker currently lists, in order. */
export function modelPickerValues(panel: HTMLElement): string[] {
  return within(panel)
    .getAllByRole('option')
    .map((option) => option.getAttribute('data-value') ?? '');
}

/** Chooses an option by value: opens the picker and clicks that option. */
export async function pickModel(
  user: UserEvent,
  label: string,
  value: string,
  root: HTMLElement = document.body,
): Promise<void> {
  const panel = await openModelPicker(user, label, root);
  const option = within(panel)
    .getAllByRole('option')
    .find((candidate) => candidate.getAttribute('data-value') === value);
  if (option === undefined) {
    throw new Error(
      `The model picker "${String(label)}" offers no option "${String(value)}" (has: ${modelPickerValues(panel).join(', ')})`,
    );
  }
  await user.click(option);
}
