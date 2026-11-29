export interface DataStore {
  // Collection management
  collection<T>(name: string): Collection<T>;

  // Settings (JSON file-backed)
  getSetting<T>(key: string): Promise<T | undefined>;
  /**
   * Save a setting. A failed write is normally retried at shutdown; with `durable` it throws
   * instead and leaves the setting unchanged.
   */
  setSetting<T>(key: string, value: T, options?: { durable?: boolean }): Promise<void>;
  /** Save several settings in one write; `durable` as for `setSetting`. */
  setSettings(values: Record<string, unknown>, options?: { durable?: boolean }): Promise<void>;
  /**
   * True when saved settings may have been lost: they were missing at startup, or existed but
   * couldn't be read, or a collection saved before was missing or unreadable (remembered
   * across restarts), until `acknowledgeSettingsUnreadable`.
   */
  settingsUnreadable?(): boolean;
  acknowledgeSettingsUnreadable?(): void;
  /** Record that saved data couldn't be restored, as `settingsUnreadable` reports. */
  reportLoss?(): void;

  /** Write pending collection changes to disk now; throws when one can't be written. */
  flush?(): Promise<void>;

  // Lifecycle
  initialize(): Promise<void>;
  destroy(): Promise<void>;
}

export interface Collection<T> {
  findOne(id: string): Promise<T | undefined>;
  findMany(query: Query<T>): Promise<T[]>;
  insert(doc: T): Promise<T>;
  upsert(doc: T): Promise<T>;
  update(id: string, patch: Partial<T>): Promise<T>;
  remove(id: string): Promise<void>;
  observe(query: Query<T>): Observable<T[]>;
}

export interface Query<T> {
  selector?: Partial<Record<keyof T, unknown>>;
  sort?: Array<{ field: keyof T; direction: "asc" | "desc" }>;
  limit?: number;
}

export interface Observable<T> {
  subscribe(callback: (value: T) => void): Unsubscribe;
}

export type Unsubscribe = () => void;
