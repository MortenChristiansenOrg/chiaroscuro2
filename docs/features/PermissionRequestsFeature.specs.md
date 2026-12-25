# Specification for Permission Requests Feature

## Overview

Handles browser permission requests from websites (geolocation, camera, microphone, notifications, etc.). When a site requests a permission, a native prompt dialog is shown. Decisions persist per-domain via DataStore and are reviewable/revocable in the domain settings page. Global choices in application Settings take precedence over per-domain decisions. Without a global choice, existing per-domain prompting and persistence apply.

Also renames the existing `app:domain-css` built-in page to `app:domain-settings`, making it a general-purpose domain customization page with sections for CSS and permissions.

## Terminology

- **Permission**: A browser capability a website can request (geolocation, media, notifications, etc.).
- **Permission decision**: A stored allow/deny choice for a specific domain + permission type pair.
- **Permission prompt**: The native prompt dialog shown when a site requests an undecided permission.
- **Domain settings page**: The built-in page (formerly domain-css) for per-domain customization.

## Requirements

- Intercept all Electron permission requests via `session.setPermissionRequestHandler`.
- Intercept permission checks via `session.setPermissionCheckHandler`. Check handlers are synchronous and must not prompt — they return stored decisions or deny.
- Normalize Electron `media` permission into `camera` and/or `microphone` using `mediaTypes` (request handler) / `mediaType` (check handler).
- For combined camera + microphone requests: check stored decisions for each sub-permission. If all decided, use them (grant only if all are "allow"). If any explicitly denied, deny the overall request. If some undecided, prompt only for the undecided keys.
- Install device permission handlers for USB, Serial, HID, and Bluetooth via `setDevicePermissionHandler` and native picker dialogs (`select-usb-device`, etc.).
- Install permission handlers per Electron `Session`, tracked via `WeakSet<Session>` to ensure idempotent installation and cleanup when sessions are GC'd.
- If a stored decision exists for the domain + permission type, use it immediately (no prompt).
- When a permission is requested and no decision exists, show a native prompt dialog with the requesting domain, the permission type (human-readable), and Allow/Deny buttons.
- Allow/Deny decisions are persisted per-domain via DataStore.
- The domain settings page shows a "Permissions" section listing all stored decisions for that domain.
- Each permission in the list can be toggled (allow↔deny) or revoked (removed, returning to default deny).
- Revoking a permission removes the stored decision; next request will prompt again.
- Permission state changes emit events so the renderer store stays in sync.
- The `domain-css:open` command and `app:domain-css` route are renamed to `domain-settings:open` / `app:domain-settings`.

## Workflows

### Permission requested by website

1. Website calls a permission-requiring API (e.g., `navigator.geolocation.getCurrentPosition()`).
2. Electron fires `setPermissionRequestHandler` in main process.
3. Main checks DataStore for existing decision for this domain + permission.
4. If stored → callback with stored decision (allow=true, deny=false). Done.
5. If not stored → main shows a native prompt dialog via `showPermissionPrompt(domain, label)`.
6. User clicks Allow or Deny in the native dialog.
7. Main stores decision, calls Electron callback, emits `permissions:changed` event.

### Review permissions in domain settings

1. Open domain settings page (via address bar icon or `domain-settings:open` command).
2. "Permissions" section lists all stored decisions for the domain.
3. Each row shows: permission type icon, human-readable name, current state (Allowed/Denied).
4. User can toggle a permission (switch between allow/deny).
5. User can revoke a permission (remove the stored decision entirely).

### Revoke a permission

1. In domain settings, click "Revoke" on a permission.
2. Stored decision removed from DataStore.
3. `permissions:changed` event emitted.
4. Next time the site requests this permission, user will be prompted again.

## Interactions

### Keyboard shortcuts

- **Escape**: Dismiss the permission prompt (equivalent to Deny).

### Mouse interactions

- **Allow button**: Grant the permission and persist the decision.
- **Deny button**: Deny the permission and persist the decision.
- **Toggle in domain settings**: Switch a stored decision between allow/deny.
- **Revoke in domain settings**: Remove the stored decision.

### Cross-feature interactions

- **Domain CSS**: Shares the domain settings built-in page. CSS controls remain as a section.
- **Tabs**: Needs active tab's domain to resolve permission requests. Listens to tab events.
- **Window Chrome**: The address bar icon opens `app:domain-settings` (renamed from `app:domain-css`).

## Commands & Events

### Commands

- `permissions:set` — Set a permission decision for a domain. Payload: `{ domain: string, permission: string, decision: 'allow' | 'deny' }`.
- `permissions:revoke` — Remove a stored permission decision. Payload: `{ domain: string, permission: string }`.
- `permissions:get-domain-permissions` — Get all stored decisions for a domain. Payload: `{ domain: string }`. Response: `{ domain: string, permissions: Record<string, 'allow' | 'deny'> }`.
- `domain-settings:open` — Open domain settings tab for a domain (renamed from `domain-css:open`). Payload: `{ domain: string }`.

