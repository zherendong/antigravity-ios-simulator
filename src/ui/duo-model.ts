/**
 * The iPhone Duo drawn as a solid object: two slabs joined at a hinge, the inner screen across their fronts and the
 * cover screen on the back of the left half. It is seen as the user holds it with the inner screen in use: landscape,
 * hinge upright. Closing turns the left half over onto the right one, so the closed device shows the cover with the
 * hinge on its left.
 *
 * Drawn with WebGL 2 from Xcode's frame artwork, in the open device's own units (points), as a CSS `perspective` of
 * PERSPECTIVE device heights would show it: lying flat, every point is drawn where the flat frame draws it, and
 * pointOnFace traces a point of the drawing back onto a screen. The caller zooms and places `root`. The slabs' sides
 * are rounded metal bands along each half's outline and a hinge barrel joins their backs; the metal and the glass over
 * the screens reflect a soft studio light.
 */
import type { DeviceFrame } from '../shared/types.js';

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

type Vec3 = [number, number, number];
type Screen = 'inner' | 'cover';

/** The light falls from the upper left, in front (x right, y down, z toward the viewer). */
const LIGHT = normalize([-0.35, -0.45, 1]);
/** How thick each half is, as a share of the device's height, when the cover's artwork does not show it. */
const THICKNESS = 0.037;
/**
 * The viewer's distance, in device heights: far enough that a half-open device narrows mostly by the angle of its
 * halves, with a gentle bend of its top and bottom edges at the hinge.
 */
const PERSPECTIVE = 6.6;
/** Pixels per point of the artwork the model measures and draws. */
const ARTWORK_SCALE = 2;
/** Segments of each rounded corner of a slab's outline. */
const CORNER_SEGMENTS = 12;
/** Segments of the hinge barrel's outside. */
const BARREL_SEGMENTS = 32;
/** Samples across a side band, front to back. */
const BAND_SAMPLES = 12;
/** How far a side band's rounded edges reach in from the slab's outline, as a share of its thickness. */
const BAND_ROUNDING = 0.24;
/** Room around the open device in the drawing, in device heights: a half turned toward the viewer looks larger. */
const MARGIN = 0.12;
/** The largest drawing along either side, in pixels. */
const MAX_CANVAS = 4096;
/** How long a screen's first picture takes to fade in, in milliseconds. */
const FADE_MS = 220;

function normalize(v: number[]): Vec3 {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}

/** A direction turned by CSS rotateY(degrees). */
function turnY(v: Vec3, degrees: number): Vec3 {
  const a = (degrees * Math.PI) / 180;
  return [v[0] * Math.cos(a) + v[2] * Math.sin(a), v[1], -v[0] * Math.sin(a) + v[2] * Math.cos(a)];
}

/** How brightly a surface facing `normal` is lit, 0 to 1. */
function lit(normal: Vec3, ambient: number): number {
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

/**
 * A matrix (column-major, for WebGL) that turns a half by CSS rotateY(`degrees`) about the hinge line (x = hingeX,
 * z = 0) and then moves it by (dx, dy, dz).
 */
function turnMatrix(degrees: number, hingeX: number, dx: number, dy: number, dz: number): Float32Array {
  const a = (degrees * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, hingeX - c * hingeX + dx, dy, s * hingeX + dz, 1]);
}

function transform(m: Float32Array, p: Vec3): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

/** Vertices hold a position, a normal and a point on the face's own drawing (x, y, z, nx, ny, nz, u, v). */
const STRIDE = 8;

/**
 * Orders each triangle's corners so that they turn clockwise as seen from the side its vertices' normals point to
 * (x right, y down): drawn, the triangles facing the viewer are the clockwise ones, and WebGL leaves out the rest.
 */
function wind(vertices: number[], indices: number[]): number[] {
  const at = (i: number, k: number) => vertices[i * STRIDE + k];
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
    const e1 = [at(b, 0) - at(a, 0), at(b, 1) - at(a, 1), at(b, 2) - at(a, 2)];
    const e2 = [at(c, 0) - at(a, 0), at(c, 1) - at(a, 1), at(c, 2) - at(a, 2)];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    let dot = 0;
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) dot += n[k] * at(v, 3 + k);
    if (dot < 0) [indices[t + 1], indices[t + 2]] = [c, b];
  }
  return indices;
}

