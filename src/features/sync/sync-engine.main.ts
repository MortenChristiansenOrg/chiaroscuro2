import { createHash, randomUUID } from "node:crypto";
import {
  type AppDataClient,
  AppDataError,
  type JsonValue,
  type RemoteEntry,
} from "./app-data-client.main";
import { jsonEqual, merge3 } from "./merge.main";
import type { SyncIssue } from "./sync.shared";

/** One kind of local data that syncs as one service document per item. */
export interface SyncSource {
  namespace: string;
  /** The user's name for an item, from whichever version is available. */
  describe(key: string, value: JsonValue | null): string;
  /**
   * Every local item this machine syncs, keyed like its service document. Throws when local
   * data can't be read. `previous` gives the version last synced for a key, for sources that
   * keep some properties as last synced instead of following every local change.
   */
  read(previous?: (key: string) => JsonValue | null): Map<string, JsonValue>;
  /**
   * Whether this machine syncs an item. Items it doesn't are only listed as available to add
   * (`getAvailable`), and an item that stops being synced keeps its local data but loses its
   * history, so its absence never reads as a removal. Every item is synced when omitted.
   */
  tracks?(key: string): boolean;
  /**
   * Check a version from another machine; throw a readable error when it can't be used.
   * `previous` is the last version this machine synced, even if it was since removed.
   */
  parse(key: string, value: JsonValue, previous: JsonValue | null): JsonValue;
  /**
   * Replace the local item (`null` removes it) and save it durably, or throw and leave it
   * unchanged. Throws `LocalChangedError` when the item no longer equals `expected`, so a
   * change made meanwhile is never overwritten.
   */
  apply(key: string, value: JsonValue | null, expected: JsonValue | null): Promise<void>;
  /**
   * Save local data that may still be waiting to be written, or throw. Called before an item
   * counts as synced without being applied, as when an earlier apply's save failed.
   */
  flush?(): Promise<void>;
}

export class LocalChangedError extends Error {
  constructor() {
    super("The item changed on this machine while it was syncing.");
    this.name = "LocalChangedError";
  }
}

class StoppedError extends Error {
  constructor() {
    super("Sync was disconnected.");
    this.name = "StoppedError";
  }
}

/** What this machine last agreed with the service about one item. */
export interface SyncRecord {
  revision: number;
  base: JsonValue | null;
  /** Fingerprint of the service's document at `revision`, exactly as the service sent it. */
  remote: string;
  /** The last version before a removal, so a recreated item keeps its identity. */
  known?: JsonValue;
}

export interface PersistedSyncState {
  /** Which service and key this history belongs to. */
  service: string;
  records: Record<string, SyncRecord>;
  lastSyncedAt?: number;
  /** Learned from the service refusing a write; keys can't gain write access later. */
  readOnly?: boolean;
  /** The service's history marker this history belongs to (see `checkHistory`). */
  marker?: string;
}

/** Errors about one item. Anything else, such as a rejected key, stops the whole run. */
function isItemError(error: unknown): error is AppDataError {
  return (
    error instanceof AppDataError &&
    [400, 404, 409, 413, 415].includes(error.status) &&
    error.code !== "REVISION_CONFLICT"
  );
}

