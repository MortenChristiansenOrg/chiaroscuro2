import type { CommandBus } from "../../bus/command-bus";
import type { EventBus } from "../../bus/event-bus";
import type { Collection, DataStore } from "../../data/types";
import type { Platform } from "../../platform/types";
import { defineFeature } from "../../shared/define-feature";
import { featureState } from "../../shared/feature-state";
import { logError } from "../../shared/log";
import type { TabId, WindowId, WorkspaceId } from "../../shared/types";
import { isPinned } from "../pinned-tabs/pinned-tabs.main";
import {
  SUB_TABS_CLOSE_ALL,
  SUB_TABS_GET_STACK,
  type SubTabsCommands,
} from "../sub-tabs/sub-tabs.shared";
import type { Tab, TabsCommands, TabsEvents } from "../tabs/tabs.shared";
import {
  TABS_ACTIVATE,
  TABS_ACTIVATED,
  TABS_CLOSE,
  TABS_NAVIGATE,
  TABS_SET_FOLDER_ID,
  TABS_SET_WORKSPACE,
  TABS_UPDATED,
} from "../tabs/tabs.shared";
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
  type Workspace,
  type WorkspacesCommands,
  type WorkspacesEvents,
} from "./workspaces.shared";

type AllCommands = WorkspacesCommands &
  TabsCommands &
  Pick<SubTabsCommands, typeof SUB_TABS_CLOSE_ALL | typeof SUB_TABS_GET_STACK>;
type AllEvents = WorkspacesEvents & Pick<TabsEvents, typeof TABS_UPDATED | typeof TABS_ACTIVATED>;

interface Deps {
  commands: CommandBus<AllCommands>;
  events: EventBus<AllEvents>;
  platform: Platform;
  dataStore: DataStore;
  getActiveWindowId: () => WindowId | undefined;
  getActiveTabId: () => TabId | undefined;
  setActiveTabId: (tabId: TabId | undefined) => void;
  getActiveWorkspaceId: () => WorkspaceId | undefined;
  setActiveWorkspaceId: (id: WorkspaceId) => void;
  getTabsForWorkspace: (workspaceId: WorkspaceId) => Tab[];
}

const _state = featureState<{
  workspaces: Map<WorkspaceId, Workspace>;
  originalUrls: Map<TabId, string>;
  deleting: ReadonlySet<WorkspaceId>;
  save: (ws: Workspace) => void;
  emitUpdated: (ws: Workspace) => void;
  emitCreated: (ws: Workspace) => void;
  switchTo: (id: WorkspaceId) => Promise<void>;
  remove: (id: WorkspaceId) => void;
}>("workspaces");

export function getWorkspace(id: WorkspaceId): Workspace | undefined {
  return _state.initialized ? _state.get().workspaces.get(id) : undefined;
}

export function getAllWorkspaces(): Workspace[] {
  return _state.initialized ? [..._state.get().workspaces.values()] : [];
}

export function isPrivacyWorkspace(id: WorkspaceId): boolean {
  return _state.initialized ? (_state.get().workspaces.get(id)?.privacyMode ?? false) : false;
}

let stopQuitCancelled: (() => void) | undefined;
let stopShowPage: (() => void) | undefined;

