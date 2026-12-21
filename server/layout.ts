import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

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

export class LayoutValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LayoutValidationError';
  }
}

const MAX_TABS = 32;
const MAX_DEPTH = 16;
const MAX_PANES_PER_TAB = 32;

export function emptyLayout(): DeckLayout {
  return {
    version: 1,
    activeTabId: null,
    tabs: [],
  };
}

export function validateLayout(input: unknown, sessionNameRegex: RegExp): DeckLayout {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new LayoutValidationError('Layout must be a JSON object');
  }
  const obj = input as Record<string, unknown>;
  if (!Array.isArray(obj.tabs)) {
    throw new LayoutValidationError('Layout.tabs must be an array');
  }
  if (obj.tabs.length > MAX_TABS) {
    throw new LayoutValidationError(`Too many tabs (max ${MAX_TABS})`);
  }

  const tabs: TabLayout[] = [];
  const tabIds = new Set<string>();

  for (const rawTab of obj.tabs) {
    if (!rawTab || typeof rawTab !== 'object' || Array.isArray(rawTab)) {
      throw new LayoutValidationError('Each tab must be an object');
    }
    const t = rawTab as Record<string, unknown>;
    const id = validateId(t.id, 'tab.id');
    if (tabIds.has(id)) {
      throw new LayoutValidationError(`Duplicate tab.id: ${id}`);
    }
    tabIds.add(id);

    if (typeof t.title !== 'string' || !t.title.trim() || t.title.length > 64) {
      throw new LayoutValidationError('Invalid tab.title');
    }

    const counter = { panes: 0 };
    const root = validateNode(t.root, sessionNameRegex, 0, counter);
    tabs.push({
      id,
      title: t.title.trim(),
      root,
    });
  }

  let activeTabId: string | null = null;
  if (obj.activeTabId !== null && obj.activeTabId !== undefined) {
    if (typeof obj.activeTabId !== 'string') {
      throw new LayoutValidationError('Invalid activeTabId');
    }
    if (tabs.some((tab) => tab.id === obj.activeTabId)) {
      activeTabId = obj.activeTabId;
    } else if (tabs.length > 0) {
      activeTabId = tabs[0].id;
    }
  } else if (tabs.length > 0) {
    activeTabId = tabs[0].id;
  }

  return {
    version: 1,
    activeTabId,
    tabs,
  };
}

function validateId(val: unknown, label: string): string {
  if (typeof val !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(val)) {
    throw new LayoutValidationError(`Invalid ${label}`);
  }
  return val;
}

function validateNode(
  raw: unknown,
  sessionNameRegex: RegExp,
  depth: number,
  counter: { panes: number }
): LayoutNode {
  if (depth > MAX_DEPTH) {
    throw new LayoutValidationError(`Split tree exceeds max depth (${MAX_DEPTH})`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LayoutValidationError('Layout node must be an object');
  }
  const node = raw as Record<string, unknown>;
  const id = validateId(node.id, 'node.id');

  if (node.type === 'pane') {
    counter.panes += 1;
    if (counter.panes > MAX_PANES_PER_TAB) {
      throw new LayoutValidationError(`Tab exceeds max panes (${MAX_PANES_PER_TAB})`);
    }
    const session = typeof node.session === 'string' ? node.session : '';
    if (session !== '' && !sessionNameRegex.test(session)) {
      throw new LayoutValidationError(`Invalid pane session name: ${session}`);
    }
    const mode = node.mode === 'ro' ? 'ro' : node.mode === 'rw' ? 'rw' : null;
    if (!mode) {
      throw new LayoutValidationError('Invalid pane mode');
    }
    const grouped = Boolean(node.grouped);
    return { type: 'pane', id, session, mode, grouped };
  }

  if (node.type === 'split') {
    const direction = node.direction === 'h' || node.direction === 'v' ? node.direction : null;
    if (!direction) {
      throw new LayoutValidationError('Invalid split direction');
    }
    const ratio = typeof node.ratio === 'number' && Number.isFinite(node.ratio)
      ? Math.min(0.9, Math.max(0.1, node.ratio))
      : 0.5;
    return {
      type: 'split',
      id,
      direction,
      ratio,
      first: validateNode(node.first, sessionNameRegex, depth + 1, counter),
      second: validateNode(node.second, sessionNameRegex, depth + 1, counter),
    };
  }

  throw new LayoutValidationError(`Unknown layout node type: ${String(node.type)}`);
}

export class LayoutStore {
  private readonly filePath: string;
  private readonly sessionNameRegex: RegExp;

  constructor(dataDir: string, sessionNameRegex: string | RegExp) {
    this.filePath = path.join(dataDir, 'layout.json');
    this.sessionNameRegex =
      typeof sessionNameRegex === 'string' ? new RegExp(sessionNameRegex) : sessionNameRegex;
  }

  async load(): Promise<DeckLayout> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      return validateLayout(parsed, this.sessionNameRegex);
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code === 'ENOENT') {
        return emptyLayout();
      }
      throw err;
    }
  }

  async save(input: unknown): Promise<DeckLayout> {
    const validated = validateLayout(input, this.sessionNameRegex);
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });

    const tmpPath = path.join(
      dir,
      `.layout.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );
    const payload = JSON.stringify(validated, null, 2) + '\n';

    const handle = await fs.open(tmpPath, 'w', 0o600);
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.rename(tmpPath, this.filePath);
    return validated;
  }
}