function isConflict(error: unknown): boolean {
  return error instanceof AppDataError && error.code === "REVISION_CONFLICT";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/** Identifies a service document version as sent, before any parsing. */
function remoteFingerprint(entry: RemoteEntry | null): string {
  return fingerprint(entry ? [entry.deleted, entry.deleted ? null : entry.value] : null);
}

function readMarker(entry: RemoteEntry | null): string | undefined {
  const id =
    entry && !entry.deleted && typeof entry.value === "object" && entry.value !== null
      ? (entry.value as { id?: unknown }).id
      : undefined;
  return typeof id === "string" ? id : undefined;
}

/**
 * A document only this browser writes, holding a random id. A service that lost its data
 * (reset, restored, or another account behind the address) no longer has the id this
 * machine remembers, so its history no longer applies.
 */
const MARKER = { namespace: "meta", key: "history" } as const;

const MAX_ATTEMPTS = 3;

interface Conflict {
  /** The version both sides started from, and the last one synced, for checking a merge. */
  base: JsonValue | null;
  previous: JsonValue | null;
  local: JsonValue | null;
  remoteRevision: number;
  remoteValue: JsonValue | null;
  remote: string;
  version: string;
}

/**
 * Local-first sync of each source with its service namespace. Local data stays the source
 * of truth: a run uploads local changes, applies other machines' changes, merges edits to
 * different properties and leaves edits to the same property as conflicts for the user.
 * Callers run one `run` or `resolve` at a time.
 */
export class SyncEngine {
  private readonly issues = new Map<string, SyncIssue>();
  /** Local versions the service refused, so the same version isn't uploaded again each run. */
  private readonly refused = new Map<string, string>();
  /** Both versions of each conflict as the user is shown them. */
  private readonly conflicts = new Map<string, Conflict>();
  /** Service items this machine doesn't sync, per namespace, as of the last run. */
  private readonly available = new Map<string, Map<string, JsonValue>>();
  private stopped = false;
  /**
   * Items whose history `forgetUntracked` dropped since their tracking was last checked in the
   * current operation. A request or apply already under way then mustn't record them again.
   */
  private readonly dropped = new Set<string>();
  /** Local items as the last run read them (JSON; `null` when absent), by id. */
  private lastRead: Map<string, string> | undefined;
  /** Changes to history so far, and how many of them are saved. */
  private changes = 0;
  private savedChanges = 0;

  constructor(
    private readonly client: AppDataClient,
    private readonly sources: SyncSource[],
    readonly state: PersistedSyncState,
    private readonly persist: (state: PersistedSyncState) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  /** True once the key turned out to be read-only; local changes then stay on this machine. */
  get readOnly(): boolean {
    return this.state.readOnly === true;
  }

  /** Whether any local item differs from what was last synced, without asking the service. */
  hasLocalChanges(): boolean {
    // An item the last run already saw as it is now, such as one in conflict or one the service
    // refused, waits for the next scheduled run instead of starting one on every local event.
    const seen = (id: string, value: JsonValue | null) =>
      this.lastRead !== undefined && this.lastRead.get(id) === JSON.stringify(value);
    for (const source of this.sources) {
      const local = this.read(source);
      const prefix = `${source.namespace}/`;
      for (const [key, value] of local) {
        const id = prefix + key;
        if (!jsonEqual(value, this.state.records[id]?.base ?? null) && !seen(id, value))
          return true;
      }
      for (const id of Object.keys(this.state.records)) {
        if (!id.startsWith(prefix)) continue;
        const key = id.slice(prefix.length);
        // An item no longer synced here only loses its history, which can wait for a run.
        if (
          this.state.records[id]?.base !== null &&
          !local.has(key) &&
          this.tracks(source, key) &&
          !seen(id, null)
        )
          return true;
      }
    }
    return false;
  }

  /**
   * Forget the history of items their source no longer tracks, now rather than at the next run.
   * Tracking that is turned off and on again before a run would otherwise keep the old history,
   * and a change made meanwhile, such as a removal, would sync as if it had been tracked.
   * Returns whether anything was forgotten; `saveHistory` saves it.
   */
  forgetUntracked(): boolean {
    let forgot = false;
    for (const source of this.sources) {
      if (!source.tracks) continue;
      const prefix = `${source.namespace}/`;
      for (const id of [...Object.keys(this.state.records), ...this.issues.keys()]) {
        if (!id.startsWith(prefix) || this.tracks(source, id.slice(prefix.length))) continue;
        if (id in this.state.records) forgot = true;
        this.dropped.add(id);
        this.forget(id);
        this.clear(id);
      }
    }
    return forgot;
  }

  /** Save history if it changed; a failed save is retried after the next run. */
  async saveHistory(): Promise<void> {
    await this.save();
  }

  /** Disconnecting stops a run at its next step; nothing changes or saves after that. */
  stop() {
    this.stopped = true;
  }

  getIssues(): SyncIssue[] {
    return [...this.issues.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Items on the service this machine could start syncing, as of the last run. */
  getAvailable(namespace: string): { key: string; value: JsonValue }[] {
    return [...(this.available.get(namespace) ?? [])].map(([key, value]) => ({ key, value }));
  }

  private read(source: SyncSource): Map<string, JsonValue> {
    const prefix = `${source.namespace}/`;
    return source.read((key) => this.state.records[prefix + key]?.base ?? null);
  }

  /** Whether the source's local data is saved; otherwise the item waits, with an issue. */
  private async saved(
    source: SyncSource,
    id: string,
    label: string,
    kind: SyncIssue["kind"] = "not-applied",
  ): Promise<boolean> {
    try {
      await source.flush?.();
      return true;
    } catch (error) {
      this.issue(id, label, kind, message(error));
      return false;
    }
  }

  private valid(source: SyncSource, key: string, value: JsonValue, previous: JsonValue | null) {
    try {
      source.parse(key, value, previous);
      return true;
    } catch {
      return false;
    }
  }

  private tracks(source: SyncSource, key: string): boolean {
    return source.tracks?.(key) ?? true;
  }

  private guard() {
    if (this.stopped) throw new StoppedError();
  }

  /**
   * Sync every source once. `retryRefused` uploads items the service refused before even if
   * they haven't changed, as when the user asks, in case the service's limits changed.
   */
  async run(options: { retryRefused?: boolean } = {}): Promise<void> {
    this.dropped.clear();
    try {
      if (options.retryRefused) this.refused.clear();
      await this.checkHistory();
      let snapshot = await this.listAll();
      // A service reset while listing would mix two histories. Its documents are only
      // trusted once the marker is the same after reading them.
      if ((await this.currentMarker()) !== this.state.marker) {
        await this.checkHistory();
        snapshot = await this.listAll();
        if ((await this.currentMarker()) !== this.state.marker)
          throw new Error("The sync service changed while syncing. Sync tries again later.");
      }
      const lastRead = new Map<string, string>();
      this.lastRead = lastRead;
      for (const source of this.sources) {
        this.guard();
        const remote = snapshot.get(source.namespace) ?? new Map<string, RemoteEntry>();
        const local = this.read(source);
        for (const [key, value] of local)
          lastRead.set(`${source.namespace}/${key}`, JSON.stringify(value));
        const available = new Map<string, JsonValue>();
        const prefix = `${source.namespace}/`;
        const keys = new Set([
          ...local.keys(),
          ...remote.keys(),
          // Items with a history, and items with an issue but no history (refused uploads
          // of items that only ever existed here), so their state stays current.
          ...[...Object.keys(this.state.records), ...this.issues.keys()]
            .filter((id) => id.startsWith(prefix))
            .map((id) => id.slice(prefix.length)),
        ]);
        for (const key of keys) {
          if (!local.has(key)) lastRead.set(prefix + key, "null");
          if (!local.has(key) && !this.tracks(source, key)) {
            this.untracked(source, key, remote.get(key) ?? null, available);
            continue;
          }
          await this.reconcile(source, key, local.get(key) ?? null, remote.get(key) ?? null);
        }
        this.available.set(source.namespace, available);
      }
      this.state.lastSyncedAt = this.now();
    } catch (error) {
      if (!(error instanceof StoppedError)) throw error;
    } finally {
      // An idle run only moves the last-synced time, which isn't worth a disk write.
      await this.save();
    }
  }

  private async listAll(): Promise<Map<string, Map<string, RemoteEntry>>> {
    const snapshot = new Map<string, Map<string, RemoteEntry>>();
    for (const source of this.sources) {
      this.guard();
      const entries = await this.client.list(source.namespace);
      snapshot.set(source.namespace, new Map(entries.map((e) => [e.key, e])));
    }
    this.guard();
    return snapshot;
  }

  private async currentMarker(): Promise<string | undefined> {
    this.guard();
    const marker = readMarker(await this.client.get(MARKER.namespace, MARKER.key));
    this.guard();
    return marker;
  }

  /** Save history if it changed; a failed save is retried after the next run. */
  private async save() {
    if (this.stopped || this.changes === this.savedChanges) return;
    // History forgotten while the save is written, as when syncing is turned off, stays to save.
    const changes = this.changes;
    await this.persist(this.state);
    this.savedChanges = changes;
  }

  /**
   * Forget all history when the service's marker isn't the one this machine remembers, or
   * can't be confirmed. Returns the current marker, if any.
   */
  private async checkHistory(): Promise<string | undefined> {
    this.guard();
    const entry = await this.client.get(MARKER.namespace, MARKER.key);
    this.guard();
    let marker = readMarker(entry);
    if (marker === undefined) {
      // A missing marker means the service lost its data. Whatever happens next, history
      // from before can't be trusted, even if this machine can't create a new marker.
      this.forgetAll();
      if (this.readOnly) return undefined;
      const fresh = randomUUID();
      try {
        await this.client.put(MARKER.namespace, MARKER.key, { id: fresh }, entry?.revision ?? 0);
        marker = fresh;
      } catch (error) {
        if (error instanceof AppDataError && error.code === "READ_ONLY") {
          this.state.readOnly = true;
          this.changes++;
          return undefined;
        }
        // A service that refuses the marker still syncs, without history to trust.
        if (isItemError(error)) return undefined;
        if (!isConflict(error)) throw error;
        // Another machine created it first.
        marker = readMarker(await this.client.get(MARKER.namespace, MARKER.key));
        if (marker === undefined) throw error;
      }
      this.guard();
    }
    if (marker !== this.state.marker) {
      this.forgetAll();
      this.state.marker = marker;
      this.changes++;
    }
    return marker;
  }

  /** First-sync rules apply to every item from here: nothing is removed anywhere. */
  private forgetAll() {
    if (this.state.marker === undefined && !Object.keys(this.state.records).length) return;
    this.state.records = {};
    this.state.marker = undefined;
    this.issues.clear();
    this.refused.clear();
    this.conflicts.clear();
    this.available.clear();
    this.changes++;
  }

  /**
   * An item this machine doesn't sync: forget its history, so it can't read as removed here,
   * and list it as available to add if the service has a usable version.
   */
  private untracked(
    source: SyncSource,
    key: string,
    remote: RemoteEntry | null,
    available: Map<string, JsonValue>,
  ) {
    const id = `${source.namespace}/${key}`;
    this.forget(id);
    this.clear(id);
    if (!remote || remote.deleted) return;
    try {
      available.set(key, source.parse(key, remote.value as JsonValue, null));
    } catch {
      // Not usable here, so not offered.
    }
  }

  /**
   * Start syncing an item that so far exists only on the service: apply the service's version
   * locally, which creates the item, and remember it as synced.
   */
  async add(namespace: string, key: string): Promise<void> {
    this.dropped.clear();
    const { source } = this.locate(`${namespace}/${key}`);
    const id = `${namespace}/${key}`;
    if ((await this.currentMarker()) !== this.state.marker)
      throw new Error("The sync service changed. Try again after the next sync.");
    const remote = await this.client.get(namespace, key);
    this.guard();
    if (!remote || remote.deleted) {
      this.available.get(namespace)?.delete(key);
      throw new Error("It's no longer on the sync service.");
    }
    const value = source.parse(key, remote.value as JsonValue, null);
    try {
      await source.apply(key, value, null);
    } catch (error) {
      if (error instanceof LocalChangedError) throw new Error("It's already on this machine.");
      throw error;
    }
    this.available.get(namespace)?.delete(key);
    this.record(id, remote.revision, value, remoteFingerprint(remote));
    this.clear(id);
    await this.save();
  }

  /**
   * Settle a conflict by keeping one machine's version everywhere. `version` identifies the
   * conflict the user saw; the choice is refused if either version changed since then.
   */
  async resolve(
    id: string,
    keep: "this-machine" | "other-machine",
    version: string,
  ): Promise<void> {
    this.dropped.clear();
    const seen = this.conflicts.get(id);
    if (!seen) throw new Error("This conflict was already resolved.");
    const changed = () => new Error("It changed again while you were choosing. Review it again.");
    if (seen.version !== version) throw changed();
    const { source, key } = this.locate(id);
    // A service reset since the conflict was shown makes both versions meaningless.
    if ((await this.currentMarker()) !== this.state.marker) throw changed();
    const remote = await this.client.get(source.namespace, key);
    this.guard();
    if (
      (remote?.revision ?? 0) !== seen.remoteRevision ||
      remoteFingerprint(remote) !== seen.remote
    )
      throw changed();
    const local = this.read(source).get(key) ?? null;
    if (local === null && !this.tracks(source, key)) {
      this.clear(id);
      this.forget(id);
      await this.save();
      throw new Error("It no longer syncs on this machine.");
    }
    if (!jsonEqual(local, seen.local)) throw changed();
    // The chosen version wins where both changed the same thing; what only the other side
    // changed is kept, unless together they don't make a valid version.
    const chosen = keep === "this-machine" ? local : seen.remoteValue;
    const combined = merge3(
      seen.base ?? undefined,
      local,
      seen.remoteValue,
      keep === "this-machine" ? "local" : "remote",
    );
    const value =
      combined.merged &&
      combined.value !== undefined &&
      this.valid(source, key, combined.value as JsonValue, seen.previous)
        ? (combined.value as JsonValue)
        : chosen;
    try {
      if (!jsonEqual(value, local)) await source.apply(key, value, local);
      // Only a saved version settles the conflict; otherwise it stays to be chosen again.
      await source.flush?.();
      // Disconnected meanwhile: nothing more happens.
      this.guard();
      // Stopped syncing here meanwhile: nothing uploads, and its history goes. Checked last
      // before uploading, with nothing to wait for in between.
      if (!this.tracks(source, key)) {
        this.forget(id);
        this.clear(id);
        await this.save();
        return;
      }
      this.dropped.delete(id);
      if (jsonEqual(value, seen.remoteValue))
        this.record(id, seen.remoteRevision, seen.remoteValue, seen.remote);
      else if (value !== null) {
        const entry = await this.client.put(source.namespace, key, value, seen.remoteRevision);
        this.record(id, entry.revision, value, remoteFingerprint(entry));
      } else if (seen.remoteValue !== null) {
        const entry = await this.client.remove(source.namespace, key, seen.remoteRevision);
        this.record(id, entry.revision, null, remoteFingerprint(entry));
      } else this.record(id, seen.remoteRevision, null, seen.remote);
    } catch (error) {
      await this.save();
      if (error instanceof LocalChangedError || isConflict(error)) throw changed();
      throw error;
    }
    // Settled, even if saving history fails below: that save is retried after the next run.
    this.clear(id);
    await this.save();
  }

  private locate(id: string): { source: SyncSource; key: string } {
    const slash = id.indexOf("/");
    const source = this.sources.find((s) => s.namespace === id.slice(0, slash));
    if (!source || slash < 0) throw new Error("Unknown sync item.");
    return { source, key: id.slice(slash + 1) };
  }

  private async reconcile(
    source: SyncSource,
    key: string,
    local: JsonValue | null,
    remote: RemoteEntry | null,
    attempt = 1,
  ): Promise<void> {
    this.guard();
    const id = `${source.namespace}/${key}`;
    // Stopped syncing here since the run read it, as when retrying after another machine
    // wrote first: neither its last version nor its absence syncs.
    if (!this.tracks(source, key)) {
      this.forget(id);
      this.clear(id);
      return;
    }
    // Tracked again since an earlier forget: from here on it syncs like a first sync.
    this.dropped.delete(id);
    let record: SyncRecord | undefined = this.state.records[id];
    const previous = record?.base ?? record?.known ?? null;
    let remoteValue: JsonValue | null = null;
    if (remote && !remote.deleted) {
      try {
        // A live document holding JSON null is invalid, not a removal.
        remoteValue = source.parse(key, remote.value as JsonValue, previous);
      } catch (error) {
        this.issue(id, source.describe(key, local ?? previous), "not-applied", message(error));
        return;
      }
    }
    const remoteRaw = remoteFingerprint(remote);
    // The service never forgets a document, lowers its revision or changes it without a new
    // revision. If that seems to happen (a restored backup, another account behind the same
    // address), what this machine remembers no longer applies: treat the item like a first
    // sync, which never removes anything.
    if (
      record &&
      record.revision > 0 &&
      (remote === null ||
        remote.revision < record.revision ||
        (remote.revision === record.revision && remoteRaw !== record.remote))
    ) {
      this.forget(id);
      record = undefined;
    }
    const base = record?.base ?? null;
    const remoteRevision = remote?.revision ?? 0;
    const label = source.describe(key, local ?? remoteValue ?? base);
    const remoteChanged = remoteRevision !== (record?.revision ?? 0);
    const localChanged = !jsonEqual(local, base);

    if (!remoteChanged && !localChanged) {
      this.clear(id);
      if (remoteRevision === 0 && base === null) this.forget(id);
      return;
    }
    if (!localChanged)
      return this.download(source, key, remoteRevision, remoteValue, remoteRaw, local);
    // Changed only here, or new here and never on the service.
    if (!remoteChanged || remote === null)
      return this.upload(source, key, local, remote, label, attempt);
    if (jsonEqual(local, remoteValue)) {
      // Possibly applied by an earlier run whose save failed; synced only once saved.
      if (!(await this.saved(source, id, label))) return;
      this.record(id, remoteRevision, remoteValue, remoteRaw);
      this.clear(id);
      return;
    }
    if (local !== null && remoteValue !== null) {
      const result = merge3(base ?? undefined, local, remoteValue);
      // Two valid versions can combine into an invalid one, such as two folders each moved
      // into the other. That is a conflict.
      if (result.merged && this.valid(source, key, result.value as JsonValue, previous)) {
        const merged = result.value as JsonValue;
        if (!jsonEqual(merged, local)) {
          try {
            this.guard();
            await source.apply(key, merged, local);
          } catch (error) {
            if (error instanceof StoppedError) throw error;
            if (!(error instanceof LocalChangedError))
              this.issue(id, label, "not-applied", message(error));
            return;
          }
        }
        this.record(id, remoteRevision, remoteValue, remoteRaw);
        if (jsonEqual(merged, remoteValue)) this.clear(id);
        else await this.upload(source, key, merged, remote, label, attempt);
        return;
      }
    }
    // Names both versions as shown, and this connection's history, so a choice can't apply
    // to anything else.
    const version = fingerprint([this.state.marker, remoteRevision, remoteRaw, local]);
    this.conflicts.set(id, {
      base,
      previous,
      local,
      remoteRevision,
      remoteValue,
      remote: remoteRaw,
      version,
    });
    this.issue(
      id,
      label,
      "conflict",
      local === null
        ? "Removed on this machine and changed on another."
        : remoteValue === null
          ? base === null
            ? // Never synced here: it may be an old copy of something removed on purpose.
              "Still on this machine, but removed on another."
            : "Changed on this machine and removed on another."
          : "Changed on this machine and on another.",
      version,
    );
  }

  private async download(
    source: SyncSource,
    key: string,
    revision: number,
    value: JsonValue | null,
    raw: string,
    expected: JsonValue | null,
  ): Promise<void> {
    const id = `${source.namespace}/${key}`;
    try {
      this.guard();
      if (!jsonEqual(value, expected)) await source.apply(key, value, expected);
      // Already the same here, possibly applied by a run whose save failed.
      else await source.flush?.();
    } catch (error) {
      if (error instanceof StoppedError) throw error;
      // A change made here meanwhile is reconciled on the next run.
      if (!(error instanceof LocalChangedError))
        this.issue(id, source.describe(key, value ?? expected), "not-applied", message(error));
      return;
    }
    this.record(id, revision, value, raw);
    this.clear(id);
  }

  private async upload(
    source: SyncSource,
    key: string,
    value: JsonValue | null,
    remote: RemoteEntry | null,
    label: string,
    attempt: number,
  ): Promise<void> {
    const id = `${source.namespace}/${key}`;
    const revision = remote?.revision ?? 0;
    if (value === null && (remote === null || remote.deleted)) {
      this.record(id, revision, null, remoteFingerprint(remote));
      if (revision === 0) this.forget(id);
      this.clear(id);
      return;
    }
    if (this.readOnly) return;
    const sent = JSON.stringify(value);
    if (this.refused.get(id) === sent) return;
    // Only a saved version uploads: after a crash, an unsaved one would read as edits undone.
    if (!(await this.saved(source, id, label, "not-uploaded"))) return;
    // Stopped syncing here while earlier items synced, or while saving.
    if (!this.tracks(source, key)) return;
    // Changed here since the run read it, including recreated after a removal: sending the
    // older version, even briefly, would be wrong. The next run uploads the current one.
    if (!jsonEqual(this.read(source).get(key) ?? null, value)) return;
    try {
      this.guard();
      const entry =
        value === null
          ? await this.client.remove(source.namespace, key, revision)
          : await this.client.put(source.namespace, key, value, revision);
      this.record(id, entry.revision, value, remoteFingerprint(entry));
      this.clear(id);
    } catch (error) {
      if (error instanceof StoppedError) throw error;
      if (isConflict(error)) {
        // Another machine wrote first: reconcile with its version. An item that keeps
        // changing waits for the next run instead of holding up the others.
        if (attempt >= MAX_ATTEMPTS) return;
        this.guard();
        const fresh = await this.client.get(source.namespace, key);
        this.guard();
        const local = this.read(source).get(key) ?? null;
        return this.reconcile(source, key, local, fresh, attempt + 1);
      }
      if (error instanceof AppDataError && error.code === "READ_ONLY") {
        this.state.readOnly = true;
        this.changes++;
        return;
      }
      if (!isItemError(error)) throw error;
      this.refused.set(id, sent);
      this.issue(
        id,
        label,
        error.status === 413 ? "too-large" : "not-uploaded",
        error.status === 413
          ? `Too large to sync. The service says: “${error.message}” It stays on this machine.`
          : `The service refused it: “${error.message}” It stays on this machine.`,
      );
    }
  }

  private record(id: string, revision: number, base: JsonValue | null, remote: string) {
    this.guard();
    // Stopped syncing while this operation waited: syncing it again starts like a first sync.
    if (this.dropped.has(id)) return;
    const current = this.state.records[id];
    if (
      current?.revision === revision &&
      current.remote === remote &&
      jsonEqual(current.base, base)
    )
      return;
    const known = base === null ? (current?.base ?? current?.known) : undefined;
    this.state.records[id] = { revision, base, remote, ...(known != null ? { known } : {}) };
    this.changes++;
  }

  private forget(id: string) {
    if (!(id in this.state.records)) return;
    delete this.state.records[id];
    this.changes++;
  }

  private issue(
    id: string,
    label: string,
    kind: SyncIssue["kind"],
    text: string,
    version?: string,
  ) {
    if (kind !== "conflict") this.conflicts.delete(id);
    if (kind !== "too-large" && kind !== "not-uploaded") this.refused.delete(id);
    this.issues.set(id, { id, label, kind, message: text, ...(version ? { version } : {}) });
  }

  private clear(id: string) {
    this.issues.delete(id);
    this.refused.delete(id);
    this.conflicts.delete(id);
  }
}
