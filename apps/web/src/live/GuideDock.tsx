import { ArrowRight, Check, LoaderCircle, Pause, Play } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Demo } from './Demo.ts';
import { phases, steps, type LiveOrder, type Step } from './model.ts';
import { problemText, stepText } from './text.ts';
import { useDemo } from './useDemo.ts';

type Props = {
  demo: Demo;
  step: Step | null;
  live: LiveOrder | undefined;
  onAdvance: () => void;
  onAutoplay: () => void;
};

/** Which part of the delivery is done, from confirmed state only. */
function Progress({ step, done }: { step: Step | null; done: boolean }) {
  const at = step ? steps.indexOf(step) : done ? steps.length : 0;
  return (
    <ol className="phases" aria-label="Progress">
      {phases.map(({ name, from }, i) => {
        const start = steps.indexOf(from);
        const next = phases[i + 1];
        const end = next ? steps.indexOf(next.from) : steps.length;
        const state = at >= end ? 'done' : at >= start ? 'now' : 'later';
        return (
          <li
            key={name}
            data-state={state}
            aria-current={state === 'now' ? 'step' : undefined}
          >
            {name}
            <span className="sr-only">
              {state === 'done' ? ', done' : state === 'now' ? ', now' : ''}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Dock(props: {
  title: string;
  detail: string;
  problem?: boolean;
  progress?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section
      className="dock guide"
      aria-label="Guide"
      data-problem={props.problem ?? false}
    >
      {props.progress}
      <div className="guide-row">
        <div
          className="guide-text"
          role={props.problem ? 'alert' : 'status'}
          aria-atomic="true"
        >
          <h2>{props.title}</h2>
          <p>{props.detail}</p>
        </div>
        <div className="guide-actions">{props.children}</div>
      </div>
    </section>
  );
}

/** One obvious next step, and the same operations as the role panels. */
export function GuideDock({ demo, step, live, onAdvance, onAutoplay }: Props) {
  const snapshot = useDemo(demo);
  const { phase, busy, problem, autoplay, rider, orders, released } = snapshot;
  const said = problem && problemText(problem);

  if (phase === 'checking')
    return <Dock title="Asking the server" detail="One moment, please." />;
  if (phase === 'unreachable')
    return (
      <Dock
        problem
        title={said?.title ?? 'The server cannot be reached'}
        detail="The recorded simulation works without it."
      >
        <button
          type="button"
          className="button primary"
          onClick={() => void demo.open()}
        >
          Try again
        </button>
      </Dock>
    );
  if (phase === 'disabled')
    return (
      <Dock
        title="The live demo is switched off here"
        detail="This server runs without demonstrations. The recorded simulation shows the same dispatch rules at work."
      />
    );
  if (phase === 'idle' || phase === 'ended')
    return (
      <Dock
        problem={said !== null}
        title={
          said?.title ??
          (phase === 'ended'
            ? 'The demonstration is over'
            : 'Follow one real delivery')
        }
        detail={
          said?.detail ??
          (phase === 'ended'
            ? 'Its rider and reservations were released. You can start a new one.'
            : 'Creates a synthetic customer, restaurant and rider. You then place a real test order with a mock payment. Nothing exists before you start.')
        }
      >
        <button
          type="button"
          className="button primary"
          disabled={busy.has('start')}
          onClick={() => void demo.start()}
        >
          {busy.has('start') ? 'Starting' : 'Start live demo'}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </Dock>
    );

  const text = step && stepText(step, live?.order);
  const cancelled = live?.order.status === 'CANCELLED';
  const left = demo.distanceLeft;
  const waiting = busy.size > 0 || step === 'offer' || rider.heading !== null;
  const more = orders.length < (snapshot.session?.max_orders ?? 0);
  const connectionLost = problem?.error.code === 'TRACKING_LOST';
  return (
    <Dock
      problem={said !== null}
      progress={<Progress step={step} done={!cancelled && step === null} />}
      title={
        said?.title ??
        text?.title ??
        (cancelled ? 'The order was cancelled' : 'Delivered')
      }
      detail={
        said?.detail ??
        (left !== null
          ? `${Math.round(left)} m to go. ${text?.detail ?? ''}`
          : (text?.detail ??
            (released
              ? `The stream closed by itself, and the rider has ${released.free} of ${released.capacity} slots free again.`
              : cancelled
                ? 'Its payment, if any, is marked for a refund review.'
                : 'The stream closed by itself.')))
      }
    >
      {connectionLost ? (
        <button
          type="button"
          className="button primary"
          onClick={demo.reconnect}
        >
          Reconnect
        </button>
      ) : step ? (
        <>
          <button
            type="button"
            className="button autoplay"
            aria-pressed={autoplay}
            onClick={onAutoplay}
          >
            {autoplay ? (
              <Pause size={15} aria-hidden="true" />
            ) : (
              <Play size={15} aria-hidden="true" />
            )}
            {autoplay ? 'Stop autoplay' : 'Autoplay'}
          </button>
          <button
            type="button"
            className="button primary"
            disabled={waiting}
            onClick={onAdvance}
          >
            {waiting ? (
              <LoaderCircle size={16} className="turning" aria-hidden="true" />
            ) : (
              <ArrowRight size={16} aria-hidden="true" />
            )}
            {rider.heading ? 'Riding' : text?.action}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="button primary"
          disabled={!more || busy.size > 0}
          onClick={() => void demo.placeOrder()}
        >
          {more ? (
            'Place another order'
          ) : (
            <>
              <Check size={16} aria-hidden="true" />
              All orders used
            </>
          )}
        </button>
      )}
    </Dock>
  );
}
