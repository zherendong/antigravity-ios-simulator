import type { Orientation, Rect } from './types.js';

/**
 * UIKit's numbering for the four upright orientations, on which UIDeviceOrientation and UIInterfaceOrientation
 * agree: 1 portrait, 2 portrait upside down, 3 landscape with the top of the device on the left, 4 landscape
 * with the top of the device on the right.
 */
export type UIKitOrientation = 1 | 2 | 3 | 4;

export function isUIKitOrientation(value: unknown): value is UIKitOrientation {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

export function isLandscape(orientation: UIKitOrientation | null | undefined): boolean {
  return orientation === 3 || orientation === 4;
}

export function toPortraitOrLandscape(orientation: UIKitOrientation): Orientation {
  return isLandscape(orientation) ? 'landscape' : 'portrait';
}

/** How far the device is turned clockwise from portrait, in degrees, as someone facing the screen sees it. */
export function clockwiseDegrees(orientation: UIKitOrientation): number {
  return { 1: 0, 2: 180, 3: -90, 4: 90 }[orientation];
}

/** The orientation after turning the device a quarter turn to the left (counter-clockwise) or right. */
export function turnDevice(orientation: UIKitOrientation, direction: 'left' | 'right'): UIKitOrientation {
  const left: Record<UIKitOrientation, UIKitOrientation> = { 1: 3, 3: 2, 2: 4, 4: 1 };
  const right: Record<UIKitOrientation, UIKitOrientation> = { 1: 4, 4: 2, 2: 3, 3: 1 };
  return direction === 'left' ? left[orientation] : right[orientation];
}

/**
 * Converts a point normalized to the upright interface (what the app draws as up) into the panel's portrait
 * coordinates, where the framebuffer and the touchscreen live in every orientation. The panel holds the
 * interface turned clockwise by minus the interface's clockwiseDegrees.
 */
export function toPanelPoint(x: number, y: number, orientation: UIKitOrientation | null): { x: number; y: number } {
  switch (orientation) {
    case 2:
      return { x: 1 - x, y: 1 - y };
    case 3:
      return { x: 1 - y, y: x };
    case 4:
      return { x: y, y: 1 - x };
    default:
      return { x, y };
  }
}

/**
 * The reverse of toPanelPoint for a rectangle in points: `rect` lies in the panel's portrait coordinates, on a panel
 * `panel` points in size, and comes back in the upright interface (landscape-sized when the interface is landscape).
 */
export function fromPanelRect(rect: Rect, orientation: UIKitOrientation | null, panel: { width: number; height: number }): Rect {
  const { x, y, width, height } = rect;
  switch (orientation) {
    case 2:
      return { x: panel.width - x - width, y: panel.height - y - height, width, height };
    case 3:
      return { x: y, y: panel.width - x - width, width: height, height: width };
    case 4:
      return { x: panel.height - y - height, y: x, width: height, height: width };
    default:
      return { ...rect };
  }
}
