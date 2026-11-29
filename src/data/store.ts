import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MemoryCollection } from "./memory-store";
import type { Collection, DataStore, Query } from "./types";

const FLUSH_DELAY_MS = 100;

class JsonCollection<T> extends MemoryCollection<T> {
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** An unreadable file that couldn't be moved aside yet; saving would destroy it. */
  private unreadable: string | undefined;

  /**
   * `existedBefore` says whether this collection was saved before, so a missing file means it
   * was lost. A lost or unreadable file is reported with `onLoss`, so sync doesn't read its
   * documents as removed; an unreadable one is kept aside for recovery.
   */
  constructor(
    private filePath: string,
    existedBefore: boolean,
    private hooks: { onLoss: () => void; onWritten: () => void },
  ) {
    super();

    // Load existing data from disk
    if (fs.existsSync(filePath)) {
      try {
        const data: unknown = JSON.parse(fs.readFileSync(filePath, "utf-8"));
        const ids = new Set<string>();
        if (
          !Array.isArray(data) ||
          !data.every((row) => {
            const id = typeof row === "object" && row !== null ? (row as { id?: unknown }).id : 0;
            if (typeof id !== "string" || !id || ids.has(id)) return false;
            ids.add(id);
            return true;
          })
        )
          // A row that would be skipped reads as removed, so the whole file counts as lost.
          throw new Error("A collection must be a JSON array of documents with ids.");
        this._loadDocs(data as T[]);
      } catch (error) {
        console.error(`Failed to read ${filePath}; starting empty:`, error);
        hooks.onLoss();
        this.unreadable = filePath;
        this.quarantine();
      }
    } else if (existedBefore) {
      hooks.onLoss();
    }

    // Schedule flush on any mutation
    this.onMutate = () => this.scheduleFlush();
  }

  /** Keep the unreadable file for recovery; until then, nothing is saved over it. */
  private quarantine(): boolean {
    if (!this.unreadable) return true;
    try {
      renameWithRetry(
        this.unreadable,
        `${this.unreadable}.unreadable-${Date.now()}-${randomUUID().slice(0, 8)}`,
      );
    } catch (renameError) {
      // Gone already, so nothing is left to protect.
      if ((renameError as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`Failed to keep the unreadable ${this.unreadable}:`, renameError);
        return false;
      }
    }
    this.unreadable = undefined;
    return true;
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) return;
    this.dirty = true;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, FLUSH_DELAY_MS);
  }

  /** Written since it was last flushed to disk. */
  private unsynced = false;

  /**
   * Write pending changes now. A failed write is retried later; `rethrow` also reports it.
   * Routine saves don't wait for the disk; `durable` does, also for what they wrote.
   */
  flush(options?: { rethrow?: boolean; durable?: boolean }): void {
    const durable = options?.durable ?? false;
    if (!this.dirty && !(durable && this.unsynced)) return;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    try {
      if (!this.quarantine())
        throw new Error(`${this.filePath} isn't saved while its unreadable copy is kept.`);
      saveFile(this.filePath, JSON.stringify(this._getAllDocs()), durable);
      this.dirty = false;
      this.unsynced = !durable;
      this.hooks.onWritten();
    } catch (err) {
      this.scheduleFlush();
      console.error(`Failed to flush ${this.filePath}:`, err);
      if (options?.rethrow) throw err;
    }
  }
}

/**
 * Write a complete copy, flush it to disk and swap it in, so neither a crash nor a power loss
 * leaves half a file. That blocks for longer, and on Windows a scanner holding the new file
 * can make the swap wait, so routine saves (`durable` false) write the file directly: a file
 * a crash leaves half written is caught when loading as lost data and kept aside.
 */
function saveFile(filePath: string, text: string, durable = true) {
  if (!durable) {
    fs.writeFileSync(filePath, text);
    return;
  }
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const fd = fs.openSync(temp, "w");
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(temp, filePath);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  syncDirectory(path.dirname(filePath));
}

