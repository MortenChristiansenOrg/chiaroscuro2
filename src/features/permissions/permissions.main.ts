import type { CommandBus } from "../../bus/command-bus";
import type { EventBus } from "../../bus/event-bus";
import type { DataStore } from "../../data/types";
import type { Platform } from "../../platform/types";
import { defineFeature } from "../../shared/define-feature";
import { logError } from "../../shared/log";
import type { TabId } from "../../shared/types";
import { PermissionSyncSettingsSchema } from "./permissions.contracts";
import {
  DEFAULT_PERMISSION_SYNC_SETTINGS,
  type GlobalPermissions,
  getPermissionInfo,
  PERMISSION_INFO,
  PERMISSIONS_CHANGED,
  PERMISSIONS_GET_DOMAIN,
  PERMISSIONS_GET_GLOBAL,
  PERMISSIONS_GET_SYNC,
  PERMISSIONS_GLOBAL_CHANGED,
  PERMISSIONS_RESET_GLOBAL,
  PERMISSIONS_REVOKE,
  PERMISSIONS_SET,
  PERMISSIONS_SET_DOMAIN_SYNC,
  PERMISSIONS_SET_GLOBAL,
  PERMISSIONS_SET_SYNC,
  PERMISSIONS_SYNC_CHANGED,
  type PermissionDecision,
  type PermissionSyncSettings,
  type PermissionsCommands,
  type PermissionsEvents,
} from "./permissions.shared";

type AllCommands = PermissionsCommands;
type AllEvents = PermissionsEvents;

export interface PermissionsDeps {
  commands: CommandBus<AllCommands>;
  events: EventBus<AllEvents>;
  platform: Platform;
  dataStore: DataStore;
}

const GLOBAL_SETTINGS_KEY = "permissions-global-decisions";
let globalDecisions = new Map<string, PermissionDecision>();

const SETTINGS_KEY = "permissions-decisions";

/** Device-type permissions that map to device selection handlers. */
const DEVICE_PERMISSIONS = new Set(["usb", "serial", "hid", "bluetooth"]);

// domain → (permission → decision)
let decisions = new Map<string, Map<string, PermissionDecision>>();

/** Changes per domain decision, so a failed sync save puts back only what wasn't edited since. */
const decisionEdits = new Map<string, number>();

const SYNC_SETTINGS_KEY = "permissions-sync";
let syncSettings: PermissionSyncSettings = structuredClone(DEFAULT_PERMISSION_SYNC_SETTINGS);

/** Saved choices are read in `start`; sync must not read their absence before as removals. */
let loaded = false;

// Global and sync-setting writes each take turns, so rapid changes can't persist an older
// snapshot last, and a synced global choice applies only to the version it was checked against.
let globalWrite: Promise<unknown> = Promise.resolve();
let syncWrite: Promise<unknown> = Promise.resolve();

function queueGlobal<T>(operation: () => Promise<T>): Promise<T> {
  const write = globalWrite.then(operation);
  globalWrite = write.catch(() => {});
  return write;
}

let deps: PermissionsDeps;

function getDomainFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname;
    }
  } catch {
    // not a valid URL
  }
  return null;
}

function getDecision(domain: string, permission: string): PermissionDecision | undefined {
  return globalDecisions.get(permission) ?? decisions.get(domain)?.get(permission);
}

function getGlobalPermissions(): GlobalPermissions {
  return {
    permissions: Object.fromEntries(globalDecisions),
    availablePermissions: [
      ...new Set([
        ...Object.keys(PERMISSION_INFO),
        ...globalDecisions.keys(),
        ...[...decisions.values()].flatMap((perms) => [...perms.keys()]),
      ]),
    ],
  };
}

function editKey(domain: string, permission: string): string {
  return `${domain}\n${permission}`;
}

function countEdit(domain: string, permission: string): number {
  const count = (decisionEdits.get(editKey(domain, permission)) ?? 0) + 1;
  decisionEdits.set(editKey(domain, permission), count);
  return count;
}

function setDecision(domain: string, permission: string, decision: PermissionDecision): void {
  countEdit(domain, permission);
  let domainMap = decisions.get(domain);
  if (!domainMap) {
    domainMap = new Map();
    decisions.set(domain, domainMap);
  }
  domainMap.set(permission, decision);
}

function removeDecision(domain: string, permission: string): void {
  countEdit(domain, permission);
  const domainMap = decisions.get(domain);
  if (!domainMap) return;
  domainMap.delete(permission);
  if (domainMap.size === 0) decisions.delete(domain);
}

