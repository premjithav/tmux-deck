import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface NotesData {
  content: string;
  updatedAt: string | null;
}

export class NotesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotesValidationError';
  }
}

const MAX_NOTES_BYTES = 1024 * 1024; // 1 MiB

export class NotesStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'notes.md');
  }

  async load(): Promise<NotesData> {
    try {
      const [content, stat] = await Promise.all([
        fs.readFile(this.filePath, 'utf8'),
        fs.stat(this.filePath),
      ]);
      return {
        content,
        updatedAt: stat.mtime.toISOString(),
      };
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code === 'ENOENT') {
        return { content: '', updatedAt: null };
      }
      throw err;
    }
  }

  async save(input: unknown): Promise<NotesData> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new NotesValidationError('Notes payload must be a JSON object');
    }
    const obj = input as Record<string, unknown>;
    if (typeof obj.content !== 'string') {
      throw new NotesValidationError('Notes content must be a string');
    }
    if (Buffer.byteLength(obj.content, 'utf8') > MAX_NOTES_BYTES) {
      throw new NotesValidationError(`Notes exceed maximum size (${MAX_NOTES_BYTES} bytes)`);
    }

    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });

    const tmpPath = path.join(
      dir,
      `.notes.md.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );

    const handle = await fs.open(tmpPath, 'w', 0o600);
    try {
      await handle.writeFile(obj.content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.rename(tmpPath, this.filePath);
    const stat = await fs.stat(this.filePath);
    return {
      content: obj.content,
      updatedAt: stat.mtime.toISOString(),
    };
  }
}
