import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../../bus/command-bus";
import { EventBus } from "../../bus/event-bus";
import { MemoryDataStore } from "../../data/memory-store";
import type { FolderId, TabId, WindowId, WorkspaceId } from "../../shared/types";
import { createMockPlatform } from "../../test-utils";
import {
  createFakeAppDataService,
  FAKE_APP_DATA_KEY,
  type FakeAppDataService,
} from "../../test-utils/fake-app-data-service";
import folders, {
  getFoldersForLevel,
  getFoldersForWorkspace,
  setFolderOrder,
  start as startFolders,
} from "../folders/folders.main";
import { FOLDERS_RENAME } from "../folders/folders.shared";
import tabCustomization, {
  getCustomization,
  start as startTabCustomization,
} from "../tab-customization/tab-customization.main";
import { TAB_CUSTOMIZATION_SET_TITLE } from "../tab-customization/tab-customization.shared";
import tabs, {
  getAllTabs,
  getTab,
  getTabsForWorkspace,
  setTabFolderId,
  setTabOrder,
  start as startTabs,
} from "../tabs/tabs.main";
import {
  TABS_ACTIVATE,
  TABS_CLOSE,
  TABS_CREATE,
  TABS_REORDER,
  TABS_TOGGLE_BOOKMARK,
} from "../tabs/tabs.shared";
import workspaces, { getAllWorkspaces, isPrivacyWorkspace } from "../workspaces/workspaces.main";
import { WORKSPACES_SET_SYNCED, type Workspace } from "../workspaces/workspaces.shared";
import { createAppDataClient } from "./app-data-client.main";
import { WORKSPACES_NAMESPACE } from "./sync.shared";
import { type PersistedSyncState, SyncEngine } from "./sync-engine.main";
import { createWorkspaceSource } from "./workspace-source.main";

const NS = WORKSPACES_NAMESPACE;
const WIN = "win-1" as WindowId;

function teardownAll() {
  tabCustomization.teardown?.();
  folders.teardown?.();
  workspaces.teardown?.();
  tabs.teardown?.();
}
afterEach(teardownAll);

/**
 * One installation with the real tabs, folders, workspaces and tab customization features.
 * Only one machine runs at a time; `boot` starts it again from its saved data, as a restart.
 */
function machine(service: FakeAppDataService) {
  const dataStore = new MemoryDataStore();
  const history: PersistedSyncState = { service: "https://sync.example", records: {} };
  async function boot() {
    teardownAll();
    // biome-ignore lint/suspicious/noExplicitAny: the features share one bus in the app too
    const commands = new CommandBus<any>();
    // biome-ignore lint/suspicious/noExplicitAny: as above
    const events = new EventBus<any>();
    const platform = createMockPlatform({
      createTab: vi.fn(async (_window, _url, id) => id ?? (crypto.randomUUID() as TabId)),
      closeTab: vi.fn(async () => {}),
      navigateTab: vi.fn(async () => {}),
    });
    let activeTabId: TabId | undefined;
    let activeWorkspaceId: WorkspaceId | undefined;
    const deps = {
      commands,
      events,
      platform,
      dataStore,
      getActiveWindowId: () => WIN as WindowId | undefined,
      getActiveTabId: () => activeTabId,
      setActiveTabId: (id: TabId | undefined) => {
        activeTabId = id;
      },
      getActiveWorkspaceId: () => activeWorkspaceId,
      setActiveWorkspaceId: (id: WorkspaceId) => {
        activeWorkspaceId = id;
      },
    };
    const tabDeps = {
      ...deps,
      isPinned: () => false,
      getCustomization,
      getFoldersForLevel,
      setFolderOrder,
      isPrivacyWorkspace,
    };
    const folderDeps = { ...deps, getTab, getTabsForWorkspace, setTabFolderId, setTabOrder };
    const customizationDeps = { ...deps, getTab, isPinned: () => false };
    tabs.register(tabDeps);
    workspaces.register({ ...deps, getTabsForWorkspace });
    folders.register(folderDeps);
    tabCustomization.register(customizationDeps);
    await workspaces.start?.({ ...deps, getTabsForWorkspace });
    await startTabs(tabDeps);
    await startFolders(folderDeps);
    await startTabCustomization(customizationDeps);
    const engine = new SyncEngine(
      createAppDataClient({
        url: "https://sync.example",
        apiKey: FAKE_APP_DATA_KEY,
        fetch: service.fetch,
      }),
      [createWorkspaceSource({ dataStore })],
      history,
      async () => {},
    );
    const workspace = () => getAllWorkspaces()[0] as Workspace;
    return {
      commands,
      platform,
      engine,
      activeWorkspaceId: () => activeWorkspaceId,
      workspace,
      /** A bookmarked tab in the active workspace. */
      async bookmark(url: string): Promise<TabId> {
        const tabId = (await commands.send(TABS_CREATE, { url })) as TabId;
        await commands.send(TABS_TOGGLE_BOOKMARK, { tabId });
        return tabId;
      },
      tabs: () => getTabsForWorkspace(activeWorkspaceId as WorkspaceId),
    };
  }
  return { boot, dataStore, history };
}

