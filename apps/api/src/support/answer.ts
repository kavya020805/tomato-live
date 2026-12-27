import { arrivalRange, type Evidence } from './evidence.ts';
import type { classify } from './delay.ts';
import type { Plan } from './plan.ts';
import type { bindTools } from './tools.ts';

export const intents = [
  'WHERE_IS_ORDER',
  'DELAY_REASON',
  'DELIVERY_ETA',
  'ORDER_STATUS',
  'PAYMENT_STATUS',
  'DELIVERY_COMPLETE',
  'CANCELLATION_STATUS',
  'UNKNOWN',
] as const;
const normalize = (question: string) =>
  question
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const rider = '(rider|driver|courier|delivery (partner|person|agent))';
const assignment = new RegExp(
  `\\b${rider}\\b.*\\b(assigned|allocated|found)\\b|` +
    `\\b(assigned|allocated|found)\\b.*\\b${rider}\\b|` +
    `\\b(do i have|is there) (a|any) ${rider}\\b`,
);
const collection = new RegExp(
  `^(has|did) (my |the )?${rider} (already )?collect(ed)?\\b`,
);
const estimated =
  /\b((estimated|expected|approximate) (time|delivery|arrival)|(delivery|arrival) (time|estimate)|(time|estimate) (of|for) (my |the )?(delivery|arrival|order)|what time (will|should))\b/;