function getDomainPermissions(domain: string): Record<string, PermissionDecision> {
  const domainMap = decisions.get(domain);
  if (!domainMap) return {};
  return Object.fromEntries(domainMap);
}

function serializedDecisions(): Record<string, Record<string, PermissionDecision>> {
  const serializable: Record<string, Record<string, PermissionDecision>> = {};
  for (const [domain, domainMap] of decisions) {
    serializable[domain] = Object.fromEntries(domainMap);
  }
  return serializable;
}

async function persistDecisions(): Promise<void> {
  try {
    await deps.dataStore.setSetting(SETTINGS_KEY, serializedDecisions());
  } catch (error) {
    console.error("Failed to persist permission decisions", error);
  }
}

function emitChanged(domain: string): void {
  deps.events.emit(PERMISSIONS_CHANGED, {
    domain,
    permissions: getDomainPermissions(domain),
  });
}

// ── Media permission normalization ────────────────────────────────

/** Normalize Electron's `media` permission into `camera`/`microphone` keys. */
function normalizeMediaKeys(mediaTypes?: string[]): string[] {
  if (!mediaTypes || mediaTypes.length === 0) return ["camera", "microphone"];
  const keys: string[] = [];
  if (mediaTypes.includes("video")) keys.push("camera");
  if (mediaTypes.includes("audio")) keys.push("microphone");
  return keys.length > 0 ? keys : ["camera", "microphone"];
}

/** Build the prompt label for one or more media keys. */
function mediaLabel(keys: string[]): string {
  if (keys.length >= 2) return "Camera & Microphone";
  return keys[0] ? getPermissionInfo(keys[0]).label : "Camera & Microphone";
}

// ── Sync access ───────────────────────────────────────────────────

function requireLoaded(): void {
  if (!loaded) throw new Error("Permission choices haven't loaded yet.");
}

/** Which permission choices sync, as set on this machine. */
export function getPermissionSyncSettings(): PermissionSyncSettings {
  return structuredClone(syncSettings);
}

/** Every global permission choice. Throws until saved choices have loaded. */
export function listGlobalDecisions(): Map<string, PermissionDecision> {
  requireLoaded();
  return new Map(globalDecisions);
}

/** Every domain's permission decisions. Throws until saved decisions have loaded. */
export function listDomainDecisions(): Map<string, Map<string, PermissionDecision>> {
  requireLoaded();
  return new Map([...decisions].map(([domain, perms]) => [domain, new Map(perms)]));
}

/**
 * Replace a global choice with another machine's version (`null` removes it) and save it
 * durably. Returns false, changing nothing, when `isCurrent` rejects the local choice at the
 * moment it would change; throws, changing nothing, when saving fails.
 */
export function applySyncedGlobalDecision(
  permission: string,
  decision: PermissionDecision | null,
  isCurrent: (current: PermissionDecision | null) => boolean,
): Promise<boolean> {
  return queueGlobal(async () => {
    requireLoaded();
    if (!isCurrent(globalDecisions.get(permission) ?? null)) return false;
    const next = new Map(globalDecisions);
    if (decision) next.set(permission, decision);
    else next.delete(permission);
    try {
      await deps.dataStore.setSetting(GLOBAL_SETTINGS_KEY, Object.fromEntries(next), {
        durable: true,
      });
    } catch (error) {
      throw new Error(
        `The global ${getPermissionInfo(permission).label} choice couldn't be saved.`,
        {
          cause: error,
        },
      );
    }
    globalDecisions = next;
    deps.events.emit(PERMISSIONS_GLOBAL_CHANGED, getGlobalPermissions());
    return true;
  });
}

/**
 * Replace a domain decision with another machine's version (`null` removes it) and save it
 * durably. The decision changes before the first await, so a caller's check can't miss an edit
 * made meanwhile. Returns false, changing nothing, when `isCurrent` rejects the local decision;
 * throws when saving fails, putting the decision back unless it was edited meanwhile.
 */
