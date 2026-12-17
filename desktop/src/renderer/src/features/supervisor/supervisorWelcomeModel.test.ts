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

import { describe, expect, it } from 'vitest';
import {
  daypartFor,
  greetingFor,
  welcomeEligible,
  type WelcomeEligibilityInput,
} from './supervisorWelcomeModel';

const at = (hour: number, minute = 0) => new Date(2026, 9, 8, hour, minute);

describe('daypartFor and greetingFor', () => {
  it('turns morning at 05:00, afternoon at noon and evening at 18:00', () => {
    expect(daypartFor(at(4, 59))).toBe('evening');
    expect(daypartFor(at(5, 0))).toBe('morning');
    expect(daypartFor(at(11, 59))).toBe('morning');
    expect(daypartFor(at(12, 0))).toBe('afternoon');
    expect(daypartFor(at(17, 59))).toBe('afternoon');
    expect(daypartFor(at(18, 0))).toBe('evening');
    expect(daypartFor(at(23, 59))).toBe('evening');
    expect(daypartFor(at(0, 0))).toBe('evening');
  });

  it('pairs each greeting with its lighting', () => {
    expect(greetingFor(at(8))).toBe('Good morning.');
    expect(greetingFor(at(13))).toBe('Good afternoon.');
    expect(greetingFor(at(20))).toBe('Good evening.');
    expect(greetingFor(at(2))).toBe('Good evening.');
  });
});

describe('welcomeEligible', () => {
  const empty: WelcomeEligibilityInput = {
    conversationId: 'c1',
    historyConversation: 'c1',
    historyReading: false,
    historyFailed: false,
    records: 0,
    hasMoreBefore: false,
    outgoing: false,
    liveText: false,
    turnActive: false,
    awaitingAnswer: false,
  };

  it('welcomes a confirmed empty current conversation', () => {
    expect(welcomeEligible(empty)).toBe(true);
  });

  it.each<[string, Partial<WelcomeEligibilityInput>]>([
    ['the read model is loading', { conversationId: null }],
    ['history has not loaded yet', { historyConversation: null }],
    ['history loaded for another conversation', { historyConversation: 'c0' }],
    ['a read is in flight', { historyReading: true }],
    ['the last read failed', { historyFailed: true }],
    ['records exist, even filtered ones', { records: 1 }],
    ['earlier history exists', { hasMoreBefore: true }],
    ['a message is outgoing', { outgoing: true }],
    ['reply text is streaming', { liveText: true }],
    ['a turn is active', { turnActive: true }],
    ['an answer is awaited', { awaitingAnswer: true }],
  ])('withholds the welcome while %s', (_reason, change) => {
    expect(welcomeEligible({ ...empty, ...change })).toBe(false);
  });
});
