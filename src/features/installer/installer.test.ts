import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../../bus/command-bus";
import { EventBus } from "../../bus/event-bus";
import type { AppChannel } from "../../shared/app-channel";
import { createMockPlatform } from "../../test-utils";
import feature from "./installer.main";
import {
  INSTALLER_APPLY_UPDATE,
  INSTALLER_CHECK_FOR_UPDATES,
  INSTALLER_DISMISS_UPDATE,
  INSTALLER_UPDATE_DISMISSED,
  INSTALLER_UPDATE_ERROR,
  INSTALLER_UPDATE_NOT_AVAILABLE,
  type InstallerCommands,
  type InstallerEvents,
  type UpdateErrorEvent,
} from "./installer.shared";

type AllCommands = InstallerCommands;
type AllEvents = InstallerEvents;

// Mock electron-updater — dynamic import in installer.main.ts
vi.mock("electron-updater", () => {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const spawnLog = vi.fn(async (_cmd: string) => true);
  return {
    autoUpdater: {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      isUpdateSupported: vi.fn(() => true),
      setFeedURL: vi.fn(),
      checkForUpdates: vi.fn(async () => undefined),
      downloadUpdate: vi.fn(async () => undefined),
      autoRunAppAfterInstall: true,
      // Starts the installer; the real updater reports failures as "error" events.
      install: vi.fn(() => true),
      installerPath: "C:\\Setup.exe",
      // Starts a process; the restart follows it through this method.
      spawnLog,
      // Test helper: the process start behind the followed method.
      _spawnLog: spawnLog,
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
      }),
      // Test helper
      _emit(event: string, ...args: unknown[]) {
        for (const cb of listeners.get(event) ?? []) cb(...args);
      },
      _reset() {
        listeners.clear();
      },
    },
  };
});

