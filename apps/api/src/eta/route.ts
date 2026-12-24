export interface RoutePrefix {
  version: number;
  meters: number;
  pickups: number;
  handoffs: number;
}

export function validPrefix(prefix: RoutePrefix, awaitingPickup: boolean) {
  return (
    Number.isInteger(prefix.version) &&
    prefix.version > 0 &&
    Number.isFinite(prefix.meters) &&
    prefix.meters >= 0 &&
    prefix.meters <= 84_000_000 &&
    Number.isInteger(prefix.pickups) &&
    prefix.pickups >= Number(awaitingPickup) &&
    prefix.pickups <= 1 + Number(awaitingPickup) &&
    (prefix.handoffs === 1 || prefix.handoffs === 2)
  );
}
