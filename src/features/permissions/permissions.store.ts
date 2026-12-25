import { create } from "zustand";
import { typedOnEvent } from "../../shared/typed-on-event";
import { SYNC_CHANGED, type SyncEvents, type SyncState } from "../sync/sync.shared";
import type {
  GlobalPermissions,
  PermissionDecision,
  PermissionSyncSettings,
  PermissionsEvents,
} from "./permissions.shared";
import {
  DEFAULT_PERMISSION_SYNC_SETTINGS,
  PERMISSION_INFO,
  PERMISSIONS_CHANGED,
  PERMISSIONS_GET_GLOBAL,
  PERMISSIONS_GET_SYNC,
  PERMISSIONS_GLOBAL_CHANGED,
  PERMISSIONS_SYNC_CHANGED,
} from "./permissions.shared";

interface PermissionsStoreState {
  globalPermissions: Record<string, PermissionDecision>;
  availablePermissions: string[];
  globalLoaded: boolean;
  domainPermissions: Map<string, Record<string, PermissionDecision>>;
  /** Which permission choices sync; `syncLoaded` stays false until main has reported them. */
  syncSettings: PermissionSyncSettings;
  syncLoaded: boolean;
  /** Whether this machine is connected to Sync; `undefined` until Sync has reported it. */
  syncConnected: boolean | undefined;
}

export const usePermissionsStore = create<PermissionsStoreState>()(() => ({
  domainPermissions: new Map(),
  globalPermissions: {},
  availablePermissions: Object.keys(PERMISSION_INFO),
  globalLoaded: false,
  syncSettings: DEFAULT_PERMISSION_SYNC_SETTINGS,
  syncLoaded: false,
  syncConnected: undefined,
}));

export async function loadPermissionSync(): Promise<void> {
  const before = usePermissionsStore.getState().syncSettings;
  const result = (await window.chiaroscuro.sendCommand(PERMISSIONS_GET_SYNC, {})) as
    | PermissionSyncSettings
    | undefined;
  // A newer event may arrive while the initial snapshot is in flight.
  if (result && usePermissionsStore.getState().syncSettings === before)
    usePermissionsStore.setState({ syncSettings: result, syncLoaded: true });
}

export async function loadGlobalPermissions(): Promise<void> {
  const before = usePermissionsStore.getState().globalPermissions;
  const result = (await window.chiaroscuro.sendCommand(PERMISSIONS_GET_GLOBAL, {})) as
    | GlobalPermissions
    | undefined;
  // A newer event may arrive while the initial snapshot is in flight.
  if (result && usePermissionsStore.getState().globalPermissions === before) {
    usePermissionsStore.setState({
      globalPermissions: result.permissions,
      availablePermissions: result.availablePermissions,
      globalLoaded: true,
    });
  }
}

export function subscribeToEvents(
  onEvent: (name: string, callback: (payload: unknown) => void) => () => void,
): () => void {
  const on = typedOnEvent<PermissionsEvents>(onEvent);
  const unsubs: (() => void)[] = [];

  // Whether Sync is connected, through Sync's public command and event.
  unsubs.push(
    typedOnEvent<SyncEvents>(onEvent)(SYNC_CHANGED, ({ connected }) =>
      usePermissionsStore.setState({ syncConnected: connected }),
    ),
  );
  let disposed = false;
  unsubs.push(() => {
    disposed = true;
  });
  window.chiaroscuro
    .sendCommand("sync:get-state", {})
    .then((result) => {
      const state = result as SyncState | undefined;
      // A newer event may arrive while the initial state is in flight.
      if (!disposed && state && usePermissionsStore.getState().syncConnected === undefined)
        usePermissionsStore.setState({ syncConnected: state.connected });
    })
    .catch(console.error);

  unsubs.push(
    on(PERMISSIONS_GLOBAL_CHANGED, ({ permissions, availablePermissions }) => {
      usePermissionsStore.setState({
        globalPermissions: permissions,
        availablePermissions,
        globalLoaded: true,
      });
    }),
  );

  unsubs.push(
    on(PERMISSIONS_SYNC_CHANGED, (syncSettings) => {
      usePermissionsStore.setState({ syncSettings, syncLoaded: true });
    }),
  );

  unsubs.push(
    on(PERMISSIONS_CHANGED, ({ domain, permissions }) => {
      usePermissionsStore.setState((prev) => {
        const next = new Map(prev.domainPermissions);
        if (Object.keys(permissions).length === 0) {
          next.delete(domain);
        } else {
          next.set(domain, permissions);
        }
        return { domainPermissions: next };
      });
    }),
  );

  return () => {
    for (const unsub of unsubs) unsub();
  };
}
