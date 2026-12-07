import type { AxNode } from './types.js';

export interface FormatAxOptions {
  maxDepth?: number;
  maxChars?: number;
  marker?: string;
}

export interface FormatAxResult {
  text: string;
  truncated: boolean;
  depthPruned: boolean;
  nodeCount: number;
}

const CONTAINER_TYPES = new Set([
  'Application',
  'Window',
  'Group',
  'Other',
  'Generic',
  'GenericElement',
  'ScrollView',
  'ScrollArea',
  'LayoutArea',
  'LayoutItem',
]);

function hasSemanticContent(node: AxNode): boolean {
  if (node.label && node.label.trim().length > 0) return true;
  if (node.identifier && node.identifier.trim().length > 0) return true;
  if (node.value && node.value.trim().length > 0) return true;
  if (!CONTAINER_TYPES.has(node.type)) return true;
  return false;
}

function roundFrame(node: AxNode): string {
  const { x, y, width, height } = node.frame;
  return `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`;
}

function escapeQuotes(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim();
}

export function formatAxNodeLine(node: AxNode): string {
  const parts: string[] = [node.type, 'frame', roundFrame(node)];
  if (node.enabled === false) parts.push('[disabled]');
  if (node.traits && node.traits.length > 0) {
    parts.push(`(${node.traits.join(',')})`);
  }
  if (node.identifier && node.identifier.trim()) {
    parts.push(`id="${escapeQuotes(node.identifier)}"`);
  }
  if (node.label && node.label.trim()) {
    parts.push(`"${escapeQuotes(node.label)}"`);
  }
  if (node.value && node.value.trim()) {
    parts.push(`="${escapeQuotes(node.value)}"`);
  }
  return parts.join(' ');
}

function matchesMarker(node: AxNode, marker: string): boolean {
  return (
    node.type.includes(marker) ||
    (node.label?.includes(marker) ?? false) ||
    (node.identifier?.includes(marker) ?? false) ||
    (node.value?.includes(marker) ?? false)
  );
}

function subtreeMatchesMarker(node: AxNode, marker: string): boolean {
  if (matchesMarker(node, marker)) return true;
  return (node.children ?? []).some((child) => subtreeMatchesMarker(child, marker));
}

/**
 * Formats an accessibility tree into a compact, 1-space-indented text format:
 *   Button frame 24,520,345,48 id="login_btn" "Sign In"
 *
 * Prunes hidden nodes, empty generic containers, and branches deeper than maxDepth
 * without aborting traversal of shallower sibling subtrees.
 */
export function formatAxTree(root: AxNode, options: FormatAxOptions = {}): FormatAxResult {
  const maxDepth = options.maxDepth ?? 12;
  const maxChars = options.maxChars ?? 12000;
  const marker = options.marker?.trim() || undefined;

  const lines: string[] = [];
  let chars = 0;
  let charLimitHit = false;
  let depthPruned = false;
  let nodeCount = 0;

  function visit(node: AxNode, depth: number): void {
    if (charLimitHit || node.hidden) return;
    if (depth > maxDepth) {
      depthPruned = true;
      return;
    }

    const visibleChildren = (node.children ?? []).filter((c) => !c.hidden);

    if (marker && !subtreeMatchesMarker(node, marker)) {
      return;
    }

    const meaningful = hasSemanticContent(node);
    if (!meaningful && visibleChildren.length === 0) {
      return;
    }

    let nextDepth = depth;
    if (meaningful) {
      const line = `${' '.repeat(depth)}${formatAxNodeLine(node)}`;
      if (chars + line.length + 1 > maxChars) {
        charLimitHit = true;
        return;
      }
      lines.push(line);
      chars += line.length + 1;
      nodeCount++;
      nextDepth = depth + 1;
    } else if (depth === 0) {
      // Unlabeled root container (e.g. Window) still counts as depth 0 so maxDepth=0 never exposes its children
      nextDepth = 1;
    }

    for (const child of visibleChildren) {
      visit(child, nextDepth);
      if (charLimitHit) return;
    }
  }

  visit(root, 0);

  if (charLimitHit) {
    lines.push('... [truncated]');
  }

  return {
    text: lines.join('\n'),
    truncated: charLimitHit,
    depthPruned,
    nodeCount,
  };
}