export default defineFeature<Deps>({
  register(deps) {
    const {
      commands,
      events,
      platform,
      dataStore,
      getActiveTabId,
      setActiveTabId,
      getActiveWorkspaceId,
      setActiveWorkspaceId,
      getTabsForWorkspace,
    } = deps;

    const wsCollection: Collection<PersistedWorkspace> = dataStore.collection("workspaces");
    const workspaces = new Map<WorkspaceId, Workspace>();
    const originalUrls = new Map<TabId, string>();
    // Workspaces whose tabs are closing because they are being deleted.
    const deleting = new Set<WorkspaceId>();

    function emitListChanged(): void {
      events.emit(WORKSPACES_LIST_CHANGED, { workspaces: [...workspaces.values()] });
    }

    function persistWorkspace(ws: Workspace, order: number): void {
      const persisted: PersistedWorkspace = {
        id: ws.id,
        name: ws.name,
        color: ws.color,
        icon: ws.icon,
        ...(ws.privacyMode && { privacyMode: true }),
        ...(ws.syncId && { syncId: ws.syncId }),
        order,
      };
      // Replaces the whole record, so a property that was removed, such as syncId, stays removed.
      wsCollection.upsert(persisted).catch(logError("workspaces", "persist"));
    }

    function save(ws: Workspace): void {
      const index = [...workspaces.keys()].indexOf(ws.id);
      persistWorkspace(ws, index >= 0 ? index : workspaces.size - 1);
    }

    _state.init({
      workspaces,
      originalUrls,
      deleting,
      save,
      emitUpdated(ws) {
        events.emit(WORKSPACES_UPDATED, { workspace: ws });
        emitListChanged();
      },
      emitCreated(ws) {
        events.emit(WORKSPACES_CREATED, { workspace: ws });
        emitListChanged();
      },
      switchTo: (workspaceId) => commands.send(WORKSPACES_SWITCH, { workspaceId }),
      remove(workspaceId) {
        wsCollection.remove(workspaceId).catch(logError("workspaces", "remove"));
        events.emit(WORKSPACES_DELETED, { workspaceId });
        emitListChanged();
      },
    });

    // Keep workspace activeTabId up-to-date on every non-pinned tab activation,
    // so the workspace always remembers the last workspace-local tab even if the
    // user later clicks a pinned tab before switching workspaces.
    events.on(TABS_ACTIVATED, ({ tabId }) => {
      const wsId = getActiveWorkspaceId();
      if (!wsId || !tabId) return;
      if (isPinned(tabId)) return;
      const ws = workspaces.get(wsId);
      if (ws) ws.activeTabId = tabId;
    });

    // Track original URLs when tabs are first bookmarked, and follow a bookmark's fixed
    // address when it changes, as when another machine's synced version moves it.
    events.on(TABS_UPDATED, (payload) => {
      const { tab } = payload;
      if (tab.bookmarked && tab.fixedUrl) originalUrls.set(tab.id, tab.fixedUrl);
      else if (tab.bookmarked && !originalUrls.has(tab.id)) originalUrls.set(tab.id, tab.url);
    });

    let pendingHideAllTabsTimer: ReturnType<typeof setTimeout> | null = null;

    commands.handle(WORKSPACES_SWITCH, async (payload) => {
      const { workspaceId } = payload;
      const ws = workspaces.get(workspaceId);
      if (!ws) return;

      const previousWsId = getActiveWorkspaceId() ?? null;
      if (previousWsId === workspaceId) return;

      if (pendingHideAllTabsTimer !== null) {
        clearTimeout(pendingHideAllTabsTimer);
        pendingHideAllTabsTimer = null;
      }

      const activeTabId = getActiveTabId() ?? null;
      const activePinned = activeTabId ? isPinned(activeTabId) : false;

      // Save current ws active tab (skip pinned tabs — they're global)
      if (previousWsId && !activePinned) {
        const prevWs = workspaces.get(previousWsId);
        if (prevWs) {
          prevWs.activeTabId = activeTabId;
        }
      }

      // Switch
      setActiveWorkspaceId(workspaceId);

      // If a pinned tab is active, keep it — pinned tabs span all workspaces
      if (activePinned) {
        // nothing to do — the pinned tab stays shown
      } else if (ws.activeTabId) {
        // TABS_ACTIVATE hides the previous active tab and shows the new one
        await commands.send(TABS_ACTIVATE, { tabId: ws.activeTabId });
      } else {
        const previousTabId = getActiveTabId() ?? null;
        setActiveTabId(undefined);
        // Emit deactivation first so the renderer updates the content area
        // background to transparent before we hide the tab's WebContentsView.
        // Without this delay, hideAllTabs removes the WCV immediately, revealing
        // the white content-bg before React re-renders with the empty-state bg.
        events.emit(TABS_ACTIVATED, { tabId: null, previousTabId });
        pendingHideAllTabsTimer = setTimeout(() => {
          platform.hideAllTabs();
          pendingHideAllTabsTimer = null;
        }, 50);
      }

      events.emit(WORKSPACES_SWITCHED, {
        workspaceId,
        previousWorkspaceId: previousWsId,
        workspaceName: ws.name,
      });
    });

    commands.handle(WORKSPACES_CREATE, async (payload) => {
      const id = crypto.randomUUID() as WorkspaceId;
      const ws: Workspace = {
        id,
        name: payload.name,
        color: payload.color,
        icon: payload.icon,
        privacyMode: payload.privacyMode,
        activeTabId: null,
      };
      workspaces.set(id, ws);
      persistWorkspace(ws, workspaces.size - 1);

      events.emit(WORKSPACES_CREATED, { workspace: ws });
      emitListChanged();
      return id;
    });

    commands.handle(WORKSPACES_UPDATE, async (payload) => {
      const ws = workspaces.get(payload.workspaceId);
      if (!ws) return;

      if (payload.changes.name !== undefined) ws.name = payload.changes.name;
      if (payload.changes.color !== undefined) ws.color = payload.changes.color;
      if (payload.changes.icon !== undefined) ws.icon = payload.changes.icon;
      if (payload.changes.privacyMode !== undefined) ws.privacyMode = payload.changes.privacyMode;

      // Find index for persistence
      const allWs = [...workspaces.values()];
      const idx = allWs.findIndex((w) => w.id === ws.id);
      persistWorkspace(ws, idx >= 0 ? idx : workspaces.size - 1);

      events.emit(WORKSPACES_UPDATED, { workspace: ws });
      emitListChanged();
    });

    commands.handle(WORKSPACES_SET_SYNCED, async ({ workspaceId, synced }) => {
      const ws = workspaces.get(workspaceId);
      // A workspace being deleted no longer syncs.
      if (!ws || !!ws.syncId === synced || deleting.has(workspaceId)) return;
      // Each start syncs as a new workspace: one that stopped syncing may still be synced
      // elsewhere, and is no longer the same.
      if (synced) ws.syncId = crypto.randomUUID();
      else delete ws.syncId;
      save(ws);
      events.emit(WORKSPACES_UPDATED, { workspace: ws });
      emitListChanged();
    });

    // Deletes run one at a time, so one can't move tabs into a workspace another is deleting.
    let deletes = Promise.resolve();
    commands.handle(WORKSPACES_DELETE, ({ workspaceId }) => {
      const run = deletes.then(() => deleteWorkspace(workspaceId));
      deletes = run.catch(() => {});
      return run;
    });

    async function deleteWorkspace(workspaceId: WorkspaceId): Promise<void> {
      const ws = workspaces.get(workspaceId);
      const defaultWs = [...workspaces.values()].find((w) => w.id !== workspaceId);
      if (!ws || !defaultWs) return; // Keep the last workspace

      // Nothing moves into or out of it, or starts syncing it, while its tabs close.
      deleting.add(workspaceId);
      try {
        // Stop syncing it first, and on disk (also when sync was just stopped), so a delete
        // cut short, even by a restart, can't upload its closed tabs as removals.
        const { syncId } = ws;
        if (syncId) {
          delete ws.syncId;
          save(ws);
        }
        try {
          await dataStore.flush?.();
        } catch (error) {
          // Maybe still synced on disk: a retry must save again before closing anything.
          if (syncId) {
            ws.syncId = syncId;
            save(ws);
          }
          throw error;
        }

        // Its tabs go with it. Pinned tabs belong to every workspace and stay.
        const inWorkspace = () => getTabsForWorkspace(workspaceId).filter((t) => !isPinned(t.id));
        const stillHere = (id: TabId) => inWorkspace().some((t) => t.id === id);
        async function close(id: TabId) {
          // A page the user stays on keeps its tab; the others still close. Sub-tabs close
          // first, also one opened meanwhile, so one the user stays on keeps its tab here too.
          // Sub-tabs that can't be read or keep reopening keep the tab too.
          const hasSubTabs = () =>
            commands.send(SUB_TABS_GET_STACK, { parentTabId: id }).then(
              (stack) => stack.length > 0,
              () => true,
            );
          let stayed = false;
          for (let pass = 0; !stayed; pass++) {
            // Checked again after reading the stack: a tab pinned meanwhile keeps its sub-tabs.
            if (!stillHere(id) || !(await hasSubTabs()) || !stillHere(id)) break;
            stayed =
              pass === 3 ||
              (await commands.send(SUB_TABS_CLOSE_ALL, { parentTabId: id }).then(
                () => false,
                () => true,
              ));
          }
          // A tab pinned while a page was asking stays.
          if (!stayed && stillHere(id))
            await commands.send(TABS_CLOSE, { tabId: id }).catch(() => {});
        }
        // Tabs opened while others close (say, by an extension) close too, a few rounds at
        // most so one that keeps reopening can't hold the delete forever.
        const tried = new Set<TabId>();
        for (let round = 0; round < 3; round++) {
          // The shown one closes last: closing it shows the workspace's next tab, which
          // would load and show each tab in turn.
          const tabs = inWorkspace()
            .filter((t) => !tried.has(t.id))
            .sort((a, b) => Number(a.id === getActiveTabId()) - Number(b.id === getActiveTabId()));
          if (tabs.length === 0) break;
          for (const { id } of tabs) {
            tried.add(id);
            await close(id);
          }
        }
        // A page the user stayed on keeps the workspace. It stays unsynced, so the tabs that
        // did close aren't removed on other machines.
        if (inWorkspace().length > 0) {
          if (syncId) {
            events.emit(WORKSPACES_UPDATED, { workspace: ws });
            emitListChanged();
          }
          return;
        }

        // Pinned tabs show in every workspace; they only need an existing one.
        for (const tab of getTabsForWorkspace(workspaceId)) {
          if (tab.folderId)
            await commands.send(TABS_SET_FOLDER_ID, { tabId: tab.id, folderId: null });
          await commands.send(TABS_SET_WORKSPACE, { tabId: tab.id, workspaceId: defaultWs.id });
        }

        workspaces.delete(workspaceId);
      } finally {
        deleting.delete(workspaceId);
      }

      // If deleting active workspace, switch to default
      if (getActiveWorkspaceId() === workspaceId) {
        await commands.send(WORKSPACES_SWITCH, { workspaceId: defaultWs.id });
      }

      wsCollection.remove(workspaceId).catch(logError("workspaces", "remove"));

      events.emit(WORKSPACES_DELETED, { workspaceId });
      emitListChanged();
    }

    commands.handle(WORKSPACES_MOVE_TAB, async (payload) => {
      const { targetWorkspaceId } = payload;
      const targetWs = workspaces.get(targetWorkspaceId);
      if (!targetWs || deleting.has(targetWorkspaceId)) return;

      const tabId = payload.tabId ?? getActiveTabId();
      if (!tabId || isPinned(tabId)) return;

      const currentWsId = getActiveWorkspaceId();
      // A workspace being deleted closes its tabs; none moves out.
      if (!currentWsId || currentWsId === targetWorkspaceId || deleting.has(currentWsId)) return;

      const allTabs = getTabsForWorkspace(currentWsId);
      const tab = allTabs.find((t) => t.id === tabId);
      if (!tab) return;

      await commands.send(TABS_SET_WORKSPACE, { tabId, workspaceId: targetWorkspaceId });

      // Remember a tab that still belongs to the source workspace on return.
      const sourceWs = workspaces.get(currentWsId);
      if (sourceWs && (sourceWs.activeTabId === tabId || getActiveTabId() === tabId)) {
        const remaining = allTabs.filter((t) => t.id !== tabId && !isPinned(t.id));
        sourceWs.activeTabId =
          remaining.reduce<Tab | undefined>(
            (best, candidate) =>
              !best || candidate.lastAccessedAt > best.lastAccessedAt ? candidate : best,
            undefined,
          )?.id ?? null;
      }

      // Cancel a pending empty-workspace hide before showing the moved tab.
      if (pendingHideAllTabsTimer !== null) {
        clearTimeout(pendingHideAllTabsTimer);
        pendingHideAllTabsTimer = null;
      }
      targetWs.activeTabId = tabId;
      setActiveWorkspaceId(targetWorkspaceId);
      await commands.send(TABS_ACTIVATE, { tabId });
      events.emit(WORKSPACES_SWITCHED, {
        workspaceId: targetWorkspaceId,
        previousWorkspaceId: currentWsId,
        workspaceName: targetWs.name,
      });
    });

    commands.handle(WORKSPACES_RESTORE_TAB, async () => {
      const tabId = getActiveTabId();
      if (!tabId) return;

      const originalUrl = originalUrls.get(tabId);
      if (!originalUrl) return;

      await commands.send(TABS_NAVIGATE, { url: originalUrl, tabId });
    });

    // ── Keyboard shortcuts ──────────────────────────────────────────
    // Ctrl+W: Close current tab
    const closeTab = () => {
      const tabId = getActiveTabId();
      if (tabId)
        commands.send(TABS_CLOSE, { tabId }).catch(logError("workspaces", "close tab shortcut"));
    };
    platform.registerShortcut("CommandOrControl+W", closeTab);
    platform.registerLocalShortcut("CommandOrControl+W", closeTab);

    // Ctrl+1..9: Switch to workspace N
    for (let n = 1; n <= 9; n++) {
      const switchToN = () => {
        const all = [...workspaces.values()];
        const ws = all[n - 1];
        if (ws)
          commands
            .send(WORKSPACES_SWITCH, { workspaceId: ws.id })
            .catch(logError("workspaces", "switch shortcut"));
      };
      platform.registerShortcut(`CommandOrControl+${n}`, switchToN);
      platform.registerLocalShortcut(`CommandOrControl+${n}`, switchToN);
    }

    // Ctrl+Shift+1..9: Move current tab to workspace N
    for (let n = 1; n <= 9; n++) {
      const moveToN = () => {
        const all = [...workspaces.values()];
        const ws = all[n - 1];
        if (ws)
          commands
            .send(WORKSPACES_MOVE_TAB, { targetWorkspaceId: ws.id })
            .catch(logError("workspaces", "move tab shortcut"));
      };
      platform.registerShortcut(`CommandOrControl+Shift+${n}`, moveToN);
      platform.registerLocalShortcut(`CommandOrControl+Shift+${n}`, moveToN);
    }

    // Show a page the user stayed on when quitting, even in another workspace.
    stopQuitCancelled?.();
    stopQuitCancelled = platform.onQuitCancelled(({ stayedTabId }) => {
      if (!stayedTabId || isPinned(stayedTabId)) return;
      const activeWsId = getActiveWorkspaceId();
      for (const ws of workspaces.values()) {
        if (ws.id === activeWsId) continue;
        if (!getTabsForWorkspace(ws.id).some((tab) => tab.id === stayedTabId)) continue;
        ws.activeTabId = stayedTabId;
        commands
          .send(WORKSPACES_SWITCH, { workspaceId: ws.id })
          // Switching keeps an active pinned tab shown.
          .then(() => commands.send(TABS_ACTIVATE, { tabId: stayedTabId }))
          .catch(logError("workspaces", "show page after quit"));
        return;
      }
    });

    // Show a page with unsaved changes before asking about it, even in another workspace. The
    // sub-tabs feature shows sub-tabs. When the user closed the page's tab, go back to the page
    // they were on afterwards, unless they moved on meanwhile or that page is gone.
    stopShowPage?.();
    stopShowPage = platform.onShowPageBeforeAsking(async (tabId) => {
      const fromWorkspaceId = getActiveWorkspaceId();
      const fromTabId = getActiveTabId();
      // Showing the page makes it the tab its workspace remembers, and so does going back to a
      // pinned tab or switching back from another workspace. Restore what each remembered.
      const remembered = new Map<Workspace, TabId | null>();
      const remember = (ws: Workspace | undefined) => {
        if (ws && !remembered.has(ws)) remembered.set(ws, ws.activeTabId);
      };
      remember(fromWorkspaceId ? workspaces.get(fromWorkspaceId) : undefined);
      if (!isPinned(tabId)) {
        const ws = [...workspaces.values()].find((candidate) =>
          getTabsForWorkspace(candidate.id).some((tab) => tab.id === tabId),
        );
        if (!ws) return;
        remember(ws);
        if (ws.id !== getActiveWorkspaceId()) {
          ws.activeTabId = tabId;
          await commands.send(WORKSPACES_SWITCH, { workspaceId: ws.id });
        }
      }
      if (getActiveTabId() !== tabId) await commands.send(TABS_ACTIVATE, { tabId });
      const shownInWorkspaceId = getActiveWorkspaceId();
      const exists = (id: TabId, workspaceId: WorkspaceId) =>
        isPinned(id) || getTabsForWorkspace(workspaceId).some((tab) => tab.id === id);
      return async () => {
        // The user moved on while the page was shown.
        if (getActiveTabId() !== tabId || getActiveWorkspaceId() !== shownInWorkspaceId) return;
        // The page they were on is gone: stay on this one.
        if (!fromWorkspaceId || !workspaces.has(fromWorkspaceId)) return;
        if (fromTabId && !exists(fromTabId, fromWorkspaceId)) return;
        if (fromWorkspaceId !== getActiveWorkspaceId())
          await commands.send(WORKSPACES_SWITCH, { workspaceId: fromWorkspaceId });
        if (fromTabId && getActiveTabId() !== fromTabId)
          await commands.send(TABS_ACTIVATE, { tabId: fromTabId });
        for (const [ws, tab] of remembered) {
          if (ws.activeTabId !== tabId) continue;
          ws.activeTabId = tab && exists(tab, ws.id) ? tab : null;
        }
      };
    });
  },

  teardown() {
    _state.reset();
    stopQuitCancelled?.();
    stopQuitCancelled = undefined;
    stopShowPage?.();
    stopShowPage = undefined;
  },

  async start(deps) {
    const { events, dataStore, setActiveWorkspaceId } = deps;
    const { workspaces } = _state.get();
    const wsCollection: Collection<PersistedWorkspace> = dataStore.collection("workspaces");

    // Restore persisted workspaces
    const persisted = await wsCollection.findMany({
      sort: [{ field: "order", direction: "asc" }],
    });

    if (persisted.length > 0) {
      for (const pw of persisted) {
        const ws: Workspace = {
          id: pw.id as WorkspaceId,
          name: pw.name,
          color: pw.color,
          icon: pw.icon,
          privacyMode: pw.privacyMode ?? false,
          activeTabId: null,
          ...(pw.syncId && { syncId: pw.syncId }),
        };
        workspaces.set(ws.id, ws);
      }

      const firstWs = persisted[0] as (typeof persisted)[number];
      setActiveWorkspaceId(firstWs.id as WorkspaceId);

      events.emit(WORKSPACES_LIST_CHANGED, {
        workspaces: [...workspaces.values()],
      });
    } else {
      // Create default workspace
      const defaultId = crypto.randomUUID() as WorkspaceId;
      const defaultProps = {
        name: "Work",
        color: "oklch(0.6 0.12 230)",
        icon: "W",
      } as const;
      const defaultWs: Workspace = {
        id: defaultId,
        ...defaultProps,
        privacyMode: false,
        activeTabId: null,
      };
      workspaces.set(defaultId, defaultWs);
      setActiveWorkspaceId(defaultId);

      // Persist default
      wsCollection
        .insert({
          id: defaultId,
          ...defaultProps,
          order: 0,
        })
        .catch(logError("workspaces", "create default"));

      events.emit(WORKSPACES_CREATED, { workspace: defaultWs });
      events.emit(WORKSPACES_LIST_CHANGED, {
        workspaces: [...workspaces.values()],
      });
    }
  },
});

