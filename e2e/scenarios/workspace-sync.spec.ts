import { FAKE_APP_DATA_KEY } from "../../src/test-utils/fake-app-data-service";
import { startAppDataService } from "../automation/app-data-service";
import { startSite } from "../automation/site";
import { waitUntil } from "../automation/wait";
import { expect, test } from "../fixtures/electron-app";

let site: Awaited<ReturnType<typeof startSite>>;
let service: Awaited<ReturnType<typeof startAppDataService>>;
test.beforeAll(async () => {
  site = await startSite();
  service = await startAppDataService();
});
test.afterAll(async () => {
  await site.close();
  await service.close();
});

type MenuRoot = typeof globalThis & { verificationMenu?: Electron.Menu };

test("a workspace syncs from the workspace context menu and another machine's is added", async ({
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
  // Another machine syncs a workspace with a folder holding one tab.
  service.write("workspaces", "shared-workspace", {
    schemaVersion: 1,
    name: "Shared",
    icon: "S",
    color: "oklch(0.6 0.15 140)",
    folders: { reading: { name: "Reading", parent: null, order: 0 } },
    tabs: {
      article: {
        url: `${site.url}/first`,
        title: "Synced article",
        favicon: "",
        folder: "reading",
        order: 0,
        customTitle: null,
        fixedAddressDisabled: false,
      },
    },
  });
  await session.command("sync:connect", { url: service.url, apiKey: FAKE_APP_DATA_KEY });
  await session.command("sync:now", {});

  /** Right-click a part of the switcher and return the native menu's labels. */
  async function openMenu(selector: string) {
    await session.app.evaluate(({ Menu }) => {
      const original = Menu.prototype.popup;
      Menu.prototype.popup = function (options) {
        (globalThis as MenuRoot).verificationMenu = this;
        Menu.prototype.popup = original;
        return original.call(this, options);
      };
    });
    await session.shell.locator(selector).click({ button: "right" });
    let labels: (string | undefined)[][] = [];
    await expect
      .poll(async () => {
        labels = await session.app.evaluate(() => {
          const menu = (globalThis as MenuRoot).verificationMenu;
          return (menu?.items ?? []).map((item) => [
            item.label,
            ...(item.submenu?.items.map((child) => child.label) ?? []),
          ]);
        });
        return labels.length;
      })
      .toBeGreaterThan(0);
    return labels;
  }

  async function choose(label: string, child?: string) {
    await session.app.evaluate(
      (_electron, [label, child]) => {
        const root = globalThis as MenuRoot;
        const menu = root.verificationMenu as Electron.Menu;
        const item = menu.items.find((entry) => entry.label === label) as Electron.MenuItem;
        (child ? item.submenu?.items.find((entry) => entry.label === child) : item)?.click();
        menu.closePopup();
        delete root.verificationMenu;
      },
      [label, child] as const,
    );
  }

  const work = '[data-testid="workspace-switcher"] button[aria-label="Work"]';
  expect(await openMenu(work)).toEqual([
    ["Edit workspace"],
    ["Sync workspace"],
    ["Add workspace"],
    ["Add synced workspace", "Shared"],
  ]);
  expect((await session.capture("workspace-sync-menu")).status).toBe("complete");

  // Adding it creates the workspace with its folder and tab, and shows it.
  const cursor = await session.eventCursor();
  await choose("Add synced workspace", "Shared");
  await session.waitForEvent("workspaces:switched", cursor);
  const sidebar = session.shell.locator("nav[aria-label='Sidebar']");
  await expect(sidebar.getByText("Reading")).toBeVisible();
  await expect(sidebar.getByText("Synced article")).toBeVisible();
  expect((await session.capture("workspace-sync-added")).status).toBe("complete");

  // Syncing this machine's own workspace uploads it.
  await openMenu(work);
  await choose("Sync workspace");
  await session.command("sync:now", {});
  await waitUntil(
    "Work workspace uploaded",
    async () =>
      service
        .keys("workspaces")
        .map((key) => service.value("workspaces", key) as { name?: string }),
    (values) => values.some((value) => value.name === "Work"),
  );

  // Stopping keeps the workspace and its tabs as they are.
  const shared = '[data-testid="workspace-switcher"] button[aria-label="Shared"]';
  expect(await openMenu(shared)).toEqual([
    ["Edit workspace"],
    ["Stop syncing workspace"],
    ["Add workspace"],
    ["Add synced workspace"],
  ]);
  await choose("Stop syncing workspace");
  await expect(session.shell.locator(shared)).not.toHaveAttribute("data-synced", "true");
  await expect(sidebar.getByText("Synced article")).toBeVisible();
  await session.command("sync:now", {});
  expect(service.value("workspaces", "shared-workspace")).toMatchObject({ name: "Shared" });
});
