import { useState, type ReactNode } from 'react';
import { StageBadge } from '../../ui/Stage.tsx';
import type { Demo } from '../Demo.ts';
import { shortId, type LiveOrder } from '../model.ts';
import { liveStage } from '../text.ts';
import { useDemo } from '../useDemo.ts';

export function LiveBadge({ live }: { live: LiveOrder }) {
  const stage = liveStage(live);
  return stage ? (
    <StageBadge stage={stage} />
  ) : (
    <span className="stage">
      {live.order.payment_status === 'SUCCEEDED' ? 'Paid' : 'Placed'}
    </span>
  );
}

/** Appears once there is a choice. The strip and the map follow it. */
export function OrderChoice({ demo }: { demo: Demo }) {
  const { orders, currentId } = useDemo(demo);
  if (orders.length < 2) return null;
  return (
    <div className="order-choice" role="group" aria-label="Order">
      {orders.map((live) => (
        <button
          key={live.order.id}
          type="button"
          aria-pressed={live.order.id === currentId}
          onClick={() => demo.selectOrder(live.order.id)}
        >
          Order {live.number}
        </button>
      ))}
    </div>
  );
}

/** Asks once more, because a cancellation cannot be taken back. */
export function CancelButton(props: {
  busy: boolean;
  onCancel: () => void;
  children: ReactNode;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button
        type="button"
        className="button quiet"
        disabled={props.busy}
        onClick={() => setAsking(true)}
      >
        {props.children}
      </button>
    );
  return (
    <span className="confirm" role="group" aria-label="Cancel this order?">
      <button
        type="button"
        className="button danger"
        disabled={props.busy}
        onClick={props.onCancel}
      >
        Yes, cancel it
      </button>
      <button
        type="button"
        className="button quiet"
        autoFocus
        onClick={() => setAsking(false)}
      >
        Keep it
      </button>
    </span>
  );
}

export const OrderId = ({ id }: { id: string }) => (
  <span className="mono" title={id}>
    {shortId(id)}
  </span>
);
