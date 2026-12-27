import { useCallback, useMemo, useState } from 'react';
import type { DemoSession, Point, Receipt } from '../api/types.ts';
import { emptyScene, type LiveScene } from '../map/LiveMap.ts';
import { LivePanel } from '../map/LivePanel.tsx';
import { TopBar } from '../TopBar.tsx';
import { coveredBottom, useNow, useShortcuts } from '../ui/hooks.ts';
import { Sheet } from '../ui/Sheet.tsx';
import type { Demo } from './Demo.ts';
import { GuideDock } from './GuideDock.tsx';
import { LiveKey } from './LiveKey.tsx';
import { finished, type LiveOrder } from './model.ts';
import { CustomerPanel } from './roles/CustomerPanel.tsx';
import { LogPanel } from './roles/LogPanel.tsx';
import { RestaurantPanel } from './roles/RestaurantPanel.tsx';
import { RiderPanel } from './roles/RiderPanel.tsx';
import { SupportPanel } from './roles/SupportPanel.tsx';
import { StatusStrip } from './StatusStrip.tsx';
import { staleAfterMs, stepText, type RoleTab } from './text.ts';
import { useDemo } from './useDemo.ts';
import { WelcomePanel } from './WelcomePanel.tsx';

const tabs: Record<RoleTab, string> = {
  customer: 'Customer',
  restaurant: 'Restaurant',
  rider: 'Rider',
  support: 'Support',
  log: 'Log',
};

/** Navrangpura, where every demonstration takes place. */
const neighbourhood: Point[] = [
  { lat: 23.0318, lng: 72.5535 },
  { lat: 23.0374, lng: 72.5628 },
];

/**
 * What the chosen role may know. The customer sees the rider only through the
 * tracking stream, and no longer once the order is finished.
 */
export function sceneOf(
  session: DemoSession | null,
  receipt: Receipt | null,
  live: LiveOrder | undefined,
  tab: RoleTab,
  now: number,
): LiveScene {
  if (!session) return emptyScene;
  const restaurant = session.restaurant.location;
  const customer = session.customer.location;
  const status = live?.order.status;
  const over = status ? finished(status) : false;
  const asRider = tab === 'rider';
  const seen = asRider ? receipt : (live?.location ?? null);
  const stale = asRider
    ? !receipt ||
      now + (live?.clockAhead ?? 0) - Date.parse(receipt.received_at) >
        staleAfterMs
    : !live?.locationFresh;
  const assigned = live?.riderId !== null && live?.riderId !== undefined;
  const legs: LiveScene['legs'] = [];
  if (seen && assigned && !over) {
    if (status !== 'PICKED_UP') {
      legs.push({ from: 'rider', to: restaurant, kind: 'pickup' });
      legs.push({ from: restaurant, to: customer, kind: 'delivery' });
    } else legs.push({ from: 'rider', to: customer, kind: 'delivery' });
  }
  return {
    places: [
      { key: 'r', kind: 'restaurant', at: restaurant, label: 'Restaurant' },
      {
        key: 'c',
        kind: status === 'DELIVERED' ? 'delivered' : 'customer',
        at: customer,
        label: 'Customer',
      },
    ],
    rider: seen
      ? { at: seen, label: 'Rider', stale, busy: assigned && !over }
      : null,
    legs,
    zones: [],
  };
}

export default function DemoView({ demo }: { demo: Demo }) {
  const snapshot = useDemo(demo);
  const { session, orders, currentId, autoplay, rider } = snapshot;
  const live = orders.find(({ order }) => order.id === currentId);
  const [choice, setChoice] = useState<RoleTab | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const { step } = demo;

  // The panel follows the story while the guide leads. Choosing a role ends
  // that, so a question or a detail never disappears under someone's hands.
  const tab = choice ?? (step ? stepText(step, undefined).role : 'customer');
  const advance = () => {
    setChoice(null);
    void demo.advance();
  };

  useShortcuts(
    useCallback((event) => {
      if (event.key === 'Escape') setSheetOpen(false);
    }, []),
  );

  // Ages change every second, but the map only needs to know about minutes.
  const now = useNow(5000);
  const { receipt } = rider;
  const scene = useMemo(
    () => sceneOf(session, receipt, live, tab, now),
    [session, receipt, live, tab, now],
  );
  const home = useMemo(
    () =>
      session
        ? [
            session.restaurant.location,
            session.customer.location,
            session.rider.location,
          ]
        : neighbourhood,
    [session],
  );

  return (
    <div
      className="workspace live"
      data-sheet={sheetOpen ? 'open' : 'closed'}
      data-phase={snapshot.phase}
    >
      <TopBar />
      <main className="stage-area">
        <h1 className="sr-only">Live demonstration</h1>
        {session ? <StatusStrip demo={demo} live={live} /> : <div />}
        <LivePanel
          title="Map of the live demonstration. The panel lists the same information."
          home={home}
          scene={scene}
          caption={
            <>
              <p className="recorded">
                <span
                  className="current-mark"
                  data-idle={!session}
                  aria-hidden="true"
                />
                {session ? 'Current state from this server' : 'Live demo'}
              </p>
              <p className="scenario">
                Synthetic people and positions, real backend
              </p>
            </>
          }
          fallback="The demonstration still works, and the panel shows every step."
          mapKey={<LiveKey />}
          coveredBottom={coveredBottom}
          summary={
            session
              ? `The restaurant and the customer are on the map${scene.rider ? ', and so is the rider' : ''}.`
              : 'The neighbourhood where the demonstration takes place.'
          }
        />
        <GuideDock
          demo={demo}
          step={step}
          live={live}
          onAdvance={advance}
          onAutoplay={() => {
            if (!autoplay) setChoice(null);
            demo.setAutoplay(!autoplay);
          }}
        />
      </main>
      <Sheet
        name={session ? 'Roles' : 'About the demonstration'}
        title={session ? tabs[tab] : 'How the demonstration works'}
        open={sheetOpen}
        onOpen={setSheetOpen}
      >
        {session ? (
          <>
            <div className="tabs" role="group" aria-label="Role">
              {(Object.keys(tabs) as RoleTab[]).map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={tab === name}
                  onClick={() => setChoice(name)}
                >
                  {tabs[name]}
                </button>
              ))}
            </div>
            <div className="detail" key={tab}>
              {tab === 'customer' && <CustomerPanel demo={demo} live={live} />}
              {tab === 'restaurant' && <RestaurantPanel demo={demo} />}
              {tab === 'rider' && <RiderPanel demo={demo} />}
              {tab === 'support' && <SupportPanel demo={demo} live={live} />}
              {tab === 'log' && <LogPanel demo={demo} />}
            </div>
          </>
        ) : (
          <WelcomePanel snapshot={snapshot} />
        )}
      </Sheet>
    </div>
  );
}
