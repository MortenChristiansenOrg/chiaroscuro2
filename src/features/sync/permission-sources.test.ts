import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../../bus/command-bus";
import { EventBus } from "../../bus/event-bus";
import { MemoryDataStore } from "../../data/memory-store";
import { createMockPlatform } from "../../test-utils";
import {
  createFakeAppDataService,
  FAKE_APP_DATA_KEY,
} from "../../test-utils/fake-app-data-service";
import permissions, { type PermissionsDeps } from "../permissions/permissions.main";
import {
  PERMISSIONS_CHANGED,
  PERMISSIONS_GET_DOMAIN,
  PERMISSIONS_GET_GLOBAL,
  PERMISSIONS_GLOBAL_CHANGED,
  PERMISSIONS_RESET_GLOBAL,
  PERMISSIONS_REVOKE,
  PERMISSIONS_SET,
  PERMISSIONS_SET_DOMAIN_SYNC,
  PERMISSIONS_SET_GLOBAL,
  PERMISSIONS_SET_SYNC,
} from "../permissions/permissions.shared";
import { createAppDataClient } from "./app-data-client.main";
import {
  DOMAIN_PERMISSIONS_NAMESPACE as DOMAINS,
  domainPermissionSource,
  GLOBAL_PERMISSIONS_NAMESPACE as GLOBAL,
  globalPermissionSource,
} from "./permission-sources.main";
import { LocalChangedError, SyncEngine } from "./sync-engine.main";

afterEach(() => {
  permissions.teardown?.();
});

/** Fails durable writes on request, like a full disk. */
class FlakyStore extends MemoryDataStore {
  failDurable = false;
  override async setSettings(values: Record<string, unknown>, options?: { durable?: boolean }) {
    if (options?.durable && this.failDurable) throw new Error("ENOSPC: no space left on device");
    return super.setSettings(values, options);
  }
}

const globalDoc = (permission: string, decision: "allow" | "deny") => ({
  schemaVersion: 1,
  permission,
  decision,
});
const domainDoc = (domain: string, permission: string, decision: "allow" | "deny") => ({
  schemaVersion: 1,
  domain,
  permission,
  decision,
});

/** Keys travel encoded, as the sync client sends every key. */
const wire = (key: string) => encodeURIComponent(key);

/** The real permissions feature on one machine, syncing with a fake service. */
async function setup(options: { start?: boolean; settings?: Record<string, unknown> } = {}) {
  const commands = new CommandBus();
  const events = new EventBus();
  const dataStore = new FlakyStore();
  for (const [key, value] of Object.entries(options.settings ?? {}))
    await dataStore.setSetting(key, value);
  const platform = createMockPlatform();
  const deps = { commands, events, platform, dataStore } as unknown as PermissionsDeps;
  permissions.register(deps);
  if (options.start !== false) await permissions.start?.(deps);
  const service = createFakeAppDataService();
  const engine = new SyncEngine(
    createAppDataClient({
      url: "https://sync.example",
      apiKey: FAKE_APP_DATA_KEY,
      fetch: service.fetch,
    }),
    [globalPermissionSource, domainPermissionSource],
    { service: "https://sync.example", records: {} },
    async () => {},
  );
  const send = commands.send.bind(commands) as (name: string, payload: unknown) => Promise<unknown>;
  const domainPermissions = async (domain: string) =>
    ((await send(PERMISSIONS_GET_DOMAIN, { domain })) as { permissions: Record<string, string> })
      .permissions;
  const globalPermissions = async () =>
    ((await send(PERMISSIONS_GET_GLOBAL, {})) as { permissions: Record<string, string> })
      .permissions;
  return {
    engine,
    service,
    send,
    events,
    platform,
    dataStore,
    deps,
    domainPermissions,
    globalPermissions,
  };
}

