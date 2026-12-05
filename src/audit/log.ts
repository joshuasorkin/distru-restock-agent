import { appendFileSync } from "node:fs";

export type AuditOutcome = "previewed" | "created" | "refused" | "rejected";

/** One line of audit.jsonl. Every preview, write and refusal appends exactly one. */
export interface AuditEntry {
  ts: string;
  tool: string;
  caller: string;
  preview_id: string | null;
  hash: string | null;
  outcome: AuditOutcome;
  reason?: string;
  purchase_id?: string;
  purchase_number?: string;
  total?: number;
  approved_by?: string;
  session?: string;
}

export interface AuditLog {
  append(entry: Omit<AuditEntry, "ts">): AuditEntry;
  /** Entries written through this instance, oldest first. */
  entries(): readonly AuditEntry[];
}

export interface AuditLogOptions {
  /** Append each line to this JSONL file (append-only; never rewritten). */
  file?: string;
  /** Also print each line to stdout (HTTP mode: shows up in `fly logs`). Never set this under stdio. */
  stdout?: boolean;
  /** Tag every line with a session id (HTTP mode). */
  session?: string;
  now?: () => Date;
}

export function createAuditLog(opts: AuditLogOptions = {}): AuditLog {
  const list: AuditEntry[] = [];
  const now = opts.now ?? (() => new Date());
  return {
    append(e) {
      const entry: AuditEntry = { ts: now().toISOString(), ...e, ...(opts.session ? { session: opts.session } : {}) };
      Object.freeze(entry);
      list.push(entry);
      const line = JSON.stringify(entry);
      if (opts.file) appendFileSync(opts.file, line + "\n");
      if (opts.stdout) process.stdout.write(`AUDIT ${line}\n`);
      return entry;
    },
    entries: () => list.slice(),
  };
}
