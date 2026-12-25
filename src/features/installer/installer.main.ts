import type { CommandBus } from "../../bus/command-bus";
import type { EventBus } from "../../bus/event-bus";
import type { DataStore } from "../../data/types";
import type { Platform } from "../../platform/types";
import { APP_CHANNELS, type AppChannel, isChannelVersion } from "../../shared/app-channel";
import { defineFeature } from "../../shared/define-feature";
import { logError, logWarn } from "../../shared/log";
import { earlyAccessFeed, hasCustomFeed } from "./early-access-feed";
import {
  INSTALLER_APPLY_UPDATE,
  INSTALLER_CHECK_FOR_UPDATES,
  INSTALLER_DISMISS_UPDATE,
  INSTALLER_PROTOCOL_ALLOWED,
  INSTALLER_UPDATE_AVAILABLE,
  INSTALLER_UPDATE_DISMISSED,
  INSTALLER_UPDATE_DOWNLOADED,
  INSTALLER_UPDATE_ERROR,
  INSTALLER_UPDATE_NOT_AVAILABLE,
  type InstallerCommands,
  type InstallerEvents,
} from "./installer.shared";
import { InstallerLauncher, type InstallingUpdater } from "./installer-launch";

type AllCommands = InstallerCommands;
type AllEvents = InstallerEvents;

interface Deps {
  commands: CommandBus<AllCommands>;
  events: EventBus<AllEvents>;
  platform: Platform;
  dataStore: DataStore;
  appChannel: AppChannel;
}

const ALLOWED_PROTOCOLS_KEY = "installer:allowed-protocols";
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const INITIAL_CHECK_DELAY_MS = 3_000;
// After Deny, a site is not asked about the same protocol again for this long, so a page that
// keeps asking cannot hold the modal prompt open and the user can close it.
const DENIED_PROTOCOL_QUIET_MS = 10_000;

interface AllowedProtocolEntry {
  protocol: string;
  origin: string;
}

let allowedProtocols: AllowedProtocolEntry[] = [];
// Only one external application prompt is open at a time; requests made meanwhile are dropped.
let protocolPromptOpen = false;
// Changes on teardown, so an answer to a prompt opened before it is ignored.
let protocolGeneration = 0;
// When each recently denied protocol+origin may be asked about again.
const deniedProtocols = new Map<string, number>();
let checkTimer: ReturnType<typeof setInterval> | undefined;
let initialCheckTimer: ReturnType<typeof setTimeout> | undefined;
let stopProtocolListener: (() => void) | undefined;
// Starts the update installer for a restart, following whether its process started. Set in
// start() once electron-updater has loaded, and used by the apply-update command.
let installerLauncher: InstallerLauncher | undefined;
let checkForUpdates: (() => Promise<void>) | undefined;
let initializeUpdates: (() => Promise<void>) | undefined;
let restoreUpdateSupport: (() => void) | undefined;
let updateGeneration = 0;

/** Make a key for protocol+origin lookups. */
function protocolKey(protocol: string, origin: string): string {
  return `${protocol}\0${origin}`;
}

/**
 * Whether "Always allow" can be remembered for a page's origin. Local files and other opaque
 * origins all report "null", so a grant for one would cover them all.
 */
function canRememberOrigin(origin: string): boolean {
  return origin !== "" && origin !== "null";
}

