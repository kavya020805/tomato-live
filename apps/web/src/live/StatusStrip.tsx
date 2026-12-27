import { minutes } from '../ui/format.ts';
import { useNow } from '../ui/hooks.ts';
import type { Demo } from './Demo.ts';
import { finished, shortId, type LiveOrder } from './model.ts';
import { connectionNames, etaText, sessionLeft, statusNames } from './text.ts';
import { useDemo } from './useDemo.ts';

/** The confirmed state in one line, whatever role is open. */
export function StatusStrip(props: {
  demo: Demo;
  live: LiveOrder | undefined;
}) {
  const { live } = props;
  const { session } = useDemo(props.demo);
  const now = useNow();
  const eta = etaText(live?.eta ?? null);
  const over = live ? finished(live.order.status) : false;
  return (
    <section className="metrics live-strip" aria-label="Current state">
      <dl>
        <div className="metric">
          <dt>Order</dt>
          <dd>
            <span className="metric-value">
              {live ? statusNames[live.order.status] : 'None yet'}
            </span>
            {live && (
              <span className="metric-detail mono">
                {shortId(live.order.id)}
              </span>
            )}
          </dd>
        </div>
        <div className="metric">
          <dt>Arrival</dt>
          <dd>
            <span className="metric-value">
              {over ? 'Done' : (eta.value ?? 'Unknown')}
            </span>
            {eta.value && live?.eta && (
              <span className="metric-detail">
                {minutes(live.eta.lower_seconds ?? 0)} to{' '}
                {minutes(live.eta.upper_seconds ?? 0)}
              </span>
            )}
          </dd>
        </div>
        <div className="metric">
          <dt>Live tracking</dt>
          <dd>
            <span
              className="metric-value connection"
              data-connection={live?.connection ?? 'none'}
            >
              {live ? connectionNames[live.connection] : 'Not started'}
            </span>
          </dd>
        </div>
        <div className="metric">
          <dt>Payment</dt>
          <dd>
            <span className="metric-value">
              {!live
                ? 'None yet'
                : live.order.payment_status === 'SUCCEEDED'
                  ? 'Settled'
                  : 'Pending'}
            </span>
          </dd>
        </div>
        <div className="metric">
          <dt>Demonstration</dt>
          <dd>
            <span className="metric-value">
              {session ? sessionLeft(session.expires_at, now) : ''}
            </span>
          </dd>
        </div>
      </dl>
    </section>
  );
}
