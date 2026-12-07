/**
 * A foldable drawn half open: the device split at its hinge into two halves, each tilted toward the viewer by half
 * of what the hinge lacks of 180 degrees, in perspective. Everything here works in the bezel's own CSS pixels,
 * before the pane zooms and turns the bezel; on the panel's portrait layout the hinge is a horizontal line across
 * the middle of the screen (the system shows an open iPhone Duo's inner screen turned a quarter, so it is upright
 * and the hinge vertical once the bezel is turned).
 */

/** How far each half tilts toward the viewer, in degrees, at a hinge angle (180 flat). */
export function tiltDegrees(hinge: number): number {
  return (180 - Math.max(0, Math.min(180, hinge))) / 2;
}

/** The perspective distance for a device `length` pixels long across the hinge: far enough that the fold reads as gentle. */
export function perspectiveFor(length: number): number {
  return Math.max(400, length * 2.6);
}

/**
 * Where a point seen on the folded device lies on the flat device. Both are relative to the middle of the hinge, in
 * the bezel's pixels: x along the hinge, y across it (negative on the near half, the one above it on the panel).
 * The halves tilt by `tilt` degrees about the hinge toward the viewer, seen with `perspective` pixels of depth.
 */
export function unfoldPoint(x: number, y: number, tilt: number, perspective: number): { x: number; y: number } {
  const t = (tilt * Math.PI) / 180;
  const sin = Math.sin(t);
  const cos = Math.cos(t);
  const p = perspective;
  // A point d away from the hinge rises d·sin(t) toward the viewer and lies d·cos(t) from the hinge; seen in
  // perspective, its distance from the hinge on screen is d·cos(t)·p / (p − d·sin(t)). Solving for d:
  const d = y < 0 ? (y * p) / (y * sin - p * cos) : (y * p) / (p * cos + y * sin);
  const depth = p - d * sin;
  return { x: (x * depth) / p, y: y < 0 ? -d : d };
}

/** Where a point of the flat device appears on the folded one (the inverse of unfoldPoint), for drawing and tests. */
export function foldPoint(x: number, y: number, tilt: number, perspective: number): { x: number; y: number } {
  const t = (tilt * Math.PI) / 180;
  const d = Math.abs(y);
  const scale = perspective / (perspective - d * Math.sin(t));
  return { x: x * scale, y: Math.sign(y) * d * Math.cos(t) * scale };
}

export interface FoldLayout {
  /** The bezel's size (its border box), and where its screen box sits in it. */
  width: number;
  height: number;
  screen: { left: number; top: number; width: number; height: number };
  /** The frame artwork (a data URL) and the screen's shape (a mask image), when the model has them. */
  frameImage?: string;
  screenMask?: string;
  /** No frame drawn at all (the pane's frame is turned off). */
  frameless: boolean;
}

/** Room around the bezel for the drawn frame's outline, which the halves would otherwise cut off. */
const MARGIN = 8;

interface Half {
  el: HTMLDivElement;
  device: HTMLDivElement;
  screen: HTMLDivElement;
  canvas: HTMLCanvasElement;
  shade: HTMLDivElement;
}

/** The two halves, laid over the bezel (as its child, so they zoom and turn with it). */
export class FoldView {
  readonly root: HTMLDivElement;
  private readonly halves: [Half, Half];
  private layoutState: FoldLayout | null = null;
  private hinge = 180;

  constructor(bezel: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'fold-view';
    this.halves = [this.makeHalf('near'), this.makeHalf('far')];
    bezel.appendChild(this.root);
  }

  private makeHalf(which: 'near' | 'far'): Half {
    const el = document.createElement('div');
    el.className = `fold-half ${which}`;
    const device = document.createElement('div');
    device.className = 'fold-device';
    const screen = document.createElement('div');
    screen.className = 'fold-screen';
    const canvas = document.createElement('canvas');
    screen.appendChild(canvas);
    device.appendChild(screen);
    const shade = document.createElement('div');
    shade.className = 'fold-shade';
    screen.appendChild(shade);  // the screen darkens toward the hinge; the frame and the space around it do not
    el.append(device);
    this.root.appendChild(el);
    return { el, device, screen, canvas, shade };
  }

  /** The middle of the hinge, from the bezel's top-left corner: the middle of the screen. */
  hingeCenter(): { x: number; y: number } | null {
    const l = this.layoutState;
    return l ? { x: l.screen.left + l.screen.width / 2, y: l.screen.top + l.screen.height / 2 } : null;
  }

  perspective(): number {
    return perspectiveFor(this.layoutState?.height ?? 600);
  }

  layout(next: FoldLayout): void {
    this.layoutState = next;
    const hinge = this.hingeCenter()!;
    this.halves.forEach((half, i) => {
      const near = i === 0;
      const top = near ? -MARGIN : hinge.y;
      const height = near ? hinge.y + MARGIN : next.height - hinge.y + MARGIN;
      Object.assign(half.el.style, {
        left: `${-MARGIN}px`,
        top: `${top}px`,
        width: `${next.width + 2 * MARGIN}px`,
        height: `${height}px`,
        transformOrigin: `${hinge.x + MARGIN}px ${near ? height : 0}px`,
      });
      Object.assign(half.device.style, {
        left: `${MARGIN}px`,
        top: `${near ? MARGIN : -hinge.y}px`,
        width: `${next.width}px`,
        height: `${next.height}px`,
        backgroundImage: next.frameImage ? `url("${next.frameImage}")` : '',
      });
      half.device.classList.toggle('plain', !next.frameImage && !next.frameless);
      const mask = next.screenMask ? `url("${next.screenMask}")` : '';
      Object.assign(half.screen.style, {
        left: `${next.screen.left}px`,
        top: `${next.screen.top}px`,
        width: `${next.screen.width}px`,
        height: `${next.screen.height}px`,
        maskImage: mask,
        webkitMaskImage: mask,
      });
      half.screen.classList.toggle('shaped', Boolean(next.screenMask));
    });
    this.setHinge(this.hinge);
  }

  /** Tilts the halves for a hinge angle (180 flat) and shades them by how far they turn from the viewer's light. */
  setHinge(hinge: number): void {
    this.hinge = hinge;
    const tilt = tiltDegrees(hinge);
    const p = this.perspective();
    const shade = Math.sin((tilt * Math.PI) / 180);
    this.halves.forEach((half, i) => {
      const near = i === 0;
      half.el.style.transform = `perspective(${p.toFixed(0)}px) rotateX(${(near ? -tilt : tilt).toFixed(2)}deg)`;
      // The shade spans the whole screen; each half shows the part on its side of the hinge (its middle).
      const toHinge = near ? 'to bottom' : 'to top';
      const a = (k: number) => `rgba(0,0,0,${(k * shade).toFixed(3)})`;
      half.shade.style.background =
        tilt < 0.5 ? 'none' : `linear-gradient(${toHinge}, ${a(0.04)} 0%, ${a(0.2)} 49.4%, ${a(0.55)} 50%, transparent 50%)`;
    });
  }

  show(on: boolean): void {
    this.root.classList.toggle('visible', on);
  }

  /** Copies the screen canvas into both halves (each shows its part through its own clipping). */
  copyFrom(source: HTMLCanvasElement): void {
    for (const half of this.halves) {
      const canvas = half.canvas;
      if (canvas.width !== source.width || canvas.height !== source.height) {
        canvas.width = source.width;
        canvas.height = source.height;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0);
    }
  }
}