export default defineFeature<Deps>({
  register({ commands, events, platform }) {
    commands.handle(INSTALLER_CHECK_FOR_UPDATES, async () => {
      const generation = updateGeneration;
      if (initialCheckTimer) {
        clearTimeout(initialCheckTimer);
        initialCheckTimer = undefined;
      }
      await initializeUpdates?.();
      if (generation !== updateGeneration) return;
      if (!checkForUpdates) {
        events.emit(INSTALLER_UPDATE_ERROR, { message: "Auto-updater not initialized" });
        return;
      }
      // Swallow rejection — the "error" event handler already emits INSTALLER_UPDATE_ERROR
      await checkForUpdates();
    });

    commands.handle(INSTALLER_APPLY_UPDATE, async () => {
      const launcher = installerLauncher;
      if (!launcher) throw new Error("Auto-updater not initialized");
      const generation = updateGeneration;
      // Ask about unsaved changes before the installer starts: after that the browser must quit.
      if (!(await platform.confirmQuit()))
        throw new Error("Restart cancelled to keep unsaved changes.");
      try {
        // Quit only once the installer is running, so a failed start keeps the browser open.
        await launcher.launch();
      } catch (error) {
        // Pages closed while asking stay as unloaded tabs, unless the browser quit meanwhile.
        if (generation === updateGeneration) platform.cancelQuit();
        throw error;
      }
      if (generation === updateGeneration) platform.quit();
    });

    commands.handle(INSTALLER_DISMISS_UPDATE, async () => {
      events.emit(INSTALLER_UPDATE_DISMISSED, undefined);
    });
  },

  async start({ events, platform, dataStore, appChannel }) {
    // Load persisted allowed protocols
    try {
      const saved = await dataStore.getSetting<AllowedProtocolEntry[]>(ALLOWED_PROTOCOLS_KEY);
      allowedProtocols = Array.isArray(saved) ? saved : [];
    } catch (err) {
      allowedProtocols = [];
      logError("installer", "load allowed protocols")(err);
    }

    // Listen for protocol navigations from web content
    const allowedSet = new Set(
      allowedProtocols
        .filter((e) => canRememberOrigin(e.origin))
        .map((e) => protocolKey(e.protocol, e.origin)),
    );
    const openExternal = (url: string) =>
      platform.openExternalApproved(url).catch(logError("installer", "open external"));

    // The prompt is a native box: the page's view covers the browser UI, so a dialog drawn there
    // could not be seen or answered, while it blocked the browser UI (#178).
    const askToOpen = async (protocol: string, origin: string, url: string) => {
      const generation = protocolGeneration;
      const canRemember = canRememberOrigin(origin);
      const answer = await platform.showProtocolPrompt(origin, url, canRemember);
      if (generation !== protocolGeneration) return;
      const key = protocolKey(protocol, origin);
      if (answer === "deny") {
        deniedProtocols.set(key, Date.now() + DENIED_PROTOCOL_QUIET_MS);
        return;
      }
      const always = answer === "always" && canRemember;
      if (always && !allowedSet.has(key)) {
        allowedSet.add(key);
        allowedProtocols.push({ protocol, origin });
        void dataStore
          .setSetting(ALLOWED_PROTOCOLS_KEY, allowedProtocols)
          .catch(logError("installer", "persist allowed protocols"));
      }
      events.emit(INSTALLER_PROTOCOL_ALLOWED, { protocol, origin, always });
      // Not awaited: the launch can wait on the system's own dialog, and the next request may ask.
      void openExternal(url);
    };

    stopProtocolListener = platform.onProtocolRequest((url, origin) => {
      let protocol: string;
      try {
        protocol = new URL(url).protocol.replace(/:$/, "");
      } catch {
        return; // Invalid URL — ignore
      }
      const key = protocolKey(protocol, origin);
      if (allowedSet.has(key)) {
        // Auto-allow previously approved protocol+origin
        void openExternal(url);
        return;
      }
      if (protocolPromptOpen || (deniedProtocols.get(key) ?? 0) > Date.now()) return;
      deniedProtocols.delete(key);
      protocolPromptOpen = true;
      const generation = protocolGeneration;
      void askToOpen(protocol, origin, url)
        .catch(logError("installer", "ask to open external application"))
        .finally(() => {
          if (generation === protocolGeneration) protocolPromptOpen = false;
        });
    });

    // Skip auto-updater in dev mode
    if (appChannel === "dev") return;
    const generation = ++updateGeneration;
    const isCurrent = () => generation === updateGeneration;

    // Keep module loading off the critical path. A manual check shares the same
    // initialization promise with the delayed and periodic checks.
    let initialization: Promise<void> | undefined;
    initializeUpdates = () => {
      initialization ??= (async () => {
        try {
          const mod = await import("electron-updater");
          // Early Access looks up its GitHub release unless the installation names another feed.
          const customFeed = await hasCustomFeed(process.resourcesPath);
          if (!isCurrent()) return;
          // ESM/CJS interop: getter-defined exports may be on mod directly or mod.default
          // biome-ignore lint/suspicious/noExplicitAny: CJS interop fallback
          const autoUpdater = mod.autoUpdater ?? (mod as any).default?.autoUpdater;
          if (!autoUpdater) throw new Error("electron-updater: autoUpdater not found");
          installerLauncher = new InstallerLauncher(
            autoUpdater as unknown as InstallingUpdater,
            (path) => platform.openPath(path),
          );
          autoUpdater.channel = APP_CHANNELS[appChannel].updateChannel;
          autoUpdater.allowPrerelease = appChannel === "early-access";
          // Setting channel enables downgrades in electron-updater; reset explicitly.
          autoUpdater.allowDowngrade = false;
          const supportsUpdate = autoUpdater.isUpdateSupported.bind(autoUpdater);
          restoreUpdateSupport = () => {
            autoUpdater.isUpdateSupported = supportsUpdate;
          };
          autoUpdater.isUpdateSupported = (info) =>
            isChannelVersion(appChannel, info.version) && supportsUpdate(info);
          autoUpdater.autoInstallOnAppQuit = true;
          // Manual download so we own the promise chain and avoid unhandled rejections
          autoUpdater.autoDownload = false;

          autoUpdater.on("update-available", (info) => {
            if (!isCurrent() || !isChannelVersion(appChannel, info.version)) return;
            console.log("[installer] Update available:", info.version);
            events.emit(INSTALLER_UPDATE_AVAILABLE, { version: info.version });
            autoUpdater.downloadUpdate().catch(() => {
              // Swallow — the "error" event handler already emits INSTALLER_UPDATE_ERROR
            });
          });

          autoUpdater.on("update-downloaded", (info) => {
            if (!isCurrent()) return;
            console.log("[installer] Update downloaded:", info.version);
            events.emit(INSTALLER_UPDATE_DOWNLOADED, { version: info.version });
          });

          autoUpdater.on("update-not-available", (info) => {
            if (!isCurrent()) return;
            console.log("[installer] No update available. Latest:", info?.version);
            events.emit(INSTALLER_UPDATE_NOT_AVAILABLE, undefined);
          });

          autoUpdater.on("error", (err) => {
            if (!isCurrent()) return;
            // electron-updater emits "error" AND rejects the checkForUpdates() promise
            // for the same failure. We handle it here; callers swallow the rejection.
            console.error("[installer] Update error:", err);
            // The installer could not start: the restart reports it and the browser keeps running.
            if (installerLauncher?.fail(err)) return;
            events.emit(INSTALLER_UPDATE_ERROR, {
              message: err instanceof Error ? err.message : String(err),
            });
          });

          let pendingCheck: Promise<void> | undefined;
          checkForUpdates = () => {
            pendingCheck ??= (async () => {
              if (appChannel === "early-access" && !customFeed) {
                try {
                  const url = await earlyAccessFeed();
                  if (!isCurrent()) return;
                  if (!url) {
                    events.emit(INSTALLER_UPDATE_NOT_AVAILABLE, undefined);
                    return;
                  }
                  autoUpdater.setFeedURL({
                    provider: "generic",
                    url,
                    channel: APP_CHANNELS[appChannel].updateChannel,
                    useMultipleRangeRequest: false,
                  });
                } catch (error) {
                  if (isCurrent()) events.emit(INSTALLER_UPDATE_ERROR, { message: String(error) });
                  return;
                }
              }
              if (!isCurrent()) return;
              await autoUpdater.checkForUpdates().catch(logWarn("installer", "check for updates"));
            })().finally(() => {
              pendingCheck = undefined;
            });
            return pendingCheck;
          };
        } catch (err) {
          if (isCurrent()) {
            console.error("[installer] Failed to initialize auto-updater:", err);
          }
        }
      })();
      return initialization;
    };
    const runCheck = async () => {
      if (!isCurrent()) return;
      await initializeUpdates?.();
      if (isCurrent()) await checkForUpdates?.();
    };
    initialCheckTimer = setTimeout(() => {
      initialCheckTimer = undefined;
      void runCheck();
    }, INITIAL_CHECK_DELAY_MS);
    checkTimer = setInterval(() => void runCheck(), CHECK_INTERVAL_MS);
  },

  teardown() {
    updateGeneration++;
    installerLauncher?.dispose();
    installerLauncher = undefined;
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = undefined;
    }
    if (initialCheckTimer) {
      clearTimeout(initialCheckTimer);
      initialCheckTimer = undefined;
    }
    if (stopProtocolListener) {
      stopProtocolListener();
      stopProtocolListener = undefined;
    }
    allowedProtocols = [];
    protocolGeneration++;
    protocolPromptOpen = false;
    deniedProtocols.clear();
    checkForUpdates = undefined;
    initializeUpdates = undefined;
    restoreUpdateSupport?.();
    restoreUpdateSupport = undefined;
  },
});
