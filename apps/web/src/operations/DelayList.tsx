import type { Delays } from '../api/types.ts';
import { shortId } from '../live/model.ts';
import { statusNames } from '../live/text.ts';
import { span, words } from '../ui/format.ts';

/** Why orders wait, and what an operator should look at first. */
export function DelayList({ delays }: { delays: Delays }) {
  const { items, page_counts: counts } = delays;
  const most = Math.max(1, ...counts.map(({ count }) => count));
  return (
    <>
      <section>
        <h3>Reasons</h3>
        {counts.length ? (
          <ul className="bars" aria-label="Orders by reason">
            {[...counts]
              .sort((a, b) => b.count - a.count)
              .map(({ code, count }) => (
                <li key={code}>
                  <span>{words(code)}</span>
                  <span>{count}</span>
                  <i
                    style={{ width: `${(count / most) * 100}%` }}
                    aria-hidden="true"
                  />
                </li>
              ))}
          </ul>
        ) : (
          <p className="section-note">No order is open right now.</p>
        )}
      </section>
      {items.length > 0 && (
        <section>
          <h3>Orders</h3>
          <ul className="delays" aria-label="Open orders">
            {items.map((item) => (
              <li key={item.order_id} data-delayed={item.is_delayed ?? false}>
                <p>
                  <span className="mono" title={item.order_id}>
                    {shortId(item.order_id)}
                  </span>
                  <span>{statusNames[item.status]}</span>
                  <b>
                    {item.is_delayed === null
                      ? 'Not clear'
                      : item.is_delayed
                        ? 'Delayed'
                        : 'Within limits'}
                  </b>
                </p>
                <p>
                  {words(item.code)}
                  {item.observed_seconds !== null &&
                    `, for ${span(item.observed_seconds)}`}
                  {item.threshold_seconds !== null &&
                    ` of ${span(item.threshold_seconds)} allowed`}
                </p>
                {item.action !== 'None' && (
                  <p className="delay-action">{item.action}</p>
                )}
              </li>
            ))}
          </ul>
          {delays.next_after && (
            <p className="section-note">
              Only the first {items.length} orders are listed and counted here.
            </p>
          )}
        </section>
      )}
    </>
  );
}
