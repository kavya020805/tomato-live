import { createHash } from 'node:crypto';
import { hasControlCharacters, OrderError } from './policy.ts';
import { maxTotal, type CreateBody } from './schemas.ts';

export function normalizeCreation(body: CreateBody) {
  // Schema bounds make all products and sums exact integers in JavaScript.
  const items =
    body.items?.map(({ name, quantity, unit_price }) => {
      const trimmed = name.trim();
      if (!trimmed || hasControlCharacters(name) || !name.isWellFormed())
        throw new OrderError(
          'VALIDATION_ERROR',
          'Each item needs a valid name.',
        );
      return { name: trimmed, quantity, unit_price };
    }) ?? [];
  const derived = items.reduce(
    (total, item) => total + item.quantity * item.unit_price,
    0,
  );
  if (items.length && body.total !== undefined && body.total !== derived)
    throw new OrderError(
      'VALIDATION_ERROR',
      'Total must match the sum of the items.',
    );
  const total = items.length ? derived : body.total;
  if (total === undefined || total > maxTotal)
    throw new OrderError(
      'VALIDATION_ERROR',
      'Supply items or a total within the order limit.',
    );

  const location = body.delivery_location;
  const request = {
    restaurant_id: body.restaurant_id.toLowerCase(),
    items,
    total,
    delivery_location: location
      ? { lat: location.lat, lng: location.lng }
      : null,
  };
  // Version the normalized shape so future contract changes can preserve retries.
  const digest = createHash('sha256')
    .update(JSON.stringify([1, request]))
    .digest();
  return { ...request, digest };
}
