export type Spot = { x: number; y: number };

export type Body = Spot & {
  key: string;
  /** Room the marker needs around its middle. */
  radius: number;
  /** Places keep their spot. Only riders and close stops give way. */
  fixed?: boolean;
};

const passes = 6;
const furthest = 26;

/** The same key always leans the same way, so a frame repeats the last one. */
function lean(key: string): Spot {
  let hash = 0;
  for (const letter of key)
    hash = (hash * 31 + letter.codePointAt(0)!) % 100_003;
  const angle = (hash * 2.399963) % (Math.PI * 2);
  return { x: Math.cos(angle), y: Math.sin(angle) };
}

/**
 * Moves overlapping markers apart on the screen, never on the map: the result
 * is an offset in pixels, and the true position keeps its place. A passing rider
 * slides around the others. Only two markers that cross on exactly the same
 * pixel change sides at once.
 */
export function separate(bodies: readonly Body[]): Map<string, Spot> {
  const moved = bodies.map((body) => ({
    body,
    x: body.x,
    y: body.y,
    lean: lean(body.key),
  }));
  for (let pass = 0; pass < passes; pass += 1) {
    let touching = false;
    for (let i = 0; i < moved.length; i += 1)
      for (let j = i + 1; j < moved.length; j += 1) {
        const a = moved[i]!;
        const b = moved[j]!;
        if (a.body.fixed && b.body.fixed) continue;
        const room = a.body.radius + b.body.radius;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        if (Math.abs(dx) >= room || Math.abs(dy) >= room) continue;
        const distance = Math.hypot(dx, dy);
        const overlap = room - distance;
        if (overlap <= 0.1) continue;
        touching = true;
        // Two markers on one spot have no direction of their own.
        dx += (b.lean.x - a.lean.x) * 2;
        dy += (b.lean.y - a.lean.y) * 2;
        const length = Math.hypot(dx, dy) || 1;
        const share = a.body.fixed || b.body.fixed ? overlap : overlap / 2;
        if (!a.body.fixed) {
          a.x -= (dx / length) * share;
          a.y -= (dy / length) * share;
        }
        if (!b.body.fixed) {
          b.x += (dx / length) * share;
          b.y += (dy / length) * share;
        }
      }
    if (!touching) break;
  }
  return new Map(
    moved.map(({ body, x, y }) => {
      const dx = x - body.x;
      const dy = y - body.y;
      const distance = Math.hypot(dx, dy);
      const scale = distance > furthest ? furthest / distance : 1;
      return [body.key, { x: body.x + dx * scale, y: body.y + dy * scale }];
    }),
  );
}

export type Pile = { keys: string[]; x: number; y: number };

/** Four or more markers on nearly one spot read better as a number. */
export function pileUp(
  bodies: readonly Pick<Body, 'key' | 'x' | 'y'>[],
  reach = 13,
  least = 4,
): Pile[] {
  const free = new Set(bodies);
  const piles: Pile[] = [];
  for (const middle of bodies) {
    if (!free.has(middle)) continue;
    const near = [...free].filter(
      ({ x, y }) => Math.hypot(x - middle.x, y - middle.y) <= reach,
    );
    if (near.length < least) continue;
    for (const body of near) free.delete(body);
    piles.push({
      keys: near.map(({ key }) => key),
      x: near.reduce((sum, { x }) => sum + x, 0) / near.length,
      y: near.reduce((sum, { y }) => sum + y, 0) / near.length,
    });
  }
  return piles;
}

export type Box = { left: number; top: number; right: number; bottom: number };

export const around = ({ x, y }: Spot, radius: number): Box => ({
  left: x - radius,
  top: y - radius,
  right: x + radius,
  bottom: y + radius,
});

const shared = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

export type Label = {
  key: string;
  text: string;
  width: number;
  size: number;
  /** The marker it names, and how far away the text starts. */
  at: Spot;
  gap: number;
  /** An area has no marker in its middle, so its name may start there. */
  area?: boolean;
  /** An important label is always shown, even without a free place. */
  required: boolean;
};

export type PlacedLabel = Label & Spot & { align: 'left' | 'right' | 'center' };

/**
 * Finds a place for each label beside its marker, in order of importance. A
 * label that would cover another one is left out unless it is required.
 */
export function placeLabels(
  labels: readonly Label[],
  obstacles: readonly Box[],
  screen: { width: number; height: number },
): PlacedLabel[] {
  const taken = [...obstacles];
  const placed: PlacedLabel[] = [];
  for (const label of labels) {
    const { at, gap, width, size } = label;
    const below = at.y + gap + size * 0.7;
    const above = at.y - gap - size * 0.7;
    const options = [
      ...(label.area ? [{ ...at, align: 'center' as const }] : []),
      { x: at.x + gap, y: at.y, align: 'left' as const },
      { x: at.x - gap, y: at.y, align: 'right' as const },
      { x: at.x, y: below, align: 'center' as const },
      { x: at.x, y: above, align: 'center' as const },
    ];
    let best: { option: (typeof options)[number]; box: Box } | null = null;
    let least = Infinity;
    for (const option of options) {
      const left =
        option.align === 'left'
          ? option.x
          : option.align === 'right'
            ? option.x - width
            : option.x - width / 2;
      const box = {
        left: left - 2,
        right: left + width + 2,
        top: option.y - size * 0.65,
        bottom: option.y + size * 0.65,
      };
      const outside =
        box.left < 0 ||
        box.right > screen.width ||
        box.top < 0 ||
        box.bottom > screen.height;
      const covered =
        taken.reduce((sum, other) => sum + shared(box, other), 0) +
        (outside ? 10_000 : 0);
      if (covered >= least) continue;
      least = covered;
      best = { option, box };
      if (covered === 0) break;
    }
    if (!best || (least > 0 && !label.required)) continue;
    taken.push(best.box);
    placed.push({ ...label, ...best.option });
  }
  return placed;
}
