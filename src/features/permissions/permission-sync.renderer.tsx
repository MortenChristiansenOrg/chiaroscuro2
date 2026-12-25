import { useEffect, useId, useState } from "react";
import { Icon } from "../../renderer/src/components/Icon";
import { SettingItem, settingsSelectStyle } from "../../renderer/src/components/SettingsLayout";
import { useSyncStore } from "../sync/sync.store";
import {
  domainPermissionsSync,
  isPlainHostname,
  PERMISSIONS_SET_DOMAIN_SYNC,
  PERMISSIONS_SET_SYNC,
  type PermissionSyncSettings,
} from "./permissions.shared";
import { loadPermissionSync, usePermissionsStore } from "./permissions.store";

const mutedClass = "m-0 text-[length:var(--text-sm)] text-[var(--content-text-secondary)]";

/** The settings as shown: a preview's, or the store's once main has reported them. */
function usePermissionSync(shown: PermissionSyncSettings | undefined) {
  const stored = usePermissionsStore((s) => s.syncSettings);
  const loaded = usePermissionsStore((s) => s.syncLoaded);
  const [loadError, setLoadError] = useState("");
  const preview = shown !== undefined;
  useEffect(() => {
    if (!preview)
      void loadPermissionSync().catch(() =>
        setLoadError("Could not load permission sync settings."),
      );
  }, [preview]);
  return { settings: shown ?? stored, ready: preview || loaded, loadError };
}

/** Whether this machine is connected to Sync; `undefined` until that is known. */
function useSyncConnected(shown: boolean | undefined): boolean | undefined {
  const connected = useSyncStore((s) => s.state.connected);
  const loaded = useSyncStore((s) => s.loaded);
  return shown ?? (loaded ? connected : undefined);
}

/** On/off switch for one permission sync setting; ignores clicks while saving but keeps focus. */
export function PermissionSyncSwitch({
  label,
  checked,
  busy = false,
  onToggle,
}: {
  label: string;
  checked: boolean;
  busy?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-disabled={busy}
      onClick={() => {
        if (!busy) onToggle();
      }}
      className="inline-flex min-h-[var(--click-target-min)] cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-3 py-1.5 font-[inherit] text-[length:var(--text-sm)] transition-all duration-[var(--duration-fast)] ease-[var(--ease-out)] hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)] active:brightness-90 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:brightness-100"
      style={{
        color: checked ? "var(--foreground)" : "var(--muted-foreground)",
        background: checked
          ? "oklch(var(--accent-L) var(--accent-C) var(--accent-hue, 250) / 0.12)"
          : "var(--background)",
        border: `1px solid ${checked ? "oklch(var(--accent-L) var(--accent-C) var(--accent-hue, 250) / 0.3)" : "var(--input)"}`,
      }}
    >
      <Icon
        name={checked ? "toggle-on" : "toggle-off"}
        style="solid"
        css={{ fontSize: "var(--text-base)" }}
      />
      {checked ? "On" : "Off"}
    </button>
  );
}

/**
 * Settings → Permissions: whether global permission choices and domain permission decisions
 * sync with the user's other machines. Both settings are local to this machine.
 */
