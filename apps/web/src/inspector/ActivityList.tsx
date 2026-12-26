import type { Player } from '../replay/player.ts';
import type { Selection } from '../replay/selection.ts';
import type { StateEvent } from '../replay/state.ts';
import { clockTime } from '../ui/format.ts';
import { usePlayer } from '../ui/hooks.ts';
import { describe, isMilestone } from './events.ts';

type Props = { player: Player; onSelect: (selection: Selection) => void };

const shown = 40;

const targetOf = (event: StateEvent): Selection | null =>
  'order' in event
    ? { kind: 'order', id: event.order }
    : 'rider' in event
      ? { kind: 'rider', id: event.rider }
      : null;

export function ActivityList({ player, onSelect }: Props) {
  usePlayer(player);
  const { timeline } = player;
  const recent: { event: StateEvent; index: number }[] = [];
  for (
    let index = timeline.eventCountAt(player.position) - 1;
    index >= 0 && recent.length < shown;
    index -= 1
  ) {
    const event = timeline.events[index]!;
    if (isMilestone(event)) recent.push({ event, index });
  }
  if (recent.length === 0)
    return <p className="empty">Nothing has happened yet at this moment.</p>;
  return (
    <ul className="rows" aria-label="Recent events, newest first">
      {recent.map(({ event, index }) => {
        const target = targetOf(event);
        return (
          <li key={index}>
            <button
              type="button"
              className="row row-event"
              disabled={!target}
              onClick={() => target && onSelect(target)}
            >
              <span className="row-time mono">{clockTime(event.t_ms)}</span>
              <span className="row-main">{describe(event)}</span>
              <span className="row-end mono">{target?.id}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
