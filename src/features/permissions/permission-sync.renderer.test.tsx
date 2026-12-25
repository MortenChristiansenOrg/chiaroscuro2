import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlobalPermissionsSection } from "./global-permissions.renderer";
import { DomainPermissionSyncControl, PermissionSyncControls } from "./permission-sync.renderer";
import {
  DEFAULT_PERMISSION_SYNC_SETTINGS,
  PERMISSION_INFO,
  type PermissionSyncSettings,
} from "./permissions.shared";
import { subscribeToEvents, usePermissionsStore } from "./permissions.store";

const send = () => vi.mocked(window.chiaroscuro.sendCommand);

function withSettings(settings: Partial<PermissionSyncSettings>) {
  const full = { ...DEFAULT_PERMISSION_SYNC_SETTINGS, ...settings };
  usePermissionsStore.setState({ syncSettings: full, syncLoaded: true });
  // The component loads the settings on mount; main reports the same ones.
  send().mockImplementation(async (name: string) =>
    name === "permissions:get-sync" ? full : undefined,
  );
}

beforeEach(() => {
  send().mockReset();
  usePermissionsStore.setState({
    syncConnected: true,
    syncSettings: DEFAULT_PERMISSION_SYNC_SETTINGS,
    syncLoaded: false,
    globalPermissions: {},
    globalLoaded: true,
    availablePermissions: Object.keys(PERMISSION_INFO),
  });
});
afterEach(cleanup);

