import { z } from "zod";
import {
  applySyncedDomainDecision,
  applySyncedGlobalDecision,
  flushPermissions,
  getPermissionSyncSettings,
  listDomainDecisions,
  listGlobalDecisions,
} from "../permissions/permissions.main";
import {
  domainPermissionsSync,
  getPermissionInfo,
  isPlainHostname,
  type PermissionDecision,
} from "../permissions/permissions.shared";
import type { JsonValue } from "./app-data-client.main";
import { jsonEqual } from "./merge.main";
import { checkVersion, invalid, SCHEMA_VERSION } from "./schema.main";
import { LocalChangedError, type SyncSource } from "./sync-engine.main";

/** The service namespaces holding permission choices. */
export const GLOBAL_PERMISSIONS_NAMESPACE = "global-permissions";
export const DOMAIN_PERMISSIONS_NAMESPACE = "domain-permissions";

/** Permission names as Electron reports them, such as `clipboard-read` or `midiSysex`. */
const PERMISSION_NAME = /^[A-Za-z][\w-]{0,63}$/;
const Permission = z.string().regex(PERMISSION_NAME, "isn't a permission name");
const Decision = z.enum(["allow", "deny"]);

const GlobalRecordSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  permission: Permission,
  decision: Decision,
});
type GlobalRecord = z.infer<typeof GlobalRecordSchema>;

const DomainRecordSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  domain: z.string(),
  permission: Permission,
  decision: Decision,
});
type DomainRecord = z.infer<typeof DomainRecordSchema>;

function globalRecord(permission: string, decision: PermissionDecision | null): JsonValue | null {
  return decision && { schemaVersion: SCHEMA_VERSION, permission, decision };
}

function domainRecord(
  domain: string,
  permission: string,
  decision: PermissionDecision | null,
): JsonValue | null {
  return decision && { schemaVersion: SCHEMA_VERSION, domain, permission, decision };
}

/** A domain decision's key: `<hostname>/<permission>`. Neither part contains a slash. */
function domainKey(domain: string, permission: string): string {
  return `${domain}/${permission}`;
}

function splitDomainKey(key: string): { domain: string; permission: string } {
  const slash = key.indexOf("/");
  return slash < 0
    ? { domain: key, permission: "" }
    : { domain: key.slice(0, slash), permission: key.slice(slash + 1) };
}

function label(permission: string): string {
  return getPermissionInfo(permission).label;
}

/**
 * Global permission choices, while Sync global permissions is on. Turned off, nothing is read
 * or applied and history is forgotten, so the service and other machines keep their choices.
 */
export const globalPermissionSource: SyncSource = {
  namespace: GLOBAL_PERMISSIONS_NAMESPACE,
  describe: (permission) => `Global ${label(permission)} permission`,
  read() {
    const decisions = listGlobalDecisions();
    const result = new Map<string, JsonValue>();
    if (!getPermissionSyncSettings().global) return result;
    for (const [permission, decision] of decisions)
      if (PERMISSION_NAME.test(permission))
        result.set(permission, globalRecord(permission, decision) as JsonValue);
    return result;
  },
  tracks: () => getPermissionSyncSettings().global,
  parse(key, value) {
    checkVersion(value);
    const parsed = GlobalRecordSchema.safeParse(value);
    if (!parsed.success) throw invalid(parsed.error);
    if (parsed.data.permission !== key)
      throw new Error(
        `The version from another machine is for ${parsed.data.permission}, not ${key}.`,
      );
    return parsed.data as JsonValue;
  },
  async apply(permission, value, expected) {
    const applied = await applySyncedGlobalDecision(
      permission,
      (value as GlobalRecord | null)?.decision ?? null,
      (current) => jsonEqual(globalRecord(permission, current), expected),
    );
    if (!applied) throw new LocalChangedError();
  },
  flush: flushPermissions,
};

/**
 * Each domain's permission decisions, while that domain syncs: its override on this machine, or
 * else Sync domain permissions. A domain that stops syncing keeps its decisions here and on the
 * service; only its history is forgotten.
 */
export const domainPermissionSource: SyncSource = {
  namespace: DOMAIN_PERMISSIONS_NAMESPACE,
  describe(key) {
    const { domain, permission } = splitDomainKey(key);
    return `${label(permission)} permission on ${domain}`;
  },
  read() {
    const decisions = listDomainDecisions();
    const settings = getPermissionSyncSettings();
    const result = new Map<string, JsonValue>();
    for (const [domain, permissions] of decisions) {
      if (!isPlainHostname(domain) || !domainPermissionsSync(settings, domain)) continue;
      for (const [permission, decision] of permissions)
        if (PERMISSION_NAME.test(permission))
          result.set(
            domainKey(domain, permission),
            domainRecord(domain, permission, decision) as JsonValue,
          );
    }
    return result;
  },
  tracks: (key) => domainPermissionsSync(getPermissionSyncSettings(), splitDomainKey(key).domain),
  parse(key, value) {
    checkVersion(value);
    const parsed = DomainRecordSchema.safeParse(value);
    if (!parsed.success) throw invalid(parsed.error);
    const { domain, permission } = parsed.data;
    if (!isPlainHostname(domain)) throw new Error(`${domain} isn't a domain this browser syncs.`);
    if (domainKey(domain, permission) !== key)
      throw new Error(
        `The version from another machine is for ${permission} on ${domain}, not ${key}.`,
      );
    return parsed.data as JsonValue;
  },
  async apply(key, value, expected) {
    const { domain, permission } = splitDomainKey(key);
    const applied = await applySyncedDomainDecision(
      domain,
      permission,
      (value as DomainRecord | null)?.decision ?? null,
      (current) => jsonEqual(domainRecord(domain, permission, current), expected),
    );
    if (!applied) throw new LocalChangedError();
  },
  flush: flushPermissions,
};