describe("permission sync settings", () => {
  it("syncs no permission choices while both settings are off", async () => {
    const { engine, service, send, globalPermissions, domainPermissions } = await setup();
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await send(PERMISSIONS_SET, { domain: "example.com", permission: "camera", decision: "deny" });
    service.write(GLOBAL, "notifications", globalDoc("notifications", "deny"));
    service.write(
      DOMAINS,
      wire("example.com/geolocation"),
      domainDoc("example.com", "geolocation", "allow"),
    );
    await engine.run();
    expect(service.keys(GLOBAL)).toEqual(["notifications"]);
    expect(service.keys(DOMAINS)).toEqual([wire("example.com/geolocation")]);
    expect(await globalPermissions()).toEqual({ fullscreen: "allow" });
    expect(await domainPermissions("example.com")).toEqual({ camera: "deny" });
    expect(engine.getIssues()).toEqual([]);
  });

  it("refuses to read permission choices before they've loaded, so none read as removed", async () => {
    const { engine } = await setup({ start: false });
    await expect(engine.run()).rejects.toThrow("Permission choices haven't loaded yet.");
  });

  it("doesn't count turning a setting on as a local change while nothing syncs", async () => {
    const { engine, send } = await setup();
    expect(engine.hasLocalChanges()).toBe(false);
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    expect(engine.hasLocalChanges()).toBe(false);
    await send(PERMISSIONS_SET_SYNC, { global: true });
    expect(engine.hasLocalChanges()).toBe(true);
  });
});

