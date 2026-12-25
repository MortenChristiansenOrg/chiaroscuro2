import { FAKE_APP_DATA_KEY } from "../../src/test-utils/fake-app-data-service";
import { startAppDataService } from "../automation/app-data-service";
import { waitUntil } from "../automation/wait";
import { expect, test } from "../fixtures/electron-app";

let service: Awaited<ReturnType<typeof startAppDataService>>;
test.beforeAll(async () => {
  service = await startAppDataService();
});
test.afterAll(async () => {
  await service.close();
});

/** Keys travel encoded, as the sync client sends every key. */
const wire = (key: string) => encodeURIComponent(key);

test("permission choices sync once turned on in Settings, and a domain can opt out", async ({
  appSession: session,
}) => {
  test.setTimeout(120_000);
  // Xvfb has no system keyring; stand in for it so the key can be saved.
  await session.app.evaluate(() => {
    const protection = (
      globalThis as unknown as {
        __testHooks: {
          syncProtection: {
            encrypt(value: string): Uint8Array;
            decrypt(value: Uint8Array): string;
          };
        };
      }
    ).__testHooks.syncProtection;
    protection.encrypt = (value) => Buffer.from(value, "utf8");
    protection.decrypt = (value) => Buffer.from(value).toString("utf8");
  });
  await session.command("permissions:set-global", { permission: "fullscreen", decision: "allow" });
  await session.command("permissions:set", {
    domain: "example.com",
    permission: "camera",
    decision: "deny",
  });
  service.write("domain-permissions", wire("other.org/geolocation"), {
    schemaVersion: 1,
    domain: "other.org",
    permission: "geolocation",
    decision: "allow",
  });

  await session.command("settings:open", undefined);
  const sync = session.shell.locator("#settings-sync");
  await sync.getByLabel("Service URL").fill(service.url);
  await sync.getByLabel("Key for this machine").fill(FAKE_APP_DATA_KEY);
  await sync.getByRole("button", { name: "Connect" }).click();
  await expect(sync.getByRole("status")).toHaveText("Connected");
  await expect(sync.getByText(/^Last synced /)).toBeVisible();
  // Off by default: nothing uploaded, nothing applied.
  expect(service.keys("global-permissions")).toEqual([]);
  expect(
    await session.command("permissions:get-domain-permissions", { domain: "other.org" }),
  ).toEqual({ domain: "other.org", permissions: {} });

  const permissions = session.shell.locator("#settings-permissions");
  await permissions.getByRole("switch", { name: "Sync global permissions" }).click();
  await permissions.getByRole("switch", { name: "Sync domain permissions" }).click();
  await expect(
    permissions.getByRole("switch", { name: "Sync domain permissions" }),
  ).toHaveAttribute("aria-checked", "true");
  await permissions.getByRole("heading", { name: "Sync permissions" }).scrollIntoViewIfNeeded();
  await session.capture("permission-sync-settings");

  await waitUntil(
    "permission choices uploaded",
    async () => [
      service.value("global-permissions", "fullscreen"),
      service.value("domain-permissions", wire("example.com/camera")),
    ],
    ([global, domain]) =>
      (global as { decision?: string } | undefined)?.decision === "allow" &&
      (domain as { decision?: string } | undefined)?.decision === "deny",
  );
  await session.command("sync:now", {});
  expect(
    await session.command("permissions:get-domain-permissions", { domain: "other.org" }),
  ).toEqual({ domain: "other.org", permissions: { geolocation: "allow" } });

  // Another machine's decision shows in the domain's settings, which can opt it out.
  await session.command("domain-settings:open", { domain: "other.org" });
  const domain = session.shell.locator("#domain-settings-permissions");
  await expect(domain.getByText("Location", { exact: true })).toBeVisible();
  const choice = domain.getByLabel("Sync permissions for other.org");
  await expect(choice).toHaveValue("default");
  await choice.selectOption("local");
  await expect(
    domain.getByText("This domain's permission decisions stay on this machine."),
  ).toBeVisible();
  await choice.scrollIntoViewIfNeeded();
  await session.capture("permission-sync-domain-override");

  // Opted out: removing it here leaves the service's copy alone.
  await session.command("permissions:revoke", { domain: "other.org", permission: "geolocation" });
  await session.command("sync:now", {});
  expect(service.value("domain-permissions", wire("other.org/geolocation"))).toMatchObject({
    decision: "allow",
  });
  expect(await session.command("permissions:get-sync", {})).toEqual({
    global: true,
    domains: true,
    overrides: { "other.org": false },
  });
});