export async function applySyncedDomainDecision(
  domain: string,
  permission: string,
  decision: PermissionDecision | null,
  isCurrent: (current: PermissionDecision | null) => boolean,
): Promise<boolean> {
  requireLoaded();
  const previous = decisions.get(domain)?.get(permission) ?? null;
  if (!isCurrent(previous)) return false;
  if (decision) setDecision(domain, permission, decision);
  else removeDecision(domain, permission);
  const applied = decisionEdits.get(editKey(domain, permission));
  try {
    await deps.dataStore.setSetting(SETTINGS_KEY, serializedDecisions(), { durable: true });
  } catch (error) {
    // This machine mustn't keep a version it didn't save, but an edit made meanwhile stays.
    if (decisionEdits.get(editKey(domain, permission)) === applied) {
      if (previous) setDecision(domain, permission, previous);
      else removeDecision(domain, permission);
      try {
        await deps.dataStore.setSetting(SETTINGS_KEY, serializedDecisions(), { durable: true });
      } catch (rollbackError) {
        // The next save writes these decisions.
        logError("permissions", `restore decisions for ${domain}`)(rollbackError);
      }
      emitChanged(domain);
    }
    throw new Error(
      `The ${getPermissionInfo(permission).label} decision for ${domain} couldn't be saved.`,
      {
        cause: error,
      },
    );
  }
  if (!decision && DEVICE_PERMISSIONS.has(permission))
    deps.platform.clearDevicePermissions(domain, permission);
  emitChanged(domain);
  return true;
}

/**
 * Save every permission choice durably, or throw: sync uploads only saved choices. Waits for
 * global changes being saved, so it can't write an older global snapshot over a newer one.
 */
export function flushPermissions(): Promise<void> {
  return queueGlobal(async () => {
    requireLoaded();
    await deps.dataStore.setSettings(
      {
        [GLOBAL_SETTINGS_KEY]: Object.fromEntries(globalDecisions),
        [SETTINGS_KEY]: serializedDecisions(),
      },
      { durable: true },
    );
  });
}

