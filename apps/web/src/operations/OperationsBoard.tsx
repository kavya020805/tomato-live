import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { Delays, Point, Pressure } from '../api/types.ts';
import { emptyScene, type LiveScene } from '../map/LiveMap.ts';
import { LivePanel } from '../map/LivePanel.tsx';
import { TopBar } from '../TopBar.tsx';
import { coveredBottom } from '../ui/hooks.ts';
import { Sheet } from '../ui/Sheet.tsx';
import { DelayList } from './DelayList.tsx';
import { PressureKey } from './PressureKey.tsx';
import { levels, worst, ZoneList } from './ZoneList.tsx';

export type Evidence = { pressure: Pressure; delays: Delays };
type Section = 'pressure' | 'delays' | 'more';

type Props = {
  title: string;
  /** What the figures are, for people who do not see the caption. */
  figures: string;
  evidence: Evidence | null;
  /** What the map shows until there are zones. */
  area: Point[];
  caption: ReactNode;
  /** Whose evidence this is. Stands above the zones and the delays. */
  lead: ReactNode;
  /** The third section, which brings its own content. */
  more: { name: string; content: ReactNode };
  startsOpen: boolean;
};

/**
 * Demand and delays, wherever they come from. It reads nothing by itself and
 * shows aggregates only: no customer, no rider position and no credentials.
 */
export function OperationsBoard(props: Props) {
  const { evidence, area, more } = props;
  const [section, setSection] = useState<Section>('pressure');
  const [picked, setPicked] = useState<string | null>(null);
  const [zonesShown, setZonesShown] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(props.startsOpen);
  const sections: Record<Section, string> = {
    pressure: 'Demand',
    delays: 'Delays',
    more: more.name,
  };
  const pressure = evidence?.pressure;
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
  // The camera follows the set of zones, not every new number in them.
  const outline = JSON.stringify(zones.flatMap(({ polygon }) => polygon));
  const home = useMemo(() => {
    const points = JSON.parse(outline) as Point[];
    return points.length ? points : area;
  }, [outline, area]);
  const pick = useCallback((id: string | null) => {
    setPicked(id);
    if (!id) return;
    setSection('pressure');
    setSheetOpen(true);
  }, []);

  const level = worst(zones);
  const delayed = evidence?.delays.items.filter((item) => item.is_delayed);

  return (
    <div className="workspace live" data-sheet={sheetOpen ? 'open' : 'closed'}>
      <TopBar />
      <main className="stage-area">
        <h1 className="sr-only">{props.title}</h1>
        <section className="metrics live-strip" aria-label={props.figures}>
          <dl>
            {[
              ['Waiting orders', pressure?.total_waiting_orders],
              ['Free rider slots', pressure?.unique_available_slots],
              [
                'Highest pressure',
                pressure && (level ? levels[level] : 'None'),
              ],
              ['Riders online', pressure?.online_riders],
              ['Delayed orders', delayed?.length],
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
          caption={props.caption}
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
          {section === 'more' ? (
            more.content
          ) : (
            <>
              {props.lead}
              {evidence &&
                (section === 'pressure' ? (
                  <ZoneList
                    pressure={evidence.pressure}
                    picked={picked}
                    onPick={setPicked}
                  />
                ) : (
                  <DelayList delays={evidence.delays} />
                ))}
            </>
          )}
        </div>
      </Sheet>
    </div>
  );
}
