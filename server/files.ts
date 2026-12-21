import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

export type FileEntryType = 'file' | 'dir' | 'symlink';

export interface FileEntry {
  name: string;
  path: string;
  type: FileEntryType;
  size: number;
  mtime: string;
  downloadable: boolean;
  navigable: boolean;
}

export interface FileListResult {
  dir: string;
  parent: string | null;
  roots: string[];
  entries: FileEntry[];
  maxUploadBytes: number;
}

export interface DownloadHandle {
  stream: fs.ReadStream;
  size: number;
  name: string;
  realPath: string;
}

export interface UploadResult {
  name: string;
  path: string;
  size: number;
  mtime: string;
}

export class FileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileValidationError';
  }
}

export class FileAccessDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileAccessDisabledError';
  }
}

export class FileNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileNotFoundError';
  }
}

export class FileExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileExistsError';
  }
}

export class FileTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileTooLargeError';
  }
}

const BLOCKED_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws']);

function isInsideRoot(target: string, root: string): boolean {
  if (root === '/') return target.startsWith('/');
  return target === root || target.startsWith(`${root}/`);
}

function hasBlockedSegment(absPath: string, root: string): boolean {
  const rel = root === '/' ? absPath.slice(1) : absPath.slice(root.length + 1);
  if (!rel) return false;
  for (const seg of rel.split('/')) {
    if (BLOCKED_SEGMENTS.has(seg)) return true;
  }
  return false;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateFilename(rawName: string): string {
  if (typeof rawName !== 'string' || !rawName.length) {
    throw new FileValidationError('Filename is required');
  }
  if (rawName === '.' || rawName === '..') {
    throw new FileValidationError('Invalid filename');
  }
  if (
    rawName.includes('/') ||
    rawName.includes('\\') ||
    rawName.includes('\0') ||
    hasControlChars(rawName)
  ) {
    throw new FileValidationError('Invalid characters in filename');
  }
  if (Buffer.byteLength(rawName, 'utf8') > 255) {
    throw new FileValidationError('Filename exceeds 255 bytes');
  }
  if (BLOCKED_SEGMENTS.has(rawName)) {
    throw new FileValidationError('Access to sensitive dot-directory is blocked');
  }
  return rawName;
}

export function validateAbsoluteInputPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new FileValidationError('Path is required');
  }
  if (rawPath.includes('\0') || rawPath.includes('\\') || hasControlChars(rawPath)) {
    throw new FileValidationError('Invalid characters in path');
  }
  if (!path.posix.isAbsolute(rawPath)) {
    throw new FileValidationError('Path must be absolute');
  }
  if (rawPath.split('/').includes('..')) {
    throw new FileValidationError('Path traversal ("..") is not allowed');
  }
  return path.posix.normalize(rawPath).replace(/\/+$/, '') || '/';
}

