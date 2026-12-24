import type { OrderStatus, PaymentStatus } from '../orders/model.ts';
import { etaConfig, movementConfig } from './config.ts';
import { validPrefix, type RoutePrefix } from './route.ts';

export const etaStages = [
  'AWAITING_PAYMENT',
  'AWAITING_ACCEPTANCE',
  'PREPARING',
  'AWAITING_RIDER',
  'TO_RESTAURANT',
  'TO_CUSTOMER',
  'DELIVERED',
  'CANCELLED',
] as const;

export const etaReasons = [
  'PAYMENT_REQUIRED',
  'ACCEPTANCE_DELAY',
  'PREPARATION_DELAY',
  'DISPATCH_WAIT',
  'DISPATCH_DELAY',
  'GPS_MISSING',
  'RIDER_OFFLINE',
  'MISSING_EVIDENCE',
  'STALLED',
  'MULTIPLE_ASSIGNMENTS',
  'ORDER_CANCELLED',
] as const;

type EtaStage = (typeof etaStages)[number];
type EtaReason = (typeof etaReasons)[number];

export interface DeliveryEta {
  stage: EtaStage;
  method: 'GEOGRAPHIC_ESTIMATE' | 'ACTUAL' | 'UNAVAILABLE';
  shared_delivery?: true;
  confidence: 'LOW' | 'MEDIUM' | null;
  reason: EtaReason | null;
  remaining_seconds: number | null;
  lower_seconds: number | null;
  upper_seconds: number | null;
  estimated_arrival_at: string | null;
  updated_at: string;
}

export interface EtaEvidence {
  createdAt: string;
  paidAt: string | null;
  assignedAt: string | null;
  deliveryMeters: number | null;
  riderLegMeters: number | null;
  gps: 'FRESH' | 'MISSING' | 'OFFLINE';
  movementAt: string | null;
  speedMps: number | null;
  speedSamples: number;
  multipleAssignments: boolean;
  route?: RoutePrefix | null;
}

export interface EtaInput extends EtaEvidence {
  status: OrderStatus;
  payment: PaymentStatus;
  now: string;
  acceptedAt: string | undefined;
  readyAt: string | undefined;
  pickedUpAt: string | undefined;
  deliveredAt: string | undefined;
}

const roundingSeconds = 15;

function ageSeconds(nowMs: number, since: string | null | undefined) {
  return since ? Math.max(0, (nowMs - Date.parse(since)) / 1000) : NaN;
}

function distanceValid(meters: number | null): meters is number {
  return (
    meters !== null &&
    Number.isFinite(meters) &&
    meters >= 0 &&
    meters <= 21_000_000
  );
}

export function effectiveRiderSpeed(input: EtaInput, config = etaConfig) {
  const nowMs = Date.parse(input.now);
  const movementAge = ageSeconds(nowMs, input.movementAt);
  const stageAge = ageSeconds(
    nowMs,
    input.status === 'PICKED_UP'
      ? (input.pickedUpAt ?? input.assignedAt)
      : input.assignedAt,
  );
  const stallAge = Math.min(movementAge, stageAge);
  const observed =
    input.gps === 'FRESH' &&
    movementAge < movementConfig.stalledAfterSeconds &&
    input.speedSamples >= movementConfig.requiredSamples &&
    input.speedMps !== null &&
    Number.isFinite(input.speedMps) &&
    input.speedMps >= movementConfig.minEffectiveSpeedMps &&
    input.speedMps <= movementConfig.maxEffectiveSpeedMps;
  if (observed)
    return {
      speedMps: input.speedMps!,
      source: 'OBSERVED',
      stallSeconds: 0,
    } as const;
  if (input.gps === 'FRESH' && stallAge >= movementConfig.stalledAfterSeconds)
    return {
      speedMps: movementConfig.minEffectiveSpeedMps,
      source: 'STALLED_FALLBACK',
      stallSeconds: Math.min(movementConfig.stalledDeadlineSeconds, stallAge),
    } as const;
  return {
    speedMps: config.defaultSpeedMps,
    source: 'DEFAULT',
    stallSeconds: 0,
  } as const;
}

