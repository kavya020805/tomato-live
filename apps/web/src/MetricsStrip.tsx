import { ChevronDown } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { summarize } from './replay/selectors.ts';
import type { ReplayState } from './replay/state.ts';
import type { PressureLevel } from './replay/types.ts';
import { plural } from './ui/format.ts';

const levelNames: Record<PressureLevel, string> = {
  NORMAL: 'Normal',
  HIGH: 'High',
  CRITICAL: 'Critical',
};
const levelHeights: Record<PressureLevel, number> = {
  NORMAL: 1,
  HIGH: 2,
  CRITICAL: 3,
};

function Metric(props: {
  name: string;
  value: ReactNode;
  detail?: string;
  className?: string;
}) {
  return (
    <div className={`metric ${props.className ?? ''}`}>
      <dt>{props.name}</dt>
      <dd>
        <span className="metric-value">{props.value}</span>
        {props.detail && <span className="metric-detail">{props.detail}</span>}
      </dd>
    </div>
  );
}

/** Counts at the playhead. The final totals live in the results dialog. */
export function MetricsStrip({ state }: { state: ReplayState }) {
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(() => summarize(state), [state]);
  const { stages, pressure } = summary;
  const { level, zones } = pressure;
  return (
    <section
      className="metrics"
      aria-label="At this moment in the recording"
      data-expanded={expanded}
    >
      <dl>
        <Metric name="Active orders" value={summary.active} />
        <Metric name="Waiting for rider" value={stages.waiting} />
        <Metric
          name="Delivered"
          value={stages.delivered}
          detail={`of ${summary.placed} placed`}
        />
        <Metric
          name="Riders working"
          value={summary.workingRiders}
          detail={`of ${summary.riders}`}
        />
        <Metric name="Shared deliveries" value={summary.activeBatches} />
        <Metric
          className="metric-pressure"
          name="Dispatch pressure"
          value={
            <span className="pressure" data-level={level ?? 'NONE'}>
              <span className="pressure-bars" aria-hidden="true">
                {[1, 2, 3].map((bar) => (
                  <i
                    key={bar}
                    data-on={level !== null && bar <= levelHeights[level]}
                  />
                ))}
              </span>
              {state.surge ? (level ? levelNames[level] : 'None') : 'No data'}
            </span>
          }
          detail={
            state.surge
              ? `${level ? `${plural(zones, 'zone')}, ` : ''}${plural(state.surge.free_slots, 'free slot')}`
              : ''
          }
        />
      </dl>
      <button
        type="button"
        className="metrics-more"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="sr-only">All metrics</span>
        <ChevronDown size={18} aria-hidden="true" />
      </button>
    </section>
  );
}
