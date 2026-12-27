import { ModeLink, ProjectLinks } from '../TopBar.tsx';
import { plural, span } from '../ui/format.ts';
import type { DemoSnapshot } from './Demo.ts';

const story = [
  ['Checkout', 'A customer orders, and a repeated request changes nothing.'],
  ['Payment', 'The server signs a mock event, and the webhook verifies it.'],
  ['Kitchen', 'The restaurant may accept only after the payment.'],
  [
    'Dispatch',
    'A background worker reserves the rider, who accepts the offer.',
  ],
  ['Tracking', 'The customer’s stream shows position and arrival.'],
  ['Support', 'Questions are answered from the order’s own evidence.'],
] as const;

/** What will happen, before anything does. */
export function WelcomePanel({ snapshot }: { snapshot: DemoSnapshot }) {
  const { status } = snapshot;
  const on = status?.enabled === true;
  return (
    <div className="detail">
      <section className="lead">
        <h2 className="lead-text">
          {status && !on
            ? 'This server runs without the live demo'
            : 'One delivery, seen by every role'}
        </h2>
        <p className="lead-note">
          You play the customer, the restaurant and the rider. Each has its own
          sign-in, and the server decides what each one may do.
        </p>
      </section>
      <section>
        <h3>What you will see</h3>
        <ol className="story">
          {story.map(([name, text]) => (
            <li key={name}>
              <b>{name}</b>
              <span>{text}</span>
            </li>
          ))}
        </ol>
      </section>
      <section>
        <h3>What is real</h3>
        <dl className="facts">
          <div>
            <dt>Orders, dispatch, tracking</dt>
            <dd>Real</dd>
          </div>
          <div>
            <dt>People and positions</dt>
            <dd>Synthetic</dd>
          </div>
          <div>
            <dt>Payment</dt>
            <dd>Mock, no money</dd>
          </div>
          <div>
            <dt>Your own location</dt>
            <dd>Never used</dd>
          </div>
          {on && status.session_seconds && (
            <div>
              <dt>Limits</dt>
              <dd>
                {span(status.session_seconds)},{' '}
                {plural(status.max_orders, 'order')}
              </dd>
            </div>
          )}
        </dl>
      </section>
      <section>
        <h3>Without the live demo</h3>
        <p className="section-links">
          <ModeLink mode="simulation" className="link">
            Recorded simulation
          </ModeLink>
          <ProjectLinks className="link" />
        </p>
      </section>
    </div>
  );
}
