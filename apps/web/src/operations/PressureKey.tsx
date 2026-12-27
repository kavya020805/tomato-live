import type { Level } from '../api/types.ts';
import { levels } from './ZoneList.tsx';

const meanings: Record<Level, string> = {
  NORMAL: 'hardly anyone waits',
  ELEVATED: 'no slot to spare',
  HIGH: 'two orders per slot',
  CRITICAL: 'four orders per slot',
};

export function PressureKey(props: {
  shown: boolean;
  onShown: (shown: boolean) => void;
}) {
  return (
    <section className="map-key pressure-key" aria-label="Map key">
      <ul>
        {(Object.keys(levels) as Level[]).map((level) => (
          <li key={level}>
            <div>
              <i className="swatch" data-level={level} aria-hidden="true" />
              <span>
                {levels[level]}, {meanings[level]}
              </span>
            </div>
          </li>
        ))}
        <li>
          <label>
            <span>Show zones</span>
            <input
              type="checkbox"
              role="switch"
              checked={props.shown}
              onChange={({ target }) => props.onShown(target.checked)}
            />
          </label>
        </li>
      </ul>
    </section>
  );
}
