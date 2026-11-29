import { z } from "zod";
import type { DataStore } from "../../data/types";
import { logError } from "../../shared/log";
import type { FolderId, TabId, WorkspaceId } from "../../shared/types";
import {
  applySyncedFolder,
  emitFoldersChanged,
  getFolderSyncKey,
  getFoldersForWorkspace,
  removeSyncedFolder,
} from "../folders/folders.main";
import { isPinned } from "../pinned-tabs/pinned-tabs.main";
import {
  applySyncedCustomization,
  getCustomization,
} from "../tab-customization/tab-customization.main";
import {
  applySyncedTab,
  closeSyncedTab as closeTab,
  getSavedTabAddress,
  getTabPageUrl,
  getTabSyncKey,
  getTabsForWorkspace,
  removeSyncedTab,
  setTabFolderId,
} from "../tabs/tabs.main";
import type { Tab } from "../tabs/tabs.shared";
import {
  createSyncedWorkspace,
  getAllWorkspaces,
  removeSyncedWorkspace as removeWorkspace,
  setWorkspaceSyncId,
  switchToWorkspace,
  updateSyncedWorkspace,
} from "../workspaces/workspaces.main";
import type { Workspace } from "../workspaces/workspaces.shared";
import type { JsonValue } from "./app-data-client.main";
import { jsonEqual } from "./merge.main";
import { checkVersion, invalid, SCHEMA_VERSION } from "./schema.main";
import { WORKSPACES_NAMESPACE } from "./sync.shared";
import { LocalChangedError, type SyncSource } from "./sync-engine.main";

/** Larger icons, such as a local site's image saved inline, stay on this machine. */
const MAX_FAVICON_LENGTH = 16 * 1024;

const Key = z.string().regex(/^[\w-]{1,128}$/, "isn't a valid id");

const TabRecordSchema = z.strictObject({
  url: z
    .string()
    .max(8192)
    .refine(isSyncableUrl, "isn't a web address this browser opens from sync"),
  title: z.string().max(4096),
  favicon: z
    .string()
    .max(MAX_FAVICON_LENGTH)
    .refine(isSyncableIcon, "isn't an icon address this browser shows from sync"),
  folder: Key.nullable(),
  order: z.number().finite(),
  customTitle: z.string().max(4096).nullable(),
  fixedAddressDisabled: z.boolean(),
});

const FolderRecordSchema = z.strictObject({
  name: z.string().max(4096),
  parent: Key.nullable(),
  order: z.number().finite(),
});

const WorkspaceRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    name: z.string().max(4096),
    icon: z.string().max(256),
    color: z.string().max(256),
    folders: z.record(Key, FolderRecordSchema),
    tabs: z.record(Key, TabRecordSchema),
  })
  .superRefine((record, ctx) => {
    const folders = new Map(Object.entries(record.folders));
    for (const [key, folder] of folders) {
      // Every parent exists, and following parents never comes back around.
      const seen = new Set([key]);
      let parent = folder.parent;
      while (parent !== null) {
        const next = folders.get(parent);
        if (!next || seen.has(parent)) {
          ctx.addIssue({
            code: "custom",
            path: ["folders", key, "parent"],
            message: next ? "nests a folder in itself" : "is a folder that doesn't exist",
          });
          break;
        }
        seen.add(parent);
        parent = next.parent;
      }
    }
    for (const [key, tab] of Object.entries(record.tabs))
      if (tab.folder !== null && !folders.has(tab.folder))
        ctx.addIssue({
          code: "custom",
          path: ["tabs", key, "folder"],
          message: "is a folder that doesn't exist",
        });
  });
type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;
type TabRecord = WorkspaceRecord["tabs"][string];

function isSyncableUrl(url: string): boolean {
  try {
    // Local files stay local: another machine's version must not open them here.
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Icons from another machine load in the browser's own interface: web or inline images only. */
function isSyncableIcon(icon: string): boolean {
  return icon === "" || icon.startsWith("data:image/") || isSyncableUrl(icon);
}

function asRecord(value: JsonValue | null): Partial<WorkspaceRecord> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Partial<WorkspaceRecord>)
    : null;
}

/** Tabs that belong to a synced workspace's saved tabs: bookmarked web pages. */
function syncedTabs(workspaceId: WorkspaceId): Tab[] {
  return getTabsForWorkspace(workspaceId).filter(
    (tab) => tab.bookmarked && !tab.builtIn && !isPinned(tab.id),
  );
}

/**
 * The workspace as synced. A page's title and icon keep the version last synced while its
 * address stays the same, so browsing doesn't sync them over and over; a placeholder title or
 * missing icon is replaced once the page provides one.
 */
