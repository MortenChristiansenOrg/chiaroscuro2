import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../../bus/command-bus";
import { EventBus } from "../../bus/event-bus";
import { MemoryDataStore } from "../../data/memory-store";
import type { TabId } from "../../shared/types";
import { createMockPlatform } from "../../test-utils";
import type { PermissionsDeps } from "./permissions.main";
import feature, { flushPermissions } from "./permissions.main";
import {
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
  type PermissionsCommands,
  type PermissionsEvents,
} from "./permissions.shared";

type AllCommands = PermissionsCommands;
type AllEvents = PermissionsEvents;

// Capture the handler registered via platform.onPermissionRequest
let permissionRequestHandler:
  | ((
      tabId: TabId,
      permission: string,
      details: { requestingUrl: string; isMainFrame: boolean; mediaTypes?: string[] },
    ) => Promise<boolean>)
  | undefined;

let permissionCheckHandler:
  | ((
      tabId: TabId,
      permission: string,
      requestingOrigin: string,
      details: { mediaType?: string },
    ) => boolean)
  | undefined;

let deviceSelectedCallback: ((deviceType: string, origin: string) => void) | undefined;

function setup(promptResponse = false) {
  permissionRequestHandler = undefined;
  permissionCheckHandler = undefined;
  deviceSelectedCallback = undefined;

  const commands = new CommandBus<AllCommands>();
  const events = new EventBus<AllEvents>();
  const dataStore = new MemoryDataStore();
  const platform = createMockPlatform({
    onPermissionRequest: vi.fn((handler) => {
      permissionRequestHandler = handler;
    }),
    onPermissionCheck: vi.fn((handler) => {
      permissionCheckHandler = handler;
    }),
    onDeviceSelected: vi.fn((cb) => {
      deviceSelectedCallback = cb;
    }),
    showPermissionPrompt: vi.fn(async () => promptResponse),
  });

  const deps: PermissionsDeps = { commands, events, platform, dataStore };
  feature.register(deps);
  return { commands, events, dataStore, platform, deps };
}

function cleanup() {
  feature.teardown?.();
}

