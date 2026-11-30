import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../../bus/command-bus";
import { EventBus } from "../../bus/event-bus";
import { MemoryDataStore } from "../../data/memory-store";
import type { FolderId, TabId, WindowId, WorkspaceId } from "../../shared/types";
import { createMockPlatform, makeTab } from "../../test-utils";

// Mock tabs.main for cross-feature dependency
vi.mock("../tabs/tabs.main", () => ({
  getTabsForWorkspace: vi.fn(() => []),
}));

// Mock pinned-tabs.main
vi.mock("../pinned-tabs/pinned-tabs.main", () => ({
  isPinned: vi.fn(() => false),
}));

import { isPinned } from "../pinned-tabs/pinned-tabs.main";
import { SUB_TABS_CLOSE_ALL, SUB_TABS_GET_STACK } from "../sub-tabs/sub-tabs.shared";
import { getTabsForWorkspace } from "../tabs/tabs.main";
import {
  TABS_ACTIVATE,
  TABS_ACTIVATED,
  TABS_CLOSE,
  TABS_NAVIGATE,
  TABS_SET_FOLDER_ID,
  TABS_SET_WORKSPACE,
  TABS_TOGGLE_BOOKMARK,
  TABS_UPDATED,
  type Tab,
} from "../tabs/tabs.shared";
import feature, { getWorkspace, setWorkspaceSyncId } from "./workspaces.main";
import {
  type PersistedWorkspace,
  WORKSPACES_CREATE,
  WORKSPACES_CREATED,
  WORKSPACES_DELETE,
  WORKSPACES_DELETED,
  WORKSPACES_LIST_CHANGED,
  WORKSPACES_MOVE_TAB,
  WORKSPACES_RESTORE_TAB,
  WORKSPACES_SET_SYNCED,
  WORKSPACES_SWITCH,
  WORKSPACES_SWITCHED,
  WORKSPACES_UPDATE,
  WORKSPACES_UPDATED,
} from "./workspaces.shared";

const WIN_ID = "win-1" as WindowId;

/** Whether a tab has sub-tabs, as the sub-tab stack command reports it. */
const hasSubTabs = vi.fn((_tabId: TabId) => false);

type AllCommands = Parameters<typeof feature.register>[0] extends { commands: CommandBus<infer C> }
  ? C
  : never;
type AllEvents = Parameters<typeof feature.register>[0] extends { events: EventBus<infer E> }
  ? E
  : never;

function setup(platformOverrides = {}) {
  const commands = new CommandBus<AllCommands>();
  const events = new EventBus<AllEvents>();
  const platform = createMockPlatform(platformOverrides);
  const dataStore = new MemoryDataStore();
  let activeTabId: TabId | undefined;
  let activeWsId: WorkspaceId | undefined;

  // Register dummy tab handlers so workspace cross-feature calls work
  commands.handle(TABS_ACTIVATE, async () => {});
  commands.handle(TABS_NAVIGATE, async () => {});
  commands.handle(TABS_SET_WORKSPACE, async () => {});
  commands.handle(SUB_TABS_GET_STACK, ({ parentTabId }) =>
    hasSubTabs(parentTabId)
      ? [{ id: "sub-tab", parentTabId, url: "", title: "", favicon: "", loading: false }]
      : [],
  );

  const deps = {
    commands,
    events,
    platform,
    dataStore,
    getActiveWindowId: () => WIN_ID as WindowId | undefined,
    getActiveTabId: () => activeTabId,
    setActiveTabId: (id: TabId | undefined) => {
      activeTabId = id;
    },
    getActiveWorkspaceId: () => activeWsId,
    setActiveWorkspaceId: (id: WorkspaceId) => {
      activeWsId = id;
    },
    getTabsForWorkspace: (wsId: WorkspaceId) => getTabsForWorkspace(wsId),
  };
  feature.register(deps);
  return {
    commands,
    events,
    platform,
    dataStore,
    deps,
    setActiveTabId: (id: TabId | undefined) => {
      activeTabId = id;
    },
    setActiveWsId: (id: WorkspaceId | undefined) => {
      activeWsId = id;
    },
  };
}