function snapshot(ws: Workspace, previous: JsonValue | null): WorkspaceRecord {
  const earlier = asRecord(previous)?.tabs ?? {};
  const folders = getFoldersForWorkspace(ws.id);
  const folderKeys = new Map(folders.map((folder) => [folder.id, getFolderSyncKey(folder.id)]));
  const record: WorkspaceRecord = {
    schemaVersion: SCHEMA_VERSION,
    name: ws.name,
    icon: ws.icon,
    color: ws.color,
    folders: {},
    tabs: {},
  };
  for (const folder of folders)
    record.folders[getFolderSyncKey(folder.id)] = {
      name: folder.name,
      parent: (folder.parentFolderId && folderKeys.get(folder.parentFolderId)) ?? null,
      order: folder.order,
    };
  for (const tab of syncedTabs(ws.id)) {
    const key = getTabSyncKey(tab.id);
    const last = Object.hasOwn(earlier, key) ? (earlier[key] as Partial<TabRecord>) : undefined;
    let url = getSavedTabAddress(tab.id) ?? tab.url;
    if (!isSyncableUrl(url) || url.length > 8192) {
      // An address that can't sync, such as about:blank in a tab that follows browsing, keeps
      // the last synced one, so the tab isn't read as removed elsewhere.
      if (typeof last?.url !== "string" || !isSyncableUrl(last.url)) continue;
      url = last.url;
    }
    const same = last?.url === url;
    // The page shown may be another than the saved address; its title and icon aren't this one's.
    const showing = (getTabPageUrl(tab.id) ?? tab.url) === url;
    const placeholder = url.slice(0, 4096);
    const favicon =
      showing && tab.favicon.length <= MAX_FAVICON_LENGTH && isSyncableIcon(tab.favicon)
        ? tab.favicon
        : "";
    const customization = getCustomization(tab.id);
    record.tabs[key] = {
      url,
      title:
        same && typeof last.title === "string" && last.title !== placeholder
          ? last.title
          : showing
            ? tab.title.slice(0, 4096)
            : placeholder,
      favicon: same && typeof last.favicon === "string" && last.favicon ? last.favicon : favicon,
      folder: (tab.folderId && folderKeys.get(tab.folderId)) ?? null,
      order: tab.order,
      customTitle: customization?.title?.slice(0, 4096) ?? null,
      fixedAddressDisabled: customization?.fixedAddressDisabled ?? false,
    };
  }
  return record;
}

function findWorkspace(key: string): Workspace | undefined {
  return getAllWorkspaces().find((ws) => ws.syncId === key);
}

/**
 * Workspaces the user chose to sync: their name, icon and color, folders, bookmarked tabs and
 * each tab's customization. Temporary tabs, pinned tabs and pages built into the browser stay
 * on each machine, and so does whether a folder is collapsed.
 */
