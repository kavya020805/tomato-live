import { itineraryOf, stageOf } from '../replay/selectors.ts';
import { clockTime } from '../ui/format.ts';
import { usePosition } from '../ui/hooks.ts';
import { StageBadge } from '../ui/Stage.tsx';
import {
  AliasLink,
  DetailHeader,
  Fact,
  History,
  StopList,
  type DetailProps,
} from './parts.tsx';
import { riderActivity } from './RiderList.tsx';

const directions = [
  'north',
  'north-east',
  'east',
  'south-east',
  'south',
  'south-west',
  'west',
  'north-west',
];

export function RiderDetail(props: DetailProps) {
  const { id, player, state, onSelect, onClose } = props;
  const { timeline } = player;
  const time = usePosition(player);
  const rider = state.riders.get(id);
  if (!rider) return null;
  const at = timeline.positionOf(id, time);
  const stops = itineraryOf(id, state);
  const capacity = timeline.document.scenario.rider_capacity;
  const restaurantOf = (alias: string) =>
    timeline.document.orders.find((o) => o.alias === alias)?.restaurant ?? '';

  return (
    <>
      <DetailHeader kind="Rider" title={id} onClose={onClose} />
      <div className="detail">
        <section className="lead">
          <h3>Now</h3>
          <p className="lead-text">{riderActivity(id, state)}</p>
          <div
            className="slots"
            role="img"
            aria-label={`${rider.active.length} of ${capacity} order slots in use`}
          >
            {Array.from({ length: capacity }, (_, slot) => (
              <i key={slot} data-used={slot < rider.active.length} />
            ))}
            <span>
              {rider.active.length} of {capacity} slots in use
            </span>
          </div>
        </section>
        <dl className="facts">
          <Fact name="Movement">
            {at.bearing === null
              ? 'Standing still'
              : `Heading ${directions[Math.round(at.bearing / 45) % 8]}`}
          </Fact>
          <Fact name="Last position report">
            {at.reportedAt === null ? (
              'None yet'
            ) : (
              <span className="mono">{clockTime(at.reportedAt)}</span>
            )}
          </Fact>
          <Fact name="Delivered so far">{rider.delivered.length}</Fact>
        </dl>
        {rider.active.length > 0 && (
          <section>
            <h3>Orders</h3>
            <ul className="mini-rows">
              {rider.active.map((alias) => {
                const stage = stageOf(state.orders.get(alias)!);
                return (
                  <li key={alias}>
                    <AliasLink
                      selection={{ kind: 'order', id: alias }}
                      onSelect={onSelect}
                    />
                    {stage && <StageBadge stage={stage} />}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        {stops.length > 0 && (
          <section>
            <h3>
              {rider.batchId ? 'Remaining shared route' : 'Remaining stops'}
              {rider.batchId && (
                <AliasLink
                  selection={{ kind: 'batch', id: rider.batchId }}
                  onSelect={onSelect}
                >
                  View all stops
                </AliasLink>
              )}
            </h3>
            {stops.some(({ number }) => number === null) && (
              <p className="section-note">
                These orders have no shared route, so no sequence was recorded.
              </p>
            )}
            <StopList stops={stops} state={state} restaurantOf={restaurantOf} />
          </section>
        )}
        <section>
          <h3>History</h3>
          <History
            events={timeline.eventsByRider.get(id) ?? []}
            player={player}
            now={time}
            withOrder
          />
        </section>
      </div>
    </>
  );
}
