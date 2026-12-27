import { Route } from 'lucide-react';
import { Fact } from '../../inspector/parts.tsx';
import { ago, span } from '../../ui/format.ts';
import { useNow } from '../../ui/hooks.ts';
import type { Demo } from '../Demo.ts';
import { finished } from '../model.ts';
import { staleAfterMs } from '../text.ts';
import { useDemo } from '../useDemo.ts';
import { LiveBadge, OrderId } from './parts.tsx';

/** The rider's work: offers, assigned orders and the recommended stops. */
export function RiderPanel({ demo }: { demo: Demo }) {
  const { rider, orders, session, busy } = useDemo(demo);
  const now = useNow();
  const { receipt, offers, route, online } = rider;
  const waiting = busy.size > 0;
  const age = receipt
    ? now + (orders.at(-1)?.clockAhead ?? 0) - Date.parse(receipt.received_at)
    : null;
  const stale = age === null || age > staleAfterMs;
  const mine = orders.filter(
    ({ order }) => rider.accepted.includes(order.id) && !finished(order.status),
  );
  const numberOf = (id: string) =>
    orders.find(({ order }) => order.id === id)?.number;
  const capacity = session?.rider.capacity ?? 0;
  return (
    <>
      <section className="lead">
        <h3>
          Status
          <button
            type="button"
            className="button small"
            disabled={waiting}
            onClick={online ? demo.goOffline : demo.goOnline}
          >
            {online ? 'Go offline' : 'Go online'}
          </button>
        </h3>
        <p className="lead-text">
          {stale ? 'Offline' : online ? 'Online' : 'Online until it goes stale'}
        </p>
        <p className="lead-note">
          {age === null
            ? 'No position sent yet.'
            : `Last synthetic position ${ago(age)}.`}{' '}
          {online && 'A new one follows every 5 seconds.'}
        </p>
        <p className="slots">
          {Array.from({ length: capacity }, (_, i) => (
            <i key={i} data-used={i < mine.length} aria-hidden="true" />
          ))}
          <span>
            {mine.length} of {capacity} delivery slots used
          </span>
        </p>
      </section>
      <section>
        <h3>Offers</h3>
        {offers.length ? (
          <ul className="offers" aria-label="Offers">
            {offers.map(({ offer_id, order_id }) => (
              <li key={offer_id}>
                <span>
                  Order {numberOf(order_id)} <OrderId id={order_id} />
                </span>
                <button
                  type="button"
                  className="button"
                  disabled={waiting}
                  onClick={() => void demo.takeOffer(offer_id)}
                >
                  Accept
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="section-note">
            {online
              ? 'None right now. This list asks again while an order waits.'
              : 'Riders get offers only while they are online.'}
          </p>
        )}
        {offers.length > 0 && (
          <p className="section-note">
            An offer lasts a short time. The server refuses it afterwards and
            makes a new one.
          </p>
        )}
      </section>
      <section>
        <h3>Active deliveries</h3>
        {mine.length ? (
          mine.map((live) => (
            <div
              key={live.order.id}
              className="assignment"
              role="group"
              aria-label={`Order ${live.number}`}
            >
              <span>
                Order {live.number} <OrderId id={live.order.id} />
                <LiveBadge live={live} />
              </span>
              <button
                type="button"
                className="button"
                disabled={waiting}
                onClick={() =>
                  void demo.setStatus(
                    'rider',
                    live.order.status === 'READY' ? 'PICKED_UP' : 'DELIVERED',
                    live.order.id,
                  )
                }
              >
                {live.order.status === 'READY'
                  ? 'Confirm pickup'
                  : 'Confirm delivery'}
              </button>
            </div>
          ))
        ) : (
          <p className="section-note">None.</p>
        )}
      </section>
      {mine.length > 0 && !route?.stops.length && (
        <section>
          <h3>Next stop</h3>
          <ol className="stops">
            {mine.map(({ order, number }) => {
              const collect = order.status === 'READY';
              return (
                <li key={order.id} data-type={collect ? 'PICKUP' : 'DELIVERY'}>
                  <span className="stop-mark mono" aria-hidden="true">
                    {number}
                  </span>
                  <span>
                    {collect
                      ? `Collect order ${number} at the restaurant`
                      : `Deliver order ${number} to the customer`}
                  </span>
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {route && route.stops.length > 0 && mine.length > 0 && (
        <section>
          <h3>
            Recommended stops
            {route.intelligent_batch && (
              <span className="shared">
                <Route size={13} aria-hidden="true" />
                shared route
              </span>
            )}
          </h3>
          <ol className="stops">
            {route.stops.map((stop, i) => (
              <li key={`${stop.type}-${stop.order_id}`} data-type={stop.type}>
                <span className="stop-mark mono" aria-hidden="true">
                  {i + 1}
                </span>
                <span>
                  {stop.type === 'PICKUP' ? 'Collect' : 'Deliver'} order{' '}
                  {numberOf(stop.order_id)}
                </span>
                {i === 0 && <span className="stop-state">Next</span>}
              </li>
            ))}
          </ol>
          {route.remaining_seconds !== null && (
            <dl className="facts">
              <Fact name="Remaining">
                {Math.round(route.remaining_meters ?? 0)} m, about{' '}
                {span(route.remaining_seconds)}
              </Fact>
            </dl>
          )}
        </section>
      )}
      {mine.length > 0 && (
        <section className="panel-actions">
          <button
            type="button"
            className="button quiet"
            disabled={rider.heading !== null}
            onClick={() => demo.ride('pickup')}
          >
            Ride to the restaurant
          </button>
          <button
            type="button"
            className="button quiet"
            disabled={rider.heading !== null}
            onClick={() => demo.ride('delivery')}
          >
            Ride to the customer
          </button>
        </section>
      )}
    </>
  );
}