function remote(service: FakeAppDataService) {
  const [key] = service.keys(NS);
  return { key: key as string, value: service.value(NS, key as string) as Record<string, never> };
}

describe("workspace sync source", () => {
  it("uploads a synced workspace and adds it on another machine with its tabs and folders", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const tabId = await a.bookmark("https://example.com/docs");
    await a.commands.send(TABS_CREATE, { url: "https://example.com/temporary" });
    await a.commands.send("folders:toggle", { tabId });
    const folder = getFoldersForWorkspace(a.workspace().id)[0];
    await a.commands.send(FOLDERS_RENAME, { folderId: folder?.id as FolderId, name: "Docs" });
    await a.commands.send(TAB_CUSTOMIZATION_SET_TITLE, { tabId, title: "Manual" });

    // Nothing syncs until the workspace does.
    await a.engine.run();
    expect(service.keys(NS)).toEqual([]);

    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key, value } = remote(service);
    expect(key).toBe(a.workspace().syncId);
    expect(value).toMatchObject({
      schemaVersion: 1,
      name: "Work",
      folders: { [folder?.id as string]: { name: "Docs", parent: null, order: 0 } },
      tabs: {
        [tabId]: {
          url: "https://example.com/docs",
          folder: folder?.id,
          customTitle: "Manual",
          fixedAddressDisabled: false,
        },
      },
    });
    // Temporary tabs stay on each machine.
    expect(Object.keys(value.tabs)).toHaveLength(1);

    const machineB = machine(service);
    const b = await machineB.boot();
    await b.engine.run();
    expect(getAllWorkspaces()).toHaveLength(1);
    expect(b.engine.getAvailable(NS)).toMatchObject([{ key, value: { name: "Work" } }]);

    await b.engine.add(NS, key);
    expect(getAllWorkspaces()).toHaveLength(2);
    const added = getAllWorkspaces().find((ws) => ws.syncId === key);
    expect(b.activeWorkspaceId()).toBe(added?.id);
    const [tab] = b.tabs();
    expect(tab).toMatchObject({ url: "https://example.com/docs", bookmarked: true, order: 0 });
    // It loads when shown, not before.
    expect(b.platform.navigateTab).not.toHaveBeenCalled();
    const [bFolder] = getFoldersForWorkspace(added?.id as WorkspaceId);
    expect(bFolder).toMatchObject({ name: "Docs", collapsed: false });
    expect(tab?.folderId).toBe(bFolder?.id);
    expect(getCustomization(tab?.id as TabId)).toEqual({
      title: "Manual",
      fixedAddressDisabled: false,
    });
    expect(b.engine.hasLocalChanges()).toBe(false);

    // A restart keeps the workspace synced and its tabs matched to the other machine's.
    const b2 = await machineB.boot();
    expect(b2.engine.hasLocalChanges()).toBe(false);
  });

  it("sends edits both ways and merges edits to different tabs", async () => {
    const service = createFakeAppDataService();
    const machineA = machine(service);
    let a = await machineA.boot();
    const first = await a.bookmark("https://example.com/one");
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key } = remote(service);

    const machineB = machine(service);
    let b = await machineB.boot();
    await b.engine.run();
    await b.engine.add(NS, key);
    await b.bookmark("https://example.com/from-b");
    await b.engine.run();

    a = await machineA.boot();
    await a.commands.send(TABS_REORDER, {
      tabId: first,
      targetBookmarked: true,
      position: "after",
    });
    await a.commands.send(TAB_CUSTOMIZATION_SET_TITLE, { tabId: first, title: "First" });
    await a.engine.run();
    expect(a.tabs().map((tab) => tab.url)).toContain("https://example.com/from-b");
    await a.engine.run();
    expect(a.engine.getIssues()).toEqual([]);

    b = await machineB.boot();
    await b.engine.run();
    const synced = getAllWorkspaces().find((ws) => ws.syncId === key) as { id: WorkspaceId };
    const bTabs = getTabsForWorkspace(synced.id);
    expect(bTabs.map((tab) => tab.url).sort()).toEqual([
      "https://example.com/from-b",
      "https://example.com/one",
    ]);
    const one = bTabs.find((tab) => tab.url === "https://example.com/one");
    expect(getCustomization(one?.id as TabId)?.title).toBe("First");
    expect(b.engine.getIssues()).toEqual([]);
  });

  it("closes tabs removed elsewhere, keeping an open page as a temporary tab", async () => {
    const service = createFakeAppDataService();
    const machineA = machine(service);
    let a = await machineA.boot();
    const unloaded = await a.bookmark("https://example.com/unloaded");
    const open = await a.bookmark("https://example.com/open");
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key } = remote(service);

    const machineB = machine(service);
    let b = await machineB.boot();
    await b.engine.run();
    await b.engine.add(NS, key);
    const openHere = b.tabs().find((tab) => tab.url === "https://example.com/open");
    await b.commands.send(TABS_ACTIVATE, { tabId: openHere?.id as TabId });

    a = await machineA.boot();
    await a.commands.send(TABS_CLOSE, { tabId: unloaded });
    await a.commands.send(TABS_TOGGLE_BOOKMARK, { tabId: open });
    await a.engine.run();
    expect(Object.keys(remote(service).value.tabs)).toEqual([]);

    b = await machineB.boot();
    // Open the page again after the restart.
    const synced = getAllWorkspaces().find((ws) => ws.syncId === key) as Workspace;
    const reopened = getTabsForWorkspace(synced.id).find(
      (tab) => tab.url === "https://example.com/open",
    );
    await b.commands.send(TABS_ACTIVATE, { tabId: reopened?.id as TabId });
    await b.engine.run();
    expect(getTabsForWorkspace(synced.id).map((tab) => [tab.url, tab.bookmarked])).toEqual([
      ["https://example.com/open", false],
    ]);
  });

  it("stops syncing a workspace without changing it or the service", async () => {
    const service = createFakeAppDataService();
    const machineA = machine(service);
    let a = await machineA.boot();
    await a.bookmark("https://example.com/one");
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key, value } = remote(service);

    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: false });
    expect(a.workspace().syncId).toBeUndefined();
    await a.engine.run();
    expect(remote(service).value).toEqual(value);
    expect(a.tabs()).toHaveLength(1);
    expect(machineA.history.records[`${NS}/${key}`]).toBeUndefined();

    // Still stopped after a restart, and offered to add back as a copy.
    a = await machineA.boot();
    expect(a.workspace().syncId).toBeUndefined();
    await a.engine.run();
    expect(a.engine.getAvailable(NS)).toMatchObject([{ key }]);

    // Syncing it again starts a new synced workspace.
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    expect(a.workspace().syncId).not.toBe(key);
  });

  it("keeps the synced title while a page's address stays the same", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const tabId = await a.bookmark("https://example.com/inbox");
    const tab = getTab(tabId);
    if (tab) tab.title = "Inbox";
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    if (tab) tab.title = "Inbox (3)";
    expect(a.engine.hasLocalChanges()).toBe(false);
    expect(remote(service).value.tabs[tabId]).toMatchObject({ title: "Inbox" });
  });

  it("reports another machine's version that can't be used", async () => {
    const source = createWorkspaceSource({ dataStore: new MemoryDataStore() });
    const valid = {
      schemaVersion: 1,
      name: "Work",
      icon: "W",
      color: "red",
      folders: { a: { name: "A", parent: "b", order: 0 }, b: { name: "B", parent: "a", order: 1 } },
      tabs: {},
    };
    expect(() => source.parse("ws", valid, null)).toThrow("nests a folder in itself");
    expect(() =>
      source.parse(
        "ws",
        {
          ...valid,
          folders: {},
          tabs: {
            t: {
              url: "javascript:alert(1)",
              title: "",
              favicon: "",
              folder: null,
              order: 0,
              customTitle: null,
              fixedAddressDisabled: false,
            },
          },
        },
        null,
      ),
    ).toThrow("isn't a web address");
    expect(() =>
      source.parse(
        "ws",
        {
          ...valid,
          folders: {},
          tabs: {
            t: {
              url: "file:///etc/passwd",
              title: "",
              favicon: "",
              folder: null,
              order: 0,
              customTitle: null,
              fixedAddressDisabled: false,
            },
          },
        },
        null,
      ),
    ).toThrow("isn't a web address");
    expect(() => source.parse("ws", { ...valid, schemaVersion: 2 }, null)).toThrow("newer version");
  });

  it("shows a conflict instead of nesting two folders in each other", async () => {
    const service = createFakeAppDataService();
    const machineA = machine(service);
    let a = await machineA.boot();
    await a.commands.send("folders:create", {});
    await a.commands.send("folders:create", {});
    const [first, second] = getFoldersForWorkspace(a.workspace().id).map((f) => f.id);
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key } = remote(service);

    const machineB = machine(service);
    let b = await machineB.boot();
    await b.engine.run();
    await b.engine.add(NS, key);
    const synced = () => getAllWorkspaces().find((ws) => ws.syncId === key) as Workspace;

    a = await machineA.boot();
    await a.commands.send("folders:reorder", {
      folderId: first as FolderId,
      parentFolderId: second as FolderId,
    });
    await a.engine.run();

    b = await machineB.boot();
    // B moves the second folder into the first, without having seen A's change.
    const [bFirst, bSecond] = [...getFoldersForWorkspace(synced().id)].sort(
      (x, y) => x.order - y.order,
    );
    await b.commands.send("folders:reorder", {
      folderId: bSecond?.id as FolderId,
      parentFolderId: bFirst?.id as FolderId,
    });
    await b.engine.run();
    expect(b.engine.getIssues()).toMatchObject([{ kind: "conflict" }]);
    const nested = getFoldersForWorkspace(synced().id).filter((f) => f.parentFolderId !== null);
    expect(nested).toHaveLength(1);
  });

  it("adds nothing when a synced workspace can't be added completely", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    await a.bookmark("https://example.com/one");
    await a.bookmark("https://example.com/two");
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key } = remote(service);

    const b = await machine(service).boot();
    await b.engine.run();
    let created = 0;
    vi.mocked(b.platform.createTab).mockImplementation(async () => {
      if (++created === 2) throw new Error("No window found");
      return crypto.randomUUID() as TabId;
    });
    await expect(b.engine.add(NS, key)).rejects.toThrow("No window found");
    expect(getAllWorkspaces()).toHaveLength(1);
    expect(getAllWorkspaces().flatMap((ws) => getTabsForWorkspace(ws.id))).toEqual([]);
    // Nor any tab under the workspace that was never created.
    expect(getAllTabs().size).toBe(0);

    vi.mocked(b.platform.createTab).mockImplementation(async () => crypto.randomUUID() as TabId);
    await b.engine.add(NS, key);
    expect(b.tabs()).toHaveLength(2);
  });

  it("keeps a tab's last synced address while its address can't sync", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const tabId = await a.bookmark("https://example.com/start");
    await a.commands.send("tab-customization:set-fixed-address-disabled", {
      tabId,
      disabled: true,
    });
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const tab = getTab(tabId);
    if (tab) tab.url = "about:blank";
    expect(a.engine.hasLocalChanges()).toBe(false);
    await a.engine.run();
    expect(remote(service).value.tabs[tabId]).toMatchObject({ url: "https://example.com/start" });
  });

  it("doesn't give a saved address the title of another page shown in its tab", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const tabId = await a.bookmark("https://example.com/saved");
    const tab = getTab(tabId);
    if (tab) {
      tab.url = "https://example.com/elsewhere";
      tab.title = "Elsewhere";
      tab.favicon = "https://example.com/elsewhere.ico";
    }
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    expect(remote(service).value.tabs[tabId]).toMatchObject({
      url: "https://example.com/saved",
      title: "https://example.com/saved",
      favicon: "",
    });
  });

  it("leaves a page that left its synced address when another property changes", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const tabId = await a.bookmark("https://example.com/start");
    await a.commands.send("tab-customization:set-fixed-address-disabled", {
      tabId,
      disabled: true,
    });
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const tab = getTab(tabId);
    if (tab) tab.url = "about:blank";
    const { key, value } = remote(service);
    service.write(NS, key, { ...value, name: "Renamed" });
    vi.mocked(a.platform.navigateTab).mockClear();
    await a.engine.run();
    expect(a.workspace().name).toBe("Renamed");
    expect(a.platform.navigateTab).not.toHaveBeenCalled();
    expect(getTab(tabId)?.url).toBe("about:blank");
  });

  it("knows after a restart which page a fixed bookmark's title belongs to", async () => {
    const service = createFakeAppDataService();
    const machineA = machine(service);
    let a = await machineA.boot();
    const tabId = await a.bookmark("https://example.com/saved");
    const tab = getTab(tabId);
    if (tab) {
      tab.url = "https://example.com/elsewhere";
      tab.title = "Elsewhere";
    }
    // Saved as it is now, then restarted with the tab not loaded.
    await a.commands.send(TABS_REORDER, { tabId, targetBookmarked: true, position: "after" });
    await a.commands.send("workspaces:create", { name: "Other", color: "red", icon: "O" });
    a = await machineA.boot();
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    expect(Object.values(remote(service).value.tabs)).toMatchObject([
      { url: "https://example.com/saved", title: "https://example.com/saved" },
    ]);
  });

  it("fixes a tab at the synced address when another machine stops it following browsing", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const tabId = await a.bookmark("https://example.com/start");
    await a.commands.send("tab-customization:set-fixed-address-disabled", {
      tabId,
      disabled: true,
    });
    const tab = getTab(tabId);
    if (tab) tab.url = "https://example.com/later";
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key, value } = remote(service);
    expect(value.tabs[tabId]).toMatchObject({ url: "https://example.com/later" });
    const tabs = value.tabs as Record<string, Record<string, unknown>>;
    service.write(NS, key, {
      ...value,
      tabs: { [tabId]: { ...tabs[tabId], fixedAddressDisabled: false } },
    });
    await a.engine.run();
    expect(a.engine.hasLocalChanges()).toBe(false);
    await a.engine.run();
    expect(remote(service).value.tabs[tabId]).toMatchObject({
      url: "https://example.com/later",
      fixedAddressDisabled: false,
    });
  });

  it("gives a tab moved into a synced workspace a key of its own", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const tabId = await a.bookmark("https://example.com/one");
    const other = (await a.commands.send("workspaces:create", {
      name: "Other",
      color: "red",
      icon: "O",
    })) as WorkspaceId;
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: other, synced: true });
    await a.commands.send("tabs:set-workspace", { tabId, workspaceId: other });
    await a.engine.run();
    const keys = Object.keys(remote(service).value.tabs);
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toBe(tabId);
  });

  it("leaves a tab the user changes while another machine's version applies", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const existing = await a.bookmark("https://example.com/existing");
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key, value } = remote(service);
    const tabs = value.tabs as Record<string, Record<string, unknown>>;
    // A new tab first, then a change to the existing one.
    service.write(NS, key, {
      ...value,
      tabs: {
        added: { ...tabs[existing], url: "https://example.com/added", order: 1 },
        [existing]: { ...tabs[existing], order: 7 },
      },
    });
    vi.mocked(a.platform.createTab).mockImplementationOnce(async () => {
      // The user moves the existing tab while the new one is created.
      const tab = getTab(existing);
      if (tab) tab.order = 3;
      return crypto.randomUUID() as TabId;
    });
    await a.engine.run();
    expect(getTab(existing)?.order).toBe(3);
    expect(a.engine.getIssues()).toEqual([]);
  });

  it("stops applying when the workspace stops syncing meanwhile", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    const existing = await a.bookmark("https://example.com/existing");
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key, value } = remote(service);
    const tabs = value.tabs as Record<string, Record<string, unknown>>;
    service.write(NS, key, {
      ...value,
      tabs: {
        added: { ...tabs[existing], url: "https://example.com/added", order: 1 },
        [existing]: { ...tabs[existing], order: 7 },
      },
    });
    vi.mocked(a.platform.createTab).mockImplementationOnce(async () => {
      await a.commands.send(WORKSPACES_SET_SYNCED, {
        workspaceId: a.workspace().id,
        synced: false,
      });
      return crypto.randomUUID() as TabId;
    });
    await a.engine.run();
    expect(getTab(existing)?.order).toBe(0);
    expect(a.workspace().syncId).toBeUndefined();
  });

  it("keeps folders when the workspace stops syncing during an apply", async () => {
    const service = createFakeAppDataService();
    const a = await machine(service).boot();
    await a.bookmark("https://example.com/existing");
    await a.commands.send("folders:create", {});
    await a.commands.send(WORKSPACES_SET_SYNCED, { workspaceId: a.workspace().id, synced: true });
    await a.engine.run();
    const { key, value } = remote(service);
    // Another machine removed the folder and added a tab.
    service.write(NS, key, {
      ...value,
      folders: {},
      tabs: {
        ...(value.tabs as object),
        added: {
          url: "https://example.com/added",
          title: "Added",
          favicon: "",
          folder: null,
          order: 5,
          customTitle: null,
          fixedAddressDisabled: false,
        },
      },
    });
    vi.mocked(a.platform.createTab).mockImplementationOnce(async () => {
      await a.commands.send(WORKSPACES_SET_SYNCED, {
        workspaceId: a.workspace().id,
        synced: false,
      });
      return crypto.randomUUID() as TabId;
    });
    await a.engine.run();
    expect(getFoldersForWorkspace(a.workspace().id)).toHaveLength(1);
  });
});
