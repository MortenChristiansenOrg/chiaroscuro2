import type { ContextMenuItemData } from "../features/context-menu/context-menu.shared";
import type { Bounds, TabId, WindowId } from "../shared/types";

/** Go back to what was shown before a page was shown to ask about it. */
export type GoBack = () => Promise<void> | void;

export type { Bounds };

/** Abstraction over a single file download in progress. */
export interface PlatformDownload {
  filename: string;
  url: string;
  totalBytes: number;
  setSavePath(path: string): void;
  cancel(): void;
  pause(): void;
  resume(): void;
  isPaused(): boolean;
  getReceivedBytes(): number;
  // biome-ignore lint/suspicious/noExplicitAny: thin wrapper over Electron DownloadItem events
  on(event: string, cb: (...args: any[]) => void): void;
  // biome-ignore lint/suspicious/noExplicitAny: thin wrapper over Electron DownloadItem events
  removeListener(event: string, cb: (...args: any[]) => void): void;
}

/** Metadata returned when loading or querying Chrome extensions. */
export interface LoadedExtension {
  id: string;
  name: string;
  version: string;
  path: string;
  /** The extension's manifest.json contents (action/browser_action, icons, etc.). */
  manifest: Record<string, unknown>;
}

/** Route a native window-open into a browser-owned view without reporting a blocked popup. */
export interface WindowOpenTarget {
  windowId: WindowId;
  onCreated(tabId: TabId): void;
  onClosed(tabId: TabId): void;
}

/** The user's answer to a page asking to open an external application. */
export type ProtocolPromptAnswer = "once" | "always" | "deny";

export interface Platform {
  /** Native local files dropped on the shell or an unhandled page area. */
  onFilesDropped(callback: (paths: string[]) => void): () => void;

  // Window management
  createWindow(): Promise<WindowId>;
  closeWindow(windowId: WindowId): Promise<void>;
  minimizeWindow(windowId: WindowId): Promise<void>;
  maximizeWindow(windowId: WindowId): Promise<void>;
  unmaximizeWindow(windowId: WindowId): Promise<void>;
  isWindowMaximized(windowId: WindowId): boolean;
  isWindowFullScreen(windowId: WindowId): boolean;
  leaveWindowFullScreen(windowId: WindowId): Promise<void>;
  focusWindow(windowId: WindowId): Promise<void>;
  getWindowBounds(windowId: WindowId): Bounds | undefined;
  setWindowBounds(windowId: WindowId, bounds: Bounds): void;

  // Tab/WebContentsView management
  createTab(
    windowId: WindowId,
    url: string,
    tabId?: TabId,
    options?: { lazy?: boolean; cloneFrom?: TabId },
  ): Promise<TabId>;
  /**
   * Close a tab's page. If it warns about unsaved changes, ask "Leave this page?"; reject with
   * `StayedOnPage` if the user stays. With `showBeforeAsking`, a page that is not shown is
   * shown before asking, as when quitting (`onShowPageBeforeAsking`), and the user is then
   * returned to what was shown before, whether they leave or stay (#150). A quit asking at the
   * same time shares the answer: staying cancels the quit, and the quit does not ask again (#151).
   */
  closeTab(tabId: TabId, options?: { showBeforeAsking?: boolean }): Promise<void>;

  // Quitting
  /**
   * Ask about every page with unsaved changes before the browser window closes or the app
   * quits, closing pages in turn to run their warnings. Resolves whether to proceed: false
   * once the user stays on a page. Overlapping calls share one answer, and a confirmed quit
   * is not asked again until `cancelQuit`.
   */
  confirmQuit(): Promise<boolean>;
  /** A confirmed quit did not happen: keep the tabs whose pages were closed and ask next time. */
  cancelQuit(): void;
  /** Quit the browser, asking about unsaved changes first unless the quit is confirmed. */
  quit(): void;
  /**
   * A quit did not happen after pages were closed to ask about them. Their tabs remain as
   * unloaded tabs that load again when shown; `stayedTabId` is the page the user stayed on.
   */
  onQuitCancelled(
    callback: (details: { unloadedTabIds: TabId[]; stayedTabId?: TabId }) => void,
  ): () => void;
  /**
   * Before asking whether to leave a page with unsaved changes, show it, as Chrome does: switch
   * to its workspace and tab, or to its sub-tab. When quitting, pages asked about earlier are
   * gone, including the sub-tabs above it. Callbacks run in turn, in the order they were
   * registered, and the prompt waits for them only briefly. A callback may return how to go
   * back to what was shown before; when the user closed the tab, these run in the same order
   * once the user answered, unless a quit is asking.
   */
  onShowPageBeforeAsking(
    callback: (tabId: TabId) => Promise<GoBack | undefined> | GoBack | undefined,
  ): () => void;
  navigateTab(tabId: TabId, url: string): Promise<void>;
  getTabUrl(tabId: TabId): string | undefined;
  /** Missing or dormant pages are not ready for scripts. */
  isTabLoading(tabId: TabId): boolean;
  getTabTitle(tabId: TabId): string | undefined;
  /** Current main-frame PDF response, including URLs without a .pdf extension. */
  getPdfResponseUrl(tabId: TabId): string | undefined;
  setTabBounds(tabId: TabId, bounds: Bounds): void;
  setTabBorderRadius(tabId: TabId, radius: number): void;
  setTabBackgroundColor(tabId: TabId, color: string): void;
  hideTab(tabId: TabId): void;
  hideAllTabs(): void;
  onTabEvent(tabId: TabId, event: string, callback: (...args: unknown[]) => void): () => void;