describe("workspaces commands", () => {
  beforeEach(() => {
    (getTabsForWorkspace as ReturnType<typeof vi.fn>).mockReturnValue([]);
    vi.mocked(isPinned).mockReturnValue(false);
    hasSubTabs.mockReturnValue(false);
  });

  describe("WORKSPACES_CREATE", () => {
    it("generates ID, emits CREATED + LIST_CHANGED", async () => {
      const { commands, events } = setup();
      const created = vi.fn();
      const listChanged = vi.fn();
      events.on(WORKSPACES_CREATED, created);
      events.on(WORKSPACES_LIST_CHANGED, listChanged);

      const id = await commands.send(WORKSPACES_CREATE, {
        name: "Personal",
        color: "blue",
        icon: "P",
      });

      expect(id).toBeDefined();
      expect(created).toHaveBeenCalledWith(
        expect.objectContaining({
          workspace: expect.objectContaining({ name: "Personal" }),
        }),
      );
      expect(listChanged).toHaveBeenCalled();
    });
  });

  describe("WORKSPACES_SWITCH", () => {
    it("hides all tabs, emits SWITCHED", async () => {
      vi.useFakeTimers();
      const { commands, events, platform, setActiveWsId } = setup();
      const ws1Id = await commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });
      const ws2Id = await commands.send(WORKSPACES_CREATE, {
        name: "Personal",
        color: "red",
        icon: "P",
      });
      setActiveWsId(ws1Id);

      const switched = vi.fn();
      events.on(WORKSPACES_SWITCHED, switched);

      await commands.send(WORKSPACES_SWITCH, { workspaceId: ws2Id });

      // hideAllTabs is deferred for empty workspaces to let the renderer
      // update the background before the WebContentsView is removed
      vi.runAllTimers();
      expect(platform.hideAllTabs).toHaveBeenCalled();
      expect(switched).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: ws2Id,
          previousWorkspaceId: ws1Id,
          workspaceName: "Personal",
        }),
      );
      vi.useRealTimers();
    });

    it("keeps pinned tab active when switching workspaces", async () => {
      vi.useFakeTimers();
      const { commands, events, platform, setActiveTabId, setActiveWsId } = setup();
      const ws1Id = await commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });
      const ws2Id = await commands.send(WORKSPACES_CREATE, {
        name: "Personal",
        color: "red",
        icon: "P",
      });
      setActiveWsId(ws1Id);
      setActiveTabId("pinned-t1" as TabId);
      (isPinned as ReturnType<typeof vi.fn>).mockReturnValue(true);

      const activated = vi.fn();
      events.on(TABS_ACTIVATED, activated);

      await commands.send(WORKSPACES_SWITCH, { workspaceId: ws2Id });
      vi.runAllTimers();

      // Should NOT hide tabs or deactivate — the pinned tab stays visible
      expect(platform.hideAllTabs).not.toHaveBeenCalled();
      expect(activated).not.toHaveBeenCalled();

      (isPinned as ReturnType<typeof vi.fn>).mockReturnValue(false);
      vi.useRealTimers();
    });

    it("remembers last non-pinned tab when pinned tab is active during switch", async () => {
      vi.useFakeTimers();
      const { commands, events, platform, setActiveTabId, setActiveWsId } = setup();
      const ws1Id = await commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });
      const ws2Id = await commands.send(WORKSPACES_CREATE, {
        name: "Personal",
        color: "red",
        icon: "P",
      });
      setActiveWsId(ws1Id);

      // Activate a non-pinned tab — TABS_ACTIVATED listener saves it to ws1
      const tabY = "tab-y" as TabId;
      events.emit(TABS_ACTIVATED, { tabId: tabY, previousTabId: null });
      setActiveTabId(tabY);

      // Now switch to a pinned tab
      const pinnedTab = "pinned-t1" as TabId;
      (isPinned as ReturnType<typeof vi.fn>).mockImplementation((id: TabId) => id === pinnedTab);
      events.emit(TABS_ACTIVATED, { tabId: pinnedTab, previousTabId: tabY });
      setActiveTabId(pinnedTab);

      // Switch to ws2 while pinned tab is active
      await commands.send(WORKSPACES_SWITCH, { workspaceId: ws2Id });
      vi.runAllTimers();

      // Switch back to ws1 — should restore tabY (the last non-pinned tab), not the pinned tab
      // Spy on TABS_ACTIVATE calls to see which tab gets activated
      const activateCalls: unknown[] = [];
      const origSend = commands.send.bind(commands);
      vi.spyOn(commands, "send").mockImplementation(async (name: string, payload: unknown) => {
        if (name === TABS_ACTIVATE) activateCalls.push(payload);
        return origSend(name, payload);
      });

      (isPinned as ReturnType<typeof vi.fn>).mockReturnValue(false);
      setActiveTabId(undefined);
      await commands.send(WORKSPACES_SWITCH, { workspaceId: ws1Id });

      expect(activateCalls).toContainEqual({ tabId: tabY });

      vi.useRealTimers();
    });

    it("no-ops when switching to same workspace", async () => {
      const { commands, events, setActiveWsId } = setup();
      const wsId = await commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });
      setActiveWsId(wsId);

      const switched = vi.fn();
      events.on(WORKSPACES_SWITCHED, switched);

      await commands.send(WORKSPACES_SWITCH, { workspaceId: wsId });

      expect(switched).not.toHaveBeenCalled();
    });
  });

  describe("WORKSPACES_UPDATE", () => {
    it("updates fields, emits UPDATED + LIST_CHANGED", async () => {
      const { commands, events } = setup();
      const wsId = await commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });

      const updated = vi.fn();
      events.on(WORKSPACES_UPDATED, updated);

      await commands.send(WORKSPACES_UPDATE, {
        workspaceId: wsId,
        changes: { name: "Office" },
      });

      expect(updated).toHaveBeenCalledWith(
        expect.objectContaining({
          workspace: expect.objectContaining({ name: "Office", color: "blue" }),
        }),
      );
    });
  });

  describe("WORKSPACES_DELETE", () => {
    it("prevents deletion of last workspace", async () => {
      const { commands, events } = setup();
      const wsId = await commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });

      const deleted = vi.fn();
      events.on(WORKSPACES_DELETED, deleted);

      await commands.send(WORKSPACES_DELETE, { workspaceId: wsId });

      expect(deleted).not.toHaveBeenCalled();
    });

    /** Two workspaces, Work and Personal, with tab commands acting on `tabs`. */
    async function setupDelete(tabsFor: (personal: WorkspaceId) => Tab[], platformOverrides = {}) {
      const context = setup(platformOverrides);
      const { commands } = context;
      const work = await commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });
      const personal = await commands.send(WORKSPACES_CREATE, {
        name: "Personal",
        color: "red",
        icon: "P",
      });
      const tabs = tabsFor(personal);
      vi.mocked(getTabsForWorkspace).mockImplementation((id) =>
        tabs.filter((tab) => tab.workspaceId === id),
      );
      const remove = (tabId: TabId) =>
        tabs.splice(
          tabs.findIndex((tab) => tab.id === tabId),
          1,
        );
      const closeTab = vi.fn(async ({ tabId }: { tabId: TabId }) => {
        remove(tabId);
      });
      commands.handle(TABS_CLOSE, (payload) => closeTab(payload));
      const tab = (tabId: TabId) => tabs.find((t) => t.id === tabId)!;
      commands.handle(TABS_TOGGLE_BOOKMARK, async ({ tabId }) => {
        tab(tabId!).bookmarked = !tab(tabId!).bookmarked;
        tab(tabId!).folderId = null;
      });
      commands.handle(TABS_SET_FOLDER_ID, async ({ tabId, folderId }) => {
        tab(tabId).folderId = folderId;
      });
      commands.unhandle(TABS_SET_WORKSPACE);
      commands.handle(TABS_SET_WORKSPACE, async ({ tabId, workspaceId }) => {
        tab(tabId).workspaceId = workspaceId;
      });
      return { ...context, work, personal, tabs, closeTab, remove };
    }

    it("closes all the workspace's tabs, bookmarked or not, and emits DELETED", async () => {
      const { commands, events, personal, tabs, closeTab } = await setupDelete((personal) => [
        makeTab({ id: "bookmark" as TabId, workspaceId: personal, bookmarked: true }),
        makeTab({ id: "temporary" as TabId, workspaceId: personal, bookmarked: false }),
      ]);
      const deleted = vi.fn();
      events.on(WORKSPACES_DELETED, deleted);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeTab.mock.calls.map(([{ tabId }]) => tabId)).toEqual(["bookmark", "temporary"]);
      expect(tabs).toEqual([]);
      expect(getWorkspace(personal)).toBeUndefined();
      expect(deleted).toHaveBeenCalledWith({ workspaceId: personal });
    });

    it("closes the shown tab last, so the others aren't shown in turn", async () => {
      const { commands, personal, closeTab, setActiveTabId } = await setupDelete((personal) => [
        makeTab({ id: "shown" as TabId, workspaceId: personal, bookmarked: true }),
        makeTab({ id: "other" as TabId, workspaceId: personal, bookmarked: false }),
      ]);
      setActiveTabId("shown" as TabId);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeTab.mock.calls.map(([{ tabId }]) => tabId)).toEqual(["other", "shown"]);
    });

    it("keeps the workspace, unsynced, when the user stays on one of its pages", async () => {
      const { commands, events, personal, tabs, closeTab, remove } = await setupDelete(
        (personal) => [
          makeTab({ id: "closes" as TabId, workspaceId: personal, bookmarked: true }),
          makeTab({ id: "stays" as TabId, workspaceId: personal, bookmarked: true }),
        ],
      );
      await commands.send(WORKSPACES_SET_SYNCED, { workspaceId: personal, synced: true });
      closeTab.mockImplementation(async ({ tabId }) => {
        if (tabId === "stays") throw new Error("The user stayed on the page");
        remove(tabId);
      });
      const deleted = vi.fn();
      events.on(WORKSPACES_DELETED, deleted);
      const updated = vi.fn();
      events.on(WORKSPACES_UPDATED, updated);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(tabs).toEqual([
        expect.objectContaining({ id: "stays", workspaceId: personal, bookmarked: true }),
      ]);
      expect(getWorkspace(personal)).toBeDefined();
      expect(getWorkspace(personal)?.syncId).toBeUndefined();
      expect(updated).toHaveBeenCalledWith({ workspace: getWorkspace(personal) });
      expect(deleted).not.toHaveBeenCalled();
    });

    it.each([
      ["closes a tab's sub-tabs, then the tab", false],
      ["keeps a tab and its workspace when the user stays on a sub-tab", true],
    ])("%s", async (_, stays) => {
      const { commands, personal, closeTab } = await setupDelete((personal) => [
        makeTab({ id: "parent" as TabId, workspaceId: personal }),
      ]);
      let subTabs = true;
      hasSubTabs.mockImplementation((id) => id === "parent" && subTabs);
      const closeSubTabs = vi.fn(async () => {
        if (stays) throw new Error("The user stayed on the page");
        subTabs = false;
      });
      commands.handle(SUB_TABS_CLOSE_ALL, closeSubTabs);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeSubTabs).toHaveBeenCalledWith({ parentTabId: "parent" });
      expect(closeTab).toHaveBeenCalledTimes(stays ? 0 : 1);
      expect(getWorkspace(personal) !== undefined).toBe(stays);
    });

    it("closes a sub-tab opened while the others closed", async () => {
      const { commands, personal, closeTab } = await setupDelete((personal) => [
        makeTab({ id: "parent" as TabId, workspaceId: personal }),
      ]);
      let open = 2;
      hasSubTabs.mockImplementation(() => open > 0);
      const closeSubTabs = vi.fn(async () => {
        open--;
      });
      commands.handle(SUB_TABS_CLOSE_ALL, closeSubTabs);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeSubTabs).toHaveBeenCalledTimes(2);
      expect(closeTab).toHaveBeenCalledTimes(1);
      expect(getWorkspace(personal)).toBeUndefined();
    });

    it("doesn't close the sub-tabs of a tab pinned while its stack was read", async () => {
      const { commands, personal } = await setupDelete((personal) => [
        makeTab({ id: "parent" as TabId, workspaceId: personal }),
      ]);
      commands.unhandle(SUB_TABS_GET_STACK);
      commands.handle(SUB_TABS_GET_STACK, async ({ parentTabId }) => {
        vi.mocked(isPinned).mockReturnValue(true);
        return [
          { id: "sub-tab" as TabId, parentTabId, url: "", title: "", favicon: "", loading: false },
        ];
      });
      const closeSubTabs = vi.fn(async () => {});
      commands.handle(SUB_TABS_CLOSE_ALL, closeSubTabs);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeSubTabs).not.toHaveBeenCalled();
    });

    it("keeps a tab whose sub-tabs keep reopening", async () => {
      const { commands, personal, closeTab } = await setupDelete((personal) => [
        makeTab({ id: "parent" as TabId, workspaceId: personal }),
      ]);
      hasSubTabs.mockReturnValue(true);
      const closeSubTabs = vi.fn(async () => {});
      commands.handle(SUB_TABS_CLOSE_ALL, closeSubTabs);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeSubTabs).toHaveBeenCalledTimes(3);
      expect(closeTab).not.toHaveBeenCalled();
      expect(getWorkspace(personal)).toBeDefined();
    });

    it("keeps a tab pinned while its sub-tabs closed", async () => {
      const { commands, work, personal, tabs, closeTab } = await setupDelete((personal) => [
        makeTab({ id: "parent" as TabId, workspaceId: personal }),
      ]);
      let subTabs = true;
      hasSubTabs.mockImplementation(() => subTabs);
      commands.handle(SUB_TABS_CLOSE_ALL, async () => {
        subTabs = false;
        vi.mocked(isPinned).mockReturnValue(true);
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeTab).not.toHaveBeenCalled();
      expect(tabs).toEqual([expect.objectContaining({ id: "parent", workspaceId: work })]);
    });

    it("closes tabs opened while others close, but not forever", async () => {
      const { commands, personal, tabs, closeTab, remove } = await setupDelete((personal) => [
        makeTab({ id: "first" as TabId, workspaceId: personal }),
      ]);
      let opened = 0;
      closeTab.mockImplementation(async ({ tabId }) => {
        remove(tabId);
        // Something keeps opening a replacement.
        tabs.push(makeTab({ id: `new-${++opened}` as TabId, workspaceId: personal }));
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeTab).toHaveBeenCalledTimes(3);
      expect(getWorkspace(personal)).toBeDefined();

      closeTab.mockImplementation(async ({ tabId }) => {
        remove(tabId);
      });
      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });
      expect(getWorkspace(personal)).toBeUndefined();
    });

    it("doesn't move a tab out of a workspace being deleted", async () => {
      const { commands, personal, tabs, closeTab, setActiveWsId } = await setupDelete(
        (personal) => [
          makeTab({ id: "first" as TabId, workspaceId: personal }),
          makeTab({ id: "second" as TabId, workspaceId: personal }),
        ],
      );
      setActiveWsId(personal);
      const target = await commands.send(WORKSPACES_CREATE, { name: "T", color: "red", icon: "T" });
      closeTab.mockImplementationOnce(async ({ tabId }) => {
        await commands.send(WORKSPACES_MOVE_TAB, {
          tabId: "second" as TabId,
          targetWorkspaceId: target,
        });
        tabs.splice(
          tabs.findIndex((tab) => tab.id === tabId),
          1,
        );
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(tabs).toEqual([]);
      expect(getWorkspace(personal)).toBeUndefined();
    });

    it("moves a pinned tab out of the deleted workspace's folders", async () => {
      const { commands, work, personal, tabs, closeTab } = await setupDelete((personal) => [
        makeTab({
          id: "pinned" as TabId,
          workspaceId: personal,
          bookmarked: true,
          folderId: "folder" as FolderId,
        }),
      ]);
      vi.mocked(isPinned).mockReturnValue(true);

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(closeTab).not.toHaveBeenCalled();
      expect(tabs).toEqual([
        expect.objectContaining({ workspaceId: work, bookmarked: true, folderId: null }),
      ]);
    });

    it("runs overlapping deletes one at a time", async () => {
      const { commands, work, personal, tabs, closeTab, remove } = await setupDelete((personal) => [
        makeTab({ id: "pinned" as TabId, workspaceId: personal }),
        makeTab({ id: "temporary" as TabId, workspaceId: personal, bookmarked: false }),
      ]);
      vi.mocked(isPinned).mockImplementation((id) => id === "pinned");
      const third = await commands.send(WORKSPACES_CREATE, {
        name: "Third",
        color: "green",
        icon: "T",
      });
      let finishClose = () => {};
      closeTab.mockImplementation(
        ({ tabId }) =>
          new Promise<void>((resolve) => {
            finishClose = () => {
              remove(tabId);
              resolve();
            };
          }),
      );

      // Personal's pinned tab goes to Work, which is deleted next, so it must end up in Third.
      const first = commands.send(WORKSPACES_DELETE, { workspaceId: personal });
      const second = commands.send(WORKSPACES_DELETE, { workspaceId: work });
      await vi.waitFor(() => expect(closeTab).toHaveBeenCalled());
      finishClose();
      await Promise.all([first, second]);

      expect(getWorkspace(personal)).toBeUndefined();
      expect(getWorkspace(work)).toBeUndefined();
      expect(tabs.map((tab) => [tab.id, tab.workspaceId])).toEqual([["pinned", third]]);
    });

    it("never deletes the last workspace when deletes overlap", async () => {
      const { commands, work, personal } = await setupDelete(() => []);

      await Promise.all([
        commands.send(WORKSPACES_DELETE, { workspaceId: personal }),
        commands.send(WORKSPACES_DELETE, { workspaceId: work }),
      ]);

      expect(getWorkspace(work)).toBeDefined();
    });

    it.each([
      ["synced workspace", [true]],
      ["workspace that just stopped syncing", [true, false]],
    ])("saves a %s as not synced before any tab closes", async (_, steps) => {
      const { commands, dataStore, personal, closeTab } = await setupDelete((personal) => [
        makeTab({ workspaceId: personal, bookmarked: true }),
      ]);
      for (const synced of steps)
        await commands.send(WORKSPACES_SET_SYNCED, { workspaceId: personal, synced });
      const flush = vi.fn(async () => {});
      dataStore.flush = flush;
      const saved = dataStore.collection<PersistedWorkspace>("workspaces");
      const atClose: { listed: boolean; syncId?: string; saved?: string; flushed: boolean }[] = [];
      closeTab.mockImplementation(async () => {
        const ws = getWorkspace(personal);
        atClose.push({
          listed: !!ws,
          syncId: ws?.syncId,
          saved: (await saved.findOne(personal))?.syncId,
          flushed: flush.mock.calls.length > 0,
        });
        throw new Error("The user stayed on the page");
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(atClose).toEqual([
        { listed: true, syncId: undefined, saved: undefined, flushed: true },
      ]);
    });

    it("keeps the workspace synced when stopping its sync can't be saved", async () => {
      const { commands, dataStore, personal, closeTab } = await setupDelete((personal) => [
        makeTab({ workspaceId: personal, bookmarked: true }),
      ]);
      await commands.send(WORKSPACES_SET_SYNCED, { workspaceId: personal, synced: true });
      const syncId = getWorkspace(personal)?.syncId;
      dataStore.flush = vi.fn(async () => {
        throw new Error("Disk full");
      });

      await expect(commands.send(WORKSPACES_DELETE, { workspaceId: personal })).rejects.toThrow();
      // A retry tries to save it again before closing anything.
      await expect(commands.send(WORKSPACES_DELETE, { workspaceId: personal })).rejects.toThrow();

      expect(getWorkspace(personal)?.syncId).toBe(syncId);
      expect(closeTab).not.toHaveBeenCalled();
    });

    it("doesn't let sync give a workspace being deleted its key back", async () => {
      const { commands, personal, closeTab } = await setupDelete((personal) => [
        makeTab({ workspaceId: personal, bookmarked: true }),
      ]);
      const syncIds: (string | undefined)[] = [];
      closeTab.mockImplementation(async () => {
        setWorkspaceSyncId(personal, "restored-key");
        syncIds.push(getWorkspace(personal)?.syncId);
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(syncIds).toEqual([undefined]);
    });

    it("doesn't start syncing a workspace being deleted", async () => {
      const { commands, personal, closeTab } = await setupDelete((personal) => [
        makeTab({ workspaceId: personal, bookmarked: true }),
      ]);
      const syncIds: (string | undefined)[] = [];
      closeTab.mockImplementation(async () => {
        await commands.send(WORKSPACES_SET_SYNCED, { workspaceId: personal, synced: true });
        syncIds.push(getWorkspace(personal)?.syncId);
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(syncIds).toEqual([undefined]);
    });

    it("shows a page it asks about, then goes back to the workspace the user was in", async () => {
      type ShowPage = Parameters<
        ReturnType<typeof createMockPlatform>["onShowPageBeforeAsking"]
      >[0];
      let showPage: ShowPage = () => {};
      const { commands, deps, personal, tabs, closeTab, setActiveWsId } = await setupDelete(
        (personal) => [makeTab({ id: "asks" as TabId, workspaceId: personal, bookmarked: true })],
        {
          onShowPageBeforeAsking: vi.fn((callback: ShowPage) => {
            showPage = callback;
            return () => {};
          }),
        },
      );
      const empty = await commands.send(WORKSPACES_CREATE, { name: "E", color: "red", icon: "E" });
      setActiveWsId(empty);
      commands.unhandle(TABS_ACTIVATE);
      commands.handle(TABS_ACTIVATE, async ({ tabId }) => {
        deps.setActiveTabId(tabId);
      });
      const shownIn: (WorkspaceId | undefined)[] = [];
      closeTab.mockImplementation(async ({ tabId }) => {
        const goBack = await showPage(tabId);
        shownIn.push(deps.getActiveWorkspaceId());
        await goBack?.();
        throw new Error("The user stayed on the page");
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(shownIn).toEqual([personal]);
      expect(deps.getActiveWorkspaceId()).toBe(empty);
      expect(deps.getActiveTabId()).toBeUndefined();
      expect(tabs).toEqual([expect.objectContaining({ id: "asks", workspaceId: personal })]);
    });

    it("doesn't move tabs into a workspace being deleted, and leaves it once deleted", async () => {
      const {
        commands,
        events,
        deps,
        work,
        personal,
        tabs,
        closeTab,
        remove,
        setActiveWsId,
        setActiveTabId,
      } = await setupDelete((personal) => [
        makeTab({ id: "bookmark" as TabId, workspaceId: personal, bookmarked: true }),
      ]);
      const other = makeTab({ id: "other" as TabId, bookmarked: false });
      other.workspaceId = work;
      tabs.push(other);
      setActiveWsId(work);
      setActiveTabId(other.id);
      const switched = vi.fn();
      events.on(WORKSPACES_SWITCHED, switched);
      closeTab.mockImplementation(async ({ tabId }) => {
        await commands.send(WORKSPACES_MOVE_TAB, { targetWorkspaceId: personal });
        await commands.send(WORKSPACES_SWITCH, { workspaceId: personal });
        remove(tabId);
      });

      await commands.send(WORKSPACES_DELETE, { workspaceId: personal });

      expect(switched).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: work, previousWorkspaceId: personal }),
      );
      expect(deps.getActiveWorkspaceId()).toBe(work);
      expect(other.workspaceId).toBe(work);
    });
  });

  describe("WORKSPACES_MOVE_TAB", () => {
    it.each([true, false])(
      "moves the %s active tab and follows it, preserving source selection",
      async (moveActive) => {
        const { commands, events, deps, platform, setActiveTabId, setActiveWsId } = setup();
        const source = await commands.send(WORKSPACES_CREATE, {
          name: "Work",
          color: "blue",
          icon: "W",
        });
        const target = await commands.send(WORKSPACES_CREATE, {
          name: "Personal",
          color: "red",
          icon: "P",
        });
        const moved = makeTab({ id: "moved" as TabId, workspaceId: source, bookmarked: false });
        const remaining = makeTab({ id: "remaining" as TabId, workspaceId: source });
        const tabs = [moved, remaining];
        vi.mocked(getTabsForWorkspace).mockImplementation((id) =>
          tabs.filter((tab) => tab.workspaceId === id),
        );
        setActiveWsId(source);
        const active = moveActive ? moved.id : remaining.id;
        setActiveTabId(active);
        events.emit(TABS_ACTIVATED, { tabId: active, previousTabId: null });
        getWorkspace(target)!.activeTabId = "old-target" as TabId;
        commands.unhandle(TABS_SET_WORKSPACE);
        commands.handle(TABS_SET_WORKSPACE, async ({ tabId, workspaceId }) => {
          tabs.find((tab) => tab.id === tabId)!.workspaceId = workspaceId;
        });
        commands.unhandle(TABS_ACTIVATE);
        commands.handle(TABS_ACTIVATE, async ({ tabId }) => {
          const previousTabId = deps.getActiveTabId() ?? null;
          setActiveTabId(tabId);
          events.emit(TABS_ACTIVATED, { tabId, previousTabId });
        });
        const switched = vi.fn();
        events.on(WORKSPACES_SWITCHED, switched);
        const before = { ...moved };
        await commands.send(WORKSPACES_MOVE_TAB, {
          targetWorkspaceId: target,
          ...(moveActive ? {} : { tabId: moved.id }),
        });
        expect(moved).toEqual({ ...before, workspaceId: target });
        expect(tabs).toHaveLength(2);
        expect(deps.getActiveWorkspaceId()).toBe(target);
        expect(deps.getActiveTabId()).toBe(moved.id);
        expect(switched).toHaveBeenCalledWith({
          workspaceId: target,
          previousWorkspaceId: source,
          workspaceName: "Personal",
        });
        expect(platform.closeTab).not.toHaveBeenCalled();
        await commands.send(WORKSPACES_SWITCH, { workspaceId: source });
        expect(deps.getActiveTabId()).toBe(remaining.id);
      },
    );

    it.each(["missing-tab", "missing-workspace", "same-workspace", "pinned"])(
      "ignores %s moves",
      async (kind) => {
        const { commands, deps, setActiveTabId, setActiveWsId } = setup();
        const source = await commands.send(WORKSPACES_CREATE, {
          name: "Work",
          color: "blue",
          icon: "W",
        });
        const target = await commands.send(WORKSPACES_CREATE, {
          name: "Personal",
          color: "red",
          icon: "P",
        });
        const tab = makeTab({ workspaceId: source });
        vi.mocked(getTabsForWorkspace).mockReturnValue([tab]);
        vi.mocked(isPinned).mockReturnValue(kind === "pinned");
        setActiveWsId(source);
        setActiveTabId(tab.id);
        const setWorkspace = vi.fn();
        commands.unhandle(TABS_SET_WORKSPACE);
        commands.handle(TABS_SET_WORKSPACE, setWorkspace);
        await commands.send(WORKSPACES_MOVE_TAB, {
          tabId: kind === "missing-tab" ? ("missing" as TabId) : tab.id,
          targetWorkspaceId:
            kind === "missing-workspace"
              ? ("missing" as WorkspaceId)
              : kind === "same-workspace"
                ? source
                : target,
        });
        expect(setWorkspace).not.toHaveBeenCalled();
        expect(deps.getActiveWorkspaceId()).toBe(source);
        vi.mocked(isPinned).mockReturnValue(false);
      },
    );
  });
});

describe("cancelled quit", () => {
  type QuitCancelled = Parameters<ReturnType<typeof createMockPlatform>["onQuitCancelled"]>[0];

  it.each([
    ["in another workspace", "other", "none", "other"],
    ["in another workspace while a pinned tab is shown", "other", "pinned-active", "other"],
    ["in this workspace", "this", "none", "this"],
    ["pinned", "other", "stayed", "this"],
  ] as const)("shows a page the user stayed on %s", async (_, where, pinned, workspaceAfter) => {
    let cancelQuit: QuitCancelled = () => {};
    const ctx = setup({
      onQuitCancelled: vi.fn((callback: QuitCancelled) => {
        cancelQuit = callback;
        return () => {};
      }),
    });
    const here = await ctx.commands.send(WORKSPACES_CREATE, {
      name: "Work",
      color: "blue",
      icon: "W",
    });
    const other = await ctx.commands.send(WORKSPACES_CREATE, {
      name: "Personal",
      color: "red",
      icon: "P",
    });
    const stayed = makeTab({
      id: "stayed" as TabId,
      workspaceId: where === "other" ? other : here,
    });
    const pinnedTab = "pinned" as TabId;
    vi.mocked(getTabsForWorkspace).mockImplementation((id) =>
      id === stayed.workspaceId ? [stayed] : [],
    );
    vi.mocked(isPinned).mockImplementation((id) =>
      pinned === "stayed" ? id === stayed.id : pinned === "pinned-active" && id === pinnedTab,
    );
    ctx.setActiveWsId(here);
    ctx.setActiveTabId(pinned === "pinned-active" ? pinnedTab : undefined);
    ctx.commands.unhandle(TABS_ACTIVATE);
    ctx.commands.handle(TABS_ACTIVATE, async ({ tabId }) => {
      ctx.setActiveTabId(tabId);
    });

    cancelQuit({ unloadedTabIds: [], stayedTabId: stayed.id });

    const switches = workspaceAfter === "other";
    await vi.waitFor(() => {
      expect(ctx.deps.getActiveWorkspaceId()).toBe(switches ? other : here);
      if (switches) expect(ctx.deps.getActiveTabId()).toBe(stayed.id);
    });
    // The tabs feature shows a stayed page in this workspace or a pinned one.
    if (!switches) expect(ctx.deps.getActiveTabId()).not.toBe(stayed.id);
    vi.mocked(isPinned).mockReset();
    vi.mocked(isPinned).mockReturnValue(false);
  });
});

// #140: quitting shows a page with unsaved changes before asking about it.
describe("showing a page before asking about it when quitting", () => {
  type ShowPage = Parameters<ReturnType<typeof createMockPlatform>["onShowPageBeforeAsking"]>[0];

  it.each([
    ["in another workspace", "other", "none", "other"],
    ["in another workspace while a pinned tab is shown", "other", "pinned-active", "other"],
    ["in this workspace", "this", "none", "this"],
    ["pinned", "other", "asked", "this"],
  ] as const)("shows a page %s", async (_, where, pinned, workspaceAfter) => {
    let showPage: ShowPage = () => {};
    const ctx = setup({
      onShowPageBeforeAsking: vi.fn((callback: ShowPage) => {
        showPage = callback;
        return () => {};
      }),
    });
    const here = await ctx.commands.send(WORKSPACES_CREATE, {
      name: "Work",
      color: "blue",
      icon: "W",
    });
    const other = await ctx.commands.send(WORKSPACES_CREATE, {
      name: "Personal",
      color: "red",
      icon: "P",
    });
    const asked = makeTab({ id: "asked" as TabId, workspaceId: where === "other" ? other : here });
    const pinnedTab = "pinned" as TabId;
    vi.mocked(getTabsForWorkspace).mockImplementation((id) =>
      id === asked.workspaceId ? [asked] : [],
    );
    vi.mocked(isPinned).mockImplementation((id) =>
      pinned === "asked" ? id === asked.id : pinned === "pinned-active" && id === pinnedTab,
    );
    ctx.setActiveWsId(here);
    ctx.setActiveTabId(pinned === "pinned-active" ? pinnedTab : undefined);
    ctx.commands.unhandle(TABS_ACTIVATE);
    ctx.commands.handle(TABS_ACTIVATE, async ({ tabId }) => {
      ctx.setActiveTabId(tabId);
    });

    // The prompt waits for the page to be shown.
    await showPage(asked.id);

    expect(ctx.deps.getActiveWorkspaceId()).toBe(workspaceAfter === "other" ? other : here);
    expect(ctx.deps.getActiveTabId()).toBe(asked.id);
    vi.mocked(isPinned).mockReset();
    vi.mocked(isPinned).mockReturnValue(false);
  });

  // #150: after asking about a tab the user closed, go back to the page they were on.
  describe("going back after asking", () => {
    afterEach(() => {
      vi.mocked(isPinned).mockImplementation(() => false);
    });

    async function setupGoingBack(where: "this" | "other") {
      let showPage: ShowPage = () => {};
      const ctx = setup({
        onShowPageBeforeAsking: vi.fn((callback: ShowPage) => {
          showPage = callback;
          return () => {};
        }),
      });
      const here = await ctx.commands.send(WORKSPACES_CREATE, {
        name: "Work",
        color: "blue",
        icon: "W",
      });
      const other = await ctx.commands.send(WORKSPACES_CREATE, {
        name: "Personal",
        color: "red",
        icon: "P",
      });
      const current = makeTab({ id: "current" as TabId, workspaceId: here });
      const remembered = makeTab({ id: "remembered" as TabId, workspaceId: other });
      const asked = makeTab({
        id: "asked" as TabId,
        workspaceId: where === "other" ? other : here,
      });
      vi.mocked(getTabsForWorkspace).mockImplementation((id) =>
        [current, remembered, asked].filter((tab) => tab.workspaceId === id),
      );
      ctx.commands.unhandle(TABS_ACTIVATE);
      ctx.commands.handle(TABS_ACTIVATE, async ({ tabId }) => {
        const previousTabId = ctx.deps.getActiveTabId() ?? null;
        ctx.setActiveTabId(tabId);
        ctx.events.emit(TABS_ACTIVATED, { tabId, previousTabId });
      });
      // The other workspace was last left on another tab.
      await ctx.commands.send(WORKSPACES_SWITCH, { workspaceId: other });
      await ctx.commands.send(TABS_ACTIVATE, { tabId: remembered.id });
      await ctx.commands.send(WORKSPACES_SWITCH, { workspaceId: here });
      await ctx.commands.send(TABS_ACTIVATE, { tabId: current.id });
      return {
        ...ctx,
        here,
        other,
        current,
        remembered,
        asked,
        showPage: () => showPage(asked.id),
      };
    }

    it.each(["this", "other"] as const)("goes back from a page in %s workspace", async (where) => {
      const ctx = await setupGoingBack(where);
      const goBack = await ctx.showPage();
      expect(ctx.deps.getActiveTabId()).toBe(ctx.asked.id);

      await goBack?.();

      expect(ctx.deps.getActiveWorkspaceId()).toBe(ctx.here);
      expect(ctx.deps.getActiveTabId()).toBe(ctx.current.id);
      // The other workspace still opens on the tab it was left on.
      await ctx.commands.send(WORKSPACES_SWITCH, { workspaceId: ctx.other });
      expect(ctx.deps.getActiveTabId()).toBe(ctx.remembered.id);
    });

    it("goes back to a pinned tab, and the workspace still remembers its own tab", async () => {
      const ctx = await setupGoingBack("this");
      const pinned = "pinned" as TabId;
      vi.mocked(isPinned).mockImplementation((id) => id === pinned);
      await ctx.commands.send(TABS_ACTIVATE, { tabId: pinned });
      const goBack = await ctx.showPage();
      expect(ctx.deps.getActiveTabId()).toBe(ctx.asked.id);

      await goBack?.();

      expect(ctx.deps.getActiveTabId()).toBe(pinned);
      expect(getWorkspace(ctx.here)?.activeTabId).toBe(ctx.current.id);
    });

    it("stays on the page when the one the user was on closed meanwhile", async () => {
      const ctx = await setupGoingBack("other");
      const goBack = await ctx.showPage();
      vi.mocked(getTabsForWorkspace).mockImplementation((id) =>
        [ctx.remembered, ctx.asked].filter((tab) => tab.workspaceId === id),
      );

      await goBack?.();

      expect(ctx.deps.getActiveWorkspaceId()).toBe(ctx.other);
      expect(ctx.deps.getActiveTabId()).toBe(ctx.asked.id);
    });

    it("stays in the workspace the user switched to while a pinned page was shown", async () => {
      const ctx = await setupGoingBack("this");
      vi.mocked(isPinned).mockImplementation((id) => id === ctx.asked.id);
      const goBack = await ctx.showPage();
      expect(ctx.deps.getActiveTabId()).toBe(ctx.asked.id);
      // The pinned page stays shown in the other workspace.
      await ctx.commands.send(WORKSPACES_SWITCH, { workspaceId: ctx.other });

      await goBack?.();

      expect(ctx.deps.getActiveWorkspaceId()).toBe(ctx.other);
      expect(ctx.deps.getActiveTabId()).toBe(ctx.asked.id);
    });

    it("stays where the user went while the page was shown", async () => {
      const ctx = await setupGoingBack("this");
      const goBack = await ctx.showPage();
      const elsewhere = "elsewhere" as TabId;
      await ctx.commands.send(TABS_ACTIVATE, { tabId: elsewhere });

      await goBack?.();

      expect(ctx.deps.getActiveTabId()).toBe(elsewhere);
    });
  });

  it("leaves sub-tabs to the sub-tabs feature", async () => {
    let showPage: ShowPage = () => {};
    const ctx = setup({
      onShowPageBeforeAsking: vi.fn((callback: ShowPage) => {
        showPage = callback;
        return () => {};
      }),
    });
    vi.mocked(getTabsForWorkspace).mockReturnValue([]);
    const activate = vi.fn(async () => {});
    ctx.commands.unhandle(TABS_ACTIVATE);
    ctx.commands.handle(TABS_ACTIVATE, activate);
    await showPage("sub-tab" as TabId);
    expect(activate).not.toHaveBeenCalled();
  });
});

describe("start()", () => {
  it("restores persisted workspaces", async () => {
    const dataStore = new MemoryDataStore();
    const wsColl = dataStore.collection("workspaces");
    await wsColl.insert({ id: "ws-1", name: "Work", color: "blue", icon: "W", order: 0 });
    await wsColl.insert({ id: "ws-2", name: "Personal", color: "red", icon: "P", order: 1 });

    const commands = new CommandBus<AllCommands>();
    const events = new EventBus<AllEvents>();
    const platform = createMockPlatform();
    let activeWsId: WorkspaceId | undefined;
    commands.handle(TABS_ACTIVATE, async () => {});
    commands.handle(TABS_NAVIGATE, async () => {});

    const deps = {
      commands,
      events,
      platform,
      dataStore,
      getActiveWindowId: () => WIN_ID as WindowId | undefined,
      getActiveTabId: () => undefined as TabId | undefined,
      setActiveTabId: () => {},
      getActiveWorkspaceId: () => activeWsId,
      setActiveWorkspaceId: (id: WorkspaceId) => {
        activeWsId = id;
      },
      getTabsForWorkspace: (wsId: WorkspaceId) => getTabsForWorkspace(wsId),
    };
    feature.register(deps);

    const listChanged = vi.fn();
    events.on(WORKSPACES_LIST_CHANGED, listChanged);

    await feature.start?.(deps);

    expect(activeWsId).toBe("ws-1" as WorkspaceId);
    expect(listChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaces: expect.arrayContaining([
          expect.objectContaining({ name: "Work" }),
          expect.objectContaining({ name: "Personal" }),
        ]),
      }),
    );
  });

  it("creates default workspace when empty", async () => {
    const dataStore = new MemoryDataStore();
    const commands = new CommandBus<AllCommands>();
    const events = new EventBus<AllEvents>();
    const platform = createMockPlatform();
    let activeWsId: WorkspaceId | undefined;
    commands.handle(TABS_ACTIVATE, async () => {});
    commands.handle(TABS_NAVIGATE, async () => {});

    const deps = {
      commands,
      events,
      platform,
      dataStore,
      getActiveWindowId: () => WIN_ID as WindowId | undefined,
      getActiveTabId: () => undefined as TabId | undefined,
      setActiveTabId: () => {},
      getActiveWorkspaceId: () => activeWsId,
      setActiveWorkspaceId: (id: WorkspaceId) => {
        activeWsId = id;
      },
      getTabsForWorkspace: (wsId: WorkspaceId) => getTabsForWorkspace(wsId),
    };
    feature.register(deps);

    const created = vi.fn();
    events.on(WORKSPACES_CREATED, created);

    await feature.start?.(deps);

    expect(activeWsId).toBeDefined();
    expect(created).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: expect.objectContaining({ name: "Work" }),
      }),
    );
  });
});
