import type { LayoutNode, PaneNode, SplitDirection } from './types.js';

export function randomId(prefix: string): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${hex}`;
}

export function splitPaneInTree(
  node: LayoutNode,
  targetPaneId: string,
  direction: SplitDirection,
  newPane: PaneNode
): LayoutNode {
  if (node.type === 'pane') {
    if (node.id !== targetPaneId) return node;
    return {
      type: 'split',
      id: randomId('split'),
      direction,
      ratio: 0.5,
      first: node,
      second: newPane,
    };
  }
  return {
    ...node,
    first: splitPaneInTree(node.first, targetPaneId, direction, newPane),
    second: splitPaneInTree(node.second, targetPaneId, direction, newPane),
  };
}

export function removePaneFromTree(node: LayoutNode, targetPaneId: string): LayoutNode | null {
  if (node.type === 'pane') {
    return node.id === targetPaneId ? null : node;
  }
  const nextFirst = removePaneFromTree(node.first, targetPaneId);
  const nextSecond = removePaneFromTree(node.second, targetPaneId);
  if (!nextFirst && !nextSecond) return null;
  if (!nextFirst) return nextSecond;
  if (!nextSecond) return nextFirst;
  return { ...node, first: nextFirst, second: nextSecond };
}

export function updatePaneInTree(
  node: LayoutNode,
  targetPaneId: string,
  patch: Partial<Pick<PaneNode, 'session' | 'mode' | 'grouped'>>
): LayoutNode {
  if (node.type === 'pane') {
    if (node.id !== targetPaneId) return node;
    return { ...node, ...patch };
  }
  return {
    ...node,
    first: updatePaneInTree(node.first, targetPaneId, patch),
    second: updatePaneInTree(node.second, targetPaneId, patch),
  };
}

export function updateSplitRatioInTree(
  node: LayoutNode,
  splitId: string,
  ratio: number
): LayoutNode {
  if (node.type === 'pane') return node;
  const clamped = Math.min(0.85, Math.max(0.15, ratio));
  if (node.id === splitId) {
    return { ...node, ratio: clamped };
  }
  return {
    ...node,
    first: updateSplitRatioInTree(node.first, splitId, clamped),
    second: updateSplitRatioInTree(node.second, splitId, clamped),
  };
}

export function collectPanes(node: LayoutNode, out: PaneNode[] = []): PaneNode[] {
  if (node.type === 'pane') {
    out.push(node);
  } else {
    collectPanes(node.first, out);
    collectPanes(node.second, out);
  }
  return out;
}
