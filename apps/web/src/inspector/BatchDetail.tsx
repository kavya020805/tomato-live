import { batchPhase, batchStops, stopDoneAt } from '../replay/selectors.ts';
import type { Batch, ReplayState } from '../replay/state.ts';
import { clockTime } from '../ui/format.ts';
import {
  AliasLink,
  DetailHeader,
  Fact,
  StopList,
  type DetailProps,
} from './parts.tsx';
import { phaseNames } from './BatchList.tsx';

const ordersOf = (batch: Batch, type: string) =>
  batch.stops.filter((stop) => stop.type === type).map(({ order }) => order);

/** Compares the recorded completion times with the recommended sequence. */
function followed(batch: Batch, state: ReplayState): boolean | null {
  const times = batch.stops.map((stop) => stopDoneAt(stop, state));
  if (times.some((time) => time === null)) return null;
  return times.every((time, i) => i === 0 || time! >= times[i - 1]!);
}

export function BatchDetail(props: DetailProps) {
  const { id, player, state, onSelect, onClose } = props;
  const { timeline } = player;
  const batch = state.batches.get(id);
  if (!batch)
    return (
      <>
        <DetailHeader kind="Shared delivery" title="" onClose={onClose} />
        <p className="empty">
          This route has not been confirmed yet at this moment.
        </p>
      </>
    );
  const restaurantOf = (alias: string) =>
    timeline.document.orders.find((o) => o.alias === alias)?.restaurant ?? '';
  const pickups = ordersOf(batch, 'PICKUP');
  const deliveries = ordersOf(batch, 'DELIVERY');
  const inOrder = followed(batch, state);

  return (
    <>
      <DetailHeader
        kind="Shared delivery"
        title={batch.orders.join(' + ')}
        onClose={onClose}
      />
      <div className="detail">
        <section className="lead">
          <h3>{phaseNames[batchPhase(batch, state)]}</h3>
          <p className="lead-text">
            {batch.rider} collects {pickups.join(' and ')} first, then delivers{' '}
            {deliveries.join(' before ')}.
          </p>
        </section>
        <dl className="facts">
          <Fact name="Rider">
            <AliasLink
              selection={{ kind: 'rider', id: batch.rider }}
              onSelect={onSelect}
            />
          </Fact>
          <Fact name="Orders">
            {batch.orders.map((alias) => (
              <span className="fact-item" key={alias}>
                <AliasLink
                  selection={{ kind: 'order', id: alias }}
                  onSelect={onSelect}
                />
              </span>
            ))}
          </Fact>
          <Fact name="Confirmed">
            <button
              type="button"
              className="link mono"
              aria-label={`Go to the confirmation at ${clockTime(batch.confirmedAt)}`}
              onClick={() => player.seek(batch.confirmedAt)}
            >
              {clockTime(batch.confirmedAt)}
            </button>
          </Fact>
        </dl>
        <section>
          <h3>Recommended sequence</h3>
          <StopList
            stops={batchStops(batch)}
            state={state}
            restaurantOf={restaurantOf}
          />
          {inOrder !== null && (
            <p className="section-note">
              {inOrder
                ? 'The recorded times follow this sequence.'
                : 'The rider completed the stops in a different sequence.'}
            </p>
          )}
        </section>
        <p className="section-note">
          The recording holds the sequence but no distance, so no saving is
          shown.
        </p>
      </div>
    </>
  );
}
