import type { Level, Pressure, Zone } from '../api/types.ts';
import { Fact } from '../inspector/parts.tsx';
import { plural, span } from '../ui/format.ts';

export const levels: Record<Level, string> = {
  NORMAL: 'Normal',
  ELEVATED: 'Elevated',
  HIGH: 'High',
  CRITICAL: 'Critical',
};
const order = Object.keys(levels) as Level[];

export function worst(zones: readonly Zone[]): Level | null {
  let highest = -1;
  for (const { level } of zones)
    highest = Math.max(highest, order.indexOf(level));
  return order[highest] ?? null;
}

type Props = {
  pressure: Pressure;
  picked: string | null;
  onPick: (id: string | null) => void;
};

export function ZoneList({ pressure, picked, onPick }: Props) {
  const zones = [...pressure.zones].sort(
    (a, b) =>
      order.indexOf(b.level) - order.indexOf(a.level) ||
      b.waiting_orders - a.waiting_orders ||
      a.zone_id.localeCompare(b.zone_id),
  );
  const regional = zones.reduce(
    (sum, zone) => sum + zone.effective_available_slots,
    0,
  );
  return (
    <>
      <section>
        <h3>Zones</h3>
        {zones.length === 0 && (
          <p className="section-note">
            No order waits for a rider right now, so no zone has demand.
          </p>
        )}
        <ul className="zones" aria-label="Zones">
          {zones.map((zone, i) => {
            const open = zone.zone_id === picked;
            return (
              <li key={zone.zone_id}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => onPick(open ? null : zone.zone_id)}
                >
                  <i
                    className="swatch"
                    data-level={zone.level}
                    aria-hidden="true"
                  />
                  <span>
                    <b>Zone {i + 1}</b> {levels[zone.level]}
                  </span>
                  <span>
                    {zone.waiting_orders} waiting,{' '}
                    {plural(zone.effective_available_slots, 'slot')}
                  </span>
                </button>
                {open && (
                  <dl className="facts">
                    <Fact name="Pressure">
                      {zone.no_supply && zone.waiting_orders > 0
                        ? 'No free rider at all'
                        : `${zone.pressure_ratio.toFixed(2)} orders per slot`}
                    </Fact>
                    <Fact name="Riders within reach">{zone.online_riders}</Fact>
                    <Fact name="Longest wait">
                      {span(zone.oldest_wait_seconds)}
                    </Fact>
                    <Fact name="Priority boost">
                      {zone.priority_boost_seconds
                        ? span(zone.priority_boost_seconds)
                        : 'None'}
                    </Fact>
                    <Fact name="Zone ID">
                      <span className="mono">{zone.zone_id}</span>
                    </Fact>
                  </dl>
                )}
              </li>
            );
          })}
        </ul>
      </section>
      <section>
        <h3>Supply</h3>
        <dl className="facts">
          <Fact name="Free slots in the fleet">
            {pressure.unique_available_slots}
          </Fact>
          <Fact name="Counted in all zones">{regional}</Fact>
        </dl>
        <p className="section-note">
          A rider near a border can help several zones and counts in each of
          them. Only the first number is the size of the free fleet.
        </p>
      </section>
      <section>
        <p className="section-note">
          {pressure.enabled
            ? 'Surge-aware dispatch is on, so waiting orders in busy zones move up the queue.'
            : 'Surge-aware dispatch is off here. The pressure is measured, and dispatch keeps its normal order.'}
        </p>
      </section>
    </>
  );
}
