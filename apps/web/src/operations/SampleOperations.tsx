import { useEffect, useRef } from 'react';
import type { Delays, Pressure } from '../api/types.ts';
import { Fact } from '../inspector/parts.tsx';
import { plural } from '../ui/format.ts';
import { OperationsBoard } from './OperationsBoard.tsx';
import file from './sample.json';

/** Made by apps/api/scripts/operations-sample.ts and bundled with the page. */
const sample = file as {
  synthetic: true;
  pressure: Pressure;
  delays: Delays;
  deliveries: { to_restaurant: number; to_customer: number };
  fleet: { free: number; partly: number; full: number; silent: number };
};
const evidence = { pressure: sample.pressure, delays: sample.delays };

/** What the delay rules ask an operator to look at, the most frequent first. */
const advice = [
  ...Map.groupBy(
    sample.delays.items.filter(
      // A silent or halted rider needs a look before anything is late.
      ({ is_delayed, quality }) => is_delayed ?? quality === 'HEURISTIC',
    ),
    ({ action }) => action,
  ),
]
  .map(([action, items]) => ({ action, count: items.length }))
  .sort((a, b) => b.count - a.count);

function Fleet() {
  const { deliveries, fleet } = sample;
  return (
    <>
      <section>
        <h3>Active deliveries</h3>
        <dl className="facts">
          <Fact name="On the way to a restaurant">
            {deliveries.to_restaurant}
          </Fact>
          <Fact name="On the way to a customer">{deliveries.to_customer}</Fact>
        </dl>
      </section>
      <section>
        <h3>Rider availability</h3>
        <dl className="facts">
          <Fact name="Free">{fleet.free}</Fact>
          <Fact name="One of two slots taken">{fleet.partly}</Fact>
          <Fact name="Both slots taken">{fleet.full}</Fact>
          <Fact name="No recent position">{fleet.silent}</Fact>
        </dl>
      </section>
      <section>
        <h3>What to look at first</h3>
        <ul className="delays" aria-label="Recommendations">
          {advice.map(({ action, count }) => (
            <li key={action} data-delayed>
              <p>
                <span>{action}</span>
                <b>{plural(count, 'order')}</b>
              </p>
            </li>
          ))}
        </ul>
        <p className="section-note">
          The same fixed rules give these hints for real orders. They never act
          by themselves.
        </p>
      </section>
    </>
  );
}

/**
 * The operations page without operations: a bundled, invented evening. It has
 * no request, no token and no action, so it cannot show or change anything of
 * a server.
 */
export function SampleOperations({ onLeave }: { onLeave: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  const lead = (
    <section className="sample-lead">
      <h3 ref={heading} tabIndex={-1}>
        Sample operations
        <span className="sample-mark">Not live</span>
      </h3>
      <p className="section-note">
        Sample operations — recorded or synthetic read-only preview. Every
        order, rider and zone here is invented, and nothing comes from this
        server.
      </p>
      <button type="button" className="button small" onClick={onLeave}>
        Back to operator sign-in
      </button>
    </section>
  );
  return (
    <OperationsBoard
      title="Sample operations"
      figures="Sample demand, not live"
      evidence={evidence}
      area={[]}
      caption={
        <>
          <p className="recorded">
            <span className="sample-mark">Sample</span>
            Invented demand
          </p>
          <p className="scenario">Not live, and not from this server</p>
        </>
      }
      lead={lead}
      more={{
        name: 'Fleet',
        content: (
          <>
            {lead}
            <Fleet />
          </>
        ),
      }}
      startsOpen
    />
  );
}