export function createWorkspaceSource(deps: { dataStore: DataStore }): SyncSource {
  const source: SyncSource = {
    namespace: WORKSPACES_NAMESPACE,
    describe(_key, value) {
      const name = asRecord(value)?.name;
      return typeof name === "string" ? `Workspace “${name}”` : "A synced workspace";
    },
    read(previous) {
      const result = new Map<string, JsonValue>();
      for (const ws of getAllWorkspaces())
        if (ws.syncId)
          result.set(ws.syncId, snapshot(ws, previous?.(ws.syncId) ?? null) as JsonValue);
      return result;
    },
    tracks: (key) => findWorkspace(key) !== undefined,
    flush: async () => {
      await deps.dataStore.flush?.();
    },
    parse(key, value) {
      checkVersion(value);
      if (!Key.safeParse(key).success)
        throw new Error(`${key} isn't a workspace this browser syncs.`);
      const parsed = WorkspaceRecordSchema.safeParse(value);
      if (!parsed.success) throw invalid(parsed.error);
      return parsed.data as JsonValue;
    },
    async apply(key, value, expected) {
      const ws = findWorkspace(key);
      const local = ws ? (snapshot(ws, expected) as JsonValue) : null;
      if (!jsonEqual(local, expected)) throw new LocalChangedError();
      if (value === null) {
        // Removed from the service: this machine keeps the workspace as it is. History moves
        // on only once that is saved, so a restart can't upload it again.
        if (!ws) return;
        setWorkspaceSyncId(ws.id, undefined);
        try {
          await deps.dataStore.flush?.();
        } catch (error) {
          setWorkspaceSyncId(ws.id, key);
          throw error;
        }
        return;
      }
      const record = value as WorkspaceRecord;
      const look = { name: record.name, icon: record.icon, color: record.color };
      if (ws) {
        updateSyncedWorkspace(ws.id, look);
        // A change that fails halfway stays a local edit, which the next run merges with the
        // same version.
        await fill(key, ws.id, record, local);
        await deps.dataStore.flush?.();
        return;
      }
      // A new workspace appears only once its folders and tabs are in place, and a failure
      // leaves nothing behind, so adding it can be tried again.
      const workspaceId = crypto.randomUUID() as WorkspaceId;
      try {
        await fill(key, workspaceId, record, null);
        // Folders and tabs are saved before the workspace that shows them.
        await deps.dataStore.flush?.();
        createSyncedWorkspace(key, look, workspaceId);
        await deps.dataStore.flush?.();
      } catch (error) {
        await discard(workspaceId);
        throw error;
      }
      // Adding a synced workspace shows it.
      await switchToWorkspace(workspaceId);
    },
  };

  /** Remove a workspace's tabs and folders, and the workspace, after a failed add. */
  async function discard(workspaceId: WorkspaceId) {
    try {
      for (const tab of getTabsForWorkspace(workspaceId)) await closeTab(tab.id);
      for (const folder of getFoldersForWorkspace(workspaceId)) removeSyncedFolder(folder.id);
      emitFoldersChanged();
      removeWorkspace(workspaceId);
      await deps.dataStore.flush?.();
    } catch (error) {
      logError("sync", "discard a partly added workspace")(error);
    }
  }

  /** Make a workspace's folders and tabs match `record`; `local` is what it synced before. */
  async function fill(
    key: string,
    workspaceId: WorkspaceId,
    record: WorkspaceRecord,
    local: JsonValue | null,
  ) {
    // Folders first, so tabs can go into them.
    const localFolders = new Map(
      getFoldersForWorkspace(workspaceId).map((folder) => [getFolderSyncKey(folder.id), folder]),
    );
    const folderIds = new Map<string, FolderId>();
    for (const folderKey of Object.keys(record.folders))
      folderIds.set(
        folderKey,
        localFolders.get(folderKey)?.id ?? (crypto.randomUUID() as FolderId),
      );
    for (const [folderKey, folder] of Object.entries(record.folders))
      applySyncedFolder(workspaceId, folderKey, folderIds.get(folderKey) as FolderId, {
        name: folder.name,
        parentFolderId: folder.parent === null ? null : (folderIds.get(folder.parent) ?? null),
        order: folder.order,
      });

    const syncedBefore = (asRecord(local)?.tabs ?? {}) as Partial<
      Record<string, Partial<TabRecord>>
    >;
    // Any tab of the workspace, so a tab made temporary here becomes a saved tab again.
    const localTabs = new Map<string, Tab>();
    for (const tab of getTabsForWorkspace(workspaceId))
      if (!tab.builtIn && !isPinned(tab.id)) localTabs.set(getTabSyncKey(tab.id), tab);
    // Applying waits on the browser, and the user may change a tab meanwhile. Each existing
    // tab is checked just before it changes, so such an edit is never overwritten; the next
    // run reconciles it.
    const workspace =
      local === null ? undefined : getAllWorkspaces().find((ws) => ws.id === workspaceId);
    const unchanged = (tabKey: string) => {
      if (!workspace) return;
      // Stopped syncing meanwhile: its tabs stay as they are here.
      if (workspace.syncId !== key) throw new LocalChangedError();
      const now = snapshot(workspace, local).tabs;
      const current = Object.hasOwn(now, tabKey) ? now[tabKey] : undefined;
      if (
        !jsonEqual(current as JsonValue | undefined, syncedBefore[tabKey] as JsonValue | undefined)
      )
        throw new LocalChangedError();
    };
    for (const [tabKey, tab] of Object.entries(record.tabs)) {
      const existing = localTabs.get(tabKey);
      if (existing) unchanged(tabKey);
      const customization = {
        title: tab.customTitle,
        fixedAddressDisabled: tab.fixedAddressDisabled,
      };
      // An existing tab's address follows its customization, so that comes first.
      if (existing) applySyncedCustomization(existing.id, customization);
      const tabId = await applySyncedTab(workspaceId, tabKey, existing?.id, {
        url: tab.url,
        title: tab.title,
        favicon: tab.favicon,
        folderId: tab.folder === null ? null : (folderIds.get(tab.folder) ?? null),
        order: tab.order,
        addressChanged: syncedBefore[tabKey]?.url !== tab.url,
      });
      if (!existing) applySyncedCustomization(tabId, customization);
    }
    for (const tabKey of Object.keys(syncedBefore)) {
      const tab = localTabs.get(tabKey);
      if (!tab || Object.hasOwn(record.tabs, tabKey)) continue;
      unchanged(tabKey);
      await removeSyncedTab(tab.id);
    }

    // Removing folders waits on nothing, so one check covers them all.
    if (workspace && workspace.syncId !== key) throw new LocalChangedError();
    const removed = new Set<FolderId>();
    for (const [folderKey, folder] of localFolders)
      if (!Object.hasOwn(record.folders, folderKey)) {
        removeSyncedFolder(folder.id);
        removed.add(folder.id);
      }
    // Tabs that don't sync, such as pages built into the browser, leave removed folders.
    for (const tab of getTabsForWorkspace(workspaceId))
      if (tab.folderId && removed.has(tab.folderId)) setTabFolderId(tab.id as TabId, null);
    emitFoldersChanged();
  }

  return source;
}