interface Mesh {
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  count: number;
}

function createMesh(gl: WebGL2RenderingContext, vertices: number[], indices: number[], dynamic = false): Mesh {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const buffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
  const index = gl.createBuffer()!;
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(wind(vertices, indices)), gl.STATIC_DRAW);
  const bytes = STRIDE * 4;
  for (const [location, size, offset] of [[0, 3, 0], [1, 3, 12], [2, 2, 24]] as const) {
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, bytes, offset);
  }
  gl.bindVertexArray(null);
  return { vao, buffer, count: indices.length };
}

/** A flat rectangle on a face: `corners` maps a point of the face's drawing to the device. */
function quad(gl: WebGL2RenderingContext, x0: number, y0: number, x1: number, y1: number, corners: (u: number, v: number) => Vec3, normal: Vec3): Mesh {
  const vertices: number[] = [];
  for (const [u, v] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) vertices.push(...corners(u, v), ...normal, u, v);
  return createMesh(gl, vertices, [0, 1, 2, 0, 2, 3]);
}

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aPoint;
uniform mat4 uModel;
// 1 / the drawing's half width, 1 / its half height, 1 / the depth range, 1 / the viewer's distance.
uniform vec4 uProject;
out vec3 vPosition;
out vec3 vNormal;
out vec2 vPoint;
void main() {
  vec4 p = uModel * vec4(aPosition, 1.0);
  vPosition = p.xyz;
  vNormal = mat3(uModel) * aNormal;
  vPoint = aPoint;
  // As CSS perspective draws it: (x, y) scaled by P / (P - z), seen from z = P; y points down on the page.
  gl_Position = vec4(p.x * uProject.x, -p.y * uProject.y, -p.z * uProject.z, 1.0 - p.z * uProject.w);
}`;

/** The light around the device, which metal and glass reflect: a soft box at the light, a bright ceiling, a dark floor. */
const STUDIO = `
uniform vec3 uLight;
uniform float uEye;
vec3 studio(vec3 d) {
  float up = -d.y;
  vec3 room = mix(vec3(0.05, 0.05, 0.06), vec3(0.34, 0.34, 0.36), smoothstep(-0.6, 0.9, up));
  float box = smoothstep(0.78, 0.97, dot(d, uLight));
  return room + vec3(0.95 * box);
}
vec3 toEye(vec3 p) {
  return normalize(vec3(0.0, 0.0, uEye) - p);
}`;

const METAL_SHADER = `#version 300 es
precision highp float;
in vec3 vPosition;
in vec3 vNormal;
uniform vec3 uBase;
uniform float uAmbient;
uniform float uShine;
out vec4 outColor;
${STUDIO}
void main() {
  vec3 n = normalize(vNormal);
  vec3 v = toEye(vPosition);
  float facing = max(dot(n, v), 0.0);
  float fresnel = uShine + (1.0 - uShine) * pow(1.0 - facing, 5.0);
  vec3 color = uBase * (uAmbient + (1.0 - uAmbient) * max(dot(n, uLight), 0.0));
  color += studio(reflect(-v, n)) * fresnel * 0.7;
  color += vec3(0.4) * pow(max(dot(n, normalize(uLight + v)), 0.0), 80.0);
  outColor = vec4(color, 1.0);
}`;

const FACE_SHADER = `#version 300 es
precision highp float;
in vec3 vPosition;
in vec3 vNormal;
in vec2 vPoint;
uniform sampler2D uArt;
uniform vec4 uArtBox;      // where the artwork lies on the face: x, y, width, height
uniform float uArtFrom;    // the artwork shows from here across the face (the cover's stops at the hinge)
uniform sampler2D uPicture;
uniform sampler2D uMask;
uniform bool uHasMask;
uniform vec4 uScreenBox;   // where the screen lies on the face; no screen when its width is 0
uniform bool uTurned;      // the picture is the panel's portrait layout, turned a quarter clockwise on the face
uniform float uLevel;      // how much of the picture shows: 0 dark, 1 all
uniform float uShade;      // how much facing away from the light darkens the body
uniform float uGlass;      // how strongly the glass reflects
out vec4 outColor;
${STUDIO}
// How much of this pixel lies within lo..hi (in the face's points): a soft edge a pixel wide, so that edges slanted by
// the perspective are smooth.
float within(vec2 p, vec2 lo, vec2 hi) {
  vec2 w = max(fwidth(p), vec2(1e-4));
  vec2 c = clamp(min(p - lo, hi - p) / w + 0.5, 0.0, 1.0);
  return c.x * c.y;
}
void main() {
  vec2 p = vPoint;
  // Every texture is read on every pixel, and what lies outside it masked off afterwards: read only on some pixels,
  // a texture is read at an undefined level of detail on the pixels beside them (the edges would show a blur of it).
  vec2 a = (p - uArtBox.xy) / uArtBox.zw;
  vec4 art = texture(uArt, a);
  float shown = within(p, uArtBox.xy, uArtBox.xy + uArtBox.zw) * within(p, vec2(uArtFrom, p.y - 1e5), p + 1e5);
  vec4 color = vec4(art.rgb * (1.0 - uShade), art.a) * shown;
  vec2 s = (p - uScreenBox.xy) / max(uScreenBox.zw, vec2(1e-3));
  vec2 t = uTurned ? vec2(s.y, 1.0 - s.x) : s;
  vec3 picture = texture(uPicture, t).rgb;
  float m = (uHasMask ? texture(uMask, t).a : 1.0) * within(p, uScreenBox.xy, uScreenBox.xy + uScreenBox.zw) * step(1e-3, uScreenBox.z);
  color = vec4(picture * uLevel, 1.0) * m + color * (1.0 - m);
  if (color.a < 0.004) discard;
  vec3 n = normalize(vNormal);
  vec3 v = toEye(vPosition);
  float fresnel = 0.04 + 0.96 * pow(1.0 - max(dot(n, v), 0.0), 5.0);
  color.rgb += studio(reflect(-v, n)) * fresnel * uGlass * color.a;
  outColor = color;
}`;

function compile(gl: WebGL2RenderingContext, fragment: string): WebGLProgram {
  const program = gl.createProgram()!;
  const logs: string[] = [];
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX_SHADER], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) logs.push(gl.getShaderInfoLog(shader) ?? '');
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`model shader: ${logs.join(' ') || gl.getProgramInfoLog(program)}`);
  return program;
}

interface Program {
  program: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
}

function program(gl: WebGL2RenderingContext, fragment: string, names: string[]): Program {
  const p = compile(gl, fragment);
  return { program: p, u: Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(p, n)])) };
}

/** A face of a half: the front's artwork and inner screen, or the back's (the cover, or the device's plain back). */
interface Face {
  half: 'left' | 'right';
  mesh: Mesh;
  /** Which way it faces before the half is turned. */
  normal: Vec3;
  /** Its middle, to draw the farther faces first. */
  middle: Vec3;
  art: WebGLTexture;
  artBox: Box;
  /** Where across the face its artwork starts showing. */
  artFrom: number;
  screen: Screen | null;
  screenBox: Box;
  glass: number;
}

/** What the model draws with, made from the artwork (and made again if the page loses its WebGL context). */
interface Scene {
  faces: Face[];
  bands: Record<'left' | 'right', Mesh>;
  barrel: Mesh;
  textures: WebGLTexture[];
  pictures: Record<Screen, WebGLTexture>;
  masks: Record<Screen, WebGLTexture | null>;
}

/** The artwork the model is built from, measured. */
interface Artwork {
  /** The inner artwork, landscape, and the inner screen's shape in the panel's portrait layout. */
  art: HTMLCanvasElement;
  innerMask: HTMLImageElement | null;
  /** The cover's artwork and its screen's shape. */
  coverArt: HTMLCanvasElement;
  coverMask: HTMLImageElement | null;
  /** The device's plain back behind the right half, drawn as seen from behind. */
  back: HTMLCanvasElement;
  /** The radius of the slabs' outer corners. */
  radius: number;
  /** Where the cover's artwork lies on the left half's back, measured from the hinge. */
  coverArtBox: Box;
}

/** A screen's picture: whether one has been drawn, and how much of it shows (it fades in when first shown). */
interface ScreenState {
  picture: boolean;
  shown: boolean;
  since: number;
}

export class DuoModel {
  readonly root: HTMLDivElement;
  /** False where the page cannot draw with WebGL 2: the pane then shows the flat frame only. */
  readonly supported: boolean;
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext | null;
  private face: Program | null = null;
  private metal: Program | null = null;
  private anisotropy: { ext: EXT_texture_filter_anisotropic; max: number } | null = null;
  private scene: Scene | null = null;
  private artwork: Artwork | null = null;
  /** The cover screen, on the back of the left half, and where it is on that face (from the hinge, in points). */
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
  /** Canvas pixels per point. */
  private pixels = 2;
  private margin = 0;
  private screens: Record<Screen, ScreenState> = {
    inner: { picture: false, shown: true, since: 0 },
    cover: { picture: false, shown: true, since: 0 },
  };
  private drawQueued = false;
  private fadeFrame = 0;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'duo-model';
    this.canvas = document.createElement('canvas');
    this.root.appendChild(this.canvas);
    parent.appendChild(this.root);
    this.gl = this.canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true });
    this.supported = Boolean(this.gl);
    if (!this.gl) return;
    this.setUp();
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.scene = null;
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.setUp();
      if (this.artwork) this.scene = this.buildScene(this.artwork);
      this.screens.inner.picture = false;
      this.screens.cover.picture = false;
      this.draw();
    });
  }

  private setUp(): void {
    const gl = this.gl!;
    // Wide-colour screens keep their colours: pictures and artwork are taken in, and drawn, in Display P3.
    gl.drawingBufferColorSpace = 'display-p3';
    gl.unpackColorSpace = 'display-p3';
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    this.anisotropy = ext ? { ext, max: Math.min(8, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number) } : null;
    const projection = ['uModel', 'uProject', 'uLight', 'uEye'];
    this.metal = program(gl, METAL_SHADER, [...projection, 'uBase', 'uAmbient', 'uShine']);
    this.face = program(gl, FACE_SHADER, [
      ...projection,
      'uArt', 'uArtBox', 'uArtFrom', 'uPicture', 'uMask', 'uHasMask', 'uScreenBox', 'uTurned', 'uLevel', 'uShade', 'uGlass',
    ]);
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
    const S = ARTWORK_SCALE;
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
    // hinge (the cover's artwork lies centered on the body turned over, see buildScene). The hinge barrel then draws
    // the spine where the artwork does, so the closed model and the flat frame meet without a step.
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

    // The cover's artwork on the left half's back, placed so that closed it lies exactly where the flat frame draws
    // it: centered where the turned-over body faces the viewer (see halfTurns). Measured on that face from the hinge.
    const center = this.width / 2 - this.hingeX + (this.hingeX - this.body.x) / 2;
    const coverArtBox = { x: center - cover.width / 2, y: coverTop, width: cover.width, height: cover.height };
    this.coverBox = { x: coverArtBox.x + cover.screenX, y: coverArtBox.y + cover.screenY, width: cover.screenWidth, height: cover.screenHeight };
    this.coverPoints = { width: cover.screenWidth, height: cover.screenHeight };
    this.margin = this.height * MARGIN;
    this.artwork = { art, innerMask, coverArt, coverMask, back: this.drawBack(cornerRadius), radius: cornerRadius, coverArtBox };
    if (this.gl) this.scene = this.buildScene(this.artwork);
    this.sizeCanvas();
    this.draw();
  }

  /** The device's plain back behind the right half, as seen from behind (the hinge on its right). */
  private drawBack(radius: number): HTMLCanvasElement {
    const S = ARTWORK_SCALE;
    const w = this.width - this.hingeX;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * S);
    canvas.height = Math.round(this.height * S);
    const ctx = canvas.getContext('2d')!;
    ctx.scale(S, S);
    const bodyWidth = this.body.x + this.body.width - this.hingeX;
    const x = w - bodyWidth;
    const { y, height } = this.body;
    ctx.beginPath();
    ctx.roundRect(x, y, bodyWidth, height, [radius, 0, 0, radius]);
    ctx.clip();
    const gradient = ctx.createLinearGradient(x, y, x + height, y + height);
    gradient.addColorStop(0, '#3c3c40');
    gradient.addColorStop(1, '#232326');
    ctx.fillStyle = gradient;
    ctx.fill();
    // A dark rim inside a thin light edge, both inside the outline (the clip keeps the stroke's outer half off).
    ctx.lineWidth = 10;
    ctx.strokeStyle = '#222224';
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#6f6f73';
    ctx.stroke();
    return canvas;
  }

  private texture(source: TexImageSource | null, mipmaps: boolean): WebGLTexture {
    const gl = this.gl!;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    if (this.anisotropy) gl.texParameterf(gl.TEXTURE_2D, this.anisotropy.ext.TEXTURE_MAX_ANISOTROPY_EXT, this.anisotropy.max);
    if (source) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      if (mipmaps) gl.generateMipmap(gl.TEXTURE_2D);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    }
    return tex;
  }

  private buildScene(artwork: Artwork): Scene {
    const gl = this.gl!;
    if (this.scene) this.dispose(this.scene);
    const t = this.thickness;
    const W = this.width;
    const H = this.height;
    const art = this.texture(artwork.art, true);
    const coverArt = this.texture(artwork.coverArt, true);
    const back = this.texture(artwork.back, true);
    const pictures = { inner: this.texture(null, false), cover: this.texture(null, false) };
    const masks = {
      inner: artwork.innerMask ? this.texture(artwork.innerMask, true) : null,
      cover: artwork.coverMask ? this.texture(artwork.coverMask, true) : null,
    };
    const none: Box = { x: 0, y: 0, width: 0, height: 0 };
    const whole = (box: Box): [number, number, number, number] => [box.x, box.y, box.x + box.width, box.y + box.height];
    const faces: Face[] = [];
    // Fronts: each half of the inner artwork and the inner screen; a point on the face is a point of the device.
    for (const half of ['left', 'right'] as const) {
      const [x0, x1] = half === 'left' ? [0, this.hingeX] : [this.hingeX, W];
      faces.push({
        half,
        mesh: quad(gl, x0, 0, x1, H, (u, v) => [u, v, 0], [0, 0, 1]),
        normal: [0, 0, 1],
        middle: [(x0 + x1) / 2, H / 2, 0],
        art,
        artBox: { x: 0, y: 0, width: W, height: H },
        artFrom: -Infinity,
        screen: 'inner',
        screenBox: this.innerScreen,
        glass: 0.55,
      });
    }
    // Backs, drawn as seen from behind (turned over), so a point on the face is measured from the hinge on the left
    // half and from the outer edge on the right one.
    const coverBox = artwork.coverArtBox;
    const leftBack: Box = {
      x: Math.min(0, coverBox.x),
      y: Math.min(0, coverBox.y),
      width: Math.max(this.hingeX, coverBox.x + coverBox.width) - Math.min(0, coverBox.x),
      height: Math.max(H, coverBox.y + coverBox.height) - Math.min(0, coverBox.y),
    };
    faces.push({
      half: 'left',
      mesh: quad(gl, leftBack.x, leftBack.y, leftBack.x + leftBack.width, leftBack.y + leftBack.height, (u, v) => [this.hingeX - u, v, -t], [0, 0, -1]),
      normal: [0, 0, -1],
      middle: [this.hingeX / 2, H / 2, -t],
      art: coverArt,
      artBox: coverBox,
      // The spine the cover's artwork draws left of the hinge is the hinge barrel's.
      artFrom: coverBox.x + this.hingeInCover,
      screen: 'cover',
      screenBox: this.coverBox,
      glass: 0.55,
    });
    const rightWidth = W - this.hingeX;
    faces.push({
      half: 'right',
      mesh: quad(gl, 0, 0, rightWidth, H, (u, v) => [W - u, v, -t], [0, 0, -1]),
      normal: [0, 0, -1],
      middle: [(this.hingeX + W) / 2, H / 2, -t],
      art: back,
      artBox: { x: 0, y: 0, width: rightWidth, height: H },
      artFrom: -Infinity,
      screen: null,
      screenBox: none,
      glass: 0.25,
    });
    const scene: Scene = {
      faces,
      bands: { left: this.band('left', artwork.radius), right: this.band('right', artwork.radius) },
      barrel: this.barrel(),
      textures: [art, coverArt, back, pictures.inner, pictures.cover, ...[masks.inner, masks.cover].filter((m): m is WebGLTexture => Boolean(m))],
      pictures,
      masks,
    };
    return scene;
  }

  private dispose(scene: Scene): void {
    const gl = this.gl!;
    for (const tex of scene.textures) gl.deleteTexture(tex);
    for (const mesh of [...scene.faces.map((f) => f.mesh), scene.bands.left, scene.bands.right, scene.barrel]) {
      gl.deleteVertexArray(mesh.vao);
      gl.deleteBuffer(mesh.buffer);
    }
  }

  /**
   * A half's side: a band along its outline but the hinge edge (the hinge barrel covers that), flat across its middle
   * and rounding in toward the front and back faces, which overhang it a little.
   */
  private band(side: 'left' | 'right', r: number): Mesh {
    // The outline, each point with its outward direction.
    const outline: [number, number, number, number][] = [];
    const arc = (cx: number, cy: number, from: number, to: number) => {
      for (let i = 0; i <= CORNER_SEGMENTS; i++) {
        const a = ((from + ((to - from) * i) / CORNER_SEGMENTS) * Math.PI) / 180;
        outline.push([cx + r * Math.cos(a), cy + r * Math.sin(a), Math.cos(a), Math.sin(a)]);
      }
    };
    const top = this.body.y;
    const bottom = this.body.y + this.body.height;
    if (side === 'left') {
      const left = this.body.x;
      outline.push([this.hingeX, bottom, 0, 1]);
      arc(left + r, bottom - r, 90, 180);
      arc(left + r, top + r, 180, 270);
      outline.push([this.hingeX, top, 0, -1]);
    } else {
      const right = this.body.x + this.body.width;
      outline.push([this.hingeX, top, 0, -1]);
      arc(right - r, top + r, 270, 360);
      arc(right - r, bottom - r, 0, 90);
      outline.push([this.hingeX, bottom, 0, 1]);
    }
    // Across the band, front to back: how far out from the outline (at most 0) and how deep.
    const t = this.thickness;
    const inset = BAND_ROUNDING * t;
    const profile = Array.from({ length: BAND_SAMPLES + 1 }, (_, j) => {
      const e = Math.abs((2 * j) / BAND_SAMPLES - 1);
      return [-inset * (1 - Math.pow(1 - Math.pow(e, 4), 0.25)), (-t * j) / BAND_SAMPLES];
    });
    const vertices: number[] = [];
    for (const [x, y, nx, ny] of outline) {
      profile.forEach(([out, z], j) => {
        // The surface's direction across the band, from its neighbours: out along the outline's normal, and toward z.
        const [o0, z0] = profile[Math.max(0, j - 1)];
        const [o1, z1] = profile[Math.min(BAND_SAMPLES, j + 1)];
        const n = normalize([-(z1 - z0), o1 - o0, 0]);
        vertices.push(x + nx * out, y + ny * out, z, nx * n[0], ny * n[0], n[1], 0, 0);
      });
    }
    const indices: number[] = [];
    const row = BAND_SAMPLES + 1;
    for (let i = 0; i + 1 < outline.length; i++) {
      for (let j = 0; j < BAND_SAMPLES; j++) {
        const a = i * row + j;
        indices.push(a, a + row, a + row + 1, a, a + row + 1, a + 1);
      }
    }
    return createMesh(this.gl!, vertices, indices);
  }

  /**
   * The hinge barrel, a cylinder a half's thickness around the hinge. Only its outside shows, between the backs of
   * the halves: half a cylinder along the spine when closed, narrowing as the device opens, none when flat. Its
   * vertices follow the pose (see barrelVertices).
   */
  private barrel(): Mesh {
    const indices: number[] = [];
    for (let i = 0; i < BARREL_SEGMENTS; i++) indices.push(2 * i, 2 * i + 2, 2 * i + 1, 2 * i + 1, 2 * i + 2, 2 * i + 3);
    return createMesh(this.gl!, this.barrelVertices(0, 180), indices, true);
  }

  /**
   * The barrel's outside from `from` degrees around the hinge, over `span`: the direction `b` is (-sin b, 0, -cos b),
   * so the right half's back is at minus its turn, the left half's at its turn, and 0 is straight away from the viewer.
   */
  private barrelVertices(from: number, span: number): number[] {
    const r = this.thickness;
    const y0 = this.spine.y;
    const y1 = this.spine.y + this.spine.height;
    const vertices: number[] = [];
    for (let i = 0; i <= BARREL_SEGMENTS; i++) {
      const b = ((from + (span * i) / BARREL_SEGMENTS) * Math.PI) / 180;
      const n = [-Math.sin(b), 0, -Math.cos(b)];
      for (const y of [y0, y1]) vertices.push(this.hingeX + r * n[0], y, r * n[2], n[0], n[1], n[2], 0, 0);
    }
    return vertices;
  }

  /** Places the halves for a pose. */
  setPose(pose: DuoPose): void {
    this.pose = pose;
    this.draw();
  }

  /** A screen's picture shows (fading in over a moment) or not (the screen is dark). */
  showScreen(which: Screen, on: boolean): void {
    const state = this.screens[which];
    if (state.shown === on) return;
    state.shown = on;
    state.since = performance.now();
    this.draw();
  }

  /** Blanks a screen (it is off, or its picture has not arrived). */
  clearScreen(which: Screen): void {
    this.screens[which].picture = false;
    this.draw();
  }

  /**
   * Shows a picture on a screen: for the inner screen, the panel's portrait layout (as the pane's screen canvas holds
   * it); for the cover, upright. `pixels` is how many device pixels each point of the model is drawn with.
   */
  drawScreen(which: Screen, source: TexImageSource, pixels: number): void {
    const gl = this.gl;
    if (!gl || !this.scene) return;
    gl.bindTexture(gl.TEXTURE_2D, this.scene.pictures[which]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    this.screens[which].picture = true;
    if (pixels !== this.pixels) {
      this.pixels = pixels;
      this.sizeCanvas();
    }
    this.draw();
  }

  /** Sizes the drawing to the device and its margin, at `pixels` per point (within what WebGL can draw). */
  private sizeCanvas(): void {
    const w = this.width + 2 * this.margin;
    const h = this.height + 2 * this.margin;
    const pixels = Math.min(this.pixels, MAX_CANVAS / Math.max(w, h, 1));
    const cw = Math.max(1, Math.round(w * pixels));
    const ch = Math.max(1, Math.round(h * pixels));
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
    Object.assign(this.root.style, { width: `${this.width}px`, height: `${this.height}px` });
    Object.assign(this.canvas.style, { left: `${-this.margin}px`, top: `${-this.margin}px`, width: `${w}px`, height: `${h}px` });
  }

  /** Draws once whatever changed in this task has been set (several changes make one drawing). */
  private draw(): void {
    if (this.drawQueued) return;
    this.drawQueued = true;
    queueMicrotask(() => {
      this.drawQueued = false;
      this.render();
    });
  }

  /** How much of a screen's picture shows now: none while it is dark, easing in after it is shown. */
  private level(which: Screen, now: number): number {
    const state = this.screens[which];
    if (!state.picture || !state.shown) return 0;
    const t = Math.min(1, (now - state.since) / FADE_MS);
    return 1 - (1 - t) * (1 - t);
  }

  private render(): void {
    const gl = this.gl;
    const scene = this.scene;
    const face = this.face;
    const metal = this.metal;
    if (!gl || !scene || !face || !metal || gl.isContextLost()) return;
    const now = performance.now();
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.CULL_FACE);
    gl.frontFace(gl.CW);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const turns = halfTurns(this.pose);
    // Turned over, the left half lies over the right one: keep what faces the viewer in the middle, and its face (the
    // cover, a half's thickness nearer) where the flat frame is drawn.
    const dx = turns.shift * (this.hingeX - this.body.x) - this.width / 2;
    const dy = -this.height / 2;
    const dz = -this.thickness * Math.max(0, Math.min(1, this.pose.cover));
    const angles = { left: turns.left, right: -turns.right };
    const matrices = {
      left: turnMatrix(angles.left, this.hingeX, dx, dy, dz),
      right: turnMatrix(angles.right, this.hingeX, dx, dy, dz),
      device: turnMatrix(0, this.hingeX, dx, dy, dz),
    };
    const P = this.height * PERSPECTIVE;
    const project = [1 / (this.width / 2 + this.margin), 1 / (this.height / 2 + this.margin), 1 / (2 * this.height), 1 / P] as const;
    const common = (p: Program) => {
      gl.useProgram(p.program);
      gl.uniform4f(p.u.uProject, ...project);
      gl.uniform3f(p.u.uLight, ...LIGHT);
      gl.uniform1f(p.u.uEye, P);
    };

    // The metal: the sides of both halves, and the hinge barrel between their backs.
    common(metal);
    gl.uniform3f(metal.u.uBase, 0.2, 0.2, 0.215);
    gl.uniform1f(metal.u.uAmbient, 0.3);
    gl.uniform1f(metal.u.uShine, 0.45);
    for (const side of ['left', 'right'] as const) {
      gl.uniformMatrix4fv(metal.u.uModel, false, matrices[side]);
      gl.bindVertexArray(scene.bands[side].vao);
      gl.drawElements(gl.TRIANGLES, scene.bands[side].count, gl.UNSIGNED_SHORT, 0);
    }
    const span = turns.left + turns.right;
    if (span >= 0.5) {
      gl.bindBuffer(gl.ARRAY_BUFFER, scene.barrel.buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(this.barrelVertices(-turns.right, span)));
      gl.uniformMatrix4fv(metal.u.uModel, false, matrices.device);
      gl.uniform3f(metal.u.uBase, 0.14, 0.14, 0.15);
      gl.uniform1f(metal.u.uAmbient, 0.22);
      gl.bindVertexArray(scene.barrel.vao);
      gl.drawElements(gl.TRIANGLES, scene.barrel.count, gl.UNSIGNED_SHORT, 0);
    }

    // The faces, the farthest first, so the soft edges of nearer ones show what lies behind them.
    common(face);
    gl.uniform1i(face.u.uArt, 0);
    gl.uniform1i(face.u.uPicture, 1);
    gl.uniform1i(face.u.uMask, 2);
    const faces = scene.faces
      .map((f) => ({ f, z: transform(matrices[f.half], f.middle)[2] }))
      .sort((a, b) => a.z - b.z);
    let fading = false;
    for (const { f } of faces) {
      gl.uniformMatrix4fv(face.u.uModel, false, matrices[f.half]);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, f.art);
      gl.uniform4f(face.u.uArtBox, f.artBox.x, f.artBox.y, f.artBox.width, f.artBox.height);
      gl.uniform1f(face.u.uArtFrom, Math.max(-1e5, f.artFrom));
      gl.uniform1f(face.u.uShade, 0.42 * (1 - lit(turnY(f.normal, angles[f.half]), 0.35)));
      gl.uniform1f(face.u.uGlass, f.glass);
      const screen = f.screen;
      if (screen) {
        const level = this.level(screen, now);
        if (this.screens[screen].picture && this.screens[screen].shown && level < 1) fading = true;
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, scene.pictures[screen]);
        const mask = scene.masks[screen];
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, mask);
        gl.uniform1i(face.u.uHasMask, mask ? 1 : 0);
        gl.uniform4f(face.u.uScreenBox, f.screenBox.x, f.screenBox.y, f.screenBox.width, f.screenBox.height);
        gl.uniform1i(face.u.uTurned, screen === 'inner' ? 1 : 0);
        gl.uniform1f(face.u.uLevel, level);
      } else {
        gl.uniform4f(face.u.uScreenBox, 0, 0, 0, 0);
      }
      gl.bindVertexArray(f.mesh.vao);
      gl.drawElements(gl.TRIANGLES, f.mesh.count, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
    if (fading && !this.fadeFrame) {
      this.fadeFrame = requestAnimationFrame(() => {
        this.fadeFrame = 0;
        this.render();
      });
    }
  }

  /**
   * Which screen a point of the drawing shows and where on it, for a point given relative to `root`'s middle in the
   * model's own units (before the caller's zoom and turn): the inner screen in its landscape points, the cover in its
   * upright points. Only `which` is looked for; null when the point misses it or it faces away. `clamp` keeps a
   * point that runs off the screen (a drag) on its edge.
   */
  screenPointAt(qx: number, qy: number, which: Screen, clamp = false): { x: number; y: number } | null {
    if (!this.scene) return null;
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
}
