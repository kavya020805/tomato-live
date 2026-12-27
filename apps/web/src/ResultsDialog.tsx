import { Check, Copy, X } from 'lucide-react';
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { peakPressure } from './replay/selectors.ts';
import type { Timeline } from './replay/timeline.ts';
import { ProjectLinks, repository } from './TopBar.tsx';
import { clockTime, duration, plural } from './ui/format.ts';
import { useCopied } from './ui/hooks.ts';

type Props = {
  open: boolean;
  timeline: Timeline;
  ignoredEvents: number;
  onClose: () => void;
};

function Result(props: { name: string; value: string; children?: ReactNode }) {
  return (
    <div className="result">
      <dt>{props.name}</dt>
      <dd>{props.value}</dd>
      {props.children && <dd className="result-note">{props.children}</dd>}
    </div>
  );
}

/** Totals measured after the run, kept apart from the moving counts. */
export function ResultsDialog(props: Props) {
  const { open, timeline, ignoredEvents, onClose } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [copied, copy] = useCopied();
  const { metrics, scenario, source, clock } = timeline.document;
  const peak = useMemo(() => peakPressure(timeline), [timeline]);
  const enabled = [
    scenario.features.batching && 'shared deliveries',
    scenario.features.surge && 'surge-aware dispatch',
    scenario.features.rateLimits && 'rate limits',
  ].filter((name) => typeof name === 'string');

  const delivered = metrics.orders ? metrics.delivered / metrics.orders : 0;
  const scaled = `Riders in the simulation travelled ${clock.travel_time_scale}× faster than modelled speed, so this is not a real travel time.`;
  const timings: { name: string; ms: number; tone: string; note?: string }[] = [
    {
      name: 'Ready until offered to a rider, median',
      ms: metrics.ready_to_offer_p50_ms,
      tone: 'wait',
    },
    {
      name: 'Ready until offered to a rider, 95th percentile',
      ms: metrics.ready_to_offer_p95_ms,
      tone: 'wait',
      ...(peak && {
        note: `The pressure snapshots show up to ${plural(peak.waiting, 'waiting order')} and as few as ${plural(peak.freeSlots, 'free rider slot')}.`,
      }),
    },
    {
      name: 'Accepted until picked up, median',
      ms: metrics.acceptance_to_pickup_p50_ms,
      tone: 'travel',
    },
    {
      name: 'Picked up until delivered, median',
      ms: metrics.pickup_to_delivery_p50_ms,
      tone: 'travel',
      note: scaled,
    },
  ];
  const longest = Math.max(1, ...timings.map(({ ms }) => ms));

  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);

  return (
    <dialog
      ref={dialog}
      className="results"
      aria-labelledby="results-title"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="results-body">
        <header>
          <h2 id="results-title">Run results</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        <p className="results-intro">
          Measured over the complete {clockTime(clock.duration_ms)} recording.
          These totals do not follow the playhead.
        </p>
        <dl className="outcome">
          <Result
            name="Delivered"
            value={`${metrics.delivered} of ${metrics.orders}`}
          >
            <span className="share" aria-hidden="true">
              <i style={{ width: `${delivered * 100}%` }} />
            </span>
          </Result>
          <Result name="Cancelled" value={String(metrics.cancelled)} />
          <Result
            name="Shared deliveries"
            value={String(metrics.confirmed_batches)}
          />
          <Result
            name="Rule violations"
            value={String(metrics.correctness_violations)}
          />
        </dl>
        <p className="results-note">
          Violations were counted once, after the run, by comparing the stored
          history with the rules. They were not checked continuously.
        </p>
        <h3>Waiting times</h3>
        <dl className="timings">
          {timings.map(({ name, ms, tone, note }) => (
            <Result key={name} name={name} value={duration(ms)}>
              <span className="timing-bar" data-tone={tone} aria-hidden="true">
                <i
                  style={{ width: `${Math.max((ms / longest) * 100, 0.4)}%` }}
                />
              </span>
              {note}
            </Result>
          ))}
        </dl>
        <p className="results-note">
          All bars share one scale, so the long tail stays visible.
        </p>
        <h3>Dispatch</h3>
        <dl className="timings">
          <Result
            name="Offers reordered by surge priority"
            value={String(metrics.reordered_offers)}
          />
          <Result
            name="Riders that moved"
            value={String(metrics.riders_moved)}
          />
        </dl>
        <details className="method">
          <summary>How it was recorded</summary>
          <dl className="timings">
            <Result
              name="Scenario"
              value={`${scenario.name}, ${scenario.layout} layout, seed ${scenario.seed}`}
            >
              {enabled.length > 0 && `Enabled: ${enabled.join(', ')}.`}
            </Result>
            <Result
              name="Recorded on"
              value={new Date(source.recorded_at).toLocaleDateString('en-GB', {
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                timeZone: 'UTC',
              })}
            />
            <div className="result">
              <dt>Backend revision</dt>
              <dd>
                {source.revision === 'unknown' ? (
                  'Unknown'
                ) : (
                  <a
                    className="link mono"
                    href={`${repository}/commit/${source.revision}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {source.revision.slice(0, 7)}
                  </a>
                )}
              </dd>
            </div>
          </dl>
          <p className="results-note">{timeline.document.notice}</p>
        </details>
        <h3>Repeat the run</h3>
        <div className="command">
          <code tabIndex={0} aria-label="Command to repeat the run">
            {source.reproduce}
          </code>
          <button
            type="button"
            className="button"
            onClick={() => copy(source.reproduce)}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        {ignoredEvents > 0 && (
          <p className="results-note" role="note">
            {plural(ignoredEvents, 'event')} of an unknown type{' '}
            {ignoredEvents === 1 ? 'was' : 'were'} left out of this replay.
          </p>
        )}
        <p className="section-links">
          <ProjectLinks className="link" />
        </p>
      </div>
    </dialog>
  );
}
