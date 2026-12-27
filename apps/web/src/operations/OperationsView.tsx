import { useEffect, useMemo, useRef, useState } from 'react';
import { readDelays, readDemoOperations, readSurge } from '../api/endpoints.ts';
import type { Demo } from '../live/Demo.ts';
import { useDemo } from '../live/useDemo.ts';
import { ago } from '../ui/format.ts';
import { useNow } from '../ui/hooks.ts';
import { usePolled } from '../ui/usePolled.ts';
import { OperationsBoard, type Evidence } from './OperationsBoard.tsx';
import { SampleOperations } from './SampleOperations.tsx';
import { SignIn } from './SignIn.tsx';
import { SystemState } from './SystemState.tsx';

const everyMs = 10_000;
/** Evidence older than this is still shown, and called old. */
const oldAfterMs = 30_000;

/** Where the actors of a demonstration are. */
const neighbourhood = [
  { lat: 23.02, lng: 72.54 },
  { lat: 23.05, lng: 72.575 },
];
const city = [
  { lat: 22.99, lng: 72.5 },
  { lat: 23.08, lng: 72.62 },
];

type LiveProps = {
  demo: Demo;
  /** Someone just left the sample, so the keyboard returns to its button. */
  returned: boolean;
  onSample: () => void;
};

function LiveOperations({ demo, returned, onSample }: LiveProps) {
  const { session } = useDemo(demo);
  // An operator's token lives in this view only and is gone when it closes.
  const [admin, setAdmin] = useState<string | null>(null);
  const sample = useRef<HTMLButtonElement>(null);
  const now = useNow();
  useEffect(() => {
    if (returned) sample.current?.focus({ preventScroll: true });
  }, [returned]);

  const own = session?.customer.token ?? null;
  const read = useMemo(
    () =>
      admin
        ? async (signal: AbortSignal): Promise<Evidence> => {
            const [pressure, delays] = await Promise.all([
              readSurge(admin, signal),
              readDelays(admin, '', signal),
            ]);
            return { pressure, delays };
          }
        : own
          ? (signal: AbortSignal) => readDemoOperations(own, signal)
          : null,
    [admin, own],
  );
  const { data, at, error, loading, refresh } = usePolled(read, everyMs);
  const old = at !== null && now - at > oldAfterMs;
  const scope = admin ? 'the whole city' : 'your demonstration';

  return (
    <OperationsBoard
      title="Operations"
      figures="Current demand"
      evidence={data}
      area={admin === null && own !== null ? neighbourhood : city}
      caption={
        <>
          <p className="recorded">
            <span
              className="current-mark"
              data-old={old || at === null}
              aria-hidden="true"
            />
            Current demand
          </p>
          <p className="scenario">
            {at === null
              ? 'No evidence loaded yet'
              : `In ${scope}, read ${ago(now - at)}`}
          </p>
        </>
      }
      lead={
        <>
          <SignIn
            scope={admin ? 'city' : own ? 'demo' : 'none'}
            at={at}
            now={now}
            old={old}
            loading={loading}
            error={error}
            onRefresh={refresh}
            onAdmin={setAdmin}
          />
          {!admin && (
            <section>
              <p className="section-note">
                Sample operations — recorded or synthetic read-only preview. No
                sign-in is needed.
              </p>
              <button
                ref={sample}
                type="button"
                className="button small"
                onClick={onSample}
              >
                Explore sample operations
              </button>
            </section>
          )}
        </>
      }
      more={{ name: 'System', content: <SystemState demo={demo} /> }}
      startsOpen={own === null}
    />
  );
}

/** Live evidence and the sample never share a view, a token or a request. */
export default function OperationsView({ demo }: { demo: Demo }) {
  const [view, setView] = useState<'live' | 'sample' | 'returned'>('live');
  return view === 'sample' ? (
    <SampleOperations onLeave={() => setView('returned')} />
  ) : (
    <LiveOperations
      demo={demo}
      returned={view === 'returned'}
      onSample={() => setView('sample')}
    />
  );
}
