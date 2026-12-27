import { Check, Route } from 'lucide-react';
import type { OrderStatus } from '../../api/types.ts';
import { Fact } from '../../inspector/parts.tsx';
import { ago, wallClock } from '../../ui/format.ts';
import { useNow } from '../../ui/hooks.ts';
import type { Demo } from '../Demo.ts';
import { finished, rupees, type LiveOrder } from '../model.ts';
import { connectionNames, etaText } from '../text.ts';
import { useDemo } from '../useDemo.ts';
import { CancelButton, LiveBadge, OrderChoice, OrderId } from './parts.tsx';

const line: { status: OrderStatus; name: string }[] = [
  { status: 'PLACED', name: 'Placed' },
  { status: 'ACCEPTED', name: 'Accepted by the restaurant' },
  { status: 'READY', name: 'Ready for collection' },
  { status: 'PICKED_UP', name: 'Collected by the rider' },
  { status: 'DELIVERED', name: 'Delivered' },
];

function Timeline({ live }: { live: LiveOrder }) {
  const { history, order } = live;
  const cancelled = history.find(({ status }) => status === 'CANCELLED');
  const at = line.findIndex(({ status }) => status === order.status);
  const steps = cancelled
    ? [
        ...line.filter(({ status }) =>
          history.some((entry) => entry.status === status),
        ),
        { status: 'CANCELLED' as const, name: 'Cancelled' },
      ]
    : line;
  return (
    <ol className="timeline">
      {steps.map(({ status, name }, i) => {
        const entry = history.find((e) => e.status === status);
        const done = cancelled !== undefined || i <= at;
        const now = status === order.status;
        return (
          <li
            key={status}
            data-state={now ? 'now' : done ? 'done' : 'later'}
            aria-current={now ? 'step' : undefined}
          >
            <span className="timeline-mark" aria-hidden="true">
              {done && <Check size={11} strokeWidth={3.5} />}
            </span>
            <span>{name}</span>
            {entry && <time className="mono">{wallClock(entry.at)}</time>}
          </li>
        );
      })}
    </ol>
  );
}

/** Everything the customer may know about their own order, and no more. */
export function CustomerPanel(props: {
  demo: Demo;
  live: LiveOrder | undefined;
}) {
  const { demo, live } = props;
  const { busy, session, orders } = useDemo(demo);
  const now = useNow();
  if (!live)
    return (
      <section>
        <p className="lead-text">Hungry, and nothing ordered yet</p>
        <p className="lead-note">
          One Paneer thali and two Masala chaas for {rupees(34900)}. The guide
          below places the order.
        </p>
      </section>
    );
  const { order, location, locationFresh, riderId, connection } = live;
  const eta = etaText(live.eta);
  const over = finished(order.status);
  const seen =
    location && now + live.clockAhead - Date.parse(location.received_at);
  const delivered = live.history.find(({ status }) => status === 'DELIVERED');
  return (
    <>
      <section className="lead">
        <OrderChoice demo={demo} />
        <h3>
          {over ? 'Order' : 'Arrives in'}
          <LiveBadge live={live} />
        </h3>
        {eta.value ? (
          <p className="lead-value">
            {eta.value}
            {eta.range && <span>{eta.range}</span>}
          </p>
        ) : (
          <p className="lead-value">
            {delivered
              ? 'Delivered'
              : order.status === 'CANCELLED'
                ? 'Cancelled'
                : 'Not known yet'}
          </p>
        )}
        <p className="lead-note">{eta.note}</p>
        {live.eta?.shared_delivery && !over && (
          <p className="shared-note">
            <Route size={14} aria-hidden="true" />
            Your rider also carries another order on this trip.
          </p>
        )}
      </section>
      <section>
        <Timeline live={live} />
      </section>
      <section>
        <dl className="facts">
          <Fact name="Order">
            <OrderId id={order.id} />
          </Fact>
          <Fact name="Payment">
            {order.payment_status === 'SUCCEEDED' ? 'Settled' : 'Pending'}
            {order.refund_required && ', refund under review'}
          </Fact>
          <Fact name="Rider">
            {riderId ? <OrderId id={riderId} /> : 'None yet'}
          </Fact>
          <Fact name="Last position">
            {over
              ? 'No longer shared'
              : location && locationFresh && seen !== null
                ? ago(seen)
                : riderId
                  ? 'Too old to show'
                  : 'After a rider accepts'}
          </Fact>
          <Fact name="Live tracking">{connectionNames[connection]}</Fact>
        </dl>
      </section>
      <section>
        <h3>
          Items <span>{rupees(order.total)}</span>
        </h3>
        <ul className="mini-rows">
          {order.items.map((item) => (
            <li key={item.name}>
              <span>
                {item.quantity} × {item.name}
              </span>
              <span>{rupees(item.quantity * item.unit_price)}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="panel-actions">
        {order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED' && (
          <button
            type="button"
            className="button"
            disabled={busy.size > 0}
            onClick={() => void demo.pay()}
          >
            Pay {rupees(order.total)}
          </button>
        )}
        {order.status === 'PLACED' && (
          <CancelButton
            busy={busy.size > 0}
            onCancel={() => void demo.setStatus('customer', 'CANCELLED')}
          >
            Cancel order
          </CancelButton>
        )}
        {session && orders.length < session.max_orders && (
          <button
            type="button"
            className="button"
            disabled={busy.size > 0}
            onClick={() => void demo.placeOrder()}
          >
            Place another order
          </button>
        )}
      </section>
    </>
  );
}