export default defineFeature<PermissionsDeps>({
  register(d_) {
    deps = d_;
    decisions = new Map();
    globalDecisions = new Map();
    decisionEdits.clear();
    syncSettings = structuredClone(DEFAULT_PERMISSION_SYNC_SETTINGS);
    loaded = false;
    globalWrite = Promise.resolve();
    syncWrite = Promise.resolve();

    const { commands, platform } = d_;

    // ── Permission request handler (async — shows native dialog) ──
    platform.onPermissionRequest(async (_tabId: TabId, permission: string, details) => {
      const domain = getDomainFromUrl(details.requestingUrl);
      if (!domain) return false;

      // Normalize `media` into camera/microphone keys
      if (permission === "media") {
        const keys = normalizeMediaKeys(details.mediaTypes);

        // If all keys have stored decisions, use them
        const storedAll = keys.map((k) => getDecision(domain, k));
        if (storedAll.includes("deny")) return false;
        if (storedAll.every((d) => d !== undefined)) {
          return storedAll.every((d) => d === "allow");
        }

        // Prompt for undecided keys
        const undecided = keys.filter((k) => getDecision(domain, k) === undefined);
        const label = mediaLabel(undecided);
        const allowed = await platform.showPermissionPrompt(domain, label);
        const decision: PermissionDecision = allowed ? "allow" : "deny";
        for (const k of undecided) {
          if (!globalDecisions.has(k)) setDecision(domain, k, decision);
        }
        persistDecisions().catch(console.error);
        emitChanged(domain);

        // Grant only if ALL keys are now "allow"
        return keys.every((k) => getDecision(domain, k) === "allow");
      }

      // Non-media: standard path
      const stored = getDecision(domain, permission);
      if (stored) return stored === "allow";

      const info = getPermissionInfo(permission);
      const allowed = await platform.showPermissionPrompt(domain, info.label);
      const decision: PermissionDecision = allowed ? "allow" : "deny";
      if (!globalDecisions.has(permission)) setDecision(domain, permission, decision);
      persistDecisions().catch(console.error);
      emitChanged(domain);
      return getDecision(domain, permission) === "allow";
    });

    // ── Permission check handler (sync — stored decisions only) ──
    platform.onPermissionCheck(
      (_tabId: TabId | null, permission: string, requestingOrigin: string, details) => {
        const domain = getDomainFromUrl(requestingOrigin);
        if (!domain) return false;

        if (permission === "media") {
          const keys = normalizeMediaKeys(details?.mediaType ? [details.mediaType] : undefined);
          return keys.every((key) => getDecision(domain, key) === "allow");
        }

        return getDecision(domain, permission) === "allow";
      },
    );

    // ── Device selection callback ─────────────────────────────────
    platform.onDeviceSelected((deviceType: string, origin: string) => {
      const domain = getDomainFromUrl(origin);
      if (!domain || globalDecisions.has(deviceType)) return;
      setDecision(domain, deviceType, "allow");
      persistDecisions().catch(console.error);
      emitChanged(domain);
    });

    // ── Commands ──────────────────────────────────────────────────

    function changeGlobal(permission: string, decision?: PermissionDecision): Promise<void> {
      return queueGlobal(async () => {
        const next = new Map(globalDecisions);
        if (decision) next.set(permission, decision);
        else next.delete(permission);
        await deps.dataStore.setSetting(GLOBAL_SETTINGS_KEY, Object.fromEntries(next));
        globalDecisions = next;
        deps.events.emit(PERMISSIONS_GLOBAL_CHANGED, getGlobalPermissions());
      });
    }

    function changeSync(update: (current: PermissionSyncSettings) => PermissionSyncSettings) {
      const write = syncWrite.then(async () => {
        const next = update(structuredClone(syncSettings));
        if (JSON.stringify(next) === JSON.stringify(syncSettings)) return;
        // A failed save must show: an opt-out that silently reverts at restart would sync.
        await deps.dataStore.setSetting(SYNC_SETTINGS_KEY, next, { durable: true });
        syncSettings = next;
        deps.events.emit(PERMISSIONS_SYNC_CHANGED, structuredClone(next));
      });
      syncWrite = write.catch(() => {});
      return write;
    }

    commands.handle(PERMISSIONS_GET_SYNC, async () => structuredClone(syncSettings));
    commands.handle(PERMISSIONS_SET_SYNC, ({ global, domains }) =>
      changeSync((current) => ({
        ...current,
        ...(global !== undefined ? { global } : {}),
        ...(domains !== undefined ? { domains } : {}),
      })),
    );
    commands.handle(PERMISSIONS_SET_DOMAIN_SYNC, ({ domain, sync }) =>
      changeSync((current) => {
        const { [domain]: _, ...overrides } = current.overrides;
        return {
          ...current,
          overrides: sync === null ? overrides : { ...overrides, [domain]: sync },
        };
      }),
    );

    commands.handle(PERMISSIONS_GET_GLOBAL, async () => getGlobalPermissions());
    commands.handle(PERMISSIONS_SET_GLOBAL, ({ permission, decision }) =>
      changeGlobal(permission, decision),
    );
    commands.handle(PERMISSIONS_RESET_GLOBAL, ({ permission }) => changeGlobal(permission));

    commands.handle(PERMISSIONS_SET, async (payload) => {
      const { domain, permission, decision } = payload;
      if (globalDecisions.has(permission))
        throw new Error("This permission is managed in Settings.");
      setDecision(domain, permission, decision);
      await persistDecisions();
      emitChanged(domain);
    });

    commands.handle(PERMISSIONS_REVOKE, async (payload) => {
      const { domain, permission } = payload;
      if (globalDecisions.has(permission))
        throw new Error("This permission is managed in Settings.");
      removeDecision(domain, permission);
      await persistDecisions();
      // Clear platform-side device grants when revoking a device permission
      if (DEVICE_PERMISSIONS.has(permission)) {
        platform.clearDevicePermissions(domain, permission);
      }
      emitChanged(domain);
    });

    commands.handle(PERMISSIONS_GET_DOMAIN, async (payload) => {
      const { domain } = payload;
      return {
        domain,
        permissions: getDomainPermissions(domain),
      };
    });
  },

  async start({ dataStore }) {
    const global =
      await dataStore.getSetting<Record<string, PermissionDecision>>(GLOBAL_SETTINGS_KEY);
    globalDecisions = new Map(Object.entries(global ?? {}));
    const stored =
      await dataStore.getSetting<Record<string, Record<string, PermissionDecision>>>(SETTINGS_KEY);
    if (stored) {
      for (const [domain, perms] of Object.entries(stored)) {
        const domainMap = new Map<string, PermissionDecision>();
        for (const [perm, decision] of Object.entries(perms)) {
          domainMap.set(perm, decision);
        }
        decisions.set(domain, domainMap);
      }
    }
    const sync = PermissionSyncSettingsSchema.safeParse(
      await dataStore.getSetting(SYNC_SETTINGS_KEY),
    );
    syncSettings = sync.success ? sync.data : structuredClone(DEFAULT_PERMISSION_SYNC_SETTINGS);
    loaded = true;
  },

  teardown() {
    decisions.clear();
    globalDecisions.clear();
    decisionEdits.clear();
    syncSettings = structuredClone(DEFAULT_PERMISSION_SYNC_SETTINGS);
    loaded = false;
  },
});