describe("global permission sync", () => {
  it("uploads global choices and applies another machine's additions, changes and removals", async () => {
    const { engine, service, send, events, globalPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { global: true });
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await engine.run();
    expect(service.value(GLOBAL, "fullscreen")).toEqual(globalDoc("fullscreen", "allow"));

    const changed = vi.fn();
    events.on(PERMISSIONS_GLOBAL_CHANGED, changed);
    service.write(GLOBAL, "fullscreen", globalDoc("fullscreen", "deny"));
    service.write(GLOBAL, "clipboard-read", globalDoc("clipboard-read", "allow"));
    await engine.run();
    expect(await globalPermissions()).toEqual({ fullscreen: "deny", "clipboard-read": "allow" });
    expect(changed).toHaveBeenCalled();

    service.write(GLOBAL, "fullscreen", null);
    await engine.run();
    expect(await globalPermissions()).toEqual({ "clipboard-read": "allow" });

    await send(PERMISSIONS_RESET_GLOBAL, { permission: "clipboard-read" });
    await engine.run();
    expect(service.value(GLOBAL, "clipboard-read")).toBeNull();
    expect(engine.getIssues()).toEqual([]);
  });

  it("keeps the service's choices when turned off, and doesn't send removals made meanwhile", async () => {
    const { engine, service, send, globalPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { global: true });
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await engine.run();

    await send(PERMISSIONS_SET_SYNC, { global: false });
    await send(PERMISSIONS_RESET_GLOBAL, { permission: "fullscreen" });
    service.write(GLOBAL, "notifications", globalDoc("notifications", "deny"));
    await engine.run();
    expect(service.value(GLOBAL, "fullscreen")).toEqual(globalDoc("fullscreen", "allow"));
    expect(await globalPermissions()).toEqual({});
    expect(engine.state.records).toEqual({});
  });

  it("doesn't send a reset made while off when turned on again before a run", async () => {
    const { engine, service, send, globalPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { global: true });
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await engine.run();
    await send(PERMISSIONS_SET_SYNC, { global: false });
    // What the sync feature does when the settings change.
    engine.forgetUntracked();
    await send(PERMISSIONS_RESET_GLOBAL, { permission: "fullscreen" });
    await send(PERMISSIONS_SET_SYNC, { global: true });
    await engine.run();
    expect(service.value(GLOBAL, "fullscreen")).toEqual(globalDoc("fullscreen", "allow"));
    expect(await globalPermissions()).toEqual({ fullscreen: "allow" });
  });

  it("shows a failed save of a sync setting instead of pretending it saved", async () => {
    const { send, dataStore } = await setup();
    dataStore.failDurable = true;
    await expect(send(PERMISSIONS_SET_SYNC, { global: true })).rejects.toThrow("ENOSPC");
    expect(await send("permissions:get-sync", {})).toMatchObject({ global: false });
  });

  it("combines both sides when turned on again and shows a conflict where they differ", async () => {
    const { engine, service, send, globalPermissions } = await setup();
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await send(PERMISSIONS_SET_GLOBAL, { permission: "midi", decision: "deny" });
    await send(PERMISSIONS_SET_GLOBAL, { permission: "usb", decision: "deny" });
    service.write(GLOBAL, "fullscreen", globalDoc("fullscreen", "deny"));
    service.write(GLOBAL, "notifications", globalDoc("notifications", "allow"));
    service.write(GLOBAL, "usb", globalDoc("usb", "allow"));
    service.write(GLOBAL, "usb", null);

    await send(PERMISSIONS_SET_SYNC, { global: true });
    await engine.run();
    expect(service.value(GLOBAL, "midi")).toEqual(globalDoc("midi", "deny"));
    // The local choice stays in use until the user chooses.
    expect(await globalPermissions()).toEqual({
      fullscreen: "allow",
      midi: "deny",
      notifications: "allow",
      usb: "deny",
    });
    expect(engine.getIssues()).toEqual([
      expect.objectContaining({
        id: "global-permissions/fullscreen",
        label: "Global Fullscreen permission",
        kind: "conflict",
        message: "Changed on this machine and on another.",
      }),
      expect.objectContaining({
        id: "global-permissions/usb",
        label: "Global USB Devices permission",
        kind: "conflict",
        message: "Still on this machine, but removed on another.",
      }),
    ]);

    const fullscreen = engine.getIssues()[0];
    await engine.resolve(fullscreen?.id ?? "", "other-machine", fullscreen?.version ?? "");
    expect((await globalPermissions()).fullscreen).toBe("deny");
    const usb = engine.getIssues()[0];
    await engine.resolve(usb?.id ?? "", "this-machine", usb?.version ?? "");
    expect(service.value(GLOBAL, "usb")).toEqual(globalDoc("usb", "deny"));
    expect(engine.getIssues()).toEqual([]);
  });

  it("puts a choice back and retries when saving another machine's version fails", async () => {
    const { engine, service, send, dataStore, globalPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { global: true });
    service.write(GLOBAL, "fullscreen", globalDoc("fullscreen", "allow"));
    dataStore.failDurable = true;
    await engine.run();
    expect(await globalPermissions()).toEqual({});
    expect(engine.getIssues()).toMatchObject([
      { kind: "not-applied", message: "The global Fullscreen choice couldn't be saved." },
    ]);

    dataStore.failDurable = false;
    await engine.run();
    expect(await globalPermissions()).toEqual({ fullscreen: "allow" });
    expect(engine.getIssues()).toEqual([]);
  });

  it("doesn't upload a choice that can't be saved here", async () => {
    const { engine, service, send, dataStore } = await setup();
    await send(PERMISSIONS_SET_SYNC, { global: true });
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    dataStore.failDurable = true;
    await engine.run();
    expect(service.value(GLOBAL, "fullscreen")).toBeUndefined();
    expect(engine.getIssues()).toMatchObject([{ kind: "not-uploaded" }]);
  });

  it("never overwrites a choice changed since sync read it", async () => {
    const { send, globalPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { global: true });
    await send(PERMISSIONS_SET_GLOBAL, { permission: "fullscreen", decision: "allow" });
    await expect(
      globalPermissionSource.apply("fullscreen", globalDoc("fullscreen", "deny"), null),
    ).rejects.toBeInstanceOf(LocalChangedError);
    expect(await globalPermissions()).toEqual({ fullscreen: "allow" });
  });

  it("reports versions that don't match their key or are invalid", async () => {
    const { engine, service, send } = await setup();
    await send(PERMISSIONS_SET_SYNC, { global: true });
    service.write(GLOBAL, "fullscreen", globalDoc("notifications", "allow"));
    service.write(GLOBAL, "midi", { schemaVersion: 1, permission: "midi", decision: "maybe" });
    await engine.run();
    expect(engine.getIssues()).toMatchObject([
      {
        label: "Global Fullscreen permission",
        kind: "not-applied",
        message: "The version from another machine is for notifications, not fullscreen.",
      },
      { label: "Global MIDI Devices permission", kind: "not-applied" },
    ]);
  });
});

