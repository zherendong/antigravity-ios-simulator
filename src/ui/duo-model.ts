/**
 * The iPhone Duo drawn as a solid object: two slabs joined at a hinge, the inner screen across their fronts and the
 * cover screen on the back of the left half. It is seen as the user holds it with the inner screen in use: landscape,
 * hinge upright. Closing turns the left half over onto the right one, so the closed device shows the cover with the
 * hinge on its left.
 *
 * Built with CSS 3D transforms over Xcode's frame artwork, in the open device's own units (points); the caller zooms
 * and places `root`. The slabs' sides are strips along each half's outline, shaded by how they face a fixed light.
 */
import type { DeviceFrame } from '../shared/types.js';

/**
 * A screen face's drawing context, in Display P3 so a wide-colour screen's picture keeps its colours (the video says
 * which colours it carries). Every use goes through here: a canvas keeps the colour space its first context asked for.
 */
function screenContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  return canvas.getContext('2d', { colorSpace: 'display-p3' })!;
}

export interface DuoPose {
  /** Hinge angle: 0 shut, 180 flat. */
  hinge: number;
  /**
   * Which side faces the viewer: 0 the inner screen (the halves open toward the viewer like a book, equally turned),
   * 1 the cover (the left half turned over to face the viewer with its back, the right half behind it).
   */
  cover: number;
  /**
   * How far the right half's outer edge is turned toward the viewer, in degrees, when it is not where `cover` puts it
   * (see rightTurnFor): while the device turns over, the right half moves only from where it was to where it ends up,
   * and the left half swings about it.
   */
  right?: number;
  /**
   * How much the view follows the device opening while the cover faces the viewer, 0 to 1 (see viewFollowsOpening):
   * 1 while the hinge is being moved by hand, so a device being opened is seen opening; 0 at rest, where the cover in
   * use faces the viewer at any angle. 0 unless given.
   */
  follow?: number;
}

/**
 * How far the view follows a device being opened with the cover facing the viewer, 0 to 1: up to 45 degrees the cover
 * faces the viewer with the right half behind it; by 105 the right half faces the viewer and the cover swings away
 * from it like a book's front, so turning to the inner screen is a small turn.
 */
function viewFollowsOpening(hinge: number): number {
  const t = Math.max(0, Math.min(1, (hinge - 45) / 60));
  return t * t * (3 - 2 * t);
}

/**
 * Where the right half is turned for a hinge angle, with the inner screen facing the viewer (`cover` 0) or the cover
 * (1), and the view following the opening by `follow` (see DuoPose.follow).
 */
export function rightTurnFor(hinge: number, cover: number, follow = 0): number {
  const open = (180 - hinge) / 2;
  const behindCover = -hinge * (1 - follow * viewFollowsOpening(hinge));
  return open + (behindCover - open) * cover;
}

/**
 * How a pose places the halves: how far each half's outer edge turns toward the viewer about the hinge, in degrees
 * (the left half turned over is 180), and how far the whole device moves sideways, as a share of one half's body
 * width, so that it stays in the middle as it folds and turns over.
 */
export function halfTurns(pose: DuoPose): { left: number; right: number; shift: number } {
  const hinge = Math.max(0, Math.min(180, pose.hinge));
  const c = Math.max(0, Math.min(1, pose.cover));
  const right = pose.right ?? rightTurnFor(hinge, c, Math.max(0, Math.min(1, pose.follow ?? 0)));
  // The halves are the hinge angle apart: 180 less the sum of their turns.
  const left = 180 - hinge - right;
  // Each half's outer edge, across the view from the hinge (in half widths): the middle of what the device spans.
  const leftEdge = -Math.cos((left * Math.PI) / 180);
  const rightEdge = Math.cos((right * Math.PI) / 180);
  const from = Math.min(0, leftEdge, rightEdge);
  const to = Math.max(0, leftEdge, rightEdge);
  return { left, right, shift: -(from + to) / 2 };
}