describe("permissions", () => {
  afterEach(cleanup);

  describe("permission request handler", () => {
    it("registers handlers on platform", () => {
      const { platform } = setup();
      expect(platform.onPermissionRequest).toHaveBeenCalled();
      expect(platform.onPermissionCheck).toHaveBeenCalled();
      expect(platform.onDeviceSelected).toHaveBeenCalled();
      expect(permissionRequestHandler).toBeDefined();
      expect(permissionCheckHandler).toBeDefined();
      expect(deviceSelectedCallback).toBeDefined();
    });

    it("shows native dialog and denies when user denies", async () => {
      const { platform, events } = setup(false);
      const changedFn = vi.fn();
      events.on(PERMISSIONS_CHANGED, changedFn);

      const result = await permissionRequestHandler?.("tab-1" as TabId, "geolocation", {
        requestingUrl: "https://example.com/page",
        isMainFrame: true,
      });

      expect(result).toBe(false);
      expect(platform.showPermissionPrompt).toHaveBeenCalledWith("example.com", "Location");
      expect(changedFn).toHaveBeenCalledWith(
        expect.objectContaining({
          domain: "example.com",
          permissions: { geolocation: "deny" },
        }),
      );
    });

    it("shows native dialog and allows when user allows", async () => {
      const { platform } = setup(true);

      const result = await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://meet.example.com/",
        isMainFrame: true,
        mediaTypes: ["video", "audio"],
      });

      expect(result).toBe(true);
      expect(platform.showPermissionPrompt).toHaveBeenCalledWith(
        "meet.example.com",
        "Camera & Microphone",
      );
    });

    it("uses stored decision without showing dialog", async () => {
      const { commands, platform } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "example.com",
        permission: "geolocation",
        decision: "allow",
      });

      const result = await permissionRequestHandler?.("tab-1" as TabId, "geolocation", {
        requestingUrl: "https://example.com/page",
        isMainFrame: true,
      });

      expect(result).toBe(true);
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    });

    it("uses stored deny decision without showing dialog", async () => {
      const { commands, platform } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "example.com",
        permission: "notifications",
        decision: "deny",
      });

      const result = await permissionRequestHandler?.("tab-1" as TabId, "notifications", {
        requestingUrl: "https://example.com/",
        isMainFrame: true,
      });

      expect(result).toBe(false);
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    });

    it("denies for invalid URLs without showing dialog", async () => {
      const { platform } = setup();
      const result = await permissionRequestHandler?.("tab-1" as TabId, "geolocation", {
        requestingUrl: "not-a-url",
        isMainFrame: true,
      });
      expect(result).toBe(false);
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    });

    it("persists dialog decision to DataStore", async () => {
      const { dataStore } = setup(true);

      await permissionRequestHandler?.("tab-1" as TabId, "geolocation", {
        requestingUrl: "https://example.com/",
        isMainFrame: true,
      });

      const stored =
        await dataStore.getSetting<Record<string, Record<string, string>>>("permissions-decisions");
      expect(stored).toEqual({ "example.com": { geolocation: "allow" } });
    });
  });

  describe("camera/microphone splitting", () => {
    it("splits media with video-only into camera permission", async () => {
      const { platform, events } = setup(true);
      const changedFn = vi.fn();
      events.on(PERMISSIONS_CHANGED, changedFn);

      const result = await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://cam.example.com/",
        isMainFrame: true,
        mediaTypes: ["video"],
      });

      expect(result).toBe(true);
      expect(platform.showPermissionPrompt).toHaveBeenCalledWith("cam.example.com", "Camera");
      expect(changedFn).toHaveBeenCalledWith(
        expect.objectContaining({
          permissions: { camera: "allow" },
        }),
      );
    });

    it("splits media with audio-only into microphone permission", async () => {
      const { platform, events } = setup(true);
      const changedFn = vi.fn();
      events.on(PERMISSIONS_CHANGED, changedFn);

      const result = await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://mic.example.com/",
        isMainFrame: true,
        mediaTypes: ["audio"],
      });

      expect(result).toBe(true);
      expect(platform.showPermissionPrompt).toHaveBeenCalledWith("mic.example.com", "Microphone");
      expect(changedFn).toHaveBeenCalledWith(
        expect.objectContaining({
          permissions: { microphone: "allow" },
        }),
      );
    });

    it("stores both camera and microphone for combined media request", async () => {
      const { dataStore } = setup(true);

      await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://meet.example.com/",
        isMainFrame: true,
        mediaTypes: ["video", "audio"],
      });

      const stored =
        await dataStore.getSetting<Record<string, Record<string, string>>>("permissions-decisions");
      expect(stored).toEqual({
        "meet.example.com": { camera: "allow", microphone: "allow" },
      });
    });

    it("uses stored camera/microphone decisions for media request", async () => {
      const { commands, platform } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "meet.com",
        permission: "camera",
        decision: "allow",
      });
      await commands.send(PERMISSIONS_SET, {
        domain: "meet.com",
        permission: "microphone",
        decision: "allow",
      });

      const result = await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://meet.com/call",
        isMainFrame: true,
        mediaTypes: ["video", "audio"],
      });

      expect(result).toBe(true);
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    });

    it("denies combined request when one is denied", async () => {
      const { commands, platform } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "meet.com",
        permission: "camera",
        decision: "allow",
      });
      await commands.send(PERMISSIONS_SET, {
        domain: "meet.com",
        permission: "microphone",
        decision: "deny",
      });

      const result = await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://meet.com/call",
        isMainFrame: true,
        mediaTypes: ["video", "audio"],
      });

      expect(result).toBe(false);
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    });

    it("prompts for undecided media type when other is decided", async () => {
      const { commands, platform } = setup(true);

      // Camera already allowed, microphone undecided
      await commands.send(PERMISSIONS_SET, {
        domain: "meet.com",
        permission: "camera",
        decision: "allow",
      });

      const result = await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://meet.com/call",
        isMainFrame: true,
        mediaTypes: ["video", "audio"],
      });

      expect(result).toBe(true);
      // Should only prompt for microphone
      expect(platform.showPermissionPrompt).toHaveBeenCalledWith("meet.com", "Microphone");
    });

    it("treats media without mediaTypes as camera+microphone", async () => {
      const { platform } = setup(true);

      await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://legacy.com/",
        isMainFrame: true,
      });

      expect(platform.showPermissionPrompt).toHaveBeenCalledWith(
        "legacy.com",
        "Camera & Microphone",
      );
    });
  });

  describe("permission check handler", () => {
    it("returns true for allowed permission", async () => {
      const { commands } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "check.com",
        permission: "geolocation",
        decision: "allow",
      });

      const result = permissionCheckHandler?.(
        "tab-1" as TabId,
        "geolocation",
        "https://check.com",
        {},
      );
      expect(result).toBe(true);
    });

    it("returns false for denied permission", async () => {
      const { commands } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "check.com",
        permission: "geolocation",
        decision: "deny",
      });

      const result = permissionCheckHandler?.(
        "tab-1" as TabId,
        "geolocation",
        "https://check.com",
        {},
      );
      expect(result).toBe(false);
    });

    it("returns false for unknown permission", () => {
      setup();
      const result = permissionCheckHandler?.(
        "tab-1" as TabId,
        "geolocation",
        "https://unknown.com",
        {},
      );
      expect(result).toBe(false);
    });

    it("returns false for invalid origin", () => {
      setup();
      const result = permissionCheckHandler?.(
        "tab-1" as TabId,
        "geolocation",
        "invalid-origin",
        {},
      );
      expect(result).toBe(false);
    });

    it("checks camera for media permission with video mediaType", async () => {
      const { commands } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "check.com",
        permission: "camera",
        decision: "allow",
      });

      const result = permissionCheckHandler?.("tab-1" as TabId, "media", "https://check.com", {
        mediaType: "video",
      });
      expect(result).toBe(true);
    });

    it("checks microphone for media permission with audio mediaType", async () => {
      const { commands } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "check.com",
        permission: "microphone",
        decision: "allow",
      });

      const result = permissionCheckHandler?.("tab-1" as TabId, "media", "https://check.com", {
        mediaType: "audio",
      });
      expect(result).toBe(true);
    });

    it("camera check does not grant microphone", async () => {
      const { commands } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "check.com",
        permission: "camera",
        decision: "allow",
      });

      const result = permissionCheckHandler?.("tab-1" as TabId, "media", "https://check.com", {
        mediaType: "audio",
      });
      expect(result).toBe(false);
    });
  });

  describe("device permissions", () => {
    it("stores device type permission when device selected", () => {
      const { events } = setup();
      const changedFn = vi.fn();
      events.on(PERMISSIONS_CHANGED, changedFn);

      deviceSelectedCallback?.("usb", "https://device.com");

      expect(changedFn).toHaveBeenCalledWith(
        expect.objectContaining({
          domain: "device.com",
          permissions: { usb: "allow" },
        }),
      );
    });

    it("clears platform device permissions on revoke", async () => {
      const { commands, platform } = setup();

      deviceSelectedCallback?.("usb", "https://device.com");

      await commands.send(PERMISSIONS_REVOKE, {
        domain: "device.com",
        permission: "usb",
      });

      expect(platform.clearDevicePermissions).toHaveBeenCalledWith("device.com", "usb");
    });

    it("does not call clearDevicePermissions for non-device permissions", async () => {
      const { commands, platform } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "test.com",
        permission: "geolocation",
        decision: "allow",
      });
      await commands.send(PERMISSIONS_REVOKE, {
        domain: "test.com",
        permission: "geolocation",
      });

      expect(platform.clearDevicePermissions).not.toHaveBeenCalled();
    });
  });

  describe("PERMISSIONS_SET", () => {
    it("stores decision and emits changed event", async () => {
      const { commands, events } = setup();
      const listener = vi.fn();
      events.on(PERMISSIONS_CHANGED, listener);

      await commands.send(PERMISSIONS_SET, {
        domain: "test.com",
        permission: "geolocation",
        decision: "allow",
      });

      expect(listener).toHaveBeenCalledWith({
        domain: "test.com",
        permissions: { geolocation: "allow" },
      });
    });

    it("persists to DataStore", async () => {
      const { commands, dataStore } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "test.com",
        permission: "geolocation",
        decision: "allow",
      });

      const stored =
        await dataStore.getSetting<Record<string, Record<string, string>>>("permissions-decisions");
      expect(stored).toEqual({ "test.com": { geolocation: "allow" } });
    });

    it("handles multiple permissions per domain", async () => {
      const { commands } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "test.com",
        permission: "geolocation",
        decision: "allow",
      });
      await commands.send(PERMISSIONS_SET, {
        domain: "test.com",
        permission: "notifications",
        decision: "deny",
      });

      const state = await commands.send(PERMISSIONS_GET_DOMAIN, { domain: "test.com" });
      expect(state.permissions).toEqual({
        geolocation: "allow",
        notifications: "deny",
      });
    });
  });

  describe("PERMISSIONS_REVOKE", () => {
    it("removes decision and emits changed event", async () => {
      const { commands, events } = setup();

      await commands.send(PERMISSIONS_SET, {
        domain: "test.com",
        permission: "geolocation",
        decision: "allow",
      });

      const listener = vi.fn();
      events.on(PERMISSIONS_CHANGED, listener);

      await commands.send(PERMISSIONS_REVOKE, {
        domain: "test.com",
        permission: "geolocation",
      });

      expect(listener).toHaveBeenCalledWith({
        domain: "test.com",
        permissions: {},
      });
    });

    it("revoked permission triggers dialog on next request", async () => {
      const { commands, platform } = setup(false);

      // Set then revoke
      await commands.send(PERMISSIONS_SET, {
        domain: "test.com",
        permission: "geolocation",
        decision: "allow",
      });
      await commands.send(PERMISSIONS_REVOKE, {
        domain: "test.com",
        permission: "geolocation",
      });

      // Next request should show dialog
      await permissionRequestHandler?.("tab-1" as TabId, "geolocation", {
        requestingUrl: "https://test.com/",
        isMainFrame: true,
      });

      expect(platform.showPermissionPrompt).toHaveBeenCalled();
    });
  });

  describe("PERMISSIONS_GET_DOMAIN", () => {
    it("returns empty for unknown domain", async () => {
      const { commands } = setup();
      const state = await commands.send(PERMISSIONS_GET_DOMAIN, { domain: "unknown.com" });
      expect(state).toEqual({ domain: "unknown.com", permissions: {} });
    });
  });

  describe("start()", () => {
    it("loads persisted decisions", async () => {
      const { commands, deps, dataStore } = setup();

      await dataStore.setSetting("permissions-decisions", {
        "persisted.com": { geolocation: "allow", notifications: "deny" },
      });

      await feature.start?.(deps);

      const state = await commands.send(PERMISSIONS_GET_DOMAIN, { domain: "persisted.com" });
      expect(state.permissions).toEqual({
        geolocation: "allow",
        notifications: "deny",
      });
    });

    it("persisted allow decision is used without dialog", async () => {
      const { platform, deps, dataStore } = setup();

      await dataStore.setSetting("permissions-decisions", {
        "loaded.com": { camera: "allow" },
      });

      await feature.start?.(deps);

      const result = await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://loaded.com/",
        isMainFrame: true,
        mediaTypes: ["video"],
      });

      expect(result).toBe(true);
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    });
  });
});