export function intentFor(question: string): (typeof intents)[number] {
  const q = normalize(question);
  if (
    /\b(ignore|instructions|phone|contact|address|destination|traffic|weather|refund|promise|another|cancel|change)\b/.test(
      q,
    )
  )
    return 'UNKNOWN';
  const matches = {
    WHERE_IS_ORDER: /\bwhere(s)?\b/.test(q),
    DELAY_REASON:
      /\b(late|delay(ed)?|waiting|taking so long|taking forever|why.*(hasnt|has not|havent|not yet|still|isnt))\b/.test(
        q,
      ),
    DELIVERY_ETA: /\b(eta|how (much )?long(er)?|when|arrival time)\b/.test(q),
    ORDER_STATUS:
      /\b(status|pick(ed)? (it |my order |the order )?up|pickup|ready|accepted|preparing)\b/.test(
        q,
      ) && !q.includes('payment'),
    PAYMENT_STATUS: /\b(pay(ment)?|paid)\b/.test(q),
    DELIVERY_COMPLETE:
      /\b(delivered|arrived|complete)\b/.test(q) &&
      !/^(why|when)/.test(q) &&
      !q.includes('payment'),
    CANCELLATION_STATUS: /\bcancell?(ed|ation)\b/.test(q),
    UNKNOWN: false,
  };
  const found = intents.filter((intent) => matches[intent]);
  if (found.length) return found.length === 1 ? found[0]! : 'UNKNOWN';
  // Looser phrasings count only when nothing above matched, so they can never
  // change or contradict a question that already resolves.
  const eta = estimated.test(q);
  if (assignment.test(q) || collection.test(q))
    return eta ? 'UNKNOWN' : 'ORDER_STATUS';
  return eta ? 'DELIVERY_ETA' : 'UNKNOWN';
}
type Delay = ReturnType<typeof classify>;
function durationText(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  const units = [];
  if (minutes) units.push(minutes + ' minute' + (minutes === 1 ? '' : 's'));
  if (remainder || !minutes)
    units.push(remainder + ' second' + (remainder === 1 ? '' : 's'));
  return units.join(' and ');
}
function explanation(delay: Delay, dispatch?: Evidence['dispatch']) {
  const n = dispatch?.expired ?? 0;
  if (delay.observed_seconds === null)
    return 'I cannot confirm how long this has taken.';
  const wait = durationText(delay.observed_seconds);
  switch (delay.code) {
    case 'RESTAURANT_ACCEPTANCE_DELAY':
      return (
        'It has been ' +
        wait +
        ' since payment. The estimated acceptance window has passed.'
      );
    case 'PREPARATION_DELAY':
      return (
        'The estimated preparation window has passed. The restaurant accepted your order ' +
        wait +
        ' ago.'
      );
    case 'OFFER_TIMEOUT':
      return (
        'Your order has been ready for ' +
        wait +
        '. ' +
        (dispatch?.truncated ? 'At least ' : '') +
        n +
        ' rider offer' +
        (n === 1 ? '' : 's') +
        ' expired.'
      );
    case 'DISPATCH_WAIT':
      return delay.is_delayed
        ? 'Your order has been ready for ' +
            wait +
            '. The estimated dispatch window has passed.'
        : 'The wait is within the estimated dispatch allowance.';
    case 'PICKUP_DELAY':
      return (
        'The rider was assigned ' +
        wait +
        ' ago. The estimated pickup window has passed.'
      );
    case 'WITHIN_ALLOWANCE':
      return 'This stage is within its estimated allowance.';
    case 'UNKNOWN':
      return 'I cannot confirm a delay or its cause.';
    default:
      return '';
  }
}
function estimate(eta: Evidence['eta']) {
  const range = arrivalRange(eta);
  if (!range) return 'An arrival estimate is unavailable.';
  const { low, high } = range;
  return (
    'Estimated arrival in ' +
    (low ? low + ' to ' : 'up to ') +
    high +
    ' minute' +
    (high === 1 ? '' : 's') +
    '.' +
    (eta.shared_delivery
      ? ' This estimate accounts for a shared delivery route.'
      : '')
  );
}
// Only closed, server-selected phrases and typed facts can reach the customer.
export function answer(
  question: string,
  tools: ReturnType<typeof bindTools>,
  plan?: Plan,
) {
  const intent = plan?.intent ?? intentFor(question);
  const selected = (claim: Plan['claims'][number]) =>
    plan?.claims.includes(claim);

  // Without a plan, a question about assignment needs the dispatch evidence.
  const wantsDispatch = plan
    ? selected('DISPATCH')
    : intent === 'ORDER_STATUS' && assignment.test(normalize(question));

  const { run } = tools;
  const order = run('get_order_status', {});
  const eta = run('get_delivery_eta', {});
  const delay = run('classify_delay_reason', {});
  const dispatch =
    eta.stage === 'AWAITING_RIDER'
      ? run('get_dispatch_history', {})
      : undefined;
  const payment = {
    SUCCEEDED: 'Payment succeeded.',
    PENDING: 'Payment is pending.',
    FAILED: 'Payment failed.',
  }[order.payment];
  const summary = {
    AWAITING_PAYMENT: 'Your order was placed. ' + payment,
    AWAITING_ACCEPTANCE: 'Your order is awaiting restaurant acceptance.',
    PREPARING: 'Your order has been accepted and is being prepared.',
    AWAITING_RIDER:
      'Your order is ready. ' +
      (dispatch?.pending
        ? 'A rider offer is pending.'
        : dispatch?.searching
          ? 'We are looking for a rider.'
          : 'No rider is assigned.'),
    TO_RESTAURANT:
      'Your order is ready. A rider is assigned and pickup is pending.',
    TO_CUSTOMER: 'Your rider has collected your order.',
    DELIVERED: 'Your order was delivered.',
    CANCELLED: 'Your order was cancelled.',
  }[eta.stage];
  const parts = [summary];
  if (
    selected('TIMELINE') &&
    eta.stage !== 'DELIVERED' &&
    eta.stage !== 'CANCELLED'
  ) {
    const pickup = run('get_order_timeline', {}).events.some(
      (e) => e.status === 'PICKED_UP',
    );
    if (!pickup && eta.stage !== 'TO_RESTAURANT')
      parts.push('Pickup has not been recorded.');
  }
  if (
    wantsDispatch &&
    !dispatch &&
    eta.stage !== 'TO_RESTAURANT' &&
    eta.stage !== 'CANCELLED' &&
    eta.stage !== 'DELIVERED'
  ) {
    const assignment = run('get_dispatch_history', {});
    parts.push(
      assignment.active ? 'A rider is assigned.' : 'No rider is assigned.',
    );
  }
  if (intent === 'PAYMENT_STATUS' && eta.stage !== 'AWAITING_PAYMENT')
    parts.push(payment);
  if (intent === 'UNKNOWN')
    parts.push(
      'I can only confirm order progress, payment and estimated timing.',
    );
  if (eta.stage === 'CANCELLED' || eta.stage === 'DELIVERED') {
    const last = run('get_order_timeline', {}).events.at(-1);
    if (last?.status === order.status)
      parts.push(
        'Recorded at ' +
          new Date(last.occurred_at)
            .toISOString()
            .slice(0, 16)
            .replace('T', ' ') +
          ' UTC.',
      );
    if (eta.stage === 'CANCELLED') {
      if (intent === 'CANCELLATION_STATUS')
        parts.push('I cannot confirm the reason.');
      if (order.refund_required)
        parts.push('A refund is required. Completion is unconfirmed.');
    }
  } else {
    if (eta.stage === 'TO_RESTAURANT' || eta.stage === 'TO_CUSTOMER') {
      const location = run('get_rider_location', {});
      if (location.gps !== 'FRESH')
        parts.push('Live rider location is unavailable.');
      else if (delay.code === 'MOVEMENT_STALLED')
        parts.push(
          'Recent updates show little movement. The cause is unknown.',
        );
      else if (selected('LOCATION'))
        parts.push(
          'The rider has a recent location update. I cannot confirm continuous movement.',
        );
    }
    if (intent === 'DELAY_REASON' || selected('DELAY')) {
      const detail = explanation(delay, dispatch);
      if (detail) parts.push(detail);
    }
    if (
      selected('ETA') ||
      intent === 'DELIVERY_ETA' ||
      (intent === 'WHERE_IS_ORDER' && eta.stage === 'TO_CUSTOMER')
    )
      parts.push(estimate(eta));
  }
  return {
    order_id: order.order_id,
    status: order.status,
    answer: parts.join(' '),
    intent,
    eta,
    delay: { code: delay.code, is_delayed: delay.is_delayed },
    mode: plan ? ('AI_ASSISTED' as const) : ('DETERMINISTIC' as const),
    tools_used: tools.used(),
    as_of: order.as_of,
  };
}