describe("domain permission sync", () => {
  it("uploads each domain decision and applies another machine's additions, changes and removals", async () => {
    const { engine, service, send, events, platform, domainPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { domains: true });
    await send(PERMISSIONS_SET, { domain: "example.com", permission: "camera", decision: "deny" });
    await engine.run();
    expect(service.value(DOMAINS, wire("example.com/camera"))).toEqual(
      domainDoc("example.com", "camera", "deny"),
    );

    const changed = vi.fn();
    events.on(PERMISSIONS_CHANGED, changed);
    service.write(DOMAINS, wire("example.com/camera"), domainDoc("example.com", "camera", "allow"));
    service.write(DOMAINS, wire("example.com/usb"), domainDoc("example.com", "usb", "allow"));
    service.write(
      DOMAINS,
      wire("other.org/geolocation"),
      domainDoc("other.org", "geolocation", "deny"),
    );
    await engine.run();
    expect(await domainPermissions("example.com")).toEqual({ camera: "allow", usb: "allow" });
    expect(await domainPermissions("other.org")).toEqual({ geolocation: "deny" });
    expect(changed).toHaveBeenCalledWith({
      domain: "other.org",
      permissions: { geolocation: "deny" },
    });

    // A removed device permission also forgets this machine's device grants, as revoking does.
    service.write(DOMAINS, wire("example.com/usb"), null);
    await engine.run();
    expect(await domainPermissions("example.com")).toEqual({ camera: "allow" });
    expect(platform.clearDevicePermissions).toHaveBeenCalledWith("example.com", "usb");

    await send(PERMISSIONS_REVOKE, { domain: "other.org", permission: "geolocation" });
    await engine.run();
    expect(service.value(DOMAINS, wire("other.org/geolocation"))).toBeNull();
    expect(engine.getIssues()).toEqual([]);
  });

  it("follows a domain's override instead of the setting", async () => {
    const { engine, service, send, domainPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { domains: true });
    await send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "private.example", sync: false });
    await send(PERMISSIONS_SET, {
      domain: "private.example",
      permission: "camera",
      decision: "allow",
    });
    await send(PERMISSIONS_SET, { domain: "example.com", permission: "camera", decision: "allow" });
    service.write(
      DOMAINS,
      wire("private.example/microphone"),
      domainDoc("private.example", "microphone", "allow"),
    );
    await engine.run();
    expect(service.keys(DOMAINS).sort()).toEqual([
      wire("example.com/camera"),
      wire("private.example/microphone"),
    ]);
    expect(await domainPermissions("private.example")).toEqual({ camera: "allow" });

    // With the setting off, only a domain set to sync does.
    await send(PERMISSIONS_SET_SYNC, { domains: false });
    await send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "private.example", sync: true });
    await send(PERMISSIONS_SET, { domain: "example.com", permission: "camera", decision: "deny" });
    await engine.run();
    expect(service.value(DOMAINS, wire("private.example/camera"))).toEqual(
      domainDoc("private.example", "camera", "allow"),
    );
    expect(await domainPermissions("private.example")).toEqual({
      camera: "allow",
      microphone: "allow",
    });
    expect(service.value(DOMAINS, wire("example.com/camera"))).toEqual(
      domainDoc("example.com", "camera", "allow"),
    );

    // Removing the override follows the setting again.
    await send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "private.example", sync: null });
    await send(PERMISSIONS_REVOKE, { domain: "private.example", permission: "camera" });
    await engine.run();
    expect(service.value(DOMAINS, wire("private.example/camera"))).toEqual(
      domainDoc("private.example", "camera", "allow"),
    );
  });

  it("keeps a domain's decisions on the service when it stops syncing", async () => {
    const { engine, service, send } = await setup();
    await send(PERMISSIONS_SET_SYNC, { domains: true });
    await send(PERMISSIONS_SET, { domain: "example.com", permission: "camera", decision: "allow" });
    await engine.run();
    await send(PERMISSIONS_SET_DOMAIN_SYNC, { domain: "example.com", sync: false });
    await send(PERMISSIONS_REVOKE, { domain: "example.com", permission: "camera" });
    await engine.run();
    expect(service.value(DOMAINS, wire("example.com/camera"))).toEqual(
      domainDoc("example.com", "camera", "allow"),
    );
    expect(engine.state.records).toEqual({});
  });

  it("shows a conflict when a decision differs on both machines", async () => {
    const { engine, service, send, domainPermissions } = await setup();
    await send(PERMISSIONS_SET, { domain: "example.com", permission: "camera", decision: "allow" });
    service.write(DOMAINS, wire("example.com/camera"), domainDoc("example.com", "camera", "deny"));
    await send(PERMISSIONS_SET_SYNC, { domains: true });
    await engine.run();
    expect(engine.getIssues()).toMatchObject([
      {
        id: "domain-permissions/example.com/camera",
        label: "Camera permission on example.com",
        kind: "conflict",
      },
    ]);
    expect(await domainPermissions("example.com")).toEqual({ camera: "allow" });
    const [issue] = engine.getIssues();
    await engine.resolve(issue?.id ?? "", "other-machine", issue?.version ?? "");
    expect(await domainPermissions("example.com")).toEqual({ camera: "deny" });
  });

  it("puts a decision back when saving another machine's version fails", async () => {
    const { engine, service, send, dataStore, domainPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { domains: true });
    service.write(DOMAINS, wire("example.com/camera"), domainDoc("example.com", "camera", "allow"));
    dataStore.failDurable = true;
    await engine.run();
    expect(await domainPermissions("example.com")).toEqual({});
    expect(engine.getIssues()).toMatchObject([
      { kind: "not-applied", message: "The Camera decision for example.com couldn't be saved." },
    ]);
    dataStore.failDurable = false;
    await engine.run();
    expect(await domainPermissions("example.com")).toEqual({ camera: "allow" });
  });

  it("never overwrites a decision changed since sync read it", async () => {
    const { send, domainPermissions } = await setup();
    await send(PERMISSIONS_SET_SYNC, { domains: true });
    await send(PERMISSIONS_SET, { domain: "example.com", permission: "camera", decision: "allow" });
    await expect(
      domainPermissionSource.apply(
        "example.com/camera",
        domainDoc("example.com", "camera", "deny"),
        null,
      ),
    ).rejects.toBeInstanceOf(LocalChangedError);
    expect(await domainPermissions("example.com")).toEqual({ camera: "allow" });
  });

  it("doesn't sync addresses that aren't plain hostnames, and reports versions for them", async () => {
    const { engine, service, send } = await setup();
    await send(PERMISSIONS_SET_SYNC, { domains: true });
    await send(PERMISSIONS_SET, { domain: "[::1]", permission: "camera", decision: "allow" });
    service.write(DOMAINS, wire("[::1]/camera"), domainDoc("[::1]", "camera", "allow"));
    service.write(DOMAINS, wire("example.com/camera"), domainDoc("other.org", "camera", "allow"));
    await engine.run();
    expect(service.revision(DOMAINS, wire("[::1]/camera"))).toBe(1);
    expect(engine.getIssues()).toMatchObject([
      { label: "Camera permission on [::1]", message: "[::1] isn't a domain this browser syncs." },
      {
        label: "Camera permission on example.com",
        message:
          "The version from another machine is for camera on other.org, not example.com/camera.",
      },
    ]);
  });
});

describe("permission sync settings storage", () => {
  it("restores the settings and overrides saved on this machine", async () => {
    const { send } = await setup({
      settings: {
        "permissions-sync": { global: true, domains: false, overrides: { "example.com": true } },
      },
    });
    expect(await send("permissions:get-sync", {})).toEqual({
      global: true,
      domains: false,
      overrides: { "example.com": true },
    });
  });

  it("falls back to syncing nothing when saved settings aren't valid", async () => {
    const { send } = await setup({ settings: { "permissions-sync": { global: "yes" } } });
    expect(await send("permissions:get-sync", {})).toEqual({
      global: false,
      domains: false,
      overrides: {},
    });
  });
});