interface MockDataStore {
  getSetting: ReturnType<typeof vi.fn>;
  setSetting: ReturnType<typeof vi.fn>;
  collection: ReturnType<typeof vi.fn>;
  initialize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

function createMockDataStore(): MockDataStore {
  return {
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    collection: vi.fn(),
    initialize: vi.fn(async () => undefined),
    destroy: vi.fn(async () => undefined),
  };
}

let protocolCallback: ((url: string, origin: string) => void) | undefined;

function setup(overrides: { isDev?: boolean; appChannel?: AppChannel } = {}) {
  protocolCallback = undefined;
  const commands = new CommandBus<AllCommands>();
  const events = new EventBus<AllEvents>();
  const platform = createMockPlatform({
    onProtocolRequest: vi.fn((cb: (url: string, origin: string) => void) => {
      protocolCallback = cb;
      return () => {
        protocolCallback = undefined;
      };
    }),
  });
  const dataStore = createMockDataStore();
  const deps = {
    commands,
    events,
    platform,
    dataStore,
    appChannel: overrides.appChannel ?? (overrides.isDev === false ? "stable" : "dev"),
  };
  feature.register(deps);
  return { commands, events, platform, dataStore, deps };
}

describe("installer feature", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    feature.teardown();
    const { autoUpdater } = await import("electron-updater");
    // biome-ignore lint/suspicious/noExplicitAny: test mock helper
    (autoUpdater as any)._reset?.();
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("protocol handling", () => {
    /** Let the prompt's answer and what follows from it run. */
    const settle = () => vi.advanceTimersByTimeAsync(0);

    it("registers onProtocolRequest callback on start", async () => {
      const { deps } = setup();
      await feature.start(deps);
      expect(deps.platform.onProtocolRequest).toHaveBeenCalledOnce();
    });

    it("asks before opening an unknown protocol+origin, and opens once when allowed once", async () => {
      const { deps, dataStore, platform } = setup();
      vi.mocked(platform.showProtocolPrompt).mockResolvedValueOnce("once");
      await feature.start(deps);

      protocolCallback?.("slack://open/channel", "https://example.com");
      expect(platform.showProtocolPrompt).toHaveBeenCalledExactlyOnceWith(
        "https://example.com",
        "slack://open/channel",
        true,
      );
      expect(platform.openExternalApproved).not.toHaveBeenCalled();
      await settle();

      expect(platform.openExternalApproved).toHaveBeenCalledExactlyOnceWith("slack://open/channel");
      expect(dataStore.setSetting).not.toHaveBeenCalled();
      // Allowed once: the next request asks again.
      protocolCallback?.("slack://open/channel", "https://example.com");
      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(2);
    });

    it("does not open when denied, and lets the site ask again only after a quiet period", async () => {
      const { deps, platform } = setup();
      vi.mocked(platform.showProtocolPrompt).mockResolvedValue("deny");
      await feature.start(deps);

      protocolCallback?.("bambustudio://open?file=model.3mf", "https://makerworld.com");
      await settle();
      expect(platform.openExternalApproved).not.toHaveBeenCalled();

      // A page retrying right away cannot reopen the modal prompt.
      protocolCallback?.("bambustudio://open?file=model.3mf", "https://makerworld.com");
      await vi.advanceTimersByTimeAsync(9_000);
      protocolCallback?.("bambustudio://open?file=model.3mf", "https://makerworld.com");
      expect(platform.showProtocolPrompt).toHaveBeenCalledOnce();
      // Other sites and protocols still ask.
      protocolCallback?.("bambustudio://open", "https://other.example");
      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(2);
      await settle();
      protocolCallback?.("orcaslicer://open", "https://makerworld.com");
      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(3);
      await settle();

      await vi.advanceTimersByTimeAsync(1_000);
      protocolCallback?.("bambustudio://open?file=model.3mf", "https://makerworld.com");
      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(4);
    });

    it("never remembers always allow for local files and other opaque origins", async () => {
      const { deps, dataStore, platform } = setup();
      dataStore.getSetting.mockResolvedValueOnce([{ protocol: "slack", origin: "null" }]);
      vi.mocked(platform.showProtocolPrompt).mockResolvedValue("always");
      await feature.start(deps);

      protocolCallback?.("slack://open", "null");
      expect(platform.showProtocolPrompt).toHaveBeenCalledExactlyOnceWith(
        "null",
        "slack://open",
        false,
      );
      await settle();
      expect(platform.openExternalApproved).toHaveBeenCalledWith("slack://open");
      expect(dataStore.setSetting).not.toHaveBeenCalled();

      protocolCallback?.("slack://open", "null");
      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(2);
    });

    it("asks again while an allowed launch is still waiting on the system", async () => {
      const { deps, platform } = setup();
      vi.mocked(platform.showProtocolPrompt).mockResolvedValue("once");
      vi.mocked(platform.openExternalApproved).mockReturnValueOnce(new Promise(() => {}));
      await feature.start(deps);

      protocolCallback?.("missingapp://open", "https://example.com");
      await settle();
      protocolCallback?.("slack://open", "https://example.com");

      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(2);
    });

    it("remembers always allow for that protocol+origin only", async () => {
      const { deps, dataStore, platform } = setup();
      vi.mocked(platform.showProtocolPrompt).mockResolvedValueOnce("always");
      await feature.start(deps);

      protocolCallback?.("slack://open", "https://example.com");
      await settle();

      expect(platform.openExternalApproved).toHaveBeenCalledWith("slack://open");
      expect(dataStore.setSetting).toHaveBeenCalledExactlyOnceWith("installer:allowed-protocols", [
        { protocol: "slack", origin: "https://example.com" },
      ]);
      protocolCallback?.("slack://other", "https://example.com");
      expect(platform.showProtocolPrompt).toHaveBeenCalledOnce();
      await settle();
      expect(platform.openExternalApproved).toHaveBeenLastCalledWith("slack://other");
      // Another site still asks.
      protocolCallback?.("slack://open", "https://other.example");
      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(2);
    });

    it("auto-allows previously persisted protocol+origin", async () => {
      const { deps, dataStore, platform } = setup();
      dataStore.getSetting.mockResolvedValueOnce([
        { protocol: "slack", origin: "https://example.com" },
      ]);

      await feature.start(deps);

      protocolCallback?.("slack://open/channel", "https://example.com");

      expect(platform.openExternalApproved).toHaveBeenCalledWith("slack://open/channel");
      expect(platform.showProtocolPrompt).not.toHaveBeenCalled();
    });

    it("does not auto-allow different origin", async () => {
      const { deps, dataStore, platform } = setup();
      dataStore.getSetting.mockResolvedValueOnce([
        { protocol: "slack", origin: "https://trusted.com" },
      ]);

      await feature.start(deps);

      protocolCallback?.("slack://open", "https://untrusted.com");

      expect(platform.openExternalApproved).not.toHaveBeenCalled();
      expect(platform.showProtocolPrompt).toHaveBeenCalledOnce();
    });

    it("asks one at a time, dropping requests made while a prompt is open", async () => {
      const { deps, platform } = setup();
      const answer = Promise.withResolvers<"once">();
      vi.mocked(platform.showProtocolPrompt).mockReturnValueOnce(answer.promise);
      await feature.start(deps);

      protocolCallback?.("slack://first", "https://example.com");
      protocolCallback?.("slack://second", "https://example.com");
      protocolCallback?.("zoommtg://join", "https://other.example");
      expect(platform.showProtocolPrompt).toHaveBeenCalledOnce();

      answer.resolve("once");
      await settle();
      expect(platform.openExternalApproved).toHaveBeenCalledExactlyOnceWith("slack://first");

      protocolCallback?.("zoommtg://join", "https://other.example");
      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(2);
    });

    it("asks again after a prompt fails to show", async () => {
      const { deps, platform } = setup();
      vi.mocked(platform.showProtocolPrompt).mockRejectedValueOnce(new Error("no window"));
      await feature.start(deps);

      protocolCallback?.("slack://open", "https://example.com");
      await settle();
      protocolCallback?.("slack://open", "https://example.com");

      expect(platform.showProtocolPrompt).toHaveBeenCalledTimes(2);
      expect(platform.openExternalApproved).not.toHaveBeenCalled();
    });

    it("ignores an answer given after teardown", async () => {
      const { deps, dataStore, platform } = setup();
      const answer = Promise.withResolvers<"always">();
      vi.mocked(platform.showProtocolPrompt).mockReturnValueOnce(answer.promise);
      await feature.start(deps);

      protocolCallback?.("slack://open", "https://example.com");
      feature.teardown();
      answer.resolve("always");
      await settle();

      expect(platform.openExternalApproved).not.toHaveBeenCalled();
      expect(dataStore.setSetting).not.toHaveBeenCalled();
    });

    it("ignores invalid URLs", async () => {
      const { deps, platform } = setup();
      await feature.start(deps);

      protocolCallback?.("not a url", "https://example.com");

      expect(platform.showProtocolPrompt).not.toHaveBeenCalled();
    });
  });

  describe("dismiss update", () => {
    it("emits update-dismissed event", async () => {
      const { commands, deps, events } = setup();
      await feature.start(deps);

      const onDismissed = vi.fn();
      events.on(INSTALLER_UPDATE_DISMISSED, onDismissed);

      await commands.send(INSTALLER_DISMISS_UPDATE, undefined);

      expect(onDismissed).toHaveBeenCalledOnce();
    });
  });

  describe("auto-updater", () => {
    it("blocks a mislabeled prerelease before downloading on stable", async () => {
      const { deps } = setup({ appChannel: "stable" });
      await feature.start(deps);
      await vi.advanceTimersByTimeAsync(3_000);
      const { autoUpdater } = await import("electron-updater");
      expect(autoUpdater.allowPrerelease).toBe(false);
      expect(autoUpdater.allowDowngrade).toBe(false);
      expect(autoUpdater.isUpdateSupported({ version: "9.0.0-beta.1" } as never)).toBe(false);
      expect(autoUpdater.isUpdateSupported({ version: "9.0.0" } as never)).toBe(true);
      // biome-ignore lint/suspicious/noExplicitAny: test mock helper
      (autoUpdater as any)._emit("update-available", { version: "9.0.0-beta.1" });
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
    });

    it("selects the beta feed and rejects stable, alpha and RC updates", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify([
                { tag_name: "v2.0.0", draft: false, prerelease: false },
                { tag_name: "v1.9.0-beta.10", draft: false, prerelease: true },
              ]),
            ),
        ),
      );
      const { deps, commands } = setup({ appChannel: "early-access" });
      await feature.start(deps);
      const { autoUpdater } = await import("electron-updater");
      await commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined);
      expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({
        provider: "generic",
        channel: "beta",
        useMultipleRangeRequest: false,
        url: "https://github.com/MortenChristiansenOrg/chiaroscuro2/releases/download/v1.9.0-beta.10/",
      });
      expect(autoUpdater.allowDowngrade).toBe(false);
      for (const version of ["2.0.0", "2.0.0-alpha.1", "2.0.0-rc.1"]) {
        expect(autoUpdater.isUpdateSupported({ version } as never)).toBe(false);
      }
      expect(autoUpdater.isUpdateSupported({ version: "1.9.0-beta.10" } as never)).toBe(true);
    });

    it("uses an installation's own non-GitHub feed without the release lookup", async () => {
      const resources = mkdtempSync(path.join(tmpdir(), "installer-resources-"));
      writeFileSync(
        path.join(resources, "app-update.yml"),
        "provider: generic\nurl: http://127.0.0.1:8080/\nchannel: beta\n",
      );
      const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
      Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true });
      try {
        vi.stubGlobal("fetch", vi.fn());
        const { deps, commands } = setup({ appChannel: "early-access" });
        await feature.start(deps);
        const { autoUpdater } = await import("electron-updater");
        await commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined);
        expect(fetch).not.toHaveBeenCalled();
        expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
        expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce();
        expect(autoUpdater.channel).toBe("beta");
        expect(autoUpdater.isUpdateSupported({ version: "2.0.0" } as never)).toBe(false);
      } finally {
        if (original) Object.defineProperty(process, "resourcesPath", original);
        else delete (process as { resourcesPath?: string }).resourcesPath;
        rmSync(resources, { recursive: true, force: true });
      }
    });

    it("reports lookup failure without falling back to the stable feed", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("rate limited", { status: 403 })),
      );
      const { deps, commands, events } = setup({ appChannel: "early-access" });
      const onError = vi.fn();
      events.on(INSTALLER_UPDATE_ERROR, onError);
      await feature.start(deps);
      await commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined);
      const { autoUpdater } = await import("electron-updater");
      expect(onError).toHaveBeenCalledOnce();
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    });

    it.each(["success", "empty", "failure"])(
      "ignores discovery %s after teardown",
      async (result) => {
        let complete: (response: Response) => void = () => {};
        vi.stubGlobal(
          "fetch",
          vi.fn(
            () =>
              new Promise<Response>((resolve) => {
                complete = resolve;
              }),
          ),
        );
        const { deps, commands, events } = setup({ appChannel: "early-access" });
        const onError = vi.fn();
        const onNotAvailable = vi.fn();
        events.on(INSTALLER_UPDATE_ERROR, onError);
        events.on(INSTALLER_UPDATE_NOT_AVAILABLE, onNotAvailable);
        await feature.start(deps);
        const pending = commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
        feature.teardown();
        complete(
          result === "failure"
            ? new Response("", { status: 403 })
            : new Response(
                JSON.stringify(
                  result === "success"
                    ? [{ tag_name: "v9.0.0-beta.1", draft: false, prerelease: true }]
                    : [],
                ),
              ),
        );
        await pending;
        const { autoUpdater } = await import("electron-updater");
        expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
        expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        expect(onNotAvailable).not.toHaveBeenCalled();
      },
    );
    it("skips auto-updater in dev mode", async () => {
      const { deps } = setup({ isDev: true });
      await feature.start(deps);

      const { autoUpdater } = await import("electron-updater");
      expect(autoUpdater.on).not.toHaveBeenCalled();
    });

    it("triggers download when update is available", async () => {
      const { deps } = setup({ isDev: false });
      await feature.start(deps);
      await vi.advanceTimersByTimeAsync(3_000);

      const { autoUpdater } = await import("electron-updater");
      // biome-ignore lint/suspicious/noExplicitAny: test mock helper
      (autoUpdater as any)._emit("update-available", { version: "1.0.0" });

      expect(autoUpdater.downloadUpdate).toHaveBeenCalledOnce();
    });

    it("schedules initial check after delay", async () => {
      const { deps } = setup({ isDev: false });
      await feature.start(deps);

      const { autoUpdater } = await import("electron-updater");
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();

      expect(autoUpdater.on).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce();
    });

    it("coalesces early manual checks and cancels the pending automatic check", async () => {
      const { deps, commands } = setup({ isDev: false });
      await feature.start(deps);
      const { autoUpdater } = await import("electron-updater");
      expect(autoUpdater.on).not.toHaveBeenCalled();
      await Promise.all([
        commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined),
        commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined),
      ]);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    });

    it("does not initialize after quitting during the startup delay", async () => {
      const { deps } = setup({ isDev: false });
      await feature.start(deps);
      feature.teardown();
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
      const { autoUpdater } = await import("electron-updater");
      expect(autoUpdater.on).not.toHaveBeenCalled();
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    });
  });

  describe("auto-updater commands", () => {
    it("check-for-updates command calls autoUpdater.checkForUpdates", async () => {
      const { commands, deps } = setup({ isDev: false });
      await feature.start(deps);

      const { autoUpdater } = await import("electron-updater");
      await commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined);

      expect(autoUpdater.checkForUpdates).toHaveBeenCalled();
    });

    it("check-for-updates emits error event on failure via error listener", async () => {
      const { deps, events } = setup({ isDev: false });
      await feature.start(deps);
      await vi.advanceTimersByTimeAsync(3_000);

      const { autoUpdater } = await import("electron-updater");

      const onError = vi.fn();
      events.on(INSTALLER_UPDATE_ERROR, onError);

      // electron-updater emits "error" for download/check failures
      // biome-ignore lint/suspicious/noExplicitAny: test mock helper
      (autoUpdater as any)._emit("error", new Error("Network error"));

      expect(onError).toHaveBeenCalledOnce();
      expect((onError.mock.calls[0][0] as UpdateErrorEvent).message).toBe("Network error");
    });

    it("check-for-updates emits error if auto-updater not initialized", async () => {
      const { commands, deps, events } = setup({ isDev: true });
      await feature.start(deps); // isDev=true skips auto-updater init

      const onError = vi.fn();
      events.on(INSTALLER_UPDATE_ERROR, onError);

      await commands.send(INSTALLER_CHECK_FOR_UPDATES, undefined);

      expect(onError).toHaveBeenCalledOnce();
      expect((onError.mock.calls[0][0] as UpdateErrorEvent).message).toBe(
        "Auto-updater not initialized",
      );
    });

    it("apply-update rejects when the updater is unavailable", async () => {
      const { commands, deps } = setup({ isDev: true });
      await feature.start(deps);
      await expect(commands.send(INSTALLER_APPLY_UPDATE, undefined)).rejects.toThrow(
        "Auto-updater not initialized",
      );
    });

    async function startUpdater() {
      const setupResult = setup({ isDev: false });
      await feature.start(setupResult.deps);
      await vi.advanceTimersByTimeAsync(3_000);
      const { autoUpdater } = await import("electron-updater");
      // biome-ignore lint/suspicious/noExplicitAny: test mock helper
      return { ...setupResult, autoUpdater: autoUpdater as any };
    }

    it("asks about unsaved changes, starts the installer, then quits", async () => {
      const { commands, platform, autoUpdater } = await startUpdater();
      await commands.send(INSTALLER_APPLY_UPDATE, undefined);

      expect(autoUpdater.install).toHaveBeenCalledExactlyOnceWith(false, true);
      expect(platform.quit).toHaveBeenCalledOnce();
      const order = (fn: { mock: { invocationCallOrder: number[] } }) =>
        fn.mock.invocationCallOrder[0] ?? Number.NaN;
      expect(order(vi.mocked(platform.confirmQuit))).toBeLessThan(order(autoUpdater.install));
      expect(order(autoUpdater.install)).toBeLessThan(order(vi.mocked(platform.quit)));
      expect(platform.cancelQuit).not.toHaveBeenCalled();
    });

    it("keeps running when the user stays", async () => {
      const { commands, platform, autoUpdater } = await startUpdater();
      vi.mocked(platform.confirmQuit).mockResolvedValue(false);

      await expect(commands.send(INSTALLER_APPLY_UPDATE, undefined)).rejects.toThrow(
        "Restart cancelled to keep unsaved changes.",
      );
      expect(autoUpdater.install).not.toHaveBeenCalled();
      expect(platform.quit).not.toHaveBeenCalled();
    });

    it("keeps running and keeps closed pages' tabs when the installer fails to start", async () => {
      const { commands, events, platform, autoUpdater } = await startUpdater();
      const onError = vi.fn();
      events.on(INSTALLER_UPDATE_ERROR, onError);
      autoUpdater.install.mockImplementationOnce(() => {
        autoUpdater._emit("error", new Error("spawn EPERM"));
        return false;
      });

      await expect(commands.send(INSTALLER_APPLY_UPDATE, undefined)).rejects.toThrow(
        "The update installer could not start: spawn EPERM",
      );
      expect(platform.cancelQuit).toHaveBeenCalledOnce();
      expect(platform.quit).not.toHaveBeenCalled();
      // The restart reports the error itself.
      expect(onError).not.toHaveBeenCalled();

      // Restart can be tried again.
      await commands.send(INSTALLER_APPLY_UPDATE, undefined);
      expect(platform.quit).toHaveBeenCalledOnce();
    });

    it("starts the installer once for overlapping restarts", async () => {
      const { commands, platform, autoUpdater } = await startUpdater();
      await Promise.all([
        commands.send(INSTALLER_APPLY_UPDATE, undefined),
        commands.send(INSTALLER_APPLY_UPDATE, undefined),
      ]);
      expect(autoUpdater.install).toHaveBeenCalledOnce();
      expect(platform.cancelQuit).not.toHaveBeenCalled();
    });

    it("neither restores tabs nor quits when the browser quit during the launch", async () => {
      const { commands, platform, autoUpdater } = await startUpdater();
      const spawned = Promise.withResolvers<boolean>();
      autoUpdater._spawnLog.mockReturnValueOnce(spawned.promise);
      autoUpdater.install.mockImplementationOnce(() => {
        autoUpdater.spawnLog("C:\\Setup.exe").catch(() => {});
        return true;
      });

      const applying = commands.send(INSTALLER_APPLY_UPDATE, undefined);
      const settled = applying.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(autoUpdater.install).toHaveBeenCalledOnce();
      feature.teardown();
      spawned.reject(Object.assign(new Error("spawn EPERM"), { code: "EPERM" }));
      await vi.advanceTimersByTimeAsync(1);

      expect(await settled).toEqual(new Error("The update installer was blocked from starting."));
      expect(platform.cancelQuit).not.toHaveBeenCalled();
      expect(platform.quit).not.toHaveBeenCalled();
    });

    it("does not cancel the quit once the installer started", async () => {
      const { commands, events, platform, autoUpdater } = await startUpdater();
      const onError = vi.fn();
      events.on(INSTALLER_UPDATE_ERROR, onError);
      await commands.send(INSTALLER_APPLY_UPDATE, undefined);

      // The browser is already quitting; restoring tabs now would race the teardown.
      autoUpdater._emit("error", new Error("Installer exited"));
      expect(platform.cancelQuit).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledOnce();
    });
  });

  describe("cleanup", () => {
    it("feature.teardown() cleans up protocol listener", async () => {
      const { deps } = setup();
      await feature.start(deps);

      expect(protocolCallback).toBeDefined();
      feature.teardown();
      expect(protocolCallback).toBeUndefined();
    });
  });
});