/**
 * Where on a half's face a point of the drawing lies, given relative to the drawing's middle: the half is turned by
 * `turn` degrees (CSS rotateY) about the hinge at `hingeX` from the middle and `hingeZ` toward the viewer, the face
 * lies `depth` behind its front, and the viewer is `perspective` in front of the middle. Returns the point on the face
 * measured from the hinge (`u`, along the face, negative toward a left half's outer edge) and from the middle (`v`),
 * or null when the face is seen edge on.
 */
export function pointOnFace(
  qx: number,
  qy: number,
  perspective: number,
  hingeX: number,
  turn: number,
  depth: number,
  hingeZ = 0,
): { u: number; v: number } | null {
  const a = (turn * Math.PI) / 180;
  const sin = Math.sin(a);
  const cos = Math.cos(a);
  // The face holds (hingeX + u·cos - depth·sin, v, hingeZ - u·sin - depth·cos); the line of sight through (qx, qy)
  // holds (t·qx, t·qy, P·(1 - t)). Equal x and z give t and u.
  const P = perspective;
  const c1 = hingeX - depth * sin;
  const c2 = P + depth * cos - hingeZ;
  const det = P * cos - qx * sin;
  if (Math.abs(det) < 1e-6) return null;
  const t = (c2 * cos - c1 * sin) / det;
  const u = (qx * c2 - P * c1) / det;
  return { u, v: t * qy };
}

/** A rectangle in the open device's points. */
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The light falls from the upper left, in front (x right, y down, z toward the viewer). */
const LIGHT = normalize([-0.35, -0.45, 1]);
/** How thick each half is, as a share of the device's height, when the cover's artwork does not show it. */
const THICKNESS = 0.037;
/**
 * The viewer's distance, in device heights: far enough that a half-open device narrows mostly by the angle of its
 * halves, with a gentle bend of its top and bottom edges at the hinge.
 */
const PERSPECTIVE = 6.6;
/** How many straight strips stand in for the hinge barrel's outside. */
const BARREL_STRIPS = 12;
/** How many straight strips stand in for each rounded corner of a slab's side. */
const CORNER_STRIPS = 7;

function normalize(v: number[]): [number, number, number] {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}

/** A direction turned by CSS rotateY(degrees). */
function turnY(v: [number, number, number], degrees: number): [number, number, number] {
  const a = (degrees * Math.PI) / 180;
  return [v[0] * Math.cos(a) + v[2] * Math.sin(a), v[1], -v[0] * Math.sin(a) + v[2] * Math.cos(a)];
}

/** How brightly a surface facing `normal` is lit, 0 to 1. */
function lit(normal: [number, number, number], ambient: number): number {
  const d = normal[0] * LIGHT[0] + normal[1] * LIGHT[1] + normal[2] * LIGHT[2];
  return Math.min(1, ambient + (1 - ambient) * Math.max(0, d));
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('artwork did not load'));
    img.src = src;
  });
}

