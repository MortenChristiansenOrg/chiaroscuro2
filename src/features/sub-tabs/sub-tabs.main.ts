import type { CommandBus } from "../../bus/command-bus";
import type { EventBus } from "../../bus/event-bus";
import type { Bounds, Platform } from "../../platform/types";
import { defineFeature } from "../../shared/define-feature";
import { featureState } from "../../shared/feature-state";
import { logError } from "../../shared/log";
import { TabScope } from "../../shared/tab-scope";
import type { TabId, WindowId, WorkspaceId } from "../../shared/types";
import { isPinned } from "../pinned-tabs/pinned-tabs.main";
import { getContentBounds, getTab } from "../tabs/tabs.main";
import type { TabsCommands, TabsEvents } from "../tabs/tabs.shared";
import {
  TABS_ACTIVATE,
  TABS_ACTIVATED,
  TABS_ADOPT,
  TABS_CLOSE,
  TABS_CLOSED,
  TABS_CONTENT_BOUNDS_CHANGED,
} from "../tabs/tabs.shared";
import {
  WORKSPACES_SWITCH,
  WORKSPACES_SWITCHED,
  type WorkspacesCommands,
  type WorkspacesEvents,
} from "../workspaces/workspaces.shared";
import {
  SUB_TABS_CLOSE,
  SUB_TABS_CLOSE_ALL,
  SUB_TABS_CLOSED,
  SUB_TABS_GET_STACK,
  SUB_TABS_OPEN,
  SUB_TABS_OPENED,
  SUB_TABS_PROMOTE,
  SUB_TABS_PROMOTED,
  SUB_TABS_STACK_CHANGED,
  SUB_TABS_UPDATED,
  type SubTab,
  type SubTabsCommands,
  type SubTabsEvents,
} from "./sub-tabs.shared";

// Bounds animation for sub-tab WCV enter/exit transitions.
// WCV surfaces are composited as opaque layers (no CSS opacity support),
// so we animate setBounds() to scale in/out instead of fading.
const ANIM_DURATION = 200;
const ENTER_SCALE = 0.88;

/** Compute bounds scaled around center. */
function scaleBounds(b: Bounds, scale: number): Bounds {
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  const w = b.width * scale;
  const h = b.height * scale;
  return {
    x: Math.round(cx - w / 2),
    y: Math.round(cy - h / 2),
    width: Math.round(w),
    height: Math.round(h),
  };
}

// Frame position constants for the sub-tab child window layout
const FRAME_TOP = 0.075;
const FRAME_LEFT = 0.08;
const FRAME_RIGHT = 0.04;
const FRAME_BTN_WIDTH = 48;
const FRAME_GAP = 12;

/** Frame bounds in absolute content-area coordinates (for platform.showSubTabWindow etc.) */
function computeFrameBounds(cb: Bounds): Bounds {
  const w = cb.width * (1 - FRAME_LEFT - FRAME_RIGHT) - FRAME_BTN_WIDTH - FRAME_GAP;
  return {
    x: Math.round(cb.x + cb.width * FRAME_LEFT),
    y: Math.round(cb.y + cb.height * FRAME_TOP),
    width: Math.round(w),
    height: Math.round(cb.height * 0.85),
  };
}

/** Frame bounds relative to the child window (which covers the content area). */
function computeChildFrameBounds(cb: Bounds): Bounds {
  const w = cb.width * (1 - FRAME_LEFT - FRAME_RIGHT) - FRAME_BTN_WIDTH - FRAME_GAP;
  return {
    x: Math.round(cb.width * FRAME_LEFT),
    y: Math.round(cb.height * FRAME_TOP),
    width: Math.round(w),
    height: Math.round(cb.height * 0.85),
  };
}

type AllCommands = SubTabsCommands &
  TabsCommands &
  Pick<WorkspacesCommands, typeof WORKSPACES_SWITCH>;
type AllEvents = SubTabsEvents & TabsEvents & Pick<WorkspacesEvents, typeof WORKSPACES_SWITCHED>;