describe("PermissionSyncControls", () => {
  it("loads the settings, which are off by default", async () => {
    send().mockResolvedValue(DEFAULT_PERMISSION_SYNC_SETTINGS);
    render(<PermissionSyncControls />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    const global = await screen.findByRole("switch", { name: "Sync global permissions" });
    expect(global).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("switch", { name: "Sync domain permissions" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(send()).toHaveBeenCalledWith("permissions:get-sync", {});
  });

  it("turns each setting on or off", async () => {
    withSettings({ domains: true });
    render(<PermissionSyncControls />);
    fireEvent.click(screen.getByRole("switch", { name: "Sync global permissions" }));
    await waitFor(() =>
      expect(send()).toHaveBeenCalledWith("permissions:set-sync", { global: true }),
    );
    const domains = screen.getByRole("switch", { name: "Sync domain permissions" });
    expect(domains).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(domains).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(domains);
    await waitFor(() =>
      expect(send()).toHaveBeenCalledWith("permissions:set-sync", { domains: false }),
    );
  });

  it("ignores clicks while a change is saving", async () => {
    withSettings({});
    let finish: () => void = () => {};
    send().mockImplementation(
      (name: string) =>
        new Promise((resolve) => {
          if (name === "permissions:get-sync") resolve(DEFAULT_PERMISSION_SYNC_SETTINGS);
          else finish = () => resolve(undefined);
        }),
    );
    render(<PermissionSyncControls />);
    const global = screen.getByRole("switch", { name: "Sync global permissions" });
    fireEvent.click(global);
    await waitFor(() => expect(global).toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(screen.getByRole("switch", { name: "Sync domain permissions" }));
    expect(send().mock.calls.filter(([name]) => name === "permissions:set-sync")).toHaveLength(1);
    finish();
    await waitFor(() => expect(global).toHaveAttribute("aria-disabled", "false"));
  });

  it("explains that nothing syncs until this machine is connected", () => {
    withSettings({});
    usePermissionsStore.setState({ syncConnected: false });
    render(<PermissionSyncControls />);
    expect(screen.getByText(/isn't connected to Sync/)).toBeInTheDocument();
  });

  it("says when a setting couldn't be saved", async () => {
    withSettings({});
    send().mockImplementation(async (name: string) => {
      if (name === "permissions:set-sync") throw new Error("disk full");
      return DEFAULT_PERMISSION_SYNC_SETTINGS;
    });
    render(<PermissionSyncControls />);
    fireEvent.click(screen.getByRole("switch", { name: "Sync global permissions" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save this setting.");
  });

  it("shows the settings a preview passes without loading", () => {
    render(
      <PermissionSyncControls settings={{ ...DEFAULT_PERMISSION_SYNC_SETTINGS, global: true }} />,
    );
    expect(screen.getByRole("switch", { name: "Sync global permissions" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(send()).not.toHaveBeenCalled();
  });
});

describe("Sync connection", () => {
  it("follows whether Sync is connected through Sync's public command and event", async () => {
    usePermissionsStore.setState({ syncConnected: undefined });
    send().mockImplementation(async (name: string) =>
      name === "sync:get-state" ? { connected: false } : undefined,
    );
    const listeners = new Map<string, (payload: unknown) => void>();
    const unsubscribe = subscribeToEvents((name, callback) => {
      listeners.set(name, callback);
      return () => listeners.delete(name);
    });
    render(<PermissionSyncControls settings={DEFAULT_PERMISSION_SYNC_SETTINGS} />);
    expect(await screen.findByText(/isn't connected to Sync/)).toBeInTheDocument();
    act(() => listeners.get("sync:changed")?.({ connected: true }));
    expect(screen.queryByText(/isn't connected to Sync/)).not.toBeInTheDocument();
    unsubscribe();
  });
});

describe("DomainPermissionSyncControl", () => {
  it("follows the setting until overridden", () => {
    withSettings({ domains: true });
    render(<DomainPermissionSyncControl domain="example.com" />);
    const select = screen.getByLabelText("Sync permissions for example.com");
    expect(select).toHaveValue("default");
    expect(screen.getByRole("option", { name: "Use Settings (sync)" })).toBeInTheDocument();
    expect(screen.getByText(/sync with your other machines/)).toBeInTheDocument();
  });

  it("saves an override, and removes it to follow the setting again", async () => {
    withSettings({ domains: true, overrides: { "example.com": false } });
    render(<DomainPermissionSyncControl domain="example.com" />);
    const select = screen.getByLabelText("Sync permissions for example.com");
    expect(select).toHaveValue("local");
    expect(
      screen.getByText("This domain's permission decisions stay on this machine."),
    ).toBeVisible();
    fireEvent.change(select, { target: { value: "default" } });
    await waitFor(() =>
      expect(send()).toHaveBeenCalledWith("permissions:set-domain-sync", {
        domain: "example.com",
        sync: null,
      }),
    );
    await waitFor(() => expect(select).not.toBeDisabled());
    fireEvent.change(select, { target: { value: "sync" } });
    await waitFor(() =>
      expect(send()).toHaveBeenCalledWith("permissions:set-domain-sync", {
        domain: "example.com",
        sync: true,
      }),
    );
  });

  it("shows an override to sync while the setting is off", () => {
    withSettings({ overrides: { "example.com": true } });
    usePermissionsStore.setState({ syncConnected: false });
    render(<DomainPermissionSyncControl domain="example.com" />);
    expect(screen.getByLabelText("Sync permissions for example.com")).toHaveValue("sync");
    expect(screen.getByRole("option", { name: "Use Settings (don't sync)" })).toBeInTheDocument();
    expect(screen.getByText(/sync once this machine is connected/)).toBeInTheDocument();
  });

  it("explains that addresses other than plain hostnames don't sync", () => {
    withSettings({ domains: true });
    render(<DomainPermissionSyncControl domain="[::1]" />);
    expect(screen.getByLabelText("Sync permissions for [::1]")).toBeDisabled();
    expect(screen.getByText(/only plain hostnames sync/)).toBeInTheDocument();
  });
});

describe("GlobalPermissionsSection search", () => {
  it("finds the sync settings when searching for sync", () => {
    withSettings({});
    render(<GlobalPermissionsSection searchQuery="sync perm" />);
    expect(screen.getByRole("switch", { name: "Sync global permissions" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Permission to configure")).not.toBeInTheDocument();
  });

  it("hides the sync settings when searching for a permission", () => {
    withSettings({});
    render(<GlobalPermissionsSection searchQuery="fullscreen" />);
    expect(screen.queryByRole("switch", { name: "Sync global permissions" })).toBeNull();
    expect(screen.getByLabelText("Permission to configure")).toBeInTheDocument();
  });
});
