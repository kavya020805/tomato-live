import { soloStops } from '../replay/selection.ts';
import { batchOfOrder, batchStops, stageOf } from '../replay/selectors.ts';
import { clockTime, duration, minutes } from '../ui/format.ts';
import { StageBadge } from '../ui/Stage.tsx';
import {
  AliasLink,
  DetailHeader,
  Fact,
  History,
  StopList,
  type DetailProps,
} from './parts.tsx';

export function OrderDetail(props: DetailProps) {
  const { id, player, state, onSelect, onClose } = props;
  const { timeline } = player;
  const order = state.orders.get(id);
  const record = timeline.document.orders.find(({ alias }) => alias === id);
  const stage = order ? stageOf(order) : null;
  if (!order || !record || !stage)
    return (
      <>
        <DetailHeader kind="Order" title={id} onClose={onClose} />
        <p className="empty">
          This order has not been placed yet at this moment.
        </p>
      </>
    );
  const batch = batchOfOrder(id, state);
  const partner = batch?.orders.find((alias) => alias !== id);
  const stops = batch ? batchStops(batch) : soloStops(id);
  const restaurantOf = (alias: string) =>
    timeline.document.orders.find((o) => o.alias === alias)?.restaurant ?? '';
  const { eta } = order;
  const scale = timeline.document.clock.travel_time_scale;

  return (
    <>
      <DetailHeader
        kind="Order"
        title={id}
        onClose={onClose}
        aside={<StageBadge stage={stage} />}
      />
      <div className="detail">
        {order.deliveredAt !== null ? (
          <section className="lead">
            <h3>Delivered</h3>
            <p className="lead-value">
              {duration(order.deliveredAt - order.placedAt!)}
            </p>
            <p className="lead-note">
              after the order was placed, in recorded time
            </p>
          </section>
        ) : eta && stage !== 'cancelled' ? (
          <section className="lead">
            <h3>Recorded estimate</h3>
            <p className="lead-value">
              {minutes(eta.remaining_seconds)} min
              <span>
                {minutes(eta.lower_seconds)} to {minutes(eta.upper_seconds)} min
              </span>
            </p>
            <p className="lead-note">
              The customer received this at{' '}
              <span className="mono">{clockTime(eta.at)}</span>. It assumes
              normal travel speed, while simulated riders moved {scale}× faster.
            </p>
          </section>
        ) : null}
        <dl className="facts">
          <Fact name="Restaurant">
            <span className="mono">{record.restaurant}</span>
          </Fact>
          <Fact name="Rider">
            {order.rider ? (
              <AliasLink
                selection={{ kind: 'rider', id: order.rider }}
                onSelect={onSelect}
              />
            ) : order.offer ? (
              <>
                None yet, offered to{' '}
                <span className="mono">{order.offer.rider}</span>
              </>
            ) : (
              'None yet'
            )}
          </Fact>
          <Fact name="Payment">
            {order.paidAt !== null ? (
              <>
                Confirmed at{' '}
                <span className="mono">{clockTime(order.paidAt)}</span>
              </>
            ) : (
              'Not confirmed yet'
            )}
          </Fact>
          {batch && partner && (
            <Fact name="Shared with">
              <AliasLink
                selection={{ kind: 'order', id: partner }}
                onSelect={onSelect}
              />
              <span className="fact-gap">
                <AliasLink
                  selection={{ kind: 'batch', id: batch.id }}
                  onSelect={onSelect}
                >
                  View route
                </AliasLink>
              </span>
            </Fact>
          )}
        </dl>
        <section>
          <h3>{batch ? 'Shared route' : 'Stops'}</h3>
          <StopList stops={stops} state={state} restaurantOf={restaurantOf} />
        </section>
        <section>
          <h3>History</h3>
          <History
            events={timeline.eventsByOrder.get(id) ?? []}
            player={player}
            now={player.position}
          />
        </section>
      </div>
    </>
  );
}