interface Deps {
  commands: CommandBus<AllCommands>;
  events: EventBus<AllEvents>;
  platform: Platform;
  getActiveWindowId: () => WindowId | undefined;
  getActiveTabId: () => TabId | undefined;
  getActiveWorkspaceId: () => WorkspaceId | undefined;
}

let stopQuitCancelled: (() => void) | undefined;
let stopShowPage: (() => void) | undefined;

const _state = featureState<{
  stacks: Map<TabId, SubTab[]>;
}>("sub-tabs");

/**
 * Resolve the root parent tabId for a source tab. If the source is itself
 * a sub-tab, walk up to find the parent regular tab.
 */
function resolveParent(sourceTabId: TabId, stacks: Map<TabId, SubTab[]>): TabId {
  for (const [parentId, stack] of stacks) {
    if (stack.some((st) => st.id === sourceTabId)) {
      return parentId;
    }
  }
  return sourceTabId;
}

export default defineFeature<Deps>({
  register(deps) {
    const { commands, events, platform, getActiveWindowId, getActiveTabId, getActiveWorkspaceId } =
      deps;

    const stacks = new Map<TabId, SubTab[]>();
    // Keep open/close/promote mutations ordered while their animations yield.
    const transitions = new Map<TabId, Promise<unknown>>();
    // Native guests can open more windows before their queued adoption starts.
    const pendingParents = new Map<TabId, TabId>();
    const closedParents = new Set<TabId>();
    const pendingRecovery = new Map<TabId, { parentTabId: TabId; activate: boolean }>();
    function transition<T>(parentTabId: TabId, action: () => Promise<T>): Promise<T> {
      const previous = transitions.get(parentTabId) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(action);
      transitions.set(parentTabId, next);
      const cleanup = () => {
        if (transitions.get(parentTabId) === next) {
          transitions.delete(parentTabId);
          // A retained live child can still request window-open. Keep its dead
          // parent guarded until every child has closed or recovered.
          if (
            !stacks.get(parentTabId)?.length &&
            ![...pendingParents.values()].includes(parentTabId) &&
            ![...pendingRecovery.values()].some((entry) => entry.parentTabId === parentTabId)
          ) {
            closedParents.delete(parentTabId);
          }
        }
      };
      void next.then(cleanup, cleanup);
      return next;
    }
    const tabScope = new TabScope();
    let contentBounds: Bounds = { x: 0, y: 0, width: 0, height: 0 };

    // CSS keys for disabling input on parent tabs while sub-tabs are active.
    // The dark backdrop is handled by the native overlay (canvas with hole).
    const disabledInputKeys = new Map<TabId, Promise<string | null>>();
    const INPUT_BLOCK_CSS =
      "html{pointer-events:none!important;overflow:hidden!important;user-select:none!important}";

    function disableParentInput(parentTabId: TabId): void {
      if (disabledInputKeys.has(parentTabId)) return;
      // A style that misses its document needs no removal: navigation or close discarded it.
      disabledInputKeys.set(
        parentTabId,
        platform.insertCSS(parentTabId, INPUT_BLOCK_CSS).catch(() => null),
      );
    }

    function enableParentInput(parentTabId: TabId): void {
      const keyPromise = disabledInputKeys.get(parentTabId);
      if (!keyPromise) return;
      disabledInputKeys.delete(parentTabId);
      keyPromise
        .then(async (key) => {
          if (key) await platform.removeInsertedCSS(parentTabId, key);
        })
        .catch(logError("sub-tabs", "remove input-block CSS"));
    }

    _state.init({ stacks });

    function getStack(parentTabId: TabId): SubTab[] {
      let stack = stacks.get(parentTabId);
      if (!stack) {
        stack = [];
        stacks.set(parentTabId, stack);
      }
      return stack;
    }

    function topSubTab(parentTabId: TabId): SubTab | undefined {
      const stack = stacks.get(parentTabId);
      return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
    }

    function emitStackChanged(parentTabId: TabId): void {
      const stack = stacks.get(parentTabId) ?? [];
      events.emit(SUB_TABS_STACK_CHANGED, { parentTabId, stack: [...stack] });
    }

    function showTopSubTab(parentTabId: TabId): void {
      const top = topSubTab(parentTabId);
      if (!top || contentBounds.width === 0) return;
      const cfb = computeChildFrameBounds(contentBounds);
      platform.attachTabToSubTabWindow(top.id, cfb);
    }

    function hideAllSubTabs(parentTabId: TabId): void {
      const stack = stacks.get(parentTabId);
      if (!stack) return;
      for (const st of stack) {
        platform.hideTab(st.id);
      }
    }

    function attachSubTabListeners(subTabId: TabId, parentTabId: TabId): void {
      tabScope.add(
        subTabId,
        platform.onTabEvent(subTabId, "page-title-updated", (_event, title) => {
          const stack = stacks.get(parentTabId);
          const st = stack?.find((s) => s.id === subTabId);
          if (!st || typeof title !== "string") return;
          st.title = title;
          events.emit(SUB_TABS_UPDATED, { parentTabId, subTab: { ...st } });
        }),
      );

      tabScope.add(
        subTabId,
        platform.onTabEvent(subTabId, "did-navigate", (_event, url) => {
          const stack = stacks.get(parentTabId);
          const st = stack?.find((s) => s.id === subTabId);
          if (!st || typeof url !== "string") return;
          st.url = url;
          events.emit(SUB_TABS_UPDATED, { parentTabId, subTab: { ...st } });
        }),
      );

      tabScope.add(
        subTabId,
        platform.onTabEvent(subTabId, "did-navigate-in-page", (_event, url) => {
          const stack = stacks.get(parentTabId);
          const st = stack?.find((s) => s.id === subTabId);
          if (!st || typeof url !== "string") return;
          st.url = url;
          events.emit(SUB_TABS_UPDATED, { parentTabId, subTab: { ...st } });
        }),
      );

      tabScope.add(
        subTabId,
        platform.onTabEvent(subTabId, "did-start-loading", () => {
          const stack = stacks.get(parentTabId);
          const st = stack?.find((s) => s.id === subTabId);
          if (!st) return;
          st.loading = true;
          events.emit(SUB_TABS_UPDATED, { parentTabId, subTab: { ...st } });
        }),
      );

      tabScope.add(
        subTabId,
        platform.onTabEvent(subTabId, "did-stop-loading", () => {
          const stack = stacks.get(parentTabId);
          const st = stack?.find((s) => s.id === subTabId);
          if (!st) return;
          st.loading = false;
          const currentUrl = platform.getTabUrl(subTabId);
          if (currentUrl) st.url = currentUrl;
          const currentTitle = platform.getTabTitle(subTabId);
          if (currentTitle) st.title = currentTitle;
          events.emit(SUB_TABS_UPDATED, { parentTabId, subTab: { ...st } });
        }),
      );

      tabScope.add(
        subTabId,
        platform.onTabEvent(subTabId, "page-favicon-updated", (_event, favicons) => {
          const stack = stacks.get(parentTabId);
          const st = stack?.find((s) => s.id === subTabId);
          if (!st || !Array.isArray(favicons)) return;
          const urls = favicons as string[];
          if (urls.length > 0 && typeof urls[0] === "string") {
            st.favicon = urls[0];
            events.emit(SUB_TABS_UPDATED, { parentTabId, subTab: { ...st } });
          }
        }),
      );
    }

    function removeFromStack(parentTabId: TabId, subTabId: TabId): void {
      const stack = stacks.get(parentTabId);
      if (stack) {
        const idx = stack.findIndex((s) => s.id === subTabId);
        if (idx !== -1) stack.splice(idx, 1);
        if (stack.length === 0) stacks.delete(parentTabId);
      }
    }

    async function closeSubTab(parentTabId: TabId, subTabId: TabId): Promise<void> {
      platform.hideTab(subTabId);
      try {
        await platform.closeTab(subTabId);
      } catch (error) {
        // A beforeunload veto keeps the child in the stack and usable.
        if (getActiveTabId() === parentTabId && contentBounds.width > 0) {
          platform.showSubTabWindowStatic(
            contentBounds,
            computeFrameBounds(contentBounds),
            parentTabId,
          );
          showTopSubTab(parentTabId);
        }
        throw error;
      }
      tabScope.cleanup(subTabId);

      removeFromStack(parentTabId, subTabId);

      events.emit(SUB_TABS_CLOSED, { parentTabId, subTabId });
    }

    async function recoverChild(subTabId: TabId): Promise<void> {
      const recovery = pendingRecovery.get(subTabId);
      if (!recovery) return;
      const { parentTabId, activate } = recovery;
      let newTabId: TabId;
      try {
        // Separate ownership transfer from activation so an activation failure
        // cannot cause the same native view to be adopted twice.
        newTabId = await commands.send(TABS_ADOPT, { tabId: subTabId, activate: false });
      } catch (error) {
        logError("sub-tabs", "preserve child; retry when workspace becomes available")(error);
        return;
      }
      pendingRecovery.delete(subTabId);
      tabScope.cleanup(subTabId);
      removeFromStack(parentTabId, subTabId);
      events.emit(SUB_TABS_PROMOTED, { parentTabId, subTabId, newTabId });
      emitStackChanged(parentTabId);
      if (activate) {
        await commands
          .send(TABS_ACTIVATE, { tabId: newTabId })
          .catch(logError("sub-tabs", "activate preserved child"));
      }
    }

    events.on(WORKSPACES_SWITCHED, () => {
      // The closed parent's stack retains ownership until a workspace can
      // accept the child. Serialize retries with any parent-close operation.
      for (const [subTabId, { parentTabId }] of pendingRecovery) {
        transition(parentTabId, () => recoverChild(subTabId)).catch(
          logError("sub-tabs", "retry preserved child"),
        );
      }
    });

    function nativeTabClosed(tabId: TabId, parentTabId?: TabId): void {
      const closeRegularTab = () => commands.send(TABS_CLOSE, { tabId });
      const cleanup = parentTabId
        ? transition(parentTabId, async () => {
            // Promotion may have transferred ownership while this callback was queued.
            if (getTab(tabId)) {
              await closeRegularTab();
              return;
            }
            tabScope.cleanup(tabId);
            pendingRecovery.delete(tabId);
            removeFromStack(parentTabId, tabId);
            events.emit(SUB_TABS_CLOSED, { parentTabId, subTabId: tabId });
            if (!topSubTab(parentTabId)) enableParentInput(parentTabId);
            if (getActiveTabId() === parentTabId) {
              if (topSubTab(parentTabId)) showTopSubTab(parentTabId);
              else {
                platform.hideSubTabWindowInstant();
                platform.returnFocusFromSubTabWindow(parentTabId);
              }
            }
            emitStackChanged(parentTabId);
          })
        : closeRegularTab();
      cleanup.catch(logError("sub-tabs", "remove script-closed tab"));
    }

    // ── Intercept window-open ──────────────────────────────────────
    platform.onWindowOpen((url, sourceTabId, disposition) => {
      const windowId = getActiveWindowId();
      if (!windowId) return undefined;
      if (disposition === "background-tab") {
        // Ctrl+click / middle-click: adopt the native view as a background tab.
        return {
          windowId,
          onClosed: (tabId) => nativeTabClosed(tabId),
          onCreated: (tabId) => {
            commands.send(TABS_ADOPT, { tabId, activate: false }).catch(async (error) => {
              await platform.closeTab(tabId);
              logError("sub-tabs", "adopt background window-open")(error);
            });
          },
        };
      }
      if (disposition === "foreground-tab") {
        const parentTabId = pendingParents.get(sourceTabId) ?? resolveParent(sourceTabId, stacks);
        return {
          windowId,
          onClosed: (tabId) => nativeTabClosed(tabId, parentTabId),
          onCreated: (tabId) => {
            pendingParents.set(tabId, parentTabId);
            openSubTab({ parentTabId, url }, tabId).catch(async (error) => {
              await platform.closeTab(tabId);
              logError("sub-tabs", "open sub-tab from window-open")(error);
            });
          },
        };
      }
      // Explicit popup windows retain the native BrowserWindow path for OAuth, etc.
      return undefined;
    });

    // ── Command handlers ───────────────────────────────────────────

    function openSubTab(payload: { parentTabId: TabId; url: string }, existingTabId?: TabId) {
      return transition(payload.parentTabId, async () => {
        const { parentTabId, url } = payload;
        if (existingTabId) pendingParents.delete(existingTabId);
        const windowId = getActiveWindowId();
        if (!windowId) throw new Error("No active window");

        // Ensure we have content bounds — fetch from tabs if local copy is stale
        if (contentBounds.width === 0) {
          const fresh = getContentBounds();
          if (fresh.width > 0) contentBounds = fresh;
        }

        if (closedParents.has(parentTabId)) throw new Error("Parent tab was closed");
        const subTabId = existingTabId ?? (await platform.createTab(windowId, url));
        if (closedParents.has(parentTabId)) {
          await platform.closeTab(subTabId);
          throw new Error("Parent tab was closed");
        }
        const subTab: SubTab = {
          id: subTabId,
          parentTabId,
          url,
          title: url,
          favicon: "",
          loading: true,
        };

        const stack = getStack(parentTabId);

        // Hide current top sub-tab (if any)
        const prevTop = stack.length > 0 ? stack[stack.length - 1] : undefined;
        if (prevTop) platform.hideTab(prevTop.id);

        const isFirst = stack.length === 0;
        if (isFirst) {
          disableParentInput(parentTabId);
        }

        stack.push(subTab);
        attachSubTabListeners(subTabId, parentTabId);
        if (existingTabId) {
          // A native guest can finish (or redirect) while an earlier transition runs.
          // Subscribe first, then reconcile the state whose events we may have missed.
          subTab.url = platform.getTabUrl(subTabId) ?? url;
          subTab.title = platform.getTabTitle(subTabId) ?? subTab.url;
          subTab.loading = platform.isTabLoading(subTabId);
        }

        const fb = contentBounds.width > 0 ? computeFrameBounds(contentBounds) : null;
        const cfb = contentBounds.width > 0 ? computeChildFrameBounds(contentBounds) : null;

        // Show child window with backdrop fade — must await so the child window
        // is visible before we attach the WCV and start its bounds animation.
        if (isFirst && fb && getActiveTabId() === parentTabId) {
          await platform.showSubTabWindow(contentBounds, fb, parentTabId);
        }

        // Attach WCV at scaled-down bounds, then animate to full size
        if (cfb && topSubTab(parentTabId)?.id === subTabId && getActiveTabId() === parentTabId) {
          // Content bounds may have changed while the backdrop was entering.
          const currentBounds = computeChildFrameBounds(contentBounds);
          const startBounds = scaleBounds(currentBounds, ENTER_SCALE);
          platform.attachTabToSubTabWindow(subTabId, startBounds);
          platform
            .animateTabBounds(subTabId, startBounds, currentBounds, ANIM_DURATION)
            .catch(() => {});
        }

        if (closedParents.has(parentTabId)) return subTabId;
        events.emit(SUB_TABS_OPENED, { parentTabId, subTab: { ...subTab } });
        emitStackChanged(parentTabId);

        return subTabId;
      });
    }
    commands.handle(SUB_TABS_OPEN, (payload) => openSubTab(payload));

    commands.handle(SUB_TABS_CLOSE, (payload) =>
      transition(payload.parentTabId, async () => {
        const { parentTabId } = payload;
        const top = topSubTab(parentTabId);
        if (!top) return;

        const wasLast = (stacks.get(parentTabId)?.length ?? 0) <= 1;

        if (wasLast && getActiveTabId() === parentTabId) {
          emitStackChanged(parentTabId);
          // Animate WCV bounds down + backdrop fade out in parallel
          const cfb = computeChildFrameBounds(contentBounds);
          const exitBounds = scaleBounds(cfb, ENTER_SCALE);
          await Promise.all([
            platform.animateTabBounds(top.id, cfb, exitBounds, ANIM_DURATION),
            platform.hideSubTabWindow(),
          ]);
          // Typing in the closed sub-tab continues in the page underneath, unless the user
          // switched tabs during the animation.
          if (getActiveTabId() === parentTabId) platform.returnFocusFromSubTabWindow(parentTabId);
          platform.detachTabFromSubTabWindow(top.id);
          await closeSubTab(parentTabId, top.id);
          if (getActiveTabId() === parentTabId) platform.hideSubTabWindowInstant();
          enableParentInput(parentTabId);
        } else {
          await closeSubTab(parentTabId, top.id);
          if (getActiveTabId() === parentTabId) showTopSubTab(parentTabId);
          if (wasLast) enableParentInput(parentTabId);
        }

        emitStackChanged(parentTabId);
      }),
    );

    commands.handle(SUB_TABS_CLOSE_ALL, (payload) =>
      transition(payload.parentTabId, async () => {
        const { parentTabId } = payload;
        const stack = stacks.get(parentTabId);
        if (!stack || stack.length === 0) return;

        // Animate top sub-tab bounds down + backdrop fade out in parallel
        const topSt = stack[stack.length - 1];
        const cfb = computeChildFrameBounds(contentBounds);
        const exitBounds = scaleBounds(cfb, ENTER_SCALE);
        if (getActiveTabId() === parentTabId)
          await Promise.all([
            topSt
              ? platform.animateTabBounds(topSt.id, cfb, exitBounds, ANIM_DURATION)
              : Promise.resolve(),
            platform.hideSubTabWindow(),
          ]);
        if (getActiveTabId() === parentTabId) platform.returnFocusFromSubTabWindow(parentTabId);

        // Detach all WCVs back to main window
        for (const st of stack) {
          platform.detachTabFromSubTabWindow(st.id);
        }

        const toClose = [...stack].reverse();
        try {
          for (const st of toClose) {
            await closeSubTab(parentTabId, st.id);
          }
        } catch (error) {
          // The user stayed on a page: the sub-tabs above it are gone.
          emitStackChanged(parentTabId);
          throw error;
        }

        if (getActiveTabId() === parentTabId) platform.hideSubTabWindowInstant();
        enableParentInput(parentTabId);
        emitStackChanged(parentTabId);
      }),
    );

    commands.handle(SUB_TABS_PROMOTE, (payload) =>
      transition(payload.parentTabId, async () => {
        const { parentTabId } = payload;
        const top = topSubTab(parentTabId);
        if (!top) throw new Error("No sub-tab to promote");

        const subTabId = top.id;

        // Remove listeners managed by sub-tabs
        tabScope.cleanup(subTabId);

        // Remove from stack and close any sub-tabs above
        const stack = stacks.get(parentTabId);
        if (stack) {
          const idx = stack.findIndex((s) => s.id === subTabId);
          if (idx !== -1) {
            const above = stack.splice(idx);
            for (const st of above) {
              if (st.id !== subTabId) {
                tabScope.cleanup(st.id);
                platform.detachTabFromSubTabWindow(st.id);
                await platform.closeTab(st.id);
                events.emit(SUB_TABS_CLOSED, { parentTabId, subTabId: st.id });
              }
            }
          }
          if (stack.length === 0) {
            stacks.delete(parentTabId);
            enableParentInput(parentTabId);
          }
        }

        // Detach WCV from child window back to main window, then hide child window
        platform.detachTabFromSubTabWindow(subTabId);
        platform.hideSubTabWindowInstant();
        platform.hideTab(subTabId);

        const newTabId = await commands.send(TABS_ADOPT, { tabId: subTabId, activate: true });
        // The promoted page keeps keyboard focus, now as a tab.
        platform.returnFocusFromSubTabWindow(newTabId);

        events.emit(SUB_TABS_PROMOTED, { parentTabId, subTabId, newTabId });
        emitStackChanged(parentTabId);

        return newTabId;
      }),
    );

    commands.handle(SUB_TABS_GET_STACK, (payload) => {
      return [...(stacks.get(payload.parentTabId) ?? [])];
    });

    // ── Cross-feature listeners ────────────────────────────────────

    // Track content area bounds to compute sub-tab frame position
    events.on(TABS_CONTENT_BOUNDS_CHANGED, (bounds) => {
      contentBounds = bounds;
      const activeTabId = getActiveTabId();
      if (activeTabId) {
        const top = topSubTab(activeTabId);
        if (top && contentBounds.width > 0) {
          const fb = computeFrameBounds(contentBounds);
          const cfb = computeChildFrameBounds(contentBounds);
          platform.updateSubTabWindowBounds(contentBounds, fb);
          platform.attachTabToSubTabWindow(top.id, cfb);
        }
      }
    });

    // When a tab is activated, manage sub-tab + child window visibility
    events.on(TABS_ACTIVATED, ({ tabId, previousTabId }) => {
      if (previousTabId) {
        hideAllSubTabs(previousTabId);
        if (topSubTab(previousTabId)) {
          platform.hideSubTabWindowInstant();
          // Focus in the hidden sub-tab moves to the activated tab, or to its own sub-tab below.
          if (!tabId || !topSubTab(tabId)) platform.returnFocusFromSubTabWindow(tabId ?? undefined);
        }
      }

      if (tabId) {
        const top = topSubTab(tabId);
        if (top) {
          disableParentInput(tabId);
          // Show child window immediately (no animation) when switching back
          if (contentBounds.width > 0) {
            const fb = computeFrameBounds(contentBounds);
            platform.showSubTabWindowStatic(contentBounds, fb, tabId);
          }
          showTopSubTab(tabId);
        }
      }
    });

    // A child that prevents closing must survive the loss of its parent.
    events.on(TABS_CLOSED, ({ tabId }) => {
      disabledInputKeys.delete(tabId);
      if (!stacks.get(tabId)?.length && !transitions.has(tabId)) return;
      closedParents.add(tabId);
      if (!getActiveTabId() || getActiveTabId() === tabId) {
        platform.hideSubTabWindowInstant();
        platform.returnFocusFromSubTabWindow();
      }
      transition(tabId, async () => {
        let preservedChild = false;
        for (const st of [...(stacks.get(tabId) ?? [])].reverse()) {
          platform.detachTabFromSubTabWindow(st.id);
          try {
            await closeSubTab(tabId, st.id);
          } catch {
            // Preserve the existing WebContents (including unsaved form state).
            // Keep its ownership record until adoption succeeds.
            pendingRecovery.set(st.id, { parentTabId: tabId, activate: !preservedChild });
            preservedChild = true;
            await recoverChild(st.id);
          }
        }
        emitStackChanged(tabId);
      }).catch(logError("sub-tabs", "close children after parent close"));
    });

    // A parent tab whose sub-tab window was hidden to show the tab while asking about it.
    let hiddenWhileAsking: TabId | undefined;

    // Show a sub-tab with unsaved changes before asking about it when quitting. Pages are asked
    // about newest first, so the sub-tabs above it, and those above a parent tab, are gone. A
    // tab the user closes is shown before asking without the sub-tabs above it.
    stopShowPage?.();
    stopShowPage = platform.onShowPageBeforeAsking(async (tabId) => {
      const parentTabId = resolveParent(tabId, stacks);
      if (parentTabId === tabId) {
        // The workspaces feature showed the tab; its sub-tab frame would cover it.
        if (!topSubTab(tabId) || getActiveTabId() !== tabId) return undefined;
        // A sub-tab passed over while it was being closed may still have its page.
        hideAllSubTabs(tabId);
        platform.hideSubTabWindowInstant();
        hiddenWhileAsking = tabId;
        // Going back to another tab hides them anyway; with none, show them again.
        return () => {
          if (hiddenWhileAsking !== tabId) return;
          hiddenWhileAsking = undefined;
          if (getActiveTabId() !== tabId || !topSubTab(tabId) || contentBounds.width === 0) return;
          platform.showSubTabWindowStatic(contentBounds, computeFrameBounds(contentBounds), tabId);
          showTopSubTab(tabId);
        };
      }
      const workspaceId = getTab(parentTabId)?.workspaceId;
      if (workspaceId && workspaceId !== getActiveWorkspaceId() && !isPinned(parentTabId))
        await commands.send(WORKSPACES_SWITCH, { workspaceId });
      if (getActiveTabId() !== parentTabId)
        await commands.send(TABS_ACTIVATE, { tabId: parentTabId });
      if (contentBounds.width === 0) return undefined;
      if (hiddenWhileAsking === parentTabId) {
        hiddenWhileAsking = undefined;
        platform.showSubTabWindowStatic(
          contentBounds,
          computeFrameBounds(contentBounds),
          parentTabId,
        );
      }
      platform.attachTabToSubTabWindow(tabId, computeChildFrameBounds(contentBounds));
      return undefined;
    });

    // A quit the user cancelled closed some sub-tab pages to ask about unsaved changes. Load them
    // again so every stack stays as it was, and show a sub-tab the user stayed on.
    stopQuitCancelled?.();
    stopQuitCancelled = platform.onQuitCancelled(({ unloadedTabIds, stayedTabId }) => {
      // Show the sub-tabs of a tab shown without them while asking about it.
      const hidden = hiddenWhileAsking;
      hiddenWhileAsking = undefined;
      if (hidden && hidden === getActiveTabId() && topSubTab(hidden) && contentBounds.width > 0) {
        platform.showSubTabWindowStatic(contentBounds, computeFrameBounds(contentBounds), hidden);
        showTopSubTab(hidden);
      }
      const unloaded = new Set(unloadedTabIds);
      const parentTabId = stayedTabId && resolveParent(stayedTabId, stacks);
      const stayedParent = parentTabId && parentTabId !== stayedTabId ? parentTabId : undefined;
      // Sub-tabs above the one the user stayed on would hide it. When their pages were all left
      // while asking, close them, as dismissing them would.
      const stack = stayedParent ? (stacks.get(stayedParent) ?? []) : [];
      const above = stack.slice(stack.findIndex((subTab) => subTab.id === stayedTabId) + 1);
      const dismissed = above.every((subTab) => unloaded.has(subTab.id)) ? above : [];

      for (const [parent, subTabs] of stacks) {
        for (const subTab of subTabs) {
          if (!unloaded.has(subTab.id) || dismissed.includes(subTab)) continue;
          platform
            .navigateTab(subTab.id, subTab.url)
            .then(() => {
              if (getActiveTabId() === parent && topSubTab(parent)?.id === subTab.id)
                showTopSubTab(parent);
            })
            .catch(logError("sub-tabs", "reload sub-tab after quit"));
        }
      }
      if (!stayedParent) return;

      const showStayed = async () => {
        for (const _ of dismissed)
          await commands.send(SUB_TABS_CLOSE, { parentTabId: stayedParent });
        // Showing the parent also loads it again if its page was closed while asking.
        if (stayedParent === getActiveTabId() && !unloaded.has(stayedParent)) return;
        const workspaceId = getTab(stayedParent)?.workspaceId;
        if (workspaceId && workspaceId !== getActiveWorkspaceId() && !isPinned(stayedParent))
          await commands.send(WORKSPACES_SWITCH, { workspaceId });
        await commands.send(TABS_ACTIVATE, { tabId: stayedParent });
      };
      showStayed().catch(logError("sub-tabs", "show sub-tab after quit"));
    });

    // Escape in a sub-tab or the browser window dismisses the topmost sub-tab. The command
    // palette handles its own Escape, which does not reach this shortcut (#130).
    const dismissTopSubTab = () => {
      const activeTabId = getActiveTabId();
      if (!activeTabId) return;
      if (!topSubTab(activeTabId)) return;
      commands
        .send(SUB_TABS_CLOSE, { parentTabId: activeTabId })
        .catch(logError("sub-tabs", "dismiss sub-tab via escape"));
    };
    platform.registerLocalShortcut("Escape", dismissTopSubTab);
  },

  teardown() {
    _state.reset();
    stopQuitCancelled?.();
    stopQuitCancelled = undefined;
    stopShowPage?.();
    stopShowPage = undefined;
  },
});

// ── Exported accessor ─────────────────────────────────────────────

/** Check if a parent tab currently has sub-tabs open. */
export function hasSubTabs(tabId: TabId): boolean {
  if (!_state.initialized) return false;
  const { stacks } = _state.get();
  const stack = stacks.get(tabId);
  return !!stack && stack.length > 0;
}

export function getSubTabSnapshot(): SubTab[] {
  return _state.initialized
    ? [..._state.get().stacks.values()].flat().map((tab) => ({ ...tab }))
    : [];
}