/**
 * Finds the deepest visible accessibility node whose frame contains (x, y) in logical points.
 */
function frameContains(node: AxNode, x: number, y: number): boolean {
  const { frame } = node;
  return (
    frame.width > 0 &&
    frame.height > 0 &&
    x >= frame.x &&
    x <= frame.x + frame.width &&
    y >= frame.y &&
    y <= frame.y + frame.height
  );
}

function isNamed(node: AxNode): boolean {
  return Boolean(node.label?.trim() || node.identifier?.trim() || node.value?.trim());
}

/** The deepest visible semantic node at (x, y), with its ancestors (outermost first). */
function deepestHit(node: AxNode, x: number, y: number, ancestors: AxNode[]): { node: AxNode; ancestors: AxNode[] } | null {
  if (node.hidden) return null;
  const parent = ancestors[ancestors.length - 1];
  const children = node.children ?? [];
  // A leaf drawn beyond its parent (the soft shadow image iOS puts behind each home screen icon name is
  // larger than the name) only counts inside the parent.
  if (children.length === 0 && parent && parent.frame.width > 0 && parent.frame.height > 0 && !frameContains(parent, x, y)) {
    return null;
  }
  const path = [...ancestors, node];
  // Later siblings are drawn on top. A container sibling (such as a full-screen collection view listed next to its
  // cells in a flat tree) does not hide an element under the same point.
  let containerHit: { node: AxNode; ancestors: AxNode[] } | null = null;
  for (let i = children.length - 1; i >= 0; i--) {
    const hit = deepestHit(children[i], x, y, path);
    if (!hit) continue;
    if (!CONTAINER_TYPES.has(hit.node.type)) return hit;
    containerHit ??= hit;
  }
  if (containerHit) return containerHit;
  return frameContains(node, x, y) && hasSemanticContent(node) ? { node, ancestors } : null;
}

/**
 * The element at (x, y) as an inspector should report it: the deepest visible node with semantic content
 * whose frame contains the point. A nameless part of a named control (the icon image or name text inside a
 * labelled home screen button) reports the control, which is how VoiceOver presents it too.
 */
export function hitTestAxNode(root: AxNode, x: number, y: number): AxNode | null {
  const hit = deepestHit(root, x, y, []);
  if (!hit || isNamed(hit.node)) return hit?.node ?? null;
  for (let i = hit.ancestors.length - 1; i >= 0; i--) {
    const ancestor = hit.ancestors[i];
    if (!CONTAINER_TYPES.has(ancestor.type) && isNamed(ancestor)) return ancestor;
  }
  return hit.node;
}

export interface AxQuery {
  identifier?: string;
  label?: string;
}

/**
 * Finds the first visible node matching identifier (exact) or label (exact, then case-insensitive substring)
 * and returns the node + center point in logical device points.
 */
export function findAxNodeByQuery(
  root: AxNode,
  query: AxQuery,
): { node: AxNode; center: { x: number; y: number } } | null {
  const flat: AxNode[] = [];
  function collect(node: AxNode) {
    if (node.hidden) return;
    flat.push(node);
    for (const child of node.children ?? []) collect(child);
  }
  collect(root);

  let match: AxNode | undefined;
  if (query.identifier) {
    match = flat.find((n) => n.identifier === query.identifier);
  }
  if (!match && query.label) {
    match = flat.find((n) => n.label === query.label);
  }
  if (!match && query.label) {
    const lower = query.label.toLowerCase();
    match = flat.find((n) => n.label?.toLowerCase().includes(lower));
  }
  if (!match) return null;

  return {
    node: match,
    center: {
      x: Math.round(match.frame.x + match.frame.width / 2),
      y: Math.round(match.frame.y + match.frame.height / 2),
    },
  };
}
