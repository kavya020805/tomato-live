import { useCallback, useMemo, useState } from 'react';
import { readDelays, readDemoOperations, readSurge } from '../api/endpoints.ts';
import type { Delays, Pressure } from '../api/types.ts';
import type { Demo } from '../live/Demo.ts';
import { useDemo } from '../live/useDemo.ts';
import { emptyScene, type LiveScene } from '../map/LiveMap.ts';
import { LivePanel } from '../map/LivePanel.tsx';
import { TopBar } from '../TopBar.tsx';
import { ago } from '../ui/format.ts';
import { coveredBottom, useNow } from '../ui/hooks.ts';
import { Sheet } from '../ui/Sheet.tsx';
import { usePolled } from '../ui/usePolled.ts';
import { DelayList } from './DelayList.tsx';
import { PressureKey } from './PressureKey.tsx';
import { SignIn } from './SignIn.tsx';
import { SystemState } from './SystemState.tsx';
import { levels, worst, ZoneList } from './ZoneList.tsx';

type Evidence = { pressure: Pressure; delays: Delays };
type Section = 'pressure' | 'delays' | 'system';

const sections: Record<Section, string> = {
  pressure: 'Demand',
  delays: 'Delays',
  system: 'System',
};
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

/** Aggregates only: no customer, no rider position and no credentials. */
export default function OperationsView({ demo }: { demo: Demo }) {
  const { session } = useDemo(demo);
  // An operator's token lives in this view only and is gone when it closes.
  const [admin, setAdmin] = useState<string | null>(null);
  const [section, setSection] = useState<Section>('pressure');
  const [picked, setPicked] = useState<string | null>(null);
  const [zonesShown, setZonesShown] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(false);
  const now = useNow();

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
  const pressure = data?.pressure;
  const zones = useMemo(() => pressure?.zones ?? [], [pressure]);

  const scene = useMemo<LiveScene>(
    () => ({
      ...emptyScene,
      zones: zonesShown
        ? zones.map((zone) => ({
            id: zone.zone_id,
            level: zone.level,
            polygon: zone.polygon,
            center: zone.center,
            label: `${levels[zone.level]} · ${zone.waiting_orders} waiting`,
            selected: zone.zone_id === picked,
          }))
        : [],
    }),
    [zones, zonesShown, picked],
  );
  const near = admin === null && own !== null;
  // The camera follows the set of zones, not every new number in them.
  const outline = JSON.stringify(zones.flatMap(({ polygon }) => polygon));
  const home = useMemo(() => {
    const points = JSON.parse(outline) as { lat: number; lng: number }[];
    return points.length ? points : near ? neighbourhood : city;
  }, [outline, near]);
  const pick = useCallback((id: string | null) => {
    setPicked(id);
    if (!id) return;
    setSection('pressure');
    setSheetOpen(true);
  }, []);

  const level = worst(zones);
  const scope = admin ? 'the whole city' : 'your demonstration';
  const delayed =
    data?.delays.items.filter((item) => item.is_delayed).length ?? 0;

  return (
    <div className="workspace live" data-sheet={sheetOpen ? 'open' : 'closed'}>
      <TopBar />
      <main className="stage-area">
        <h1 className="sr-only">Operations</h1>
        <section className="metrics live-strip" aria-label="Current demand">
          <dl>
            {[
              ['Waiting orders', pressure?.total_waiting_orders],
              ['Free rider slots', pressure?.unique_available_slots],
              [
                'Highest pressure',
                pressure && (level ? levels[level] : 'None'),
              ],
              ['Riders online', pressure?.online_riders],
              ['Delayed orders', data && delayed],
            ].map(([name, value]) => (
              <div className="metric" key={name}>
                <dt>{name}</dt>
                <dd>
                  <span className="metric-value">{value ?? '–'}</span>
                </dd>
              </div>
            ))}
          </dl>
        </section>
        <LivePanel
          title="Map of aggregated demand by zone. The panel lists the same zones."
          home={home}
          scene={scene}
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
          fallback="The panel shows every zone with its numbers."
          mapKey={<PressureKey shown={zonesShown} onShown={setZonesShown} />}
          keyStartsOpen
          coveredBottom={coveredBottom}
          onZone={pick}
          summary={`${zones.length} zones with demand or riders are on the map.`}
        />
      </main>
      <Sheet
        name="Operations"
        title={sections[section]}
        open={sheetOpen}
        onOpen={setSheetOpen}
      >
        <div className="tabs" role="group" aria-label="Section">
          {(Object.keys(sections) as Section[]).map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={section === name}
              onClick={() => setSection(name)}
            >
              {sections[name]}
            </button>
          ))}
        </div>
        <div className="detail" key={section}>
          {section === 'system' ? (
            <SystemState demo={demo} />
          ) : (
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
              {data &&
                (section === 'pressure' ? (
                  <ZoneList
                    pressure={data.pressure}
                    picked={picked}
                    onPick={setPicked}
                  />
                ) : (
                  <DelayList delays={data.delays} />
                ))}
            </>
          )}
        </div>
      </Sheet>
    </div>
  );
}
