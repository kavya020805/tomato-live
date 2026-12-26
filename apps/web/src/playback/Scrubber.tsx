import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { Player } from '../replay/player.ts';
import { loadSeries, type Load, type Moments } from '../replay/selectors.ts';
import { clockTime, spokenTime } from '../ui/format.ts';
import { usePosition } from '../ui/hooks.ts';

type Props = { player: Player; moments: Moments };

const samples = 300;
const height = 40;

/** A stepped outline, because a count does not change gradually. */
function area(series: Load[], value: (load: Load) => number, top: number) {
  const y = (load: Load) => height - (value(load) / top) * (height - 2);
  const steps = series.map((load, x) => `H${x}V${y(load).toFixed(1)}`).join('');
  return `M0 ${height}${steps}H${samples}V${height}Z`;
}

const steps: Record<string, number> = {
  ArrowLeft: -5000,
  ArrowDown: -5000,
  ArrowRight: 5000,
  ArrowUp: 5000,
  PageDown: -30_000,
  PageUp: 30_000,
};

/** The recording as a chart of its load, with the range control on top. */
export function Scrubber({ player, moments }: Props) {
  const { timeline } = player;
  const { duration } = timeline;
  const played = useRef<HTMLDivElement>(null);
  const playhead = useRef<HTMLSpanElement>(null);
  const position = usePosition(player);
  const [hover, setHover] = useState<number | null>(null);

  const { active, waiting, deliveries } = useMemo(() => {
    const series = loadSeries(timeline, samples);
    const top = Math.max(1, ...series.map((load) => load.active));
    return {
      active: area(series, (load) => load.active, top),
      waiting: area(series, (load) => load.waiting, top),
      deliveries: timeline.events.flatMap((event) =>
        event.type === 'order_delivered' ? [event.t_ms] : [],
      ),
    };
  }, [timeline]);

  // The playhead moves without rendering React, and only with transforms, so a
  // frame costs no style or layout work for the rest of the chart. The played
  // part is a window that slides over a picture that stays where it is.
  useEffect(() => {
    let last = -1;
    const move = (at: number) => {
      const share = Math.round((at / duration) * 4000) / 40;
      if (share === last) return;
      last = share;
      const [window, picture] = [played.current, played.current?.firstChild];
      if (!window || !playhead.current) return;
      window.style.transform = `translateX(${share - 100}%)`;
      (picture as HTMLElement).style.transform = `translateX(${100 - share}%)`;
      playhead.current.style.transform = `translateX(${share}%)`;
    };
    move(player.position);
    return player.onFrame(move);
  }, [player, duration]);

  const onKeyDown = (event: KeyboardEvent) => {
    const step = steps[event.key];
    if (step !== undefined) player.seek(player.position + step);
    else if (event.key === 'Home') player.seek(0);
    else if (event.key === 'End') player.seek(duration);
    else return;
    event.preventDefault();
  };
  const onPointerMove = (event: PointerEvent) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = (event.clientX - box.left) / box.width;
    setHover(Math.min(1, Math.max(0, share)));
  };
  const at = (time: number) => `${(time / duration) * 100}%`;
  const chart = (
    <svg
      viewBox={`0 0 ${samples} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path className="load-active" d={active} />
      <path className="load-waiting" d={waiting} />
    </svg>
  );

  return (
    <div className="scrubber">
      <div
        className="scrubber-track"
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
      >
        <div className="load load-rest">{chart}</div>
        <div className="load load-window">
          <div className="load-played" ref={played}>
            <div>{chart}</div>
          </div>
        </div>
        <div className="scrubber-marks" aria-hidden="true">
          {moments.batches.map((batch) => (
            <i
              key={batch.id}
              className="mark-batch"
              style={{ left: at(batch.confirmedAt) }}
            />
          ))}
          {deliveries.map((time) => (
            <i
              key={time}
              className="mark-delivery"
              style={{ left: at(time) }}
            />
          ))}
        </div>
        <span className="playhead" ref={playhead} aria-hidden="true" />
        {hover !== null && (
          <span
            className="scrubber-time mono"
            aria-hidden="true"
            style={{ left: `${hover * 100}%` }}
          >
            {clockTime(hover * duration)}
          </span>
        )}
        <input
          type="range"
          aria-label="Position in the recording"
          aria-valuetext={`${spokenTime(position)} of ${spokenTime(duration)}`}
          min={0}
          max={duration}
          step={1}
          value={position}
          onChange={({ target }) => player.seek(target.valueAsNumber)}
          onKeyDown={onKeyDown}
        />
      </div>
      <ul className="scrubber-key">
        <li data-mark="active">Active orders</li>
        <li data-mark="waiting">Waiting for rider</li>
        <li data-mark="batch">Shared route confirmed</li>
        <li data-mark="delivery">Delivery</li>
      </ul>
    </div>
  );
}
