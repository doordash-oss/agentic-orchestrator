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
 * A row's details on hover or keyboard focus: the full name, each
 * repository with its branch where one is known, the pipeline dots (the
 * active pass's while one runs) and the row's state. It floats beside the
 * list in a fixed layer, so it never shifts a row, and keeps inside the
 * viewport at the window edge.
 *
 * It renders what the list already knows at once. When the list row is
 * only a summary, one detail read fills in branches and the pipeline; a
 * newer row or closing the card abandons that read. Nothing missing is
 * invented: no branch, no dots.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FeatureSnapshot } from '../../../../shared/ipc';
import { PipRail } from '../../components/Pip';
import { childStatusSpineIndex, isRunAtRest, spineActiveIndex, spineStages } from '../featureView';
import { rowPresentation, rowStateLabel, runningDetail, type SidebarRow } from './sidebarGroups';

const EDGE = 8;

/** True when the snapshot is a list summary (no setup or pipeline yet). */
function isSummary(feature: FeatureSnapshot): boolean {
  return feature.pipeline === undefined && feature.setup === undefined;
}

export function pipelineDots(
  feature: FeatureSnapshot,
): { stageCount: number; activeIndex: number; atRest: boolean; pass: boolean } | null {
  const child = feature.activeChild;
  if (child !== undefined && child.status !== 'Created') {
    const stages = spineStages(child.pipeline);
    const index = childStatusSpineIndex(child.status, stages);
    if (index === null) return null;
    return { stageCount: stages.length, activeIndex: index, atRest: false, pass: true };
  }
  // A summary carries no pipeline profile: dots would guess.
  if (feature.pipeline === undefined) return null;
  const stages = spineStages(feature.pipeline);
  return {
    stageCount: stages.length,
    activeIndex: spineActiveIndex(feature, stages),
    atRest: isRunAtRest(feature.status),
    pass: false,
  };
}

function branchFor(feature: FeatureSnapshot, repo: string): string | undefined {
  const branch = feature.setup?.tasks.find((task) => task.repo === repo)?.branch;
  return branch === undefined || branch === '' ? undefined : branch;
}

export function RowDetails({
  id,
  row,
  anchor,
  loadDetail,
}: {
  id: string;
  row: SidebarRow;
  anchor: HTMLElement;
  /** One bounded read of the feature's detail; absent where none is allowed. */
  loadDetail?: (featureId: string) => Promise<FeatureSnapshot>;
}) {
  const [detail, setDetail] = useState<FeatureSnapshot | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const featureId = row.feature.id;
  const summaryRef = useRef(isSummary(row.feature));
  summaryRef.current = isSummary(row.feature);

  useEffect(() => {
    setDetail(null);
    if (loadDetail === undefined || !summaryRef.current) return;
    let alive = true;
    loadDetail(featureId).then(
      (snapshot) => {
        if (alive && snapshot.id === featureId) setDetail(snapshot);
      },
      () => {
        // The summary stays on screen; a failed read adds nothing.
      },
    );
    return () => {
      alive = false;
    };
    // The read belongs to this feature; a refreshed summary does not repeat it.
  }, [featureId, loadDetail]);

  useLayoutEffect(() => {
    const node = surface.current;
    if (node === null) return;
    const rowRect = anchor.getBoundingClientRect();
    const list = anchor.closest('.sidebar')?.getBoundingClientRect() ?? rowRect;
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    let left = list.right + EDGE;
    let top = rowRect.top;
    if (left + width > viewportWidth - EDGE) {
      // No room beside the list: sit below the row, inside the window.
      left = Math.max(EDGE, Math.min(rowRect.left, viewportWidth - width - EDGE));
      top = rowRect.bottom + 4;
      if (top + height > viewportHeight - EDGE) top = rowRect.top - height - 4;
    }
    top = Math.max(EDGE, Math.min(top, viewportHeight - height - EDGE));
    setPosition((current) =>
      current !== null && current.left === left && current.top === top ? current : { left, top },
    );
  });

  const feature = detail ?? row.feature;
  const shown: SidebarRow = { ...row, feature };
  const presentation = rowPresentation(shown);
  const dots = pipelineDots(feature);
  const running = row.state === 'running' || row.state === 'coordinating';
  const phaseLine = running ? runningDetail(feature) : undefined;
  return createPortal(
    <div
      ref={surface}
      id={id}
      role="tooltip"
      className="row-details"
      data-state={row.state}
      style={
        position === null
          ? { visibility: 'hidden', left: 0, top: 0 }
          : { left: position.left, top: position.top }
      }
    >
      <p className="row-details__name">{feature.name}</p>
      <p className="row-details__state">
        <span>{rowStateLabel(row.state)}</span>
        {phaseLine !== undefined ? <span> · {phaseLine}</span> : null}
      </p>
      {presentation.detail !== undefined ? (
        <p className="row-details__detail">{presentation.detail}</p>
      ) : null}
      {feature.repos.length > 0 ? (
        <ul className="row-details__repos" aria-label="Repositories">
          {feature.repos.map((repo) => {
            const branch = branchFor(feature, repo);
            return (
              <li key={repo}>
                <span className="row-details__repo">{repo}</span>
                {branch !== undefined ? (
                  <span className="row-details__branch">{branch}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {dots !== null ? (
        <div className="row-details__pipeline">
          <PipRail
            stageCount={dots.stageCount}
            activeIndex={dots.activeIndex}
            atRest={dots.atRest}
            tone={
              row.state === 'failed'
                ? 'danger'
                : row.group === 'needs-you'
                  ? 'attention'
                  : 'progress'
            }
            label={dots.pass ? `${feature.activeChild?.name ?? 'Pass'} progress` : 'Progress'}
          />
          {dots.pass ? (
            <span className="row-details__pass">{feature.activeChild?.name}</span>
          ) : null}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