describe("global permissions", () => {
  afterEach(cleanup);

  it.each(["fullscreen", "clipboard-read", "clipboard-sanitized-write", "notifications"])(
    "applies global %s to new domains and overrides saved decisions",
    async (permission) => {
      const { commands, platform } = setup();
      await commands.send(PERMISSIONS_SET, { domain: "example.com", permission, decision: "deny" });
      await commands.send(PERMISSIONS_SET_GLOBAL, { permission, decision: "allow" });
      for (const domain of ["example.com", "new.com"]) {
        expect(
          await permissionRequestHandler?.("tab-1" as TabId, permission, {
            requestingUrl: `https://${domain}/`,
            isMainFrame: true,
          }),
        ).toBe(true);
        expect(
          permissionCheckHandler?.("tab-1" as TabId, permission, `https://${domain}`, {}),
        ).toBe(true);
      }
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
      await commands.send(PERMISSIONS_SET_GLOBAL, { permission, decision: "deny" });
      expect(
        await permissionRequestHandler?.("tab-1" as TabId, permission, {
          requestingUrl: "https://new.com/",
          isMainFrame: true,
        }),
      ).toBe(false);
      expect(permissionCheckHandler?.("tab-1" as TabId, permission, "https://new.com", {})).toBe(
        false,
      );
      expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    },
  );

  it("resets to the prior site decision, or prompts for an undecided site", async () => {
    const { commands, platform } = setup(true);
    await commands.send(PERMISSIONS_SET, {
      domain: "example.com",
      permission: "fullscreen",
      decision: "deny",
    });
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await expect(
      commands.send(PERMISSIONS_SET, {
        domain: "example.com",
        permission: "fullscreen",
        decision: "deny",
      }),
    ).rejects.toThrow("managed in Settings");
    await expect(
      commands.send(PERMISSIONS_REVOKE, { domain: "example.com", permission: "fullscreen" }),
    ).rejects.toThrow("managed in Settings");
    await commands.send(PERMISSIONS_RESET_GLOBAL, { permission: "fullscreen" });
    expect(
      await permissionRequestHandler?.("tab-1" as TabId, "fullscreen", {
        requestingUrl: "https://example.com/",
        isMainFrame: true,
      }),
    ).toBe(false);
    expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    expect(
      await permissionRequestHandler?.("tab-1" as TabId, "fullscreen", {
        requestingUrl: "https://new.com/",
        isMainFrame: true,
      }),
    ).toBe(true);
    expect(platform.showPermissionPrompt).toHaveBeenCalledOnce();
  });

  it("persists choices and resets across a fresh registration and startup", async () => {
    const { commands, deps, dataStore, events } = setup();
    const changed = vi.fn();
    events.on(PERMISSIONS_GLOBAL_CHANGED, changed);
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "clipboard-read", decision: "deny" });
    await commands.send(PERMISSIONS_RESET_GLOBAL, { permission: "clipboard-read" });
    expect(changed).toHaveBeenLastCalledWith(
      expect.objectContaining({ permissions: { fullscreen: "allow" } }),
    );
    expect(await dataStore.getSetting("permissions-global-decisions")).toEqual({
      fullscreen: "allow",
    });
    feature.teardown?.();
    const restarted = new CommandBus<PermissionsCommands>();
    feature.register({ ...deps, commands: restarted });
    await feature.start?.({ ...deps, commands: restarted });
    expect((await restarted.send(PERMISSIONS_GET_GLOBAL, {})).permissions).toEqual({
      fullscreen: "allow",
    });
    expect(permissionCheckHandler?.("tab-1" as TabId, "fullscreen", "https://new.com", {})).toBe(
      true,
    );
  });

  it("rejects a failed save without changing the effective choice and can retry", async () => {
    const { commands, dataStore } = setup();
    const save = vi.spyOn(dataStore, "setSetting").mockRejectedValueOnce(new Error("disk full"));
    await expect(
      commands.send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" }),
    ).rejects.toThrow("disk full");
    expect((await commands.send(PERMISSIONS_GET_GLOBAL, {})).permissions).toEqual({});
    save.mockRestore();
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    expect((await commands.send(PERMISSIONS_GET_GLOBAL, {})).permissions).toEqual({
      fullscreen: "allow",
    });
  });

  it("serializes rapid global edits and preserves all choices", async () => {
    const { commands, dataStore } = setup();
    await Promise.all([
      commands.send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" }),
      commands.send(PERMISSIONS_SET_GLOBAL, { permission: "notifications", decision: "deny" }),
      commands.send(PERMISSIONS_RESET_GLOBAL, { permission: "fullscreen" }),
    ]);
    expect(await dataStore.getSetting("permissions-global-decisions")).toEqual({
      notifications: "deny",
    });
  });

  it("saves a global choice being saved before saving every choice for sync", async () => {
    const { commands, dataStore, deps } = setup();
    await feature.start?.(deps);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const setSetting = dataStore.setSetting.bind(dataStore);
    const save = vi.spyOn(dataStore, "setSetting").mockImplementationOnce(async (...args) => {
      await setSetting(...args);
      await held;
    });
    const change = commands.send(PERMISSIONS_SET_GLOBAL, {
      permission: "fullscreen",
      decision: "allow",
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    const flush = flushPermissions();
    release();
    await Promise.all([change, flush]);
    expect(await dataStore.getSetting("permissions-global-decisions")).toEqual({
      fullscreen: "allow",
    });
  });

  it("denies combined media immediately when one global choice denies access", async () => {
    const { commands, platform } = setup(true);
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "microphone", decision: "deny" });
    expect(
      await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://meet.com/",
        isMainFrame: true,
        mediaTypes: ["video", "audio"],
      }),
    ).toBe(false);
    expect(platform.showPermissionPrompt).not.toHaveBeenCalled();
    expect(
      permissionCheckHandler?.("tab-1" as TabId, "media", "https://meet.com", {
        mediaType: "audio",
      }),
    ).toBe(false);
  });

  it("uses global camera allow and asks only for an undecided microphone", async () => {
    const { commands, platform } = setup(true);
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "camera", decision: "allow" });
    expect(
      await permissionRequestHandler?.("tab-1" as TabId, "media", {
        requestingUrl: "https://meet.com/",
        isMainFrame: true,
        mediaTypes: ["video", "audio"],
      }),
    ).toBe(true);
    expect(platform.showPermissionPrompt).toHaveBeenCalledWith("meet.com", "Microphone");
    expect(
      (await commands.send(PERMISSIONS_GET_DOMAIN, { domain: "meet.com" })).permissions,
    ).toEqual({ microphone: "allow" });
  });

  it("applies a global denial even if an existing prompt is accepted afterwards", async () => {
    const { commands, platform } = setup();
    let resolvePrompt!: (value: boolean) => void;
    vi.mocked(platform.showPermissionPrompt).mockReturnValue(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    const request = permissionRequestHandler?.("tab-1" as TabId, "fullscreen", {
      requestingUrl: "https://example.com/",
      isMainFrame: true,
    });
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "deny" });
    resolvePrompt(true);
    expect(await request).toBe(false);
  });

  it("includes previously encountered permission names in the global catalog", async () => {
    const { commands } = setup();
    await commands.send(PERMISSIONS_SET, {
      domain: "example.com",
      permission: "future-permission",
      decision: "deny",
    });
    expect((await commands.send(PERMISSIONS_GET_GLOBAL, {})).availablePermissions).toContain(
      "future-permission",
    );
  });
});

