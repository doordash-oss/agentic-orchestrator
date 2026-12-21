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

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Look, LookImage, LookOptionId } from '../../../../shared/ipc';

type LookPicture =
  { state: 'loading' } | { state: 'ready'; image: LookImage } | { state: 'failed' };

const LOADING: LookPicture = { state: 'loading' };

interface PictureId {
  option: LookOptionId;
  screen: string;
}

export interface LookPictures {
  of(option: LookOptionId, screen: string): LookPicture;
  /** Asks again for every picture that failed. */
  retryFailed(): void;
}

/**
 * Loads every picture of one round. A new round starts over, and so does a
 * round that was first read before its screens existed.
 */
export function useLookPictures(look: Look | null): LookPictures {
  const [pictures, setPictures] = useState<Readonly<Record<string, LookPicture>>>({});
  const roundKey =
    look === null
      ? null
      : [look.featureId, look.runNumber, look.round, ...pictureIds(look).map(pictureKey)].join(':');
  const roundKeyRef = useRef<string | null>(null);
  const lookRef = useRef(look);
  lookRef.current = look;

  const load = useCallback((ids: readonly PictureId[]) => {
    const current = lookRef.current;
    const key = roundKeyRef.current;
    if (current === null) return;
    const settle = (id: PictureId, picture: LookPicture): void => {
      if (roundKeyRef.current !== key) return;
      setPictures((all) => ({ ...all, [pictureKey(id)]: picture }));
    };
    for (const id of ids) {
      settle(id, LOADING);
      window.agentico
        .readLookImage({ featureId: current.featureId, round: current.round, ...id })
        .then(
          (image) => settle(id, { state: 'ready', image }),
          () => settle(id, { state: 'failed' }),
        );
    }
  }, []);

  useEffect(() => {
    roundKeyRef.current = roundKey;
    setPictures({});
    load(pictureIds(lookRef.current));
    return () => {
      roundKeyRef.current = null;
    };
  }, [load, roundKey]);

  return {
    of: (option, screen) => pictures[pictureKey({ option, screen })] ?? LOADING,
    retryFailed: () =>
      load(pictureIds(look).filter((id) => pictures[pictureKey(id)]?.state === 'failed')),
  };
}

function pictureIds(look: Look | null): PictureId[] {
  if (look === null) return [];
  return look.options.flatMap((option) =>
    look.screens.map((screen) => ({ option: option.id, screen: screen.id })),
  );
}

function pictureKey({ option, screen }: PictureId): string {
  return `${option}/${screen}`;
}
