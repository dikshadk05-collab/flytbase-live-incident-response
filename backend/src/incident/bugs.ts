import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  INCIDENT_BUG_KEYS,
  defaultIncidentBugs,
  isIncidentBugKey,
  type IncidentBugFlags,
  type IncidentBugKey,
} from '@cockpit/protocol';

export class BugConfigError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BugConfigError';
  }
}

export type BugListener = (flags: IncidentBugFlags) => void;

/**
 * Runtime QA bug flags. Held in memory, persisted to a JSON file (every flag
 * false by default) and announced to subscribers on every change.
 * Pass `null` as the file to keep the flags in memory only.
 */
export class BugConfig {
  private flags: IncidentBugFlags = defaultIncidentBugs();
  private readonly listeners = new Set<BugListener>();

  constructor(readonly file: string | null = null) {
    this.load();
  }

  get(): IncidentBugFlags {
    return { ...this.flags };
  }

  isEnabled(key: IncidentBugKey): boolean {
    return this.flags[key] === true;
  }

  /**
   * Merge a partial `{ KEY: boolean }` map into the flags. The whole patch is
   * validated first so a bad entry never leaves the flags half-updated.
   */
  update(patch: unknown): IncidentBugFlags {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new BugConfigError('bugs must be an object of { BUG_KEY: boolean }');
    }
    const entries = Object.entries(patch as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (!isIncidentBugKey(key)) throw new BugConfigError(`unknown bug flag: ${key}`);
      if (typeof value !== 'boolean') throw new BugConfigError(`bug flag ${key} must be a boolean`);
    }
    const next = { ...this.flags };
    for (const [key, value] of entries) next[key as IncidentBugKey] = value as boolean;
    this.flags = next;
    this.persist();
    this.notify();
    return this.get();
  }

  reset(): IncidentBugFlags {
    this.flags = defaultIncidentBugs();
    this.persist();
    this.notify();
    return this.get();
  }

  subscribe(listener: BugListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    const snapshot = this.get();
    for (const listener of this.listeners) listener(snapshot);
  }

  private load(): void {
    if (!this.file) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      return; // First run: nothing persisted yet.
    }
    try {
      const parsed = JSON.parse(raw) as { bugs?: unknown } | null;
      const source = parsed && typeof parsed === 'object' && parsed.bugs && typeof parsed.bugs === 'object'
        ? parsed.bugs as Record<string, unknown>
        : (parsed as Record<string, unknown> | null) ?? {};
      for (const key of INCIDENT_BUG_KEYS) {
        if (typeof source[key] === 'boolean') this.flags[key] = source[key] as boolean;
      }
    } catch {
      console.warn(`[backend] ignoring unreadable bug config ${this.file}`);
    }
  }

  private persist(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, `${JSON.stringify({ bugs: this.flags }, null, 2)}\n`, 'utf8');
    } catch (error) {
      // Flags stay active in memory even if the disk is read-only.
      console.warn(`[backend] could not persist bug config: ${(error as Error).message}`);
    }
  }
}
