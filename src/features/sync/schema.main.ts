import type { z } from "zod";
import type { JsonValue } from "./app-data-client.main";

/**
 * Documents carry a schema version so a later browser version can change their shape. A
 * newer version than this browser knows is reported instead of being misread or overwritten.
 */
export const SCHEMA_VERSION = 1;

export function checkVersion(value: JsonValue) {
  const version =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? value.schemaVersion
      : undefined;
  if (typeof version === "number" && version > SCHEMA_VERSION)
    throw new Error(
      "Another machine saved this with a newer version of Chiaroscuro. Update this machine to sync it.",
    );
}

export function invalid(error: z.ZodError): Error {
  const first = error.issues[0];
  return new Error(
    `The version from another machine isn't valid: ${first?.path.join(".") || "value"} ${first?.message ?? ""}`.trim(),
  );
}