/**
 * Flush a folder's entries to disk, so a file just renamed into it survives a power loss.
 * Windows can't open a folder for this. The rename has happened by then, so a file system
 * that refuses only costs that protection; it's logged rather than reported as a failed save.
 */
function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  try {
    const fd = fs.openSync(directory, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    console.error(`Failed to flush ${directory} to disk:`, error);
  }
}

/** Names of the collections saved at least once, one per line. */
const COLLECTIONS_MANIFEST = "collections.manifest";

/** Present while settings that couldn't be read at startup haven't been dealt with. */
const UNREADABLE_MARKER = "settings.unreadable";

/** Windows reports these while another process, such as a virus scanner, holds the file. */
const TRANSIENT_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);

function pause(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Rename, retrying briefly while the file is held by someone else. */
function renameWithRetry(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 5 || !TRANSIENT_RENAME_ERRORS.has(code)) throw error;
      pause(20 * attempt);
    }
  }
}

export class JsonDataStore implements DataStore {
  private collections = new Map<string, JsonCollection<unknown>>();
  private settings: Record<string, unknown> = {};
  private settingsPath: string;
  private dirty = false;
  /** Set when an unreadable settings file couldn't be moved aside; saving would destroy it. */
  private frozen = false;
  /**
   * Settings were unreadable or missing at startup, so they may have been lost. Kept in
   * memory too, in case the marker file couldn't be written.
   */
  private lost = false;

  /** Collections saved at least once, read from the manifest. */
  private saved = new Set<string>();

  constructor(private dataDir: string) {
    this.settingsPath = path.join(dataDir, "settings.json");
  }

  /** Known collections: those in the manifest, and any collection file there is now. */
  private readManifest() {
    let listed: string[] = [];
    try {
      const text = fs.readFileSync(path.join(this.dataDir, COLLECTIONS_MANIFEST), "utf-8");
      listed = text.split("\n").filter(Boolean);
    } catch {
      // None yet.
    }
    this.saved = new Set(listed);
    for (const file of fs.readdirSync(this.dataDir))
      if (file.endsWith(".json") && file !== "settings.json") this.markSaved(file.slice(0, -5));
  }

  /** Whether the manifest lacks a collection that was saved, so it must be written again. */
  private manifestPending = false;

  private markSaved(name: string) {
    if (this.saved.has(name) && !this.manifestPending) return;
    this.saved.add(name);
    try {
      this.writeManifest();
    } catch (error) {
      console.error("Failed to record a saved collection:", error);
    }
  }

  /** Throws when it can't be written; it is written again with the next save or flush. */
  private writeManifest() {
    this.manifestPending = true;
    saveFile(
      path.join(this.dataDir, COLLECTIONS_MANIFEST),
      `${[...this.saved].join("\n")}\n`,
    );
    this.manifestPending = false;
  }

