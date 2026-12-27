import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { loadReplay } from './replay/load.ts';
import { Player } from './replay/player.ts';
import { findMoments, type Moments } from './replay/selectors.ts';
import { ReplayError } from './replay/validate.ts';
import { Demo } from './live/Demo.ts';
import { useMode } from './mode.ts';
import { ModeContext, TopBar } from './TopBar.tsx';
import { BrandMark } from './ui/Brand.tsx';
import { Workspace } from './Workspace.tsx';

type Loaded = {
  status: 'ready';
  player: Player;
  moments: Moments;
  ignoredEvents: number;
};
type State =
  { status: 'loading' } | { status: 'failed'; error: unknown } | Loaded;

// The live views load only when someone opens them.
const DemoView = lazy(() => import('./live/DemoView.tsx'));
const OperationsView = lazy(() => import('./operations/OperationsView.tsx'));

const titles: Record<ReplayError['code'], string> = {
  unreadable: 'The recording could not be read',
  wrong_schema: 'This is not a Tomato Live recording',
  wrong_version: 'This recording needs a different client',
  invalid: 'The recording is damaged',
  empty: 'The recording is empty',
};

function Simulation() {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State>({ status: 'loading' });

  useEffect(() => {
    const abort = new AbortController();
    let player: Player | null = null;
    loadReplay(abort.signal).then(
      ({ timeline, ignoredEvents }) => {
        if (abort.signal.aborted) return;
        const moments = findMoments(timeline);
        player = new Player(timeline, moments.opening);
        setState({ status: 'ready', player, moments, ignoredEvents });
      },
      (error: unknown) => {
        if (!abort.signal.aborted) setState({ status: 'failed', error });
      },
    );
    return () => {
      abort.abort();
      player?.dispose();
    };
  }, [attempt]);

  if (state.status === 'ready') return <Workspace {...state} />;
  if (state.status === 'loading')
    return (
      <main className="page-state">
        <BrandMark size={32} />
        <h1>Loading the recorded simulation</h1>
        <div className="loading-bar" />
      </main>
    );
  const { error } = state;
  return (
    <main className="page-state" role="alert">
      <BrandMark size={32} />
      <h1>
        {error instanceof ReplayError
          ? titles[error.code]
          : 'The replay could not start'}
      </h1>
      <p>
        {error instanceof ReplayError
          ? error.message
          : 'An unexpected problem stopped the replay.'}{' '}
        Nothing is shown, because the replay never fills gaps with made-up data.
      </p>
      <button
        type="button"
        className="button"
        onClick={() => {
          setState({ status: 'loading' });
          setAttempt(attempt + 1);
        }}
      >
        Try again
      </button>
    </main>
  );
}

const pageTitles = {
  simulation: 'Tomato Live',
  demo: 'Live demo · Tomato Live',
  operations: 'Operations · Tomato Live',
};

/**
 * The recording and the live views share their look and nothing else. Leaving
 * the live views stops their stream and their synthetic rider.
 */
export function App() {
  const [mode, go] = useMode();
  const [demo] = useState(() => new Demo());
  const context = useMemo(() => ({ mode, go }), [mode, go]);
  const live = mode !== 'simulation';

  useEffect(() => {
    document.title = pageTitles[mode];
  }, [mode]);
  useEffect(() => {
    if (!live) return;
    demo.resume();
    return () => demo.suspend();
  }, [demo, live]);

  return (
    <ModeContext value={context}>
      {live ? (
        <Suspense
          fallback={
            <div className="workspace">
              <TopBar />
            </div>
          }
        >
          {mode === 'demo' ? (
            <DemoView demo={demo} />
          ) : (
            <OperationsView demo={demo} />
          )}
        </Suspense>
      ) : (
        <Simulation />
      )}
    </ModeContext>
  );
}
