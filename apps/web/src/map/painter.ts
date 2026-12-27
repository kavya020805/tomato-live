import type { Point } from '../replay/types.ts';
import type { Palette, Sprite, Sprites } from './icons.ts';
import type { PlacedLabel, Spot } from './layout.ts';

export type Project = (point: Point) => Spot;

/** The canvas above the map and the strokes every scene is made of. */
export class Painter {
  protected readonly context: CanvasRenderingContext2D;
  protected readonly palette: Palette;
  protected readonly sprites: Sprites;
  readonly #canvas = document.createElement('canvas');
  readonly #font: string;
  readonly #widths = new Map<string, number>();
  protected width = 0;
  protected height = 0;

  constructor(
    container: HTMLElement,
    palette: Palette,
    sprites: Sprites,
    font: string,
  ) {
    this.context = this.#canvas.getContext('2d')!;
    this.palette = palette;
    this.sprites = sprites;
    this.#font = `"${font}", sans-serif`;
    this.#canvas.className = 'map-overlay';
    this.#canvas.setAttribute('aria-hidden', 'true');
    container.append(this.#canvas);
  }

  resize(width: number, height: number): void {
    const density = Math.min(window.devicePixelRatio || 1, 3);
    this.width = width;
    this.height = height;
    this.#canvas.width = Math.round(width * density);
    this.#canvas.height = Math.round(height * density);
    this.context.setTransform(density, 0, 0, density, 0, 0);
  }

  protected get screen() {
    return { width: this.width, height: this.height };
  }

  protected clear(): void {
    this.context.clearRect(0, 0, this.width, this.height);
  }

  protected draw({ image, size }: Sprite, { x, y }: Spot, bearing = 0): void {
    const { context } = this;
    if (!bearing) {
      context.drawImage(image, x - size / 2, y - size / 2, size, size);
      return;
    }
    context.save();
    context.translate(x, y);
    context.rotate((bearing * Math.PI) / 180);
    context.drawImage(image, -size / 2, -size / 2, size, size);
    context.restore();
  }

  protected ring(spot: Spot, radius: number, color: string, width: number) {
    const { context } = this;
    context.beginPath();
    context.arc(spot.x, spot.y, radius, 0, Math.PI * 2);
    context.globalAlpha = 0.12;
    context.fillStyle = color;
    context.fill();
    context.globalAlpha = 0.9;
    context.strokeStyle = color;
    context.lineWidth = width;
    context.stroke();
    context.globalAlpha = 1;
  }

  /** Ties a marker that gave way to the place it belongs to. */
  protected leader(from: Spot, to: Spot): void {
    if (Math.hypot(from.x - to.x, from.y - to.y) < 5) return;
    const { context } = this;
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.strokeStyle = this.palette.canvas;
    context.lineWidth = 3.5;
    context.stroke();
    context.strokeStyle = this.palette.muted;
    context.lineWidth = 1.2;
    context.stroke();
    context.beginPath();
    context.arc(from.x, from.y, 2.2, 0, Math.PI * 2);
    context.fillStyle = this.palette.muted;
    context.fill();
  }

  /** Dashed, because it connects places directly and is not a road. */
  protected leg(
    from: Spot,
    to: Spot,
    color: string,
    strength: 'strong' | 'faint',
  ): void {
    const { context } = this;
    const line = (width: number, stroke: string, dash: number[]) => {
      context.lineWidth = width;
      context.strokeStyle = stroke;
      context.setLineDash(dash);
      context.stroke();
    };
    context.lineCap = 'round';
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    if (strength === 'strong') {
      line(7, this.palette.canvas, []);
      line(2.6, color, [5, 7]);
    } else {
      context.globalAlpha = 0.65;
      line(1.6, color, [0.5, 5]);
      context.globalAlpha = 1;
    }
    context.setLineDash([]);
  }

  protected count(at: Spot, count: string, radius: number, color: string) {
    const { context } = this;
    context.beginPath();
    context.arc(at.x, at.y, radius + 1.5, 0, Math.PI * 2);
    context.fillStyle = this.palette.canvas;
    context.fill();
    context.beginPath();
    context.arc(at.x, at.y, radius, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
    this.text(count, at, { size: radius * 1.4, color: 'canvas' });
  }

  protected measure(text: string, size: number): number {
    const key = `${size}:${text}`;
    let width = this.#widths.get(key);
    if (width === undefined) {
      this.context.font = `600 ${size}px ${this.#font}`;
      width = this.context.measureText(text).width;
      this.#widths.set(key, width);
    }
    return width;
  }

  protected label({ text, x, y, size, align }: PlacedLabel): void {
    this.text(text, { x, y }, { size, color: 'text', align });
  }

  protected text(
    text: string,
    { x, y }: Spot,
    style: { size: number; color: 'canvas' | 'text'; align?: CanvasTextAlign },
  ): void {
    const { context } = this;
    context.font = `600 ${style.size}px ${this.#font}`;
    context.textAlign = style.align ?? 'center';
    context.textBaseline = 'alphabetic';
    const baseline = y + style.size * 0.355;
    if (style.color === 'text') {
      context.lineJoin = 'round';
      context.lineWidth = 4;
      context.strokeStyle = this.palette.canvas;
      context.strokeText(text, x, baseline);
    }
    context.fillStyle = this.palette[style.color];
    context.fillText(text, x, baseline);
  }
}
