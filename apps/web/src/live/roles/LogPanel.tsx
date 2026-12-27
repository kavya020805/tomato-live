import { wallClock } from '../../ui/format.ts';
import type { Demo } from '../Demo.ts';
import { useDemo } from '../useDemo.ts';

/** What the server confirmed, with the request that proves it. */
export function LogPanel({ demo }: { demo: Demo }) {
  const { evidence, busy } = useDemo(demo);
  return (
    <>
      <section>
        <h3>Confirmed by the server</h3>
        {evidence.length ? (
          <ol className="log" aria-label="Confirmed steps">
            {[...evidence].reverse().map(({ id, at, text, source }) => (
              <li key={id}>
                <time className="mono">{wallClock(at)}</time>
                <span>
                  {text}
                  <code>{source}</code>
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="section-note">
            The page was reloaded, so earlier steps are not listed. The order
            itself continued.
          </p>
        )}
      </section>
      <section>
        <p className="section-note">
          Ending the demonstration cancels its open orders, frees its rider and
          signs all three people out.
        </p>
        <button
          type="button"
          className="button"
          disabled={busy.has('end')}
          onClick={() => void demo.end()}
        >
          End demonstration
        </button>
      </section>
    </>
  );
}
