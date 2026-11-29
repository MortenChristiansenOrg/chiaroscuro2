import { z } from "zod";
import type { DataStore } from "../../data/types";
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
  getSavedTabAddress,
  getTabSyncKey,
  getTabsForWorkspace,
  removeSyncedTab,
  setTabFolderId,
} from "../tabs/tabs.main";
import type { Tab } from "../tabs/tabs.shared";
import {
  createSyncedWorkspace,
  getAllWorkspaces,
  stopSyncingWorkspace,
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
  favicon: z.string().max(MAX_FAVICON_LENGTH),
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
    return ["http:", "https:", "file:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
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
    const url = getSavedTabAddress(tab.id) ?? tab.url;
    if (!isSyncableUrl(url) || url.length > 8192) continue;
    const key = getTabSyncKey(tab.id);
    const last = Object.hasOwn(earlier, key) ? (earlier[key] as Partial<TabRecord>) : undefined;
    const same = last?.url === url;
    const favicon = tab.favicon.length <= MAX_FAVICON_LENGTH ? tab.favicon : "";
    const customization = getCustomization(tab.id);
    record.tabs[key] = {
      url,
      title:
        same && typeof last.title === "string" && last.title !== url
          ? last.title
          : tab.title.slice(0, 4096),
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
  return {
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
        // Removed from the service: this machine keeps the workspace as it is.
        if (ws) stopSyncingWorkspace(ws.id);
        return;
      }
      const record = value as WorkspaceRecord;
      const look = { name: record.name, icon: record.icon, color: record.color };
      const workspaceId = ws?.id ?? createSyncedWorkspace(key, look);
      if (ws) updateSyncedWorkspace(ws.id, look);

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

      // Any tab of the workspace, so a tab made temporary here becomes a saved tab again.
      const localTabs = new Map<string, Tab>();
      for (const tab of getTabsForWorkspace(workspaceId))
        if (!tab.builtIn && !isPinned(tab.id)) localTabs.set(getTabSyncKey(tab.id), tab);
      for (const [tabKey, tab] of Object.entries(record.tabs)) {
        const existing = localTabs.get(tabKey);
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
        });
        if (!existing) applySyncedCustomization(tabId, customization);
      }
      const synced = asRecord(local)?.tabs ?? {};
      for (const tabKey of Object.keys(synced)) {
        const tab = localTabs.get(tabKey);
        if (tab && !Object.hasOwn(record.tabs, tabKey)) await removeSyncedTab(tab.id);
      }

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

      await deps.dataStore.flush?.();
      // Adding a synced workspace shows it.
      if (!ws) await switchToWorkspace(workspaceId);
    },
  };
}
