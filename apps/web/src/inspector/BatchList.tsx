import { Play } from 'lucide-react';
import type { Selection } from '../replay/selection.ts';
import { batchPhase, type BatchPhase } from '../replay/selectors.ts';
import type { Batch, ReplayState } from '../replay/state.ts';
import { clockTime } from '../ui/format.ts';

export const phaseNames: Record<BatchPhase, string> = {
  active: 'Shared route in use',
  finishing: 'Last delivery under way',
  complete: 'Both orders delivered',
};

type Props = {
  state: ReplayState;
  batches: Batch[];
  onSelect: (selection: Selection) => void;
  onJump: (index: number) => void;
};

export function BatchList({ state, batches, onSelect, onJump }: Props) {
  if (batches.length === 0)
    return <p className="empty">This recording has no shared delivery.</p>;
  return (
    <>
      <p className="list-note">
        One rider carries two orders on a confirmed route. Jump to the moment
        any of them was confirmed.
      </p>
      <ul className="rows" aria-label="Shared deliveries">
        {batches.map((batch, index) => {
          const known = state.batches.get(batch.id);
          return (
            <li key={batch.id} className="row-pair">
              <button
                type="button"
                id={`row-batch-${batch.id}`}
                className="row"
                disabled={!known}
                onClick={() => onSelect({ kind: 'batch', id: batch.id })}
              >
                <span className="row-id mono">{batch.rider}</span>
                <span className="row-main">
                  <span className="mono">{batch.orders.join(' + ')}</span>
                  <span className="row-sub">
                    {known
                      ? phaseNames[batchPhase(known, state)]
                      : 'Later in the recording'}
                  </span>
                </span>
              </button>
              <button
                type="button"
                className="button row-jump mono"
                aria-label={`Jump to ${batch.orders.join(' and ')}, confirmed at ${clockTime(batch.confirmedAt)}`}
                onClick={() => onJump(index)}
              >
                <Play size={11} fill="currentColor" aria-hidden="true" />
                {clockTime(batch.confirmedAt)}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