/** An image turned a quarter clockwise, as a canvas `scale` times its size in points. */
function quarterTurned(img: HTMLImageElement, width: number, height: number, scale: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(height * scale);
  canvas.height = Math.round(width * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.translate(canvas.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(img, 0, 0, width * scale, height * scale);
  return canvas;
}

/** Opacity of a canvas's pixels, read once. */
function alphaOf(canvas: HTMLCanvasElement): (x: number, y: number) => number {
  const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  return (x, y) => data[(Math.round(y) * canvas.width + Math.round(x)) * 4 + 3];
}

interface Half {
  side: 'left' | 'right';
  el: HTMLDivElement;
  frontShade: HTMLDivElement;
  screen: HTMLCanvasElement;
  backShade: HTMLDivElement;
  strips: { el: HTMLDivElement; normal: [number, number, number] }[];
}

export class DuoModel {
  readonly root: HTMLDivElement;
  private readonly device: HTMLDivElement;
  private halves: [Half, Half] | null = null;
  /** The cover screen, on the back of the left half, and where it is on that face (from the hinge, in points). */
  private coverScreen: HTMLCanvasElement | null = null;
  private coverBox: Box = { x: 0, y: 0, width: 0, height: 0 };
  /** The open device's size, its body (the slabs' outline), the inner screen, and where the hinge is. */
  private width = 0;
  private height = 0;
  private body: Box = { x: 0, y: 0, width: 0, height: 0 };
  private innerScreen: Box = { x: 0, y: 0, width: 0, height: 0 };
  private hingeX = 0;
  private thickness = 0;
  /** The cover screen's size in its own points. */
  private coverPoints = { width: 0, height: 0 };
  /** Where the hinge is on the cover's artwork, from its left edge, and where the closed device's spine runs. */
  private hingeInCover = 0;
  private spine = { y: 0, height: 0 };
  private pose: DuoPose = { hinge: 180, cover: 0 };
  /** The hinge barrel: strips around the hinge, covering the outside between the halves' backs (see placeBarrel). */
  private barrel: HTMLDivElement[] = [];

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'duo-model';
    this.device = document.createElement('div');
    this.device.className = 'duo-device';
    this.root.appendChild(this.device);
    parent.appendChild(this.root);
  }

  /**
   * Builds the model from Xcode's artwork for the two screens: `inner` drawn around the inner panel's portrait
   * layout (the model turns it a quarter clockwise), `cover` upright.
   */
  async setArtwork(inner: DeviceFrame, cover: DeviceFrame): Promise<void> {
    const [innerImg, innerMask, coverImg, coverMask] = await Promise.all([
      loadImage(inner.image),
      inner.screenMask ? loadImage(inner.screenMask) : Promise.resolve(null),
      loadImage(cover.image),
      cover.screenMask ? loadImage(cover.screenMask) : Promise.resolve(null),
    ]);
    const S = 2;  // pixels per point for the artwork the model reads and shows
    // The inner artwork, landscape.
    this.width = inner.height;
    this.height = inner.width;
    const art = quarterTurned(innerImg, inner.width, inner.height, S);
    this.innerScreen = {
      x: inner.height - (inner.screenY + inner.screenHeight),
      y: inner.screenX,
      width: inner.screenHeight,
      height: inner.screenWidth,
    };
    this.hingeX = this.innerScreen.x + this.innerScreen.width / 2;
    // The body: opaque from the edges in, on the middle row (no buttons on the left edge) and a column of the left half.
    const a = alphaOf(art);
    const midY = (this.height / 2) * S;
    let left = 0;
    while (left < art.width / 2 && a(left, midY) < 128) left++;
    const colX = (this.hingeX / 2) * S;
    let top = 0;
    while (top < art.height / 2 && a(colX, top) < 128) top++;
    let bottom = art.height - 1;
    while (bottom > art.height / 2 && a(colX, bottom) < 128) bottom--;
    this.body = { x: left / S, y: top / S, width: (2 * this.hingeX * S - 2 * left) / S, height: (bottom + 1 - top) / S };
    // The corner radius: how far down from the body's top the left edge reaches straight down.
    let radius = 0;
    while (radius < this.body.height / 4 && a(left + 1, top + radius) < 128) radius++;
    const cornerRadius = radius / S;
    // The thickness of a half: the closed device's spine as the cover's artwork draws it, from its outer edge to the
    // hinge (the cover's artwork lies centered on the body turned over, see build). The hinge barrel then draws the
    // spine where the artwork does, so the closed model and the flat frame meet without a step.
    const coverArt = document.createElement('canvas');
    coverArt.width = Math.round(cover.width * S);
    coverArt.height = Math.round(cover.height * S);
    coverArt.getContext('2d')!.drawImage(coverImg, 0, 0, coverArt.width, coverArt.height);
    const ca = alphaOf(coverArt);
    let spineLeft = 0;
    while (spineLeft < coverArt.width / 2 && ca(spineLeft, coverArt.height / 2) < 128) spineLeft++;
    this.hingeInCover = cover.width / 2 - (this.hingeX - this.body.x) / 2 - (this.width / 2 - this.hingeX);
    const spine = this.hingeInCover - spineLeft / S;
    this.thickness = spine >= 4 && spine <= this.body.height * 0.06 ? spine : this.body.height * THICKNESS;
    // The spine's length: the cover artwork's body along its hinge edge, which has square corners.
    const spineCol = Math.round((this.hingeInCover + 2) * S);
    let spineTop = 0;
    while (spineTop < coverArt.height / 2 && ca(spineCol, spineTop) < 128) spineTop++;
    let spineBottom = coverArt.height - 1;
    while (spineBottom > coverArt.height / 2 && ca(spineCol, spineBottom) < 128) spineBottom--;
    const coverTop = this.height / 2 - cover.height / 2;
    this.spine = { y: coverTop + spineTop / S, height: (spineBottom + 1 - spineTop) / S };

    this.coverPoints = { width: cover.screenWidth, height: cover.screenHeight };
    this.build(art, innerMask, cornerRadius, cover, coverMask, S);
    this.setPose(this.pose);
  }

  private build(
    art: HTMLCanvasElement,
    innerMask: HTMLImageElement | null,
    radius: number,
    cover: DeviceFrame,
    coverMask: HTMLImageElement | null,
    S: number,
  ): void {
    this.device.replaceChildren();
    Object.assign(this.root.style, { width: `${this.width}px`, height: `${this.height}px`, perspective: `${this.height * PERSPECTIVE}px` });
    Object.assign(this.device.style, { width: `${this.width}px`, height: `${this.height}px` });
    const artUrl = art.toDataURL('image/png');
    const innerMaskUrl = innerMask ? quarterTurned(innerMask, this.innerScreen.height, this.innerScreen.width, S).toDataURL('image/png') : '';
    const halves = (['left', 'right'] as const).map((side) => {
      const x0 = side === 'left' ? 0 : this.hingeX;
      const w = side === 'left' ? this.hingeX : this.width - this.hingeX;
      const el = document.createElement('div');
      el.className = `duo-half ${side}`;
      Object.assign(el.style, {
        left: `${x0}px`,
        top: '0px',
        width: `${w}px`,
        height: `${this.height}px`,
        transformOrigin: side === 'left' ? '100% 50%' : '0% 50%',
      });

      // Front: this half of the inner artwork and of the inner screen.
      const front = document.createElement('div');
      front.className = 'duo-face front';
      Object.assign(front.style, {
        width: `${w}px`,
        height: `${this.height}px`,
        backgroundImage: `url("${artUrl}")`,
        backgroundSize: `${this.width}px ${this.height}px`,
        backgroundPosition: `${-x0}px 0px`,
      });
      const screenBox = document.createElement('div');
      screenBox.className = 'duo-screen';
      const sx = side === 'left' ? this.innerScreen.x : 0;
      const sw = side === 'left' ? this.hingeX - this.innerScreen.x : this.innerScreen.x + this.innerScreen.width - this.hingeX;
      Object.assign(screenBox.style, {
        left: `${sx}px`,
        top: `${this.innerScreen.y}px`,
        width: `${sw}px`,
        height: `${this.innerScreen.height}px`,
      });
      if (innerMaskUrl) {
        const mask = `url("${innerMaskUrl}")`;
        const pos = `${side === 'left' ? 0 : -(this.hingeX - this.innerScreen.x)}px 0px`;
        Object.assign(screenBox.style, {
          maskImage: mask,
          webkitMaskImage: mask,
          maskSize: `${this.innerScreen.width}px ${this.innerScreen.height}px`,
          webkitMaskSize: `${this.innerScreen.width}px ${this.innerScreen.height}px`,
          maskPosition: pos,
          webkitMaskPosition: pos,
          maskRepeat: 'no-repeat',
          webkitMaskRepeat: 'no-repeat',
        });
      }
      const screen = document.createElement('canvas');
      screenBox.appendChild(screen);
      // The shade covers the body only: the artwork itself is its mask.
      const frontShade = document.createElement('div');
      frontShade.className = 'duo-shade';
      Object.assign(frontShade.style, {
        maskImage: `url("${artUrl}")`,
        webkitMaskImage: `url("${artUrl}")`,
        maskSize: `${this.width}px ${this.height}px`,
        webkitMaskSize: `${this.width}px ${this.height}px`,
        maskPosition: `${-x0}px 0px`,
        webkitMaskPosition: `${-x0}px 0px`,
        maskRepeat: 'no-repeat',
        webkitMaskRepeat: 'no-repeat',
      });
      front.append(screenBox, frontShade);

      // Back: the cover on the left half, the device's back on the right. Drawn as seen from behind (turned over),
      // so its own left edge is at the hinge.
      const back = document.createElement('div');
      back.className = 'duo-face back';
      const bodyInHalf: Box = {
        x: side === 'left' ? this.body.x : 0,
        y: this.body.y,
        width: side === 'left' ? this.hingeX - this.body.x : this.body.x + this.body.width - this.hingeX,
        height: this.body.height,
      };
      Object.assign(back.style, {
        width: `${w}px`,
        height: `${this.height}px`,
        transform: `translateZ(${-this.thickness}px) rotateY(180deg)`,
      });
      let coverScreen: HTMLCanvasElement | null = null;
      const backShade = document.createElement('div');
      backShade.className = 'duo-shade';
      if (side === 'left') {
        // The cover's own artwork, placed so that closed it lies exactly where the flat frame draws it: centered where
        // the turned-over body faces the viewer (see setPose). Measured on this face from the hinge.
        const center = this.width / 2 - this.hingeX + (this.hingeX - this.body.x) / 2;
        const left = center - cover.width / 2;
        const top = this.height / 2 - cover.height / 2;
        const art = document.createElement('div');
        art.className = 'duo-cover-art';
        Object.assign(art.style, {
          left: `${left}px`,
          top: `${top}px`,
          width: `${cover.width}px`,
          height: `${cover.height}px`,
          backgroundImage: `url("${cover.image}")`,
          // The spine the artwork draws left of the hinge is the hinge barrel's (see placeBarrel).
          clipPath: `inset(0 0 0 ${this.hingeInCover}px)`,
        });
        this.coverBox = { x: left + cover.screenX, y: top + cover.screenY, width: cover.screenWidth, height: cover.screenHeight };
        const box = document.createElement('div');
        box.className = 'duo-screen cover';
        Object.assign(box.style, {
          left: `${this.coverBox.x}px`,
          top: `${this.coverBox.y}px`,
          width: `${this.coverBox.width}px`,
          height: `${this.coverBox.height}px`,
        });
        if (coverMask) {
          const mask = `url("${coverMask.src}")`;
          Object.assign(box.style, { maskImage: mask, webkitMaskImage: mask, maskSize: '100% 100%', webkitMaskSize: '100% 100%' });
        }
        coverScreen = document.createElement('canvas');
        box.appendChild(coverScreen);
        // The shade covers the artwork's body only: the artwork is its mask.
        const mask = `url("${cover.image}")`;
        Object.assign(backShade.style, {
          left: art.style.left,
          top: art.style.top,
          width: art.style.width,
          height: art.style.height,
          right: 'auto',
          bottom: 'auto',
          maskImage: mask,
          webkitMaskImage: mask,
          maskSize: '100% 100%',
          webkitMaskSize: '100% 100%',
          clipPath: art.style.clipPath,
        });
        back.append(art, box);
      } else {
        // The device's plain back. Seen from behind, the hinge is at this face's right.
        const backBody = document.createElement('div');
        backBody.className = 'duo-back-body';
        Object.assign(backBody.style, {
          left: `${w - bodyInHalf.width}px`,
          top: `${bodyInHalf.y}px`,
          width: `${bodyInHalf.width}px`,
          height: `${bodyInHalf.height}px`,
          borderRadius: `${radius}px 0 0 ${radius}px`,
        });
        Object.assign(backShade.style, {
          left: backBody.style.left,
          top: backBody.style.top,
          width: backBody.style.width,
          height: backBody.style.height,
          right: 'auto',
          bottom: 'auto',
          borderRadius: backBody.style.borderRadius,
        });
        back.appendChild(backBody);
      }
      back.appendChild(backShade);

      // The sides: strips along the body's outline, each standing out of the face plane.
      const strips = this.sideStrips(side, bodyInHalf, radius).map(({ cx, cy, length, angle }) => {
        const strip = document.createElement('div');
        strip.className = 'duo-side';
        Object.assign(strip.style, {
          width: `${length + 0.6}px`,
          height: `${this.thickness}px`,
          transform: `translate3d(${cx}px, ${cy}px, ${-this.thickness / 2}px) rotateZ(${angle}deg) rotateX(90deg) translate(-50%, -50%)`,
        });
        const a = (angle * Math.PI) / 180;
        return { el: strip, normal: [Math.sin(a), -Math.cos(a), 0] as [number, number, number] };
      });
      el.append(...strips.map((s) => s.el), back, front);
      this.device.appendChild(el);
      if (coverScreen) this.coverScreen = coverScreen;
      return { side, el, frontShade, screen, backShade, strips } as Half;
    });
    this.halves = [halves[0], halves[1]];
    this.barrel = Array.from({ length: BARREL_STRIPS }, () => {
      const strip = document.createElement('div');
      strip.className = 'duo-hinge';
      strip.style.height = `${this.spine.height}px`;
      this.device.appendChild(strip);
      return strip;
    });
  }

  /**
   * Straight pieces along one half's outline but its hinge edge (the hinge barrel covers that), clockwise on screen (so
   * each piece's outward side is to its left as drawn): `cx, cy` its middle in the half's own box, `angle` its
   * direction in degrees.
   */
  private sideStrips(side: 'left' | 'right', body: Box, r: number) {
    const pts: [number, number][] = [];
    const arc = (cx: number, cy: number, from: number, to: number) => {
      for (let i = 0; i <= CORNER_STRIPS; i++) {
        const t = ((from + ((to - from) * i) / CORNER_STRIPS) * Math.PI) / 180;
        pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
      }
    };
    const top = body.y;
    const bottom = body.y + body.height;
    if (side === 'left') {
      // The hinge is the right edge (x = width of this half): straight; the outer corners are on the left.
      const hinge = this.hingeX;
      const left = body.x;
      pts.push([hinge, bottom]);
      arc(left + r, bottom - r, 90, 180);
      arc(left + r, top + r, 180, 270);
      pts.push([hinge, top]);
    } else {
      const right = body.width;
      pts.push([0, top]);
      arc(right - r, top + r, 270, 360);
      arc(right - r, bottom - r, 0, 90);
      pts.push([0, bottom]);
    }
    const strips: { cx: number; cy: number; length: number; angle: number }[] = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i];
      const [bx, by] = pts[i + 1];
      const length = Math.hypot(bx - ax, by - ay);
      if (length < 0.01) continue;
      strips.push({ cx: (ax + bx) / 2, cy: (ay + by) / 2, length, angle: (Math.atan2(by - ay, bx - ax) * 180) / Math.PI });
    }
    return strips;
  }

  /** Places the halves for a pose and shades every surface by the light. */
  setPose(pose: DuoPose): void {
    this.pose = pose;
    if (!this.halves) return;
    const turns = halfTurns(pose);
    const turnLeft = turns.left;
    const turnRight = turns.right;
    // Turned over, the left half lies over the right one: keep what faces the viewer in the middle, and its face (the
    // cover, a half's thickness nearer) where the flat frame is drawn.
    const shift = turns.shift * (this.hingeX - this.body.x);
    this.device.style.transform = `translate3d(${shift}px, 0, ${-this.thickness * Math.max(0, Math.min(1, pose.cover))}px)`;
    const [left, right] = this.halves;
    left.el.style.transform = `rotateY(${turnLeft}deg)`;
    right.el.style.transform = `rotateY(${-turnRight}deg)`;
    this.shade(left, turnLeft);
    this.shade(right, -turnRight);
    this.placeBarrel(turnLeft, turnRight);
  }

  /**
   * The hinge barrel, a cylinder a half's thickness around the hinge. Only its outside shows, between the backs of
   * the halves: half a cylinder along the spine when closed, narrowing as the device opens, none when flat. Each
   * strip faces its own way, so the light runs smoothly around it.
   */
  private placeBarrel(turnLeft: number, turnRight: number): void {
    // A direction around the hinge, `b` degrees: (-sin b, 0, -cos b); the right half's back points at -turnRight,
    // the left half's at turnLeft, and the outside between them runs through 0 (straight away from the viewer).
    const from = -turnRight;
    const span = turnLeft + turnRight;
    const step = span / BARREL_STRIPS;
    const radius = this.thickness;
    const width = 2 * radius * Math.sin(((Math.abs(step) / 2) * Math.PI) / 180) + 0.6;
    const distance = radius * Math.cos(((step / 2) * Math.PI) / 180);
    const cy = this.spine.y + this.spine.height / 2;
    this.barrel.forEach((strip, i) => {
      if (span < 0.5) {
        strip.style.display = 'none';
        return;
      }
      const b = from + step * (i + 0.5);
      const rad = (b * Math.PI) / 180;
      strip.style.display = '';
      strip.style.width = `${width}px`;
      strip.style.transform = `translate3d(${this.hingeX}px, ${cy}px, 0) rotateY(${b + 180}deg) translateZ(${distance}px) translate(-50%, -50%)`;
      const v = Math.round(24 + 70 * lit([-Math.sin(rad), 0, -Math.cos(rad)], 0.22));
      strip.style.background = `rgb(${v},${v},${v + 3})`;
    });
  }

  private shade(half: Half, rotateY: number): void {
    const front = turnY([0, 0, 1], rotateY);
    const back = turnY([0, 0, -1], rotateY);
    half.frontShade.style.background = `rgba(0,0,0,${(0.42 * (1 - lit(front, 0.35))).toFixed(3)})`;
    half.backShade.style.background = `rgba(0,0,0,${(0.42 * (1 - lit(back, 0.35))).toFixed(3)})`;
    for (const strip of half.strips) {
      // Graphite metal: darker where the side turns from the light, with a soft highlight along its middle.
      const b = lit(turnY(strip.normal, rotateY), 0.25);
      const v = Math.round(26 + 62 * b);
      const hi = Math.round(Math.min(255, v + 26));
      strip.el.style.background = `linear-gradient(to bottom, rgb(${v - 12},${v - 12},${v - 10}), rgb(${hi},${hi},${hi + 3}) 48%, rgb(${v - 8},${v - 8},${v - 6}))`;
    }
  }

  /** A screen's picture shows (fading in over a moment) or not (the screen is dark). */
  showScreen(which: 'inner' | 'cover', on: boolean): void {
    const canvases = which === 'cover' ? [this.coverScreen] : (this.halves ?? []).map((h) => h.screen);
    for (const canvas of canvases) {
      if (!canvas) continue;
      canvas.style.transition = on ? 'opacity 0.22s ease-out' : 'none';
      canvas.style.opacity = on ? '1' : '0';
    }
  }

  /**
   * Which screen a point of the drawing shows and where on it, for a point given relative to `root`'s middle in the
   * model's own units (before the caller's zoom and turn): the inner screen in its landscape points, the cover in its
   * upright points. Only `which` is looked for; null when the point misses it or it faces away. `clamp` keeps a
   * point that runs off the screen (a drag) on its edge.
   */
  screenPointAt(qx: number, qy: number, which: 'inner' | 'cover', clamp = false): { x: number; y: number } | null {
    if (!this.halves) return null;
    const turns = halfTurns(this.pose);
    const hx = this.hingeX - this.width / 2 + turns.shift * (this.hingeX - this.body.x);
    const hz = -this.thickness * Math.max(0, Math.min(1, this.pose.cover));
    const hit = (A: number, depth: number) => pointOnFace(qx, qy, this.height * PERSPECTIVE, hx, A, depth, hz);
    const facing = (A: number, back: boolean) => {
      const n = turnY([0, 0, back ? -1 : 1], A);
      return n[2] > 0.02;
    };
    const s = this.innerScreen;
    const fit = (x: number, y: number, w: number, h: number) => {
      if (clamp) return { x: Math.max(0, Math.min(w, x)), y: Math.max(0, Math.min(h, y)) };
      return x >= 0 && y >= 0 && x <= w && y <= h ? { x, y } : null;
    };
    if (which === 'cover') {
      const A = turns.left;
      if (!facing(A, true)) return null;
      const p = hit(A, this.thickness);
      if (!p) return null;
      // On the back of the left half, measured from the hinge (u is negative toward its outer edge).
      const x = -p.u - this.coverBox.x;
      const y = p.v + this.height / 2 - this.coverBox.y;
      const point = fit(x, y, this.coverBox.width, this.coverBox.height);
      return point && { x: (point.x / this.coverBox.width) * this.coverPoints.width, y: (point.y / this.coverBox.height) * this.coverPoints.height };
    }
    // The inner screen: the half the point is on decides the plane (left for u < 0).
    for (const [A, left] of [[turns.left, true], [-turns.right, false]] as const) {
      if (!facing(A, false)) continue;
      const p = hit(A, 0);
      if (!p || (left ? p.u > 0.5 : p.u < -0.5)) continue;
      const point = fit(this.hingeX + p.u - s.x, p.v + this.height / 2 - s.y, s.width, s.height);
      if (point) return point;
    }
    return null;
  }

  /**
   * Draws a picture on the inner screen: `source` holds the inner panel's portrait layout (as the pane's screen
   * canvas does), `pixels` is how many canvas pixels each point gets.
   */
  drawInner(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, pixels: number): void {
    if (!this.halves) return;
    const s = this.innerScreen;
    for (const half of this.halves) {
      const canvas = half.screen;
      const w = half.side === 'left' ? this.hingeX - s.x : s.x + s.width - this.hingeX;
      const cw = Math.max(1, Math.round(w * pixels));
      const ch = Math.max(1, Math.round(s.height * pixels));
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      const ctx = screenContext(canvas);
      ctx.clearRect(0, 0, cw, ch);
      ctx.save();
      ctx.imageSmoothingQuality = 'high';
      // The landscape screen is the portrait panel turned a quarter clockwise; this half shows its part.
      const k = (s.width * pixels) / sourceHeight;
      ctx.translate(half.side === 'left' ? 0 : -(this.hingeX - s.x) * pixels, 0);
      ctx.translate(s.width * pixels, 0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(source, 0, 0, sourceWidth * k, sourceHeight * k);
      ctx.restore();
    }
  }

  /** Draws a picture on the cover screen: `source` upright, `pixels` canvas pixels per point. */
  drawCover(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, pixels: number): void {
    const canvas = this.coverScreen;
    const box = canvas?.parentElement;
    if (!canvas || !box) return;
    const cw = Math.max(1, Math.round(box.offsetWidth * pixels));
    const ch = Math.max(1, Math.round(box.offsetHeight * pixels));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = screenContext(canvas);
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, sourceWidth, sourceHeight, 0, 0, cw, ch);
  }

  /** Blanks a screen (it is off, or its picture has not arrived). */
  clearScreen(which: 'inner' | 'cover'): void {
    const canvases = which === 'cover' ? [this.coverScreen] : (this.halves ?? []).map((h) => h.screen);
    for (const canvas of canvases) if (canvas) screenContext(canvas).clearRect(0, 0, canvas.width, canvas.height);
  }
}