  async initialize(): Promise<void> {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.readManifest();
    // Missing (or a link to nothing) is normal on first start, but may also mean the file was
    // deleted; those who depend on it treat both alike.
    if (!fs.existsSync(this.settingsPath)) {
      this.recordLoss();
      return;
    }
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.settingsPath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new Error("Settings must be a JSON object.");
      this.settings = parsed as Record<string, unknown>;
    } catch (error) {
      console.error("Failed to read settings; starting with defaults:", error);
      this.settings = {};
      this.recordLoss();
      this.quarantine();
    }
  }

  /**
   * Record the possible loss before anything else, so it's still known after a crash or
   * restart (when the next save has recreated the file) until whoever depends on it (sync)
   * has dealt with it.
   */
  private recordLoss() {
    this.lost = true;
    try {
      fs.writeFileSync(path.join(this.dataDir, UNREADABLE_MARKER), new Date().toISOString());
    } catch (markerError) {
      console.error("Failed to record that settings may have been lost:", markerError);
    }
  }

  /** Keep the unreadable file for recovery instead of overwriting it with the next save. */
  private quarantine() {
    try {
      renameWithRetry(
        this.settingsPath,
        `${this.settingsPath}.unreadable-${Date.now()}-${randomUUID().slice(0, 8)}`,
      );
      this.frozen = false;
    } catch (renameError) {
      // Gone already, so nothing is left to protect.
      if ((renameError as NodeJS.ErrnoException).code === "ENOENT") {
        this.frozen = false;
        return;
      }
      console.error(
        "Failed to keep the unreadable settings file; not saving settings:",
        renameError,
      );
      this.frozen = true;
    }
  }

  async destroy(): Promise<void> {
    // Synchronous final flush of all collections
    for (const col of this.collections.values()) {
      col.flush({ durable: true });
    }
    if (this.dirty) {
      try {
        this.write(this.settings);
        this.dirty = false;
      } catch (err) {
        console.error("Failed to flush settings on destroy:", err);
      }
    }
  }

  async flush(): Promise<void> {
    for (const col of this.collections.values()) col.flush({ rethrow: true, durable: true });
    if (this.manifestPending) this.writeManifest();
  }

  collection<T>(name: string): Collection<T> {
    if (name === "settings") throw new Error(`Collection name "settings" is reserved`);
    if (!name || /[/\\]|\.\./.test(name)) {
      throw new Error(`Invalid collection name: "${name}"`);
    }
    if (!this.collections.has(name)) {
      const filePath = path.join(this.dataDir, `${name}.json`);
      this.collections.set(
        name,
        new JsonCollection<unknown>(filePath, this.saved.has(name), {
          // Lost local data reads as removals to sync, which forgets its history instead.
          onLoss: () => this.recordLoss(),
          onWritten: () => this.markSaved(name),
        }),
      );
    }
    return this.collections.get(name) as unknown as Collection<T>;
  }

  async getSetting<T>(key: string): Promise<T | undefined> {
    return this.settings[key] as T | undefined;
  }

  reportLoss(): void {
    this.recordLoss();
  }

  settingsUnreadable(): boolean {
    return this.lost || fs.existsSync(path.join(this.dataDir, UNREADABLE_MARKER));
  }

  acknowledgeSettingsUnreadable(): void {
    fs.rmSync(path.join(this.dataDir, UNREADABLE_MARKER), { force: true });
    this.lost = false;
  }

  /**
   * Write a complete copy, flush it to disk and swap it in, so neither a failure nor a crash
   * leaves a partly written file.
   */
  private write(settings: Record<string, unknown>, options?: { durable?: boolean }) {
    if (this.frozen) this.quarantine();
    if (this.frozen) throw new Error("Settings aren't saved while an unreadable copy is kept.");
    const text = JSON.stringify(settings, null, 2);
    const temp = `${this.settingsPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      const fd = fs.openSync(temp, "w");
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      renameWithRetry(temp, this.settingsPath);
      syncDirectory(this.dataDir);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      const code = (error as NodeJS.ErrnoException).code ?? "";
      // Ordinary saves still land when the file stays held, as they did before; only writes
      // that must not be half done refuse.
      if (options?.durable || !TRANSIENT_RENAME_ERRORS.has(code)) throw error;
      fs.writeFileSync(this.settingsPath, text);
    }
  }

  async setSetting<T>(key: string, value: T, options?: { durable?: boolean }): Promise<void> {
    await this.setSettings({ [key]: value }, options);
  }

  async setSettings(
    values: Record<string, unknown>,
    options?: { durable?: boolean },
  ): Promise<void> {
    if (options?.durable) {
      const next = { ...this.settings, ...values };
      this.write(next, { durable: true });
      this.settings = next;
      this.dirty = false;
      return;
    }
    Object.assign(this.settings, values);
    this.dirty = true;
    try {
      this.write(this.settings);
      this.dirty = false;
    } catch (err) {
      // dirty remains true; destroy() will retry on shutdown
      console.error("Failed to write settings:", err);
    }
  }
}

export function createDataStore(dataDir: string): DataStore {
  return new JsonDataStore(dataDir);
}