export function formatContentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export class FileService {
  private readonly rawRoots: string[];
  public readonly maxUploadBytes: number;

  constructor(allowedFileDirs: string[], maxUploadBytes: number) {
    this.rawRoots = allowedFileDirs.map((d) => path.posix.normalize(d).replace(/\/+$/, '') || '/');
    this.maxUploadBytes = maxUploadBytes;
  }

  get enabled(): boolean {
    return this.rawRoots.length > 0;
  }

  get configuredRoots(): string[] {
    return [...this.rawRoots];
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new FileAccessDisabledError('File browser is disabled (no allowedFileDirs configured)');
    }
  }

  private async resolveAllowedRoots(): Promise<string[]> {
    this.assertEnabled();
    const resolved: string[] = [];
    for (const root of this.rawRoots) {
      try {
        const real = await fsp.realpath(root);
        resolved.push(real.replace(/\/+$/, '') || '/');
      } catch {
        // Ignore unmounted/missing configured roots
      }
    }
    return resolved;
  }

  private findContainingRoot(realPath: string, realRoots: string[]): string | null {
    for (const root of realRoots) {
      if (isInsideRoot(realPath, root)) {
        return root;
      }
    }
    return null;
  }

  async isPathAllowed(rawPath: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const normalized = validateAbsoluteInputPath(rawPath);
      const realRoots = await this.resolveAllowedRoots();
      const real = await fsp.realpath(normalized);
      const root = this.findContainingRoot(real, realRoots);
      if (!root) return false;
      if (hasBlockedSegment(real, root)) return false;
      return true;
    } catch {
      return false;
    }
  }

  private async resolveSafeExistingPath(
    rawPath: string,
    realRoots: string[]
  ): Promise<{ realPath: string; root: string }> {
    const normalized = validateAbsoluteInputPath(rawPath);
    let realPath: string;
    try {
      realPath = await fsp.realpath(normalized);
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        throw new FileNotFoundError('Path not found');
      }
      throw err;
    }
    const root = this.findContainingRoot(realPath, realRoots);
    if (!root) {
      throw new FileValidationError('Path is outside allowedFileDirs');
    }
    if (hasBlockedSegment(realPath, root)) {
      throw new FileValidationError('Access to sensitive directory is blocked');
    }
    return { realPath, root };
  }

  async listDir(rawDir?: string): Promise<FileListResult> {
    const realRoots = await this.resolveAllowedRoots();
    if (realRoots.length === 0) {
      throw new FileNotFoundError('No configured allowedFileDirs exist on disk');
    }

    const targetInput = rawDir && rawDir.trim() ? rawDir.trim() : realRoots[0];
    const { realPath, root } = await this.resolveSafeExistingPath(targetInput, realRoots);
    const stat = await fsp.stat(realPath);
    if (!stat.isDirectory()) {
      throw new FileValidationError('Target path is not a directory');
    }

    const dirents = await fsp.readdir(realPath, { withFileTypes: true });
    const entries: FileEntry[] = [];

    for (const dirent of dirents) {
      const name = dirent.name;
      if (BLOCKED_SEGMENTS.has(name)) {
        continue;
      }
      const entryPath = realPath === '/' ? `/${name}` : `${realPath}/${name}`;
      let lstat: fs.Stats;
      try {
        lstat = await fsp.lstat(entryPath);
      } catch {
        continue;
      }

      if (lstat.isDirectory()) {
        entries.push({
          name,
          path: entryPath,
          type: 'dir',
          size: 0,
          mtime: lstat.mtime.toISOString(),
          downloadable: false,
          navigable: true,
        });
      } else if (lstat.isFile()) {
        entries.push({
          name,
          path: entryPath,
          type: 'file',
          size: lstat.size,
          mtime: lstat.mtime.toISOString(),
          downloadable: true,
          navigable: false,
        });
      } else if (lstat.isSymbolicLink()) {
        let downloadable = false;
        let navigable = false;
        let size = 0;
        let mtime = lstat.mtime.toISOString();
        try {
          const targetReal = await fsp.realpath(entryPath);
          const targetRoot = this.findContainingRoot(targetReal, realRoots);
          if (targetRoot && !hasBlockedSegment(targetReal, targetRoot)) {
            const targetStat = await fsp.stat(targetReal);
            mtime = targetStat.mtime.toISOString();
            if (targetStat.isFile()) {
              downloadable = true;
              size = targetStat.size;
            } else if (targetStat.isDirectory()) {
              navigable = true;
            }
          }
        } catch {
          // Broken or disallowed symlink; leave non-downloadable and non-navigable
        }
        entries.push({
          name,
          path: entryPath,
          type: 'symlink',
          size,
          mtime,
          downloadable,
          navigable,
        });
      }
    }

    entries.sort((a, b) => {
      const aDir = a.navigable ? 0 : 1;
      const bDir = b.navigable ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    const parent =
      realPath === root ? null : path.posix.dirname(realPath) || '/';

    return {
      dir: realPath,
      parent: parent && isInsideRoot(parent, root) ? parent : null,
      roots: realRoots,
      entries,
      maxUploadBytes: this.maxUploadBytes,
    };
  }

  async openDownload(rawPath: string): Promise<DownloadHandle> {
    const realRoots = await this.resolveAllowedRoots();
    const { realPath } = await this.resolveSafeExistingPath(rawPath, realRoots);
    const stat = await fsp.stat(realPath);
    if (!stat.isFile()) {
      throw new FileValidationError('Target path is not a regular file');
    }
    const stream = fs.createReadStream(realPath);
    return {
      stream,
      size: stat.size,
      name: path.posix.basename(realPath),
      realPath,
    };
  }

  async saveUpload(
    rawDir: string,
    rawName: string,
    body: Readable,
    options: { overwrite?: boolean; maxBytes?: number } = {}
  ): Promise<UploadResult> {
    const realRoots = await this.resolveAllowedRoots();
    const { realPath: dirReal, root } = await this.resolveSafeExistingPath(rawDir, realRoots);
    const dirStat = await fsp.stat(dirReal);
    if (!dirStat.isDirectory()) {
      throw new FileValidationError('Upload target directory is not a directory');
    }

    const name = validateFilename(rawName);
    const targetPath = dirReal === '/' ? `/${name}` : `${dirReal}/${name}`;
    if (hasBlockedSegment(targetPath, root)) {
      throw new FileValidationError('Access to sensitive path is blocked');
    }

    const overwrite = Boolean(options.overwrite);
    const maxBytes = options.maxBytes ?? this.maxUploadBytes;

    let existingStat: fs.Stats | null = null;
    try {
      existingStat = await fsp.lstat(targetPath);
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code !== 'ENOENT') throw err;
    }

    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new FileValidationError('Cannot overwrite a directory, symlink, or special file');
      }
      if (!overwrite) {
        throw new FileExistsError(`File "${name}" already exists`);
      }
    }

    const tmpName = `.tmux-deck-upload-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const tmpPath = path.posix.join(dirReal, tmpName);
    const fileHandle = await fsp.open(tmpPath, 'w', 0o644);
    let written = 0;
    let committed = false;
    let tooLarge = false;
    const hardStopBytes = Math.max(maxBytes * 2, maxBytes + 16 * 1024 * 1024);

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let chain: Promise<void> = Promise.resolve();

        const fail = (err: Error): void => {
          if (settled) return;
          settled = true;
          body.destroy();
          reject(err);
        };

        body.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          written += buf.length;
          if (tooLarge) {
            if (written > hardStopBytes) {
              fail(new FileTooLargeError(`File exceeds maximum upload size (${maxBytes} bytes)`));
            }
            return;
          }
          if (written > maxBytes) {
            tooLarge = true;
            if (written > hardStopBytes) {
              fail(new FileTooLargeError(`File exceeds maximum upload size (${maxBytes} bytes)`));
            }
            return;
          }
          body.pause();
          chain = chain
            .then(async () => {
              if (!settled && !tooLarge) {
                await fileHandle.writeFile(buf);
              }
              if (!settled) {
                body.resume();
              }
            })
            .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
        });

        body.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
        body.on('aborted', () => fail(new FileValidationError('Upload aborted by client')));
        body.on('end', () => {
          if (settled) return;
          chain
            .then(() => {
              if (settled) return;
              settled = true;
              if (tooLarge) {
                reject(new FileTooLargeError(`File exceeds maximum upload size (${maxBytes} bytes)`));
              } else {
                resolve();
              }
            })
            .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
        });
      });

      await fileHandle.sync();
      await fileHandle.close();

      if (overwrite) {
        await fsp.rename(tmpPath, targetPath);
      } else {
        // Atomic no-overwrite commit via hard link + unlink temp file
        try {
          await fsp.link(tmpPath, targetPath);
        } catch (err: unknown) {
          const e = err as { code?: string };
          if (e.code === 'EEXIST') {
            throw new FileExistsError(`File "${name}" already exists`);
          }
          throw err;
        }
        await fsp.unlink(tmpPath);
      }
      committed = true;
    } finally {
      if (!committed) {
        await fileHandle.close().catch(() => {});
        await fsp.unlink(tmpPath).catch(() => {});
      }
    }

    const finalStat = await fsp.stat(targetPath);
    return {
      name,
      path: targetPath,
      size: finalStat.size,
      mtime: finalStat.mtime.toISOString(),
    };
  }

  async createDir(rawDir: string, rawName: string): Promise<{ name: string; path: string }> {
    const realRoots = await this.resolveAllowedRoots();
    const { realPath: dirReal, root } = await this.resolveSafeExistingPath(rawDir, realRoots);
    const parentStat = await fsp.stat(dirReal);
    if (!parentStat.isDirectory()) {
      throw new FileValidationError('Parent path is not a directory');
    }
    const name = validateFilename(rawName);
    const targetPath = dirReal === '/' ? `/${name}` : `${dirReal}/${name}`;
    if (hasBlockedSegment(targetPath, root)) {
      throw new FileValidationError('Access to sensitive path is blocked');
    }
    try {
      await fsp.mkdir(targetPath, { mode: 0o755 });
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code === 'EEXIST') {
        throw new FileExistsError(`"${name}" already exists`);
      }
      throw err;
    }
    return { name, path: targetPath };
  }
}
