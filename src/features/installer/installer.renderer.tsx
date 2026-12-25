import { Icon } from "../../renderer/src/components/Icon";
import {
  INSTALLER_CHECK_FOR_UPDATES,
  INSTALLER_DISMISS_UPDATE,
  type InstallerCommands,
} from "./installer.shared";
import { applyUpdate, useInstallerStore } from "./installer.store";

type UsedCommands = Pick<
  InstallerCommands,
  typeof INSTALLER_CHECK_FOR_UPDATES | typeof INSTALLER_DISMISS_UPDATE
>;

function sendCommand<K extends keyof UsedCommands>(
  name: K,
  payload: UsedCommands[K]["payload"],
): Promise<UsedCommands[K]["response"]> {
  return window.chiaroscuro.sendCommand(name, payload) as Promise<UsedCommands[K]["response"]>;
}

export function UpdateNotification() {
  const version = useInstallerStore((s) => s.pendingUpdateVersion);
  const downloaded = useInstallerStore((s) => s.updateDownloaded);
  const applying = useInstallerStore((s) => s.updateApplying);
  const dismissed = useInstallerStore((s) => s.updateDismissed);
  const error = useInstallerStore((s) => s.updateError);

  if (!version || dismissed) return null;

  const hasError = error !== null;

  return (
    <div
      className="flex items-center"
      style={{
        gap: "0.5rem",
        padding: "0.375rem 0.625rem",
        margin: "0.25rem 0.375rem",
        borderRadius: "var(--radius-md)",
        background: hasError
          ? "oklch(0.65 0.2 25 / 0.1)"
          : "oklch(var(--accent-L) var(--accent-C) var(--accent-hue, 250) / 0.3)",
        fontSize: "var(--text-sm)",
        animation: "dl-in var(--duration-enter) cubic-bezier(0, 0, 0.2, 1) both",
      }}
    >
      <Icon
        name={
          applying
            ? "spinner"
            : hasError
              ? "circle-exclamation"
              : downloaded
                ? "arrow-up-from-bracket"
                : "download"
        }
        className={`text-glass-text-default shrink-0${applying ? " motion-safe:animate-spin" : ""}`}
        css={{ fontSize: "var(--icon-size-default)" }}
      />
      <div className="text-glass-text-default flex-1 min-w-0">
        <span role="status" className="block truncate">
          {applying
            ? "Restarting…"
            : hasError
              ? `v${version} update failed`
              : downloaded
                ? `v${version} ready`
                : `Downloading v${version}…`}
        </span>
        {hasError && (
          <span role="alert" className="block break-words" style={{ fontSize: "var(--text-xs)" }}>
            {error}
          </span>
        )}
      </div>
      {hasError && !downloaded && (
        <button
          type="button"
          className="cursor-pointer text-glass-text-default hover:text-glass-text-hover hover:bg-glass-hover active:bg-glass-pressed active:text-glass-text-pressed"
          style={{
            fontSize: "var(--text-xs)",
            fontFamily: "inherit",
            fontWeight: 500,
            padding: "0.125rem 0.5rem",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--glass-border)",
            background: "var(--glass-subtle)",
            minHeight: "var(--click-target-min)",
            transition: "color var(--duration-fast), background-color var(--duration-fast)",
          }}
          tabIndex={-1}
          onClick={() =>
            void sendCommand(INSTALLER_CHECK_FOR_UPDATES, undefined).catch(console.error)
          }
          aria-label="Retry update"
          data-tip="Retry update"
        >
          Retry
        </button>
      )}
      {downloaded && (
        <button
          type="button"
          className="cursor-pointer text-glass-text-default hover:text-glass-text-hover hover:bg-glass-hover active:bg-glass-pressed active:text-glass-text-pressed disabled:cursor-wait disabled:opacity-60"
          style={{
            fontSize: "var(--text-xs)",
            fontFamily: "inherit",
            fontWeight: 500,
            padding: "0.125rem 0.5rem",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--glass-border)",
            background: "var(--glass-subtle)",
            minHeight: "var(--click-target-min)",
            transition: "color var(--duration-fast), background-color var(--duration-fast)",
          }}
          tabIndex={-1}
          onClick={() => void applyUpdate()}
          disabled={applying}
          aria-busy={applying}
          aria-label={applying ? "Restarting to apply update" : "Restart to apply update"}
          data-tip={applying ? "Restarting to apply update" : "Restart to apply update"}
        >
          {applying ? "Restarting…" : "Restart"}
        </button>
      )}
      <button
        type="button"
        className="flex items-center justify-center bg-transparent text-glass-text-hint hover:text-glass-text-hover hover:bg-glass-hover active:bg-glass-pressed cursor-pointer disabled:cursor-wait disabled:opacity-60"
        style={{
          width: "var(--click-target-min)",
          height: "var(--click-target-min)",
          borderRadius: "var(--radius-sm)",
          border: "none",
          transition: "color var(--duration-fast), background-color var(--duration-fast)",
        }}
        tabIndex={-1}
        disabled={applying}
        onClick={() => void sendCommand(INSTALLER_DISMISS_UPDATE, undefined).catch(console.error)}
        aria-label="Dismiss update notification"
        data-tip="Dismiss"
      >
        <Icon name="xmark" css={{ fontSize: "var(--icon-size-default)" }} />
      </button>
    </div>
  );
}
