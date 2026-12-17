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

import type { InputHTMLAttributes, Ref } from 'react';

export function ModelSearch({
  inputRef,
  count,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { inputRef: Ref<HTMLInputElement>; count?: number }) {
  return (
    <div className="model-search">
      <svg
        width="17"
        height="17"
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        aria-hidden="true"
      >
        <circle cx="8.5" cy="8.5" r="5.75" />
        <path d="m13 13 4.5 4.5" strokeLinecap="round" />
      </svg>
      <input
        ref={inputRef}
        type="text"
        spellCheck={false}
        autoComplete="off"
        placeholder="Find a model"
        {...props}
      />
      {count !== undefined && (
        <span className="model-search__count" aria-live="polite">
          {count} {count === 1 ? 'model' : 'models'}
        </span>
      )}
    </div>
  );
}

export function ModelGlyph({ name }: { name: string }) {
  const key = name.toLowerCase();
  const path = key.includes('claude')
    ? 'M3 10h14M10 3v14M5 5l10 10M5 15 15 5'
    : key.includes('codex')
      ? 'm6 5-4 5 4 5m8-10 4 5-4 5m-3-11-2 12'
      : key.includes('opencode')
        ? 'M4 4h12v12H4zM8 8h4v4H8z'
        : 'm10 3 8 4-8 4-8-4zM2 11l8 4 8-4M4 15l6 3 6-3';
  return (
    <svg
      className="model-glyph"
      data-provider={key}
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

export function ModelChoice({
  label,
  current,
  recommended,
}: {
  label: string;
  current: boolean;
  recommended: boolean;
}) {
  return (
    <>
      <span className="model-choice__name" title={label}>
        {label}
      </span>
      {recommended && (
        <span className="model-choice__star" aria-hidden="true" title="Recommended model">
          {' '}
          ★
        </span>
      )}
      {current && (
        <svg
          className="model-choice__check"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          aria-hidden="true"
        >
          <path
            d="m3 8 3.2 3.3L13 4.7"
            stroke="currentColor"
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </>
  );
}
