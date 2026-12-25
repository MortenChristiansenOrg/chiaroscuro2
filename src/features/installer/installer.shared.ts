import type { CommandTypes } from "../../bus/contract";
import type { commandContracts } from "./installer.contracts";

// ── Command names ────────────────────────────────────────────────
export const INSTALLER_CHECK_FOR_UPDATES = "installer:check-for-updates" as const;
export const INSTALLER_APPLY_UPDATE = "installer:apply-update" as const;
export const INSTALLER_DISMISS_UPDATE = "installer:dismiss-update" as const;

// ── Event names ──────────────────────────────────────────────────
export const INSTALLER_UPDATE_AVAILABLE = "installer:update-available" as const;
export const INSTALLER_UPDATE_DOWNLOADED = "installer:update-downloaded" as const;
export const INSTALLER_UPDATE_NOT_AVAILABLE = "installer:update-not-available" as const;
export const INSTALLER_UPDATE_ERROR = "installer:update-error" as const;
export const INSTALLER_UPDATE_DISMISSED = "installer:update-dismissed" as const;
export const INSTALLER_PROTOCOL_ALLOWED = "installer:protocol-allowed" as const;

// ── Event payloads ───────────────────────────────────────────────
export interface UpdateAvailableEvent {
  version: string;
}

export interface UpdateDownloadedEvent {
  version: string;
}

export interface UpdateErrorEvent {
  message: string;
}

export interface ProtocolAllowedEvent {
  protocol: string;
  origin: string;
  always: boolean;
}

// ── Command registry ─────────────────────────────────────────────
export type InstallerCommands = CommandTypes<typeof commandContracts>;

// ── Event registry ───────────────────────────────────────────────
export type InstallerEvents = {
  [INSTALLER_UPDATE_AVAILABLE]: UpdateAvailableEvent;
  [INSTALLER_UPDATE_DOWNLOADED]: UpdateDownloadedEvent;
  [INSTALLER_UPDATE_NOT_AVAILABLE]: undefined;
  [INSTALLER_UPDATE_ERROR]: UpdateErrorEvent;
  [INSTALLER_UPDATE_DISMISSED]: undefined;
  [INSTALLER_PROTOCOL_ALLOWED]: ProtocolAllowedEvent;
};
