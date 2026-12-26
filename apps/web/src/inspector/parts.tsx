import { ArrowLeft, Check } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import type { Player } from '../replay/player.ts';
import type { Selection } from '../replay/selection.ts';
import { stopDoneAt, type NumberedStop } from '../replay/selectors.ts';
import type { ReplayState, StateEvent } from '../replay/state.ts';
import { clockTime } from '../ui/format.ts';
import { IconButton } from '../ui/IconButton.tsx';
import { describe, isMilestone } from './events.ts';

export type DetailProps = {
  id: string;
  player: Player;
  state: ReplayState;
  onSelect: (selection: Selection) => void;
  onClose: () => void;
};

export function DetailHeader(props: {
  title: string;
  kind: string;
  aside?: ReactNode;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // Follow the keyboard into the details, but never pull it off the map.
  useEffect(() => {
    const active = document.activeElement;
    if (active === document.body || active?.closest('.inspector'))
      heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <header className="detail-header">
      <IconButton label="Back to the list" onClick={props.onClose}>
        <ArrowLeft size={17} />
      </IconButton>
      <h2 ref={heading} tabIndex={-1}>
        <span className="detail-kind">{props.kind}</span>
        <span className="mono">{props.title}</span>
      </h2>
      {props.aside}
    </header>
  );
}

export function Fact({
  name,
  children,
}: {
  name: string;
  children: ReactNode;
}) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function AliasLink(props: {
  selection: Selection;
  onSelect: (selection: Selection) => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={props.children ? 'link' : 'link mono'}
      onClick={() => props.onSelect(props.selection)}
    >
      {props.children ?? props.selection.id}
    </button>
  );
}

/** Stops with the time each was completed. Finished ones stay as history. */
export function StopList(props: {
  stops: NumberedStop[];
  state: ReplayState;
  restaurantOf: (order: string) => string;
}) {
  const { stops, state, restaurantOf } = props;
  const next = stops.find((stop) => stopDoneAt(stop, state) === null);
  return (
    <ol className="stops">
      {stops.map((stop) => {
        const done = stopDoneAt(stop, state);
        const pickup = stop.type === 'PICKUP';
        return (
          <li
            key={`${stop.type}-${stop.order}`}
            data-type={stop.type}
            data-done={done !== null}
          >
            <span className="stop-mark mono" aria-hidden="true">
              {done !== null ? (
                <Check size={13} strokeWidth={3} />
              ) : (
                stop.number
              )}
            </span>
            <span>
              {pickup ? 'Collect' : 'Deliver'}{' '}
              <span className="mono">{stop.order}</span>
              {pickup && (
                <>
                  {' '}
                  at <span className="mono">{restaurantOf(stop.order)}</span>
                </>
              )}
            </span>
            <span className="stop-state">
              {done !== null ? (
                <span className="mono">{clockTime(done)}</span>
              ) : stop === next && stop.number !== null ? (
                'Next'
              ) : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** What was recorded so far. Each entry moves the playhead to its moment. */
export function History(props: {
  events: readonly StateEvent[];
  player: Player;
  now: number;
  withOrder?: boolean;
}) {
  const { player, now } = props;
  const past = props.events.filter(
    (event) => event.t_ms <= now && isMilestone(event),
  );
  return (
    <ol className="history">
      {past.map((event) => (
        <li key={`${event.t_ms}-${event.type}`}>
          <button type="button" onClick={() => player.seek(event.t_ms)}>
            <span className="mono">{clockTime(event.t_ms)}</span>
            <span>
              {describe(event)}
              {props.withOrder && 'order' in event && (
                <span className="mono history-order"> {event.order}</span>
              )}
              <span className="sr-only">, go to this moment</span>
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}