// ── Workspace sync ───────────────────────────────────────────────

export type SyncedWorkspaceLook = Pick<Workspace, "name" | "icon" | "color">;

/**
 * Create a workspace another machine syncs, with the id its tabs and folders were created
 * under. Returns its id.
 */
export function createSyncedWorkspace(
  syncId: string,
  look: SyncedWorkspaceLook,
  id = crypto.randomUUID() as WorkspaceId,
): WorkspaceId {
  const { workspaces, save, emitCreated } = _state.get();
  const ws: Workspace = {
    id,
    ...look,
    privacyMode: false,
    activeTabId: null,
    syncId,
  };
  workspaces.set(ws.id, ws);
  save(ws);
  emitCreated(ws);
  return ws.id;
}

/** Use another machine's name, icon and color for a synced workspace. */
export function updateSyncedWorkspace(id: WorkspaceId, look: SyncedWorkspaceLook): void {
  const { workspaces, save, emitUpdated } = _state.get();
  const ws = workspaces.get(id);
  if (!ws || (ws.name === look.name && ws.icon === look.icon && ws.color === look.color)) return;
  Object.assign(ws, look);
  save(ws);
  emitUpdated(ws);
}

/** Start or stop syncing a workspace under a given key, as sync applies a removal. */
export function setWorkspaceSyncId(id: WorkspaceId, syncId: string | undefined): void {
  const { workspaces, deleting, save, emitUpdated } = _state.get();
  const ws = workspaces.get(id);
  // A workspace being deleted no longer syncs, also when sync rolls back a removal.
  if (!ws || ws.syncId === syncId || (syncId && deleting.has(id))) return;
  if (syncId) ws.syncId = syncId;
  else delete ws.syncId;
  save(ws);
  emitUpdated(ws);
}

/** Remove a synced workspace that couldn't be added completely. */
export function removeSyncedWorkspace(id: WorkspaceId): void {
  const { workspaces, remove } = _state.get();
  if (workspaces.delete(id)) remove(id);
}

export async function switchToWorkspace(id: WorkspaceId): Promise<void> {
  await _state.get().switchTo(id);
}
