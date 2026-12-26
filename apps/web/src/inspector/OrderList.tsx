import { Route } from 'lucide-react';
import { memo } from 'react';
import type { Selection } from '../replay/selection.ts';
import { batchOfOrder, stageOf, type Stage } from '../replay/selectors.ts';
import type { OrderState, ReplayState } from '../replay/state.ts';
import { clockTime, minutes } from '../ui/format.ts';
import { StageBadge, stageNames } from '../ui/Stage.tsx';

type RowProps = {
  order: OrderState;
  stage: Stage;
  restaurant: string;
  shared: boolean;
  onSelect: (selection: Selection) => void;
};

/** An unchanged order keeps its object, so its row does not render again. */
const OrderRow = memo(function OrderRow(props: RowProps) {
  const { order, stage, restaurant, shared, onSelect } = props;
  return (
    <li>
      <button
        type="button"
        id={`row-order-${order.alias}`}
        className="row"
        onClick={() => onSelect({ kind: 'order', id: order.alias })}
      >
        <span className="row-id mono">{order.alias}</span>
        <span className="row-main">
          <StageBadge stage={stage} />
          <span className="row-sub">
            <span className="mono">{restaurant}</span>
            {order.rider && (
              <>
                {' '}
                with <span className="mono">{order.rider}</span>
              </>
            )}
            {shared && (
              <span className="shared">
                <Route size={12} aria-hidden="true" />
                shared
              </span>
            )}
          </span>
        </span>
        <span className="row-end">
          {order.deliveredAt !== null ? (
            <>
              <span className="mono">{clockTime(order.deliveredAt)}</span>
              <small>delivered at</small>
            </>
          ) : order.eta && stage !== 'cancelled' ? (
            <>
              <span className="mono">
                {minutes(order.eta.remaining_seconds)}
              </span>
              <small>min estimate</small>
            </>
          ) : null}
        </span>
      </button>
    </li>
  );
});

const pipeline: { stage: Stage; name: string }[] = [
  { stage: 'kitchen', name: 'Preparing' },
  { stage: 'waiting', name: 'Waiting' },
  { stage: 'assigned', name: 'Assigned' },
  { stage: 'onway', name: 'On way' },
  { stage: 'delivered', name: 'Delivered' },
];

type Props = {
  state: ReplayState;
  restaurants: ReadonlyMap<string, string>;
  stage: Stage | null;
  term: string;
  onStage?: (stage: Stage | null) => void;
  onSelect: (selection: Selection) => void;
};

export function OrderList(props: Props) {
  const { state, restaurants, stage: wanted, term, onStage, onSelect } = props;
  const counts = new Map<Stage, number>();
  const rows: { order: OrderState; stage: Stage }[] = [];
  for (const order of state.orders.values()) {
    const stage = stageOf(order);
    if (!stage) continue;
    counts.set(stage, (counts.get(stage) ?? 0) + 1);
    if ((!wanted || stage === wanted) && order.alias.includes(term))
      rows.push({ order, stage });
  }
  const steps = counts.has('cancelled')
    ? [...pipeline, { stage: 'cancelled' as const, name: 'Cancelled' }]
    : pipeline;

  return (
    <>
      {onStage && (
        <div className="pipeline" role="group" aria-label="Filter by status">
          {steps.map(({ stage, name }) => (
            <button
              key={stage}
              type="button"
              data-stage={stage}
              aria-pressed={wanted === stage}
              onClick={() => onStage(wanted === stage ? null : stage)}
            >
              <span className="pipeline-count mono">
                {counts.get(stage) ?? 0}
              </span>
              <span>{name}</span>
            </button>
          ))}
        </div>
      )}
      {term && rows.length > 0 && <h2 className="list-title">Orders</h2>}
      {rows.length > 0 ? (
        <ul className="rows" aria-label="Orders">
          {rows.map(({ order, stage }) => (
            <OrderRow
              key={order.alias}
              order={order}
              stage={stage}
              restaurant={restaurants.get(order.alias) ?? ''}
              shared={batchOfOrder(order.alias, state) !== undefined}
              onSelect={onSelect}
            />
          ))}
        </ul>
      ) : (
        <p className="empty">
          {term
            ? `No order placed so far matches ${term}.`
            : wanted
              ? `No order is ${wanted === 'waiting' ? 'waiting for a rider' : stageNames[wanted].toLowerCase()} at this moment.`
              : 'No order has been placed yet at this moment.'}
        </p>
      )}
    </>
  );
}
