import type { AxNode } from './types.js';

export interface FormatAxOptions {
  maxDepth?: number;
  maxChars?: number;
  marker?: string;
}

export interface FormatAxResult {
  text: string;
  truncated: boolean;
  nodeCount: number;
}

const CONTAINER_TYPES = new Set([
  'Application',
  'Window',
  'Group',
  'Other',
  'Generic',
  'ScrollView',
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
 * Formats an accessibility tree into a compact, 1-space-indented text format
 * inspired by Claude Code's iOS Simulator MCP output:
 *   Button frame 24,520,345,48 id="login_btn" "Sign In"
 *
 * Prunes hidden nodes and empty generic containers to keep token usage minimal.
 */
export function formatAxTree(root: AxNode, options: FormatAxOptions = {}): FormatAxResult {
  const maxDepth = options.maxDepth ?? 12;
  const maxChars = options.maxChars ?? 12000;
  const marker = options.marker?.trim() || undefined;

  const lines: string[] = [];
  let chars = 0;
  let truncated = false;
  let nodeCount = 0;

  function visit(node: AxNode, depth: number): void {
    if (truncated || node.hidden) return;
    if (depth > maxDepth) {
      truncated = true;
      return;
    }

    const visibleChildren = (node.children ?? []).filter((c) => !c.hidden);

    // Marker filter: skip entire branch if nothing inside matches
    if (marker && !subtreeMatchesMarker(node, marker)) {
      return;
    }

    const meaningful = hasSemanticContent(node);
    const shouldEmit = meaningful && (!marker || matchesMarker(node, marker));

    // Prune empty non-meaningful wrapper containers without increasing visual depth
    if (!meaningful && visibleChildren.length === 0) {
      return;
    }

    let nextDepth = depth;
    if (shouldEmit) {
      const line = `${' '.repeat(depth)}${formatAxNodeLine(node)}`;
      if (chars + line.length + 1 > maxChars) {
        truncated = true;
        return;
      }
      lines.push(line);
      chars += line.length + 1;
      nodeCount++;
      nextDepth = depth + 1;
    } else if (meaningful) {
      // Keep structural ancestor context when marker matches a descendant
      const line = `${' '.repeat(depth)}${formatAxNodeLine(node)}`;
      if (chars + line.length + 1 > maxChars) {
        truncated = true;
        return;
      }
      lines.push(line);
      chars += line.length + 1;
      nodeCount++;
      nextDepth = depth + 1;
    }

    for (const child of visibleChildren) {
      visit(child, nextDepth);
      if (truncated) return;
    }
  }

  visit(root, 0);

  if (truncated) {
    lines.push('... [truncated]');
  }

  return {
    text: lines.join('\n'),
    truncated,
    nodeCount,
  };
}

/**
 * Finds the deepest visible accessibility node whose frame contains (x, y) in logical points.
 */
export function hitTestAxNode(root: AxNode, x: number, y: number): AxNode | null {
  if (root.hidden) return null;
  const { frame } = root;
  const inside =
    x >= frame.x &&
    x <= frame.x + frame.width &&
    y >= frame.y &&
    y <= frame.y + frame.height;

  // Check children in reverse paint order (topmost first)
  const children = root.children ?? [];
  for (let i = children.length - 1; i >= 0; i--) {
    const hit = hitTestAxNode(children[i], x, y);
    if (hit) return hit;
  }

  if (inside && hasSemanticContent(root)) {
    return root;
  }
  return null;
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