export function PermissionSyncControls({
  settings: shown,
  connected: shownConnected,
}: {
  /** Previews pass settings; the app reads the permissions store. */
  settings?: PermissionSyncSettings;
  /** Previews pass whether Sync is connected; the app reads the sync store. */
  connected?: boolean;
} = {}) {
  const { settings, ready, loadError } = usePermissionSync(shown);
  const connected = useSyncConnected(shownConnected);
  const [busy, setBusy] = useState<"global" | "domains">();
  const [error, setError] = useState("");
  const headingId = useId();

  async function toggle(scope: "global" | "domains") {
    if (busy) return;
    setBusy(scope);
    setError("");
    try {
      await window.chiaroscuro.sendCommand(PERMISSIONS_SET_SYNC, { [scope]: !settings[scope] });
    } catch {
      setError("Could not save this setting. Please try again.");
    } finally {
      setBusy(undefined);
    }
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would restyle the settings
    <div role="group" aria-labelledby={headingId} className="mt-4 flex flex-col">
      <h3
        id={headingId}
        className="m-0 text-[length:var(--text-sm)] font-medium text-[var(--foreground)]"
      >
        Sync permissions
      </h3>
      <p className={`${mutedClass} mt-1`}>
        {connected === false
          ? "This machine isn't connected to Sync. These settings take effect once you connect it under Sync."
          : "Works while this machine is connected to Sync. Turning a setting off stops syncing; choices stay as they are here and on your other machines."}
      </p>
      {loadError ? (
        <p role="alert" className="m-0 mt-2 text-[var(--destructive)]">
          {loadError}
        </p>
      ) : !ready ? (
        <p className={`${mutedClass} mt-2`}>Loading…</p>
      ) : (
        <>
          <SettingItem
            label="Sync global permissions"
            description="Add, change and remove global choices on your other machines that also sync them."
          >
            <PermissionSyncSwitch
              label="Sync global permissions"
              checked={settings.global}
              busy={busy !== undefined}
              onToggle={() => void toggle("global")}
            />
          </SettingItem>
          <SettingItem
            label="Sync domain permissions"
            description="Sync each domain's permission decisions. A domain's settings page can override this for that domain."
          >
            <PermissionSyncSwitch
              label="Sync domain permissions"
              checked={settings.domains}
              busy={busy !== undefined}
              onToggle={() => void toggle("domains")}
            />
          </SettingItem>
        </>
      )}
      {error && (
        <p role="alert" className="m-0 text-[var(--destructive)]">
          {error}
        </p>
      )}
    </div>
  );
}

type DomainSyncChoice = "default" | "sync" | "local";

/**
 * Domain settings → Permissions: override Sync domain permissions for this domain on this
 * machine, or follow it.
 */
export function DomainPermissionSyncControl({
  domain,
  settings: shown,
  connected: shownConnected,
}: {
  domain: string;
  /** Previews pass settings; the app reads the permissions store. */
  settings?: PermissionSyncSettings;
  /** Previews pass whether Sync is connected; the app reads the sync store. */
  connected?: boolean;
}) {
  const { settings, ready, loadError } = usePermissionSync(shown);
  const connected = useSyncConnected(shownConnected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  const syncable = isPlainHostname(domain);

  const choice: DomainSyncChoice = Object.hasOwn(settings.overrides, domain)
    ? settings.overrides[domain]
      ? "sync"
      : "local"
    : "default";
  const syncs = syncable && domainPermissionsSync(settings, domain);

  async function choose(next: DomainSyncChoice) {
    setBusy(true);
    setError("");
    try {
      await window.chiaroscuro.sendCommand(PERMISSIONS_SET_DOMAIN_SYNC, {
        domain,
        sync: next === "default" ? null : next === "sync",
      });
    } catch {
      setError("Could not save this setting. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const description = !syncable
    ? "Permissions for this address stay on this machine: only plain hostnames sync."
    : !syncs
      ? "This domain's permission decisions stay on this machine."
      : connected === false
        ? "This domain's permission decisions sync once this machine is connected to Sync."
        : "This domain's permission decisions sync with your other machines that also sync them.";

  return (
    <SettingItem label="Sync permissions" description={description}>
      {loadError ? (
        <p role="alert" className="m-0 text-[length:var(--text-sm)] text-[var(--destructive)]">
          {loadError}
        </p>
      ) : !ready ? (
        <p className={mutedClass}>Loading…</p>
      ) : (
        <>
          <label htmlFor={id} className="sr-only">
            Sync permissions for {domain}
          </label>
          <select
            id={id}
            value={choice}
            disabled={busy || !syncable}
            onChange={(event) => void choose(event.target.value as DomainSyncChoice)}
            style={settingsSelectStyle}
          >
            <option value="default">
              Use Settings ({settings.domains ? "sync" : "don't sync"})
            </option>
            <option value="sync">Sync</option>
            <option value="local">Don't sync</option>
          </select>
        </>
      )}
      {error && (
        <p role="alert" className="m-0 mt-2 text-[length:var(--text-sm)] text-[var(--destructive)]">
          {error}
        </p>
      )}
    </SettingItem>
  );
}