export function estimateDelivery(
  input: EtaInput,
  config = etaConfig,
): DeliveryEta {
  const nowMs = Date.parse(input.now);
  const updated_at = new Date(nowMs).toISOString();
  const stage: EtaStage =
    input.status === 'PLACED'
      ? input.payment === 'SUCCEEDED'
        ? 'AWAITING_ACCEPTANCE'
        : 'AWAITING_PAYMENT'
      : input.status === 'ACCEPTED'
        ? 'PREPARING'
        : input.status === 'READY'
          ? input.assignedAt
            ? 'TO_RESTAURANT'
            : 'AWAITING_RIDER'
          : input.status === 'PICKED_UP'
            ? 'TO_CUSTOMER'
            : input.status;

  function unavailable(reason: EtaReason): DeliveryEta {
    return {
      stage,
      method: 'UNAVAILABLE',
      confidence: null,
      reason,
      updated_at,
      remaining_seconds: null,
      lower_seconds: null,
      upper_seconds: null,
      estimated_arrival_at: null,
    };
  }

  if (stage === 'CANCELLED') return unavailable('ORDER_CANCELLED');
  if (stage === 'DELIVERED') {
    return {
      stage,
      method: 'ACTUAL',
      confidence: null,
      reason: null,
      updated_at,
      remaining_seconds: 0,
      lower_seconds: 0,
      upper_seconds: 0,
      estimated_arrival_at: input.deliveredAt
        ? new Date(input.deliveredAt).toISOString()
        : null,
    };
  }
  if (stage === 'AWAITING_PAYMENT') return unavailable('PAYMENT_REQUIRED');

  const travelSeconds = (meters: number, speedMps = config.defaultSpeedMps) =>
    (meters * config.detourFactor) / speedMps;

  if (stage !== 'TO_CUSTOMER' && !distanceValid(input.deliveryMeters))
    return unavailable('MISSING_EVIDENCE');
  const deliveryTravel =
    travelSeconds(input.deliveryMeters ?? 0) + config.deliverySeconds;
  const pickupAllowance = config.pickupTravelSeconds + config.collectionSeconds;
  const dispatchAndPickup = config.dispatchSeconds + pickupAllowance;
  let shared = false;
  let seconds: number;
  let confidence: 'LOW' | 'MEDIUM' = 'LOW';
  let reason: EtaReason | null = null;
  switch (stage) {
    case 'AWAITING_ACCEPTANCE': {
      const elapsed = ageSeconds(nowMs, input.paidAt);
      if (!Number.isFinite(elapsed)) return unavailable('MISSING_EVIDENCE');
      if (elapsed >= config.acceptanceSeconds)
        return unavailable('ACCEPTANCE_DELAY');
      seconds =
        config.acceptanceSeconds -
        elapsed +
        config.preparationSeconds +
        dispatchAndPickup +
        deliveryTravel;
      break;
    }
    case 'PREPARING': {
      const elapsed = ageSeconds(nowMs, input.acceptedAt);
      if (!Number.isFinite(elapsed)) return unavailable('MISSING_EVIDENCE');
      if (elapsed >= config.preparationSeconds)
        return unavailable('PREPARATION_DELAY');
      seconds =
        config.preparationSeconds -
        elapsed +
        dispatchAndPickup +
        deliveryTravel;
      break;
    }
    case 'AWAITING_RIDER': {
      const elapsed = ageSeconds(nowMs, input.readyAt);
      if (!Number.isFinite(elapsed)) return unavailable('MISSING_EVIDENCE');
      if (elapsed >= config.dispatchDeadlineSeconds)
        return unavailable('DISPATCH_DELAY');
      seconds =
        Math.max(
          config.dispatchFloorSeconds,
          config.dispatchSeconds - elapsed,
        ) +
        pickupAllowance +
        deliveryTravel;
      reason = 'DISPATCH_WAIT';
      break;
    }
    case 'TO_RESTAURANT':
    case 'TO_CUSTOMER': {
      if (!input.assignedAt) return unavailable('MISSING_EVIDENCE');
      if (input.gps !== 'FRESH')
        return unavailable(
          input.gps === 'OFFLINE' ? 'RIDER_OFFLINE' : 'GPS_MISSING',
        );
      if (!distanceValid(input.riderLegMeters))
        return unavailable('MISSING_EVIDENCE');
      const speed = effectiveRiderSpeed(input, config);
      if (speed.stallSeconds >= movementConfig.stalledDeadlineSeconds)
        return unavailable('STALLED');
      const prefix = input.route;
      if (
        prefix &&
        input.multipleAssignments &&
        validPrefix(prefix, stage === 'TO_RESTAURANT')
      ) {
        shared = true;
        seconds =
          travelSeconds(prefix.meters, speed.speedMps) +
          speed.stallSeconds +
          prefix.pickups * config.collectionSeconds +
          prefix.handoffs * config.deliverySeconds;
        reason = speed.stallSeconds ? 'STALLED' : null;
        break;
      }
      seconds =
        travelSeconds(input.riderLegMeters, speed.speedMps) +
        speed.stallSeconds +
        (stage === 'TO_RESTAURANT'
          ? config.collectionSeconds + deliveryTravel
          : config.deliverySeconds);
      reason = speed.stallSeconds
        ? 'STALLED'
        : input.multipleAssignments
          ? 'MULTIPLE_ASSIGNMENTS'
          : null;
      if (speed.source === 'OBSERVED' && !reason) confidence = 'MEDIUM';
      break;
    }
  }

  const remaining_seconds =
    Math.ceil(seconds / roundingSeconds) * roundingSeconds;
  const spread =
    confidence === 'MEDIUM'
      ? Math.max(30, 0.25 * remaining_seconds)
      : Math.max(90, 0.6 * remaining_seconds);
  return {
    stage,
    method: 'GEOGRAPHIC_ESTIMATE',
    ...(shared ? { shared_delivery: true as const } : {}),
    confidence,
    reason,
    updated_at,
    remaining_seconds,
    lower_seconds: Math.max(
      0,
      Math.floor((remaining_seconds - spread) / roundingSeconds) *
        roundingSeconds,
    ),
    upper_seconds:
      Math.ceil((remaining_seconds + spread) / roundingSeconds) *
      roundingSeconds,
    estimated_arrival_at: new Date(
      nowMs + remaining_seconds * 1000,
    ).toISOString(),
  };
}

export function etaChanged(previous: DeliveryEta, next: DeliveryEta) {
  return (
    previous.shared_delivery !== next.shared_delivery ||
    previous.stage !== next.stage ||
    previous.method !== next.method ||
    previous.confidence !== next.confidence ||
    previous.reason !== next.reason ||
    Math.abs(
      (previous.remaining_seconds ?? 0) - (next.remaining_seconds ?? 0),
    ) >= 30 ||
    Math.abs((previous.upper_seconds ?? 0) - (next.upper_seconds ?? 0)) >= 60
  );
}
