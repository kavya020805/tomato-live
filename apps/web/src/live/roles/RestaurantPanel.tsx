import type { Demo } from '../Demo.ts';
import { rupees } from '../model.ts';
import { useDemo } from '../useDemo.ts';
import { CancelButton, LiveBadge, OrderId } from './parts.tsx';

/** The kitchen's orders with the moves the server allows right now. */
export function RestaurantPanel({ demo }: { demo: Demo }) {
  const { orders, busy } = useDemo(demo);
  const waiting = busy.size > 0;
  if (!orders.length)
    return (
      <section>
        <p className="lead-text">No orders yet</p>
        <p className="lead-note">Orders appear here once a customer pays.</p>
      </section>
    );
  return (
    <>
      {[...orders].reverse().map((live) => {
        const { order, number } = live;
        const paid = order.payment_status === 'SUCCEEDED';
        const act = (status: 'ACCEPTED' | 'READY' | 'CANCELLED') => () =>
          void demo.setStatus('restaurant', status, order.id);
        return (
          <section
            key={order.id}
            className="ticket"
            aria-label={`Order ${number}`}
          >
            <h3>
              <span>
                Order {number} <OrderId id={order.id} />
              </span>
              <LiveBadge live={live} />
            </h3>
            <ul className="mini-rows">
              {order.items.map((item) => (
                <li key={item.name}>
                  <span>
                    {item.quantity} × {item.name}
                  </span>
                </li>
              ))}
              <li>
                <span>Total</span>
                <span>{rupees(order.total)}</span>
              </li>
            </ul>
            <p className="section-note">
              {order.status === 'PLACED'
                ? paid
                  ? 'Paid. It can be accepted now.'
                  : 'Not paid yet, so the server refuses an acceptance.'
                : order.status === 'ACCEPTED'
                  ? 'In preparation. Marking it ready starts the search for a rider.'
                  : order.status === 'READY'
                    ? live.riderId
                      ? 'Ready. A rider is on the way to collect it.'
                      : 'Ready. Dispatch is looking for a rider.'
                    : order.status === 'CANCELLED'
                      ? order.refund_required
                        ? 'Cancelled. The payment waits for a refund review.'
                        : 'Cancelled before any payment.'
                      : 'Handed over to the rider.'}
            </p>
            {(order.status === 'PLACED' || order.status === 'ACCEPTED') && (
              <div className="panel-actions">
                {order.status === 'PLACED' ? (
                  <button
                    type="button"
                    className="button"
                    disabled={waiting || !paid}
                    onClick={act('ACCEPTED')}
                  >
                    Accept
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button"
                    disabled={waiting}
                    onClick={act('READY')}
                  >
                    Mark READY
                  </button>
                )}
                <CancelButton busy={waiting} onCancel={act('CANCELLED')}>
                  Cancel order
                </CancelButton>
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}