  // Tab navigation
  goBack(tabId: TabId): void;
  goForward(tabId: TabId): void;
  reload(tabId: TabId): void;
  canGoBack(tabId: TabId): boolean;
  canGoForward(tabId: TabId): boolean;
  /** Get a navigation history entry relative to the current index (e.g. -1 for previous page). */
  getNavigationEntry(tabId: TabId, offset: number): { url: string; title: string } | undefined;

  // Zoom
  setTabZoomLevel(tabId: TabId, level: number): void;
  getTabZoomLevel(tabId: TabId): number;

  // DevTools
  openTabDevTools(tabId: TabId, mode?: "right" | "bottom" | "undocked" | "detach"): void;
  closeTabDevTools(tabId: TabId): void;
  isTabDevToolsOpened(tabId: TabId): boolean;
  toggleShellDevTools(windowId: WindowId): void;

  // Keyboard shortcuts
  registerShortcut(accelerator: string, callback: () => void): void;
  unregisterShortcut(accelerator: string): void;
  /** Register a window-scoped shortcut via before-input-event (for keys like F12 that can't be global). */
  registerLocalShortcut(accelerator: string, callback: () => void): void;
  /** Register a removable local user-script shortcut without replacing browser bindings. */
  registerWebsiteShortcut(accelerator: string, callback: () => boolean): () => void;
  hookWebContents(webContents: unknown): void;

  // Focus
  focusShell(windowId: WindowId): void;

  // Tooltip overlay
  initTooltipOverlay(windowId: WindowId): void;
  showTooltip(opts: { text: string; x: number; y: number; width: number; height: number }): void;
  hideTooltip(): void;

  // Context menu (native)
  showContextMenu(opts: {
    tabId?: TabId;
    items: ContextMenuItemData[];
    x: number;
    y: number;
  }): Promise<number>;

  // Sub-tab child window (backdrop + buttons + hosts sub-tab WCV)
  showSubTabWindow(
    contentBounds: Bounds,
    frameBounds: Bounds,
    parentTabId: string,
  ): Promise<{ originX: number; originY: number }>;
  hideSubTabWindow(): Promise<void>;
  showSubTabWindowStatic(contentBounds: Bounds, frameBounds: Bounds, parentTabId: string): void;
  hideSubTabWindowInstant(): void;
  /**
   * If the sub-tab window has keyboard focus, move it to this tab's page in the browser window,
   * or to the browser window when the page is not shown there.
   */
  returnFocusFromSubTabWindow(tabId?: TabId): void;
  updateSubTabWindowBounds(contentBounds: Bounds, frameBounds: Bounds): void;
  /** Move a WCV from the main window into the sub-tab child window. */
  attachTabToSubTabWindow(tabId: TabId, frameBounds: Bounds): void;
  /** Move a WCV from the sub-tab child window back to the main window. */
  detachTabFromSubTabWindow(tabId: TabId): void;
  /** Animate a tab's bounds from `from` to `to` over `duration` ms (ease-out). */
  animateTabBounds(tabId: TabId, from: Bounds, to: Bounds, duration: number): Promise<void>;

  // Command palette overlay
  initCommandPaletteOverlay(windowId: WindowId): void;
  /** Show the palette. With `editUrl`, it opens on that address, selected, to replace it. */
  showCommandPalette(options?: { editUrl?: string }): void;
  hideCommandPalette(): void;
  updateCommandPalette(js: string): Promise<unknown>;

  // Find in page
  findInPage(tabId: TabId, text: string, options?: { forward?: boolean; findNext?: boolean }): void;
  stopFindInPage(tabId: TabId): void;

