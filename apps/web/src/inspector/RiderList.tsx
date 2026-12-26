import { memo } from 'react';
import type { Selection } from '../replay/selection.ts';
import { itineraryOf } from '../replay/selectors.ts';
import type { ReplayState } from '../replay/state.ts';

/** One line about what a rider has to do next, from recorded events only. */
export function riderActivity(alias: string, state: ReplayState): string {
  const rider = state.riders.get(alias);
  const stops = itineraryOf(alias, state);
  const next = stops[0];
  if (!rider || !next) return 'No order';
  if (rider.batchId) {
    const pickups = stops.filter(({ type }) => type === 'PICKUP').length;
    return pickups
      ? `Shared delivery, ${pickups} to collect`
      : 'Shared delivery, both on board';
  }
  if (rider.active.length > 1) return `${rider.active.length} separate orders`;
  return next.type === 'PICKUP' ? 'Collecting an order' : 'Delivering an order';
}

type RowProps = {
  alias: string;
  activity: string;
  orders: string;
  delivered: number;
  onSelect: (selection: Selection) => void;
};

const RiderRow = memo(function RiderRow(props: RowProps) {
  const { alias, activity, orders, delivered, onSelect } = props;
  return (
    <li>
      <button
        type="button"
        id={`row-rider-${alias}`}
        className="row"
        onClick={() => onSelect({ kind: 'rider', id: alias })}
      >
        <span className="row-id mono">{alias}</span>
        <span className="row-main">
          <span className={orders ? 'rider-busy' : 'rider-idle'}>
            {activity}
          </span>
          {orders && <span className="row-sub mono">{orders}</span>}
        </span>
        <span className="row-end">
          <span className="mono">{delivered}</span>
          <small>delivered</small>
        </span>
      </button>
    </li>
  );
});

type Props = {
  state: ReplayState;
  term: string;
  onSelect: (selection: Selection) => void;
};

export function RiderList({ state, term, onSelect }: Props) {
  const riders = [...state.riders.values()].filter(({ alias }) =>
    alias.includes(term),
  );
  if (riders.length === 0)
    return <p className="empty">No rider matches {term}.</p>;
  return (
    <>
      {term && <h2 className="list-title">Riders</h2>}
      <ul className="rows" aria-label="Riders">
        {riders.map((rider) => (
          <RiderRow
            key={rider.alias}
            alias={rider.alias}
            activity={riderActivity(rider.alias, state)}
            orders={rider.active.join(', ')}
            delivered={rider.delivered.length}
            onSelect={onSelect}
          />
        ))}
      </ul>
    </>
  );
}
