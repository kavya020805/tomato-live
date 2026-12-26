export type Palette = Record<
  | 'canvas'
  | 'panel'
  | 'text'
  | 'muted'
  | 'faint'
  | 'tomato'
  | 'pickup'
  | 'delivery'
  | 'success',
  string
>;

/** The map uses the same tokens as the page, so they cannot drift apart. */
export function readPalette(): Palette {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => style.getPropertyValue(`--${name}`).trim();
  return {
    canvas: read('canvas'),
    panel: read('panel'),
    text: read('text'),
    muted: read('text-2'),
    faint: read('text-3'),
    tomato: read('tomato'),
    pickup: read('pickup'),
    delivery: read('delivery'),
    success: read('success'),
  };
}

type Paint = (context: CanvasRenderingContext2D) => void;

/** Drawn large enough for sharp markers on any screen. */
const density = 3;

export type Sprite = { image: HTMLCanvasElement; size: number };

function sprite(size: number, paint: Paint): Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = size * density;
  canvas.height = size * density;
  const context = canvas.getContext('2d')!;
  context.scale(density, density);
  context.translate(size / 2, size / 2);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  paint(context);
  return { image: canvas, size };
}

/** A disc drawn out to a point: the nose shows where the rider is heading. */
function heading(context: CanvasRenderingContext2D, radius: number) {
  const tip = -radius * 1.62;
  const edge = Math.PI * 0.2;
  context.beginPath();
  context.arc(0, 0, radius, -Math.PI / 2 + edge, -Math.PI / 2 - edge);
  context.quadraticCurveTo(-radius * 0.22, tip * 0.93, 0, tip);
  context.quadraticCurveTo(
    radius * 0.22,
    tip * 0.93,
    Math.sin(edge) * radius,
    -Math.cos(edge) * radius,
  );
  context.closePath();
}

const disc = (context: CanvasRenderingContext2D, radius: number) => {
  context.beginPath();
  context.arc(0, 0, radius, 0, Math.PI * 2);
};

const tile = (context: CanvasRenderingContext2D, size: number) => {
  context.beginPath();
  context.roundRect(-size / 2, -size / 2, size, size, size * 0.27);
};

const fill = (context: CanvasRenderingContext2D, color: string) => {
  context.fillStyle = color;
  context.fill();
};

const stroke = (
  context: CanvasRenderingContext2D,
  color: string,
  width: number,
) => {
  context.strokeStyle = color;
  context.lineWidth = width;
  context.stroke();
};

/** Fork and knife, reduced to what stays readable at 12 pixels. */
function cutlery(context: CanvasRenderingContext2D, color: string) {
  context.beginPath();
  context.moveTo(-2.6, -4.6);
  context.lineTo(-2.6, 4.6);
  context.moveTo(-4.4, -4.6);
  context.lineTo(-4.4, -2.2);
  context.quadraticCurveTo(-4.4, -0.9, -2.6, -0.9);
  context.quadraticCurveTo(-0.8, -0.9, -0.8, -2.2);
  context.lineTo(-0.8, -4.6);
  context.moveTo(3, 4.6);
  context.lineTo(3, -4.6);
  context.quadraticCurveTo(5, -2.6, 4.4, 0.6);
  context.lineTo(3, 0.6);
  stroke(context, color, 1.3);
}

function house(context: CanvasRenderingContext2D, color: string) {
  context.beginPath();
  context.moveTo(-4.4, -0.4);
  context.lineTo(0, -4.4);
  context.lineTo(4.4, -0.4);
  context.moveTo(-3.1, -1.2);
  context.lineTo(-3.1, 3.9);
  context.lineTo(3.1, 3.9);
  context.lineTo(3.1, -1.2);
  stroke(context, color, 1.5);
}

/** Every marker is drawn once here and only copied afterwards. */
export function drawSprites(palette: Palette) {
  const { canvas, panel, tomato, pickup, delivery, success, muted, text } =
    palette;
  return {
    'rider-working-moving': sprite(38, (c) => {
      heading(c, 8);
      stroke(c, canvas, 4);
      fill(c, tomato);
      disc(c, 3);
      fill(c, text);
    }),
    'rider-working-still': sprite(38, (c) => {
      disc(c, 8);
      stroke(c, canvas, 4);
      fill(c, tomato);
      disc(c, 3);
      fill(c, text);
    }),
    'rider-idle-moving': sprite(38, (c) => {
      heading(c, 6.5);
      stroke(c, canvas, 4);
      fill(c, muted);
      disc(c, 2.4);
      fill(c, canvas);
    }),
    'rider-idle-still': sprite(38, (c) => {
      disc(c, 6.5);
      stroke(c, canvas, 4);
      fill(c, panel);
      disc(c, 5.7);
      stroke(c, muted, 1.6);
      disc(c, 1.8);
      fill(c, muted);
    }),
    restaurant: sprite(28, (c) => {
      tile(c, 23);
      stroke(c, canvas, 3);
      fill(c, panel);
      tile(c, 22);
      stroke(c, pickup, 1.4);
      cutlery(c, pickup);
    }),
    pickup: sprite(34, (c) => {
      tile(c, 21);
      stroke(c, canvas, 4);
      fill(c, pickup);
    }),
    'pickup-plain': sprite(34, (c) => {
      tile(c, 21);
      stroke(c, canvas, 4);
      fill(c, pickup);
      cutlery(c, canvas);
    }),
    destination: sprite(16, (c) => {
      disc(c, 4.4);
      stroke(c, canvas, 4);
      fill(c, canvas);
      stroke(c, delivery, 1.7);
    }),
    delivery: sprite(34, (c) => {
      disc(c, 11);
      stroke(c, canvas, 4);
      fill(c, delivery);
    }),
    'delivery-plain': sprite(34, (c) => {
      disc(c, 11);
      stroke(c, canvas, 4);
      fill(c, delivery);
      house(c, canvas);
    }),
    delivered: sprite(34, (c) => {
      disc(c, 11);
      stroke(c, canvas, 4);
      fill(c, success);
      c.beginPath();
      c.moveTo(-4.4, 0.4);
      c.lineTo(-1.3, 3.4);
      c.lineTo(4.6, -3.2);
      stroke(c, canvas, 2.2);
    }),
  };
}

export type Sprites = ReturnType<typeof drawSprites>;