  /** Capture the actual rendered web page for visual AI feedback. */
  captureTabScreenshot(tabId: TabId): Promise<string>;

  // CSS injection
  insertCSS(tabId: TabId, css: string): Promise<string>;
  removeInsertedCSS(tabId: TabId, key: string): Promise<void>;

  // Downloads
  onDownload(callback: (download: PlatformDownload) => void): () => void;
  getDesktopPath(): string;

  // Dialogs
  showOpenDialog(options: { title?: string; properties?: string[] }): Promise<string[]>;

  // Network
  /** Fetch bytes using the persistent session shared by browser tabs, including cookies. */
  fetchBytes(url: string): Promise<Uint8Array>;
  fetchAsDataUrl(url: string): Promise<string | undefined>;

  // Window-open interception (target="_blank", window.open)
  onWindowOpen(
    callback: (
      url: string,
      sourceTabId: TabId,
      disposition: string,
    ) => WindowOpenTarget | undefined,
  ): () => void;

  // Navigation blocking (per-domain)
  onNavigationBlock(
    callback: (
      tabId: TabId,
      targetUrl: string,
      currentUrl: string,
      type: "navigate" | "redirect" | "frame-navigate" | "new-tab" | "new-window",
    ) => boolean,
  ): () => void;

  // Protocol navigation
  onProtocolRequest(callback: (url: string, origin: string) => void): () => void;

  // Permissions
  onPermissionRequest(
    handler: (
      tabId: TabId,
      permission: string,
      details: { requestingUrl: string; isMainFrame: boolean; mediaTypes?: string[] },
    ) => Promise<boolean>,
  ): void;
  onPermissionCheck(
    handler: (
      tabId: TabId | null,
      permission: string,
      requestingOrigin: string,
      details: { mediaType?: string },
    ) => boolean,
  ): void;
  /** Show a native dialog asking the user to allow/deny a permission. Returns true if allowed. */
  showPermissionPrompt(domain: string, permissionLabel: string): Promise<boolean>;
  /**
   * Ask in a native box, modal to the browser window, whether a page may open a link in an
   * external application. A native box shows above the page, which covers the browser's own UI.
   * Offers "Always allow" only when `canRemember`.
   */
  showProtocolPrompt(
    origin: string,
    url: string,
    canRemember: boolean,
  ): Promise<ProtocolPromptAnswer>;

  // Device permissions (USB, Serial, HID, Bluetooth)
  onDeviceSelected(callback: (deviceType: string, origin: string) => void): void;
  clearDevicePermissions(origin: string, deviceType?: string): void;

  // Shell / clipboard
  openExternal(url: string): Promise<void>;
  /** Open URL without scheme filtering. Only for user-approved protocol launches. */
  openExternalApproved(url: string): Promise<void>;
  openPath(filePath: string): Promise<void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;

  // Tab content actions
  /** Copy the image at (x, y) in the tab to the system clipboard. */
  copyImageAt(tabId: TabId, x: number, y: number): void;
  /** Trigger a download of the given URL in the tab's session. */
  downloadUrl(tabId: TabId, url: string): void;
  /** Execute JavaScript in the tab's webContents and return the result. */
  executeJavaScript(tabId: TabId, code: string, userGesture?: boolean): Promise<unknown>;
  /** Execute an async website script against the current main-frame document. */
  executeWebsiteScript(
    tabId: TabId,
    options: { source: string; expectedUrl: string; userGesture: boolean },
  ): Promise<{ clipboard?: string }>;

  // Chrome extensions

  /** Load an unpacked Chrome extension from a directory path. */
  clearExtensionCodeCache(extensionPath: string): Promise<void>;
  loadExtension(extensionPath: string): Promise<LoadedExtension>;
  /** Remove a loaded Chrome extension by its ID. */
  removeExtension(extensionId: string): void;
  /** Get all currently loaded Chrome extensions. */
  getAllExtensions(): LoadedExtension[];
  /** Open an extension's popup in a floating window. */
  openExtensionPopup(extensionId: string, popupRelativePath: string): void;
  /** Set up the extension API bridge (preloads + IPC handlers). */
  setupExtensionBridge(actions: ExtensionTabActions): void;
  /** Keep the extension runtime aligned with the active browser tab. */
  setExtensionActiveTab(tabId: TabId | undefined): void;
  /** Get the app's user data directory path. */
  getUserDataPath(): string;
}

export interface ExtensionTabActions {
  create(url: string, activate: boolean): Promise<TabId>;
  activate(tabId: TabId): Promise<unknown>;
  close(tabId: TabId): Promise<unknown>;
}
