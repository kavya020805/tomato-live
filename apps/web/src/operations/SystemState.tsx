import { readHealth, readReady } from '../api/endpoints.ts';
import { ApiError } from '../api/http.ts';
import { Fact } from '../inspector/parts.tsx';
import type { Demo } from '../live/Demo.ts';
import { connectionNames } from '../live/text.ts';
import { useDemo } from '../live/useDemo.ts';
import { ProjectLinks } from '../TopBar.tsx';
import { ago } from '../ui/format.ts';
import { useNow } from '../ui/hooks.ts';
import { usePolled } from '../ui/usePolled.ts';

const check = async (signal: AbortSignal) => {
  const probe = (read: (signal: AbortSignal) => Promise<unknown>) =>
    read(signal).then(
      () => true,
      (error: unknown) => {
        if (error instanceof ApiError) return false;
        throw error;
      },
    );
  const [api, database] = await Promise.all([
    probe(readHealth),
    probe(readReady),
  ]);
  return { api, database };
};

/** Only what a probe has just answered. The worker has no probe, so it is not claimed. */
export function SystemState({ demo }: { demo: Demo }) {
  const { status, orders, currentId } = useDemo(demo);
  const { data, at } = usePolled(check, 15_000);
  const now = useNow();
  const live = orders.find(({ order }) => order.id === currentId);
  const say = (good: boolean | undefined, yes: string, no: string) => (
    <span className="probe" data-state={good ?? 'unknown'}>
      {good === undefined ? 'Checking' : good ? yes : no}
    </span>
  );
  const feature = (on: boolean | undefined) =>
    on === undefined ? 'Unknown' : on ? 'On' : 'Off';
  return (
    <>
      <section>
        <h3>
          Probes
          {at !== null && (
            <span className="freshness">Checked {ago(now - at)}</span>
          )}
        </h3>
        <dl className="facts">
          <Fact name="API">{say(data?.api, 'Reachable', 'Not reachable')}</Fact>
          <Fact name="Database">
            {say(data?.database, 'Ready', 'Not ready')}
          </Fact>
          <Fact name="Live tracking">
            {live ? connectionNames[live.connection] : 'Not in use'}
          </Fact>
        </dl>
        <p className="section-note">
          The dispatch worker has no public probe, so nothing is claimed about
          it here. An offer in the live demo is the proof that it runs.
        </p>
      </section>
      <section>
        <h3>Features of this server</h3>
        <dl className="facts">
          <Fact name="Live demo">{feature(status?.enabled)}</Fact>
          <Fact name="Shared deliveries">
            {feature(status?.features.batching)}
          </Fact>
          <Fact name="Surge-aware dispatch">
            {feature(status?.features.surge)}
          </Fact>
          <Fact name="Demo support answers">
            {status
              ? status.features.support_ai
                ? `Up to ${status.support_ai_questions} AI-assisted`
                : 'Fixed rules'
              : 'Unknown'}
          </Fact>
        </dl>
      </section>
      <section>
        <h3>Reference</h3>
        <p className="section-links">
          <ProjectLinks className="link" />
        </p>
      </section>
    </>
  );
}
