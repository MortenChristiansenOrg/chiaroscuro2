# Specification for Sync Feature

## Overview

Sync keeps domain customizations the same on every machine the user connects: domain CSS
and whether it is enabled, domain navigation rules, and website scripts. It also syncs the
workspaces the user chooses: their tabs, folders and tab customizations. When the user turns
it on, it syncs permission choices too: global ones, each domain's, or both. It uses the
user's own deployment of the neighbouring `app-data-service` project, a private store of
JSON documents with revisions. Sync is optional and off until a machine is connected.

## Terminology

- **Service**: The user's app-data-service deployment, addressed by its HTTP actions origin
  (`https://….convex.site`). The browser uses the application name `chiaroscuro2`.
- **Key**: A per-machine key (`ads_…`) created in the service's admin page. Keys are
  read/write or read-only and can expire or be revoked there.
- **Item**: One synced thing, stored as one document: a domain's customization (namespace
  `domains`, key = hostname), a website script (namespace `scripts`, key = script id), a
  synced workspace (namespace `workspaces`, key = the workspace's sync id), a global permission
  choice (namespace `global-permissions`, key = permission) or a domain's permission decision
  (namespace `domain-permissions`, key = `<hostname>/<permission>`).
- **Synced workspace**: A workspace the user marked as synced on one machine. Other machines
  sync it only once the user adds it there.
- **Base**: The version of an item this machine last agreed with the service, with its revision.

## Requirements

- Settings → Sync connects a machine with the service URL and its key. The key is checked
  with the service before it is saved, then stored encrypted with the OS keyring in the
  main process (a plain-text keyring fallback is refused). It never reaches web pages or
  the renderer again. The first sync then runs in the background. Disconnect asks first,
  then deletes the key and the sync history; local data stays.
- Local data stays the source of truth, and the browser works the same offline. Local
  changes sync about two seconds after the last of a burst of edits (at most ten seconds
  after the first); changes this machine just applied from the service don't start a run.
  Other machines' changes arrive within about a minute, at startup and on Sync now. While
  the service can't be reached, automatic syncs back off, doubling up to every 15 minutes.
- Each run compares every item's local version, base and service version:
  - Changed only here: uploaded with the base revision.
  - Changed only on the service: applied locally, re-injecting CSS and rebinding shortcuts.
  - Changed on both: properties changed on only one side merge. A property changed
    differently on both sides, or an edit on one side and removal on the other, is a
    conflict. The local version stays in use and nothing is uploaded or applied for it
    until the user chooses "Keep this machine's version" or "Use the other machine's
    version". The chosen version wins wherever both changed the same thing; what only the
    other side changed is kept, unless together they don't make a valid version, in which
    case the chosen version is used as it is. Choosing is refused if either version changed
    since it was shown, including when the same conflict was already settled.
- Removing an item removes it everywhere. The service keeps removals as tombstones, so a
  machine that was offline and didn't change the item removes it too instead of restoring
  it. A machine without sync history for an item (first connection, or reconnecting with
  a new key) that still has an item removed elsewhere shows a conflict ("Still on this
  machine, but removed on another") instead of restoring it or removing it.
- Another machine's version is applied only if the local item is still the version the
  run read, so an edit made during a run is never overwritten; it syncs on the next run.
  It is saved to disk before sync counts it as synced; when saving fails, the local item is
  put back, except for anything edited here meanwhile, and the change is retried on the next
  run. A stylesheet edited while the settings were saving is kept and the synced version
  waits for the next run. If the browser stops
  between saving a domain's settings and swapping in its stylesheet, the next run sees the
  half-applied item as a local edit and merges it per property with the same version.
- Local data that can't be read stops the run instead of reading as removed: an unreadable
  stylesheet (including a dangling link), or a settings file that couldn't be read at
  startup. In the latter case the store keeps the file as
  `settings.json.unreadable-<time>-<id>` and records the loss in `settings.unreadable`
  until sync has forgotten its history, at the next start, even if the key can't be read
  then. A settings file missing at startup counts as lost too, and is recorded the same way,
  as does a collection file (such as `tabs.json`) that was saved before but is missing or
  unreadable at startup; an unreadable one is kept as `<name>.json.unreadable-<time>-<id>`.
  The saves sync relies on, and the last one at quit, write collection files atomically and
  wait for the disk; routine saves write them directly, and a file a crash left half written
  counts as lost.
  The next run brings everything back from the service and removes nothing anywhere.
- Each service holds a `meta/history` document with a random id, created by the first
  machine that syncs. A machine that finds a different id, or none, forgets its history:
  the service was reset or restored, or another account answers at that address. Items
  then sync as if for the first time, which never removes anything. The id is read again
  after listing documents; if it changed meanwhile, the run starts over under the new
  history, so no document from another history counts as a removal. A document that went
  missing, back to an older revision, or changed without a new revision does the same for
  that item.
- A synced script never moves to another domain, as when editing it locally, even after it
  was removed here: sync remembers the last version before a removal. A version that does
  is reported instead of applied.
- Domains that aren't plain hostnames don't sync.
- Workspaces sync only when the user chooses (see Synced workspaces below). A workspace
  another machine syncs isn't applied here, but listed as available to add. A workspace that
  stops syncing here, or is deleted here, keeps its history out of the next run: its absence
  is never read as a removal, and the service and other machines keep it.
- An item is only uploaded, or removed on the service, if it's still the version the run read
  when it is sent; one changed or recreated meanwhile syncs on the next run, so an older
  version never reaches other machines, even briefly.
- Connecting with another key keeps the current connection, and its saved key, until the
  new key's history has loaded and the new key is saved; a replacement cancelled after
  saving puts the previous key back. Disconnecting shows Not connected once the key is
  deleted, even if sync history can't be deleted. If the key itself can't be deleted, sync
  still stops and Settings says it may start again after a restart.
- Runs, conflict choices and disconnecting take turns. Disconnecting aborts requests in
  flight, including a connection attempt still checking its key or reconnecting at
  startup, and nothing changes or saves after it. A conflict choice names both versions as shown (and the service's history
  id) and is refused if the service's document differs in any way.
- Merging two versions checks the result like a version from another machine; a merge that
  isn't valid is a conflict.
- An item that stops syncing while a run or a conflict choice is in progress is left alone:
  a retry or choice never reads its absence as a removal.
- A write rejected because another machine wrote first (`409 REVISION_CONFLICT`) is
  reconciled again with the newer version. An item that keeps changing waits for the next
  run after three attempts, without holding up the others.
- The browser has no size limit of its own. When the service refuses an item as too large
  (`413`), the item stays on this machine and Settings shows the service's own message.
  Automatic syncs don't upload the same version again; a changed version, or Sync now (in
  case the service's limit was raised), tries again.
- A read-only key downloads changes; once the service refuses a write, this is remembered
  and Settings explains that local changes aren't uploaded.
- Settings shows a status line (Loading…, Not connected, Connecting…, Connected, Syncing…
  for syncs the user started, or Sync isn't working right now), Last synced and Last failed
  with their times, one alert with guidance (unreachable service, rejected or revoked key,
  key for another application, read-only key, service errors), and every item that needs
  attention. Background syncs don't change the status line, so screen readers aren't
  interrupted every minute; the main process only notifies windows when this changes.
- Service responses are validated before use; a malformed response, or paging that doesn't
  move forward, stops the run with an error.
- A document saved by a newer browser version (`schemaVersion` above this browser's) or
  that fails validation is reported, never misread or overwritten.

## Synced workspaces

- With sync connected, the workspace context menu offers **Sync workspace** on a workspace
  that doesn't sync, and **Add synced workspace**, a submenu of the synced workspaces that
  aren't on this machine (disabled when there are none). **Stop syncing workspace** is
  offered on a synced workspace even while sync is disconnected.
- Syncing a workspace gives it a new random sync id and uploads it with the next sync.
  Stopping only disconnects it: its tabs and folders stay as they are here, the service and
  other machines keep their copy, and syncing it again later starts a new synced workspace.
  The list of workspaces to add is refreshed by every sync.
- Adding a synced workspace creates it with the other machine's name, icon, color, folders and
  tabs, and switches to it. Its tabs load when first shown. If any part can't be created,
  nothing is added, an alert says why, and it can be tried again. Adding one again after stopping it creates
  another copy. A synced workspace whose document this machine can't use isn't offered.
- What syncs: the workspace's name, icon and color; its folders (name, parent folder, order);
  its bookmarked tabs (saved address, title, icon, folder, order) and each tab's customization
  (custom title, whether its address follows browsing). Temporary tabs, pinned tabs, pages
  built into the browser, addresses other than `http` and `https` (local files stay local),
  privacy mode and whether a folder is collapsed stay on each machine.
- A bookmarked tab's saved address is its fixed address, or its current address when its
  address follows browsing. A page's title and icon keep their synced version while its
  saved address stays the same, so browsing doesn't sync them over and over; a title that
  was only the address, or a missing icon, is replaced once the page provides one. While the
  tab shows another page than its saved address, the address stands in for the title and the
  icon stays empty. A tab whose address follows browsing keeps its last synced address while
  it is on one that can't sync (such as `about:blank`), so it isn't read as removed.
- Another machine's changes merge per property, as for other items: different tabs or folders
  added or changed on two machines combine. Changing the same property of the same tab or
  folder on both is a conflict for the whole workspace, and so is a combination that isn't a
  valid workspace, such as two folders each moved into the other. Items added at the same
  place on two machines can share a position; each machine then keeps its own order for them
  until one is moved.
- Applying another machine's version leaves pages loaded here alone: an address the other
  machine changed is used when the tab next loads, except that a loaded tab whose address
  follows browsing goes to the new address. A tab whose address didn't change keeps its page. A tab removed on another machine closes here if it hasn't loaded; a loaded page
  stays as a temporary tab, so nothing in it is lost.
- A synced workspace removed from the service stops syncing here and keeps its content, once
  that is saved.
- If only part of a synced workspace's local data was lost (say its folders but not its tabs),
  history is forgotten as for any lost data, and the next sync shows a conflict for that
  workspace instead of removing anything; "Use the other machine's version" restores it.
- Every collection file there is counts as saved before, so losing one later is noticed;
  a collection whose rows can't all be loaded counts as lost too.
- Each machine keeps its own ids for tabs and folders it created from another machine's
  version, and remembers the other machine's key for them (`syncId`). A tab moved to another
  workspace gets a new key, so it never shares one with a tab already there. Deleting a
  workspace stops syncing it first, saved to disk, so its closed tabs and deleted folders aren't
  removed from the service or other machines.
- A synced tab's icon is a web address or an inline image; anything else isn't synced or
  accepted.
- A bookmarked tab that can't be restored at startup counts as lost local data, so it isn't
  read as removed.
- An item counts as synced only once this machine's data is saved: if saving an applied
  version failed, the next run saves it before recording it, and a local change uploads only
  once it is saved. A tab the user changes while another machine's version applies is left
  as the user made it, and the next run reconciles it.
- Restoring a bookmarked tab (Ctrl-R) goes to its current fixed address, including one
  another machine's version set.
- An unreadable collection file is never saved over: until it can be kept aside, changes to
  that collection aren't saved.
- Local changes that the last run already saw (an open conflict, a refused upload) don't
  start another run; the next scheduled run looks at them again.
- After history is forgotten (a new key, a reset service or lost local data), a tab or folder
  removed elsewhere in the meantime can come back, as the first sync combines both sides
  without knowing what was removed.

## Synced permissions

- Settings → Permissions has **Sync global permissions** and **Sync domain permissions**, both
  off by default. They only take effect while this machine is connected. Both settings, and the
  overrides below, are saved on this machine only and never synced.
- Sync global permissions syncs every global permission choice, one item per permission.
- Sync domain permissions syncs every domain's permission decisions, one item per decision. A
  domain's settings page overrides the setting for that domain: **Sync** or **Don't sync**; **Use
  Settings** removes the override, and the domain follows the setting again. Domains that aren't
  plain hostnames don't sync.
- While a choice syncs, adding, changing or removing it here does the same on every machine
  that syncs it, and the other way round. Removals are tombstones, as for other items.
  Another machine's removal of a device permission (USB, serial, HID, Bluetooth) also forgets
  this machine's device grants for that domain, as revoking it here does. On each machine,
  global choices still take precedence over domain decisions.
- A choice changed differently on two machines is a conflict for that one choice ("Global
  Fullscreen permission", "Camera permission on example.com"). It's listed and settled under
  Needs attention like any other item; until then this machine keeps using its own choice.
- Turning a setting off, or setting a domain to Don't sync, works like stopping a synced
  workspace: choices stay as they are here, the service and other machines keep theirs, and
  their history is forgotten (and saved) as soon as the setting changes, also when the setting
  is turned back on before the next sync, so their absence is never read as a removal. Changes
  made meanwhile stay on this machine. History of choices that stopped syncing while this
  machine wasn't connected is forgotten when it connects.
- Turning a setting on again, or connecting with it on, syncs those choices as for the first
  time: a choice only on one side is added to the other, a choice that differs is a conflict,
  and a choice removed elsewhere but still here is a conflict ("Still on this machine, but
  removed on another"). Nothing is removed anywhere, so a choice removed here while syncing was
  off comes back from the service.
- An applied choice is saved to disk before it counts as synced; when saving fails, the
  previous choice is put back, unless it was changed here meanwhile, and the next run tries
  again. A local choice uploads only once it is saved.
- Permission choices sync only once they have loaded at startup; a run before then fails
  instead of reading them as removed.

## Documents

Documents carry `schemaVersion: 1`.

- `domains/<hostname>`: `{ schemaVersion, domain, css: string | null, enabled, navigation:
  { blockNavigate, blockRedirect, blockFrameNavigate, blockNewTabs, blockNewWindows } }`,
  the same shape as the service's `client/chiaroscuro.ts` adapter. A domain without a
  stylesheet, enabled CSS or navigation rules has no document (or a tombstone).
- `scripts/<id>`: `{ schemaVersion, ...DomainScript }` with every field present.
- `workspaces/<sync id>`: `{ schemaVersion, name, icon, color, folders: { [key]: { name,
  parent: key | null, order } }, tabs: { [key]: { url, title, favicon, folder: key | null,
  order, customTitle: string | null, fixedAddressDisabled } } }`. Keys are ids (letters,
  digits, `_` and `-`). Every folder's parent and every tab's folder exist, and folders don't
  nest in themselves. Icons over 16 KB aren't synced.
- `global-permissions/<permission>`: `{ schemaVersion, permission, decision: "allow" | "deny" }`.
- `domain-permissions/<hostname>/<permission>`: `{ schemaVersion, domain, permission, decision:
  "allow" | "deny" }`. The key is sent URL-encoded, as every key is.
- Permission names start with a letter and hold up to 64 letters, digits, `_` and `-`, as the
  names Electron uses (`clipboard-read`, `midiSysex`); choices for other names stay local.

The AI "Restore previous CSS" snapshot stays local.

## Trust

Every machine with a read/write key for the user's account can add or change website
scripts, and synced scripts run on this machine like local ones, including automatic
page-load scripts. Scripts don't need confirming per machine because only the user's own
keys reach the data. Use a read-only key on a machine that should only receive changes,
and revoke a lost machine's key in the service.

## Storage

`<data>/sync/credentials.enc` holds the encrypted service URL and key. `<data>/sync/state.json`
holds each item's base and revision, and the last successful sync, for one service URL and
key (identified by a hash, never the key itself). Connecting with another service or key
starts afresh, which never loses local data. Service error messages have the key removed,
and the debug server's command history redacts it.

## Workflows

### Connect a machine

1. Create a key for the application `chiaroscuro2` in the app data service.
2. Open Settings → Sync, enter the service address and the key, and select Connect.
3. The key is checked with the service, saved encrypted, and the first sync starts. Focus
   moves to the status line, which says Syncing… and then Connected with Last synced.

### Settle a conflict

1. Settings → Sync lists the item under Needs attention with both machines' versions
   described ("Changed on this machine and on another.").
2. Select Keep this machine's version or Use the other machine's version. That version wins
   everywhere for what both changed; other changes from either side are kept. If either
   changed since it was shown, the choice is refused and the list shows the item as it is
   now.

### Sync a workspace

1. Right-click the workspace in the workspace switcher and select Sync workspace.
2. Its tabs and folders upload with the next sync, about two seconds later.

### Add a synced workspace on another machine

1. Right-click the workspace switcher and open Add synced workspace.
2. Select the workspace. It is created with its folders and tabs and becomes the active
   workspace.

### Stop syncing a workspace

1. Right-click the synced workspace and select Stop syncing workspace.
2. Nothing changes in the workspace; changes here and elsewhere no longer reach each other.

### Sync permission choices

1. Open Settings → Permissions and turn on Sync global permissions, Sync domain permissions,
   or both.
2. Do the same on the other machines. The next sync combines each machine's choices; any
   choice that differs is listed under Needs attention in Settings → Sync.
3. To keep one domain's decisions on this machine, open its domain settings and set Sync
   permissions to Don't sync.

### Disconnect

1. Select Disconnect, then Stop syncing in the confirmation (or Cancel).
2. The key and sync history are deleted; customizations stay on this machine. Focus moves
   to the Service URL field.

## Interactions

### Keyboard shortcuts

- No shortcuts of its own. Every control is a native button or field, reached with Tab and
  activated with Enter or Space; the connect form submits with Enter.
- Opening the Disconnect confirmation moves focus to Cancel; Cancel moves it back to
  Disconnect. After a conflict choice, focus moves to the Needs attention heading.

### Mouse interactions

- Sync now, Disconnect, Stop syncing, Cancel and the conflict choices are buttons. A button
  whose command is running stays focusable and ignores clicks (`aria-disabled`).

### Cross-feature interactions

- Domain customization and domain scripts provide the items, apply other machines'
  versions, and announce local changes (`domain-css:changed`, `domain-navigation:changed`,
  `domain-scripts:changed`), which trigger a sync shortly after.
- Workspaces, tabs, folders and tab customization provide synced workspaces and apply other
  machines' versions. Their changes (`workspaces:list-changed`, `tabs:list-changed`,
  `tabs:updated`, `folders:changed`, `tab-customization:changed`) trigger a sync shortly after
  if a synced workspace changed. The workspace switcher's context menu starts and stops syncing
  workspaces and adds synced workspaces.
- Permission requests provide global permission choices and domain permission decisions,
  apply other machines' versions, and hold the settings that choose which of them sync. Their
  changes (`permissions:global-changed`, `permissions:changed`) and changes to those settings
  (`permissions:sync-changed`) trigger a sync shortly after.
- The settings store reports settings that were missing or unreadable at startup.
- Settings shows the Sync section and finds it when searching for sync.

## Commands & Events

Contracts are in `src/features/sync/sync.contracts.ts`.

### Commands

- `sync:get-state` — Read the state shown in Settings. Payload: `{}`. Returns `SyncState`
  (below).
- `sync:connect` — Check, save and use a key, then sync. Payload:
  `{ url: string, apiKey: string }`.
- `sync:disconnect` — Stop syncing and delete the key and history. Payload: `{}`.
- `sync:now` — Sync now, retrying refused items. Payload: `{}`.
- `sync:add-workspace` — Add a synced workspace from another machine and switch to it.
  Payload: `{ id: string }` (an id from `SyncState.workspaces`). Refused when it's already on
  this machine or no longer on the service.
- `sync:resolve` — Settle a conflict. Payload:
  `{ id: string, keep: "this-machine" | "other-machine", version: string }`.

### Events

- `sync:changed` — What Settings shows changed. Payload `SyncState`: `{ connected: boolean,
  serviceUrl?: string, syncing: boolean, readOnly: boolean, lastSyncedAt?: number,
  lastFailedAt?: number, error?: string, issues: { id: string, label: string, kind:
  "conflict" | "too-large" | "not-uploaded" | "not-applied", message: string, version?:
  string }[], workspaces: { id: string, name: string, icon: string, color: string }[] }`.
  `workspaces` lists synced workspaces not on this machine, as of the last sync.

## Components

- [SyncSettingsSection](../../src/features/sync/SyncSettingsSection.tsx)
- [SyncIssueList](../../src/features/sync/SyncIssueList.tsx)
- [PermissionSyncControls and DomainPermissionSyncControl](../../src/features/permissions/permission-sync.renderer.tsx)
  (which permission choices sync)
- [WorkspaceSwitcher](../../src/features/workspaces/workspaces.renderer.tsx) (sync actions in
  its context menu)