### Events

- `permissions:changed` — Permission decisions changed for a domain. Payload: `{ domain: string, permissions: Record<string, 'allow' | 'deny'> }`.

## Design Decisions

- **Permission scope**: Decisions apply per-domain rather than per-tab. Per-domain is simpler and matches browser conventions.

## Unresolved Issues

- Should there be a way to bulk-revoke all permissions for a domain?


## Global permission choices

- Application Settings contains a searchable Global permissions section covering every supported permission and any additional permission names stored for a domain.
- Only configured global choices appear as compact individual rows. An alphabetical dropdown offers unconfigured permissions; choose Allow everywhere or Deny everywhere, then Add permission. Editing an existing row saves immediately. Reset removes the global choice and row, returning the permission to the dropdown.
- Search filters both configured rows and available dropdown options, with copy/paste aliases for clipboard permissions.
- Electron’s `unknown` fallback is not offered for new global choices. Existing saved `unknown` choices remain visible and resettable, with an explanation that the requested permission was not identified.
- No global choices are applied implicitly. Users can allow clipboard and fullscreen once for every site.
- Choices persist separately from domain decisions across browser restarts. Reset preserves and restores the prior domain choice, or prompts on the next request if none exists.
- Global choices take precedence in both permission requests and synchronous checks, including normalized camera/microphone permissions. A combined media request with any effective denial is denied without another prompt.
- Domain Settings shows the union of domain decisions and global choices. Inherited global rows show the effective value and source, are read only, and offer navigation to application Settings. Domain mutation commands reject edits to globally managed permissions.
- Global permissions do not replace device selection: hardware access still requires selection of a device; globally denied device permissions cannot reuse saved device grants.
- Open settings pages update through the global change event. Save failures are shown without changing the effective global choice.

### Additional commands and events

- `permissions:get-global` — returns `{ permissions, availablePermissions }`.
- `permissions:set-global` — accepts `{ permission, decision }`.
- `permissions:reset-global` — accepts `{ permission }`.
- `permissions:global-changed` — emits `{ permissions, availablePermissions }` after persistence.

## Syncing permission choices

Permission choices can sync with the user's other machines through [Sync](SyncFeature.specs.md#synced-permissions).

- The Global permissions section in application Settings ends with **Sync permissions**: two switches, **Sync global permissions** (every global choice) and **Sync domain permissions** (every domain's decisions). Both are off by default.
- The settings only take effect while this machine is connected to Sync. While it isn't, the section says so and that they take effect once it is. Off, choices stay on this machine, as before.
- The Permissions section of a domain's settings page ends with **Sync permissions**, a select overriding Sync domain permissions for that domain: **Use Settings (sync / don't sync)**, naming what the setting does now, **Sync** or **Don't sync**. Its description says whether the domain's decisions sync, sync once this machine is connected, or stay on this machine. Addresses that aren't plain hostnames (such as `[::1]`) don't sync; their select is disabled with an explanation.
- A domain's override takes precedence over Sync domain permissions; a domain without one follows it.
- Both settings and every override are saved on this machine (`permissions-sync` in settings), durably: a change that can't be saved is refused and shown, so a choice not to sync can't silently revert at restart. They are never synced. Saved settings that aren't valid read as both off with no overrides.
- While a choice syncs, adding, changing or removing it on one machine does the same on the other machines that sync it, including removing device grants when a device permission is removed. Other machines' changes reach open settings pages through `permissions:changed` and `permissions:global-changed`.
- Turning a setting off, or setting a domain to Don't sync, removes nothing on any machine. Turning it on again combines both sides, with differing choices shown as sync conflicts in Settings → Sync.
- Settings search finds the sync switches for sync, global, domain and permissions.
- Switches stay focusable and ignore clicks while saving; save and load failures show an alert.

### Sync commands and events

- `permissions:get-sync` — returns `{ global: boolean, domains: boolean, overrides: Record<string, boolean> }`. `overrides` maps a domain to whether its decisions sync.
- `permissions:set-sync` — accepts `{ global?: boolean, domains?: boolean }`.
- `permissions:set-domain-sync` — accepts `{ domain, sync: boolean | null }`; `null` removes the override.
- `permissions:sync-changed` — emits the settings, as `permissions:get-sync` returns them, after they are saved. Not emitted when nothing changed.

### Components

- [GlobalPermissionsSection](../../src/features/permissions/global-permissions.renderer.tsx)
- [PermissionSyncControls, PermissionSyncSwitch and DomainPermissionSyncControl](../../src/features/permissions/permission-sync.renderer.tsx)
- [PermissionsSection](../../src/features/permissions/permissions.renderer.tsx) (domain settings)