describe("global device and ambiguous media checks", () => {
  afterEach(cleanup);

  it("does not overwrite domain choices when a device is selected under a global choice", async () => {
    const { commands } = setup();
    await commands.send(PERMISSIONS_SET, {
      domain: "device.com",
      permission: "usb",
      decision: "deny",
    });
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "usb", decision: "allow" });
    deviceSelectedCallback?.("usb", "https://device.com");
    expect(permissionCheckHandler?.("tab-1" as TabId, "usb", "https://device.com", {})).toBe(true);
    await commands.send(PERMISSIONS_RESET_GLOBAL, { permission: "usb" });
    expect(permissionCheckHandler?.("tab-1" as TabId, "usb", "https://device.com", {})).toBe(false);
  });

  it("requires both media choices for checks with no media type", async () => {
    const { commands } = setup();
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "camera", decision: "allow" });
    expect(permissionCheckHandler?.("tab-1" as TabId, "media", "https://meet.com", {})).toBe(false);
    await commands.send(PERMISSIONS_SET_GLOBAL, { permission: "microphone", decision: "allow" });
    expect(permissionCheckHandler?.("tab-1" as TabId, "media", "https://meet.com", {})).toBe(true);
  });
});

describe("permission sync settings", () => {
  afterEach(cleanup);

  it("syncs nothing by default", async () => {
    const { commands } = setup();
    expect(await commands.send(PERMISSIONS_GET_SYNC, {})).toEqual({
      global: false,
      domains: false,
      overrides: {},
    });
  });

  it("saves each setting on this machine and announces the change", async () => {
    const { commands, events, dataStore } = setup();
    const changed = vi.fn();
    events.on(PERMISSIONS_SYNC_CHANGED, changed);
    await commands.send(PERMISSIONS_SET_SYNC, { global: true });
    await commands.send(PERMISSIONS_SET_SYNC, { domains: true });
    await commands.send(PERMISSIONS_SET_SYNC, { global: false });
    const expected = { global: false, domains: true, overrides: {} };
    expect(await commands.send(PERMISSIONS_GET_SYNC, {})).toEqual(expected);
    expect(await dataStore.getSetting("permissions-sync")).toEqual(expected);
    expect(changed).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenLastCalledWith(expected);
  });

  it("doesn't announce a setting that didn't change", async () => {
    const { commands, events } = setup();
    const changed = vi.fn();
    events.on(PERMISSIONS_SYNC_CHANGED, changed);
    await commands.send(PERMISSIONS_SET_SYNC, { global: false });
    expect(changed).not.toHaveBeenCalled();
  });

  it("sets and removes a domain's override", async () => {
    const { commands, dataStore } = setup();
    await commands.send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "example.com", sync: false });
    await commands.send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "other.org", sync: true });
    expect((await commands.send(PERMISSIONS_GET_SYNC, {})).overrides).toEqual({
      "example.com": false,
      "other.org": true,
    });
    await commands.send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "example.com", sync: null });
    expect(await dataStore.getSetting("permissions-sync")).toEqual({
      global: false,
      domains: false,
      overrides: { "other.org": true },
    });
  });

  it("keeps the settings across restarts", async () => {
    const first = setup();
    await first.commands.send(PERMISSIONS_SET_SYNC, { domains: true });
    await first.commands.send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "example.com", sync: false });
    cleanup();
    const second = setup();
    await feature.start?.({ ...second.deps, dataStore: first.dataStore });
    expect(await second.commands.send(PERMISSIONS_GET_SYNC, {})).toEqual({
      global: false,
      domains: true,
      overrides: { "example.com": false },
    });
  });
});
