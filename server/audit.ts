import fs from 'node:fs/promises';
import path from 'node:path';

export type AuditEventType =
  | 'login_success'
  | 'login_failure'
  | 'logout'
  | 'attach'
  | 'detach'
  | 'layout_change'
  | 'session_create'
  | 'notes_change'
  | 'file_upload'
  | 'file_download'
  | 'file_mkdir'
  | 'auth_rejected';

export interface AuditEntry {
  ts: string;
  event: AuditEventType;
  user: string;
  ip: string;
  session?: string;
  detail?: string;
}

export class AuditLogger {
  private readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'audit.jsonl');
  }

  log(entry: Omit<AuditEntry, 'ts'>): Promise<void> {
    const record: AuditEntry = {
      ts: new Date().toISOString(),
      event: entry.event,
      user: entry.user,
      ip: entry.ip,
      ...(entry.session ? { session: entry.session } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
    };
    const line = JSON.stringify(record) + '\n';
    this.queue = this.queue
      .then(async () => {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        await fs.appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      })
      .catch(() => {
        // Do not crash request handling on audit write failure
      });
    return this.queue;
  }

  async flush(): Promise<void> {
    await this.queue;
  }
}
