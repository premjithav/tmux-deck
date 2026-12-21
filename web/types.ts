export interface SessionInfo {
  name: string;
  windows: number;
  attached: number;
  created: number;
}

export type PaneMode = 'rw' | 'ro';
export type SplitDirection = 'h' | 'v';

export interface PaneNode {
  type: 'pane';
  id: string;
  session: string;
  mode: PaneMode;
  grouped: boolean;
}

export interface SplitNode {
  type: 'split';
  id: string;
  direction: SplitDirection;
  ratio: number;
  first: LayoutNode;
  second: LayoutNode;
}

export type LayoutNode = PaneNode | SplitNode;

export interface TabLayout {
  id: string;
  title: string;
  root: LayoutNode;
}

export interface DeckLayout {
  version: 1;
  activeTabId: string | null;
  tabs: TabLayout[];
}
