export function createEtaConfig(config: {
  acceptanceSeconds: number;
  preparationSeconds: number;
  dispatchSeconds: number;
  dispatchFloorSeconds: number;
  dispatchDeadlineSeconds: number;
  pickupTravelSeconds: number;
  collectionSeconds: number;
  deliverySeconds: number;
  defaultSpeedMps: number;
  detourFactor: number;
}) {
  const { defaultSpeedMps, detourFactor, ...durations } = config;
  if (
    Object.values(durations).some(
      (value) => !Number.isInteger(value) || value < 1 || value > 3600,
    ) ||
    config.dispatchFloorSeconds > config.dispatchSeconds ||
    config.dispatchDeadlineSeconds < config.dispatchSeconds ||
    !Number.isFinite(defaultSpeedMps) ||
    defaultSpeedMps < 2.5 ||
    defaultSpeedMps > 10 ||
    !Number.isFinite(detourFactor) ||
    detourFactor < 1 ||
    detourFactor > 3
  )
    throw new RangeError('Invalid delivery ETA configuration');
  return Object.freeze({ ...config });
}

export const etaConfig = createEtaConfig({
  acceptanceSeconds: 90,
  preparationSeconds: 480,
  dispatchSeconds: 120,
  dispatchFloorSeconds: 60,
  dispatchDeadlineSeconds: 180,
  pickupTravelSeconds: 90,
  collectionSeconds: 45,
  deliverySeconds: 30,
  defaultSpeedMps: 5,
  detourFactor: 1.35,
});

export const movementConfig = {
  minIntervalSeconds: 2,
  maxGapSeconds: 30,
  minDisplacementMeters: 10,
  maxSampleSpeedMps: 18,
  minEffectiveSpeedMps: 2.5,
  maxEffectiveSpeedMps: 10,
  alpha: 0.35,
  requiredSamples: 2,
  stalledAfterSeconds: 25,
  stalledDeadlineSeconds: 90,
} as const;
