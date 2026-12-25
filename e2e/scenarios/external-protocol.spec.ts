import type { ElectronApplication } from "playwright";
import { startSite } from "../automation/site";
import { expect, test } from "../fixtures/electron-app";
import { VerificationPage } from "../pages/verification.page";

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(async () => {
  await site.close();
});

interface PromptShown {
  modal: boolean;
  message?: string;
  detail?: string;
  buttons?: string[];
}

type Record = { protocolPrompts?: PromptShown[]; openedExternally?: string[] };

/** Answer the native external application prompt with the button at `response`. */
function answerProtocolPrompts(app: ElectronApplication, response: number): Promise<void> {
  return app.evaluate(({ dialog, shell }, response) => {
    const record = globalThis as unknown as Record;
    record.protocolPrompts = [];
    record.openedExternally = [];
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.at(-1) as Electron.MessageBoxOptions;
      record.protocolPrompts?.push({
        modal: args.length === 2,
        message: options.message,
        detail: options.detail,
        buttons: options.buttons,
      });
      return { response, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    shell.openExternal = async (url: string) => {
      record.openedExternally?.push(url);
    };
  }, response);
}

function recorded(app: ElectronApplication): Promise<Required<Record>> {
  return app.evaluate(() => {
    const record = globalThis as unknown as Record;
    return {
      protocolPrompts: record.protocolPrompts ?? [],
      openedExternally: record.openedExternally ?? [],
    };
  });
}

// #178: the prompt was drawn in the browser UI behind the page, where it could not be answered,
// and it blocked the sidebar, tabs and address bar until the browser restarted.
test("a page opening an external application asks natively and leaves the browser UI working", async ({
  appSession: session,
}) => {
  await VerificationPage.navigate(session, `${site.url}/first`);
  const page = (await VerificationPage.navigate(session, `${site.url}/external-app`)).page;
  await answerProtocolPrompts(session.app, 0);

  const link = "bambustudio://open?file=https%3A%2F%2Fexample.com%2Fmodel.3mf";
  // The browser prevents the navigation, so the click must not wait for it.
  await page.getByRole("link", { name: "Import into Bambu Studio" }).click({ noWaitAfter: true });

  await expect.poll(async () => (await recorded(session.app)).openedExternally).toEqual([link]);
  const { protocolPrompts } = await recorded(session.app);
  expect(protocolPrompts).toEqual([
    {
      modal: true,
      message: "Open external application?",
      detail: `${site.url} wants to open this link in another application:\n\n${link}`,
      buttons: ["Allow once", "Always allow", "Deny"],
    },
  ]);
  // The page stays where it was. Playwright still waits for the prevented navigation.
  expect(await page.evaluate(() => location.href)).toBe(`${site.url}/external-app`);

  // The browser UI still responds: nothing covers it, and the sidebar switches tabs.
  expect(await session.shell.evaluate(() => document.getElementById("root")?.inert)).toBe(false);
  await expect(session.shell.getByRole("dialog")).toHaveCount(0);
  await session.shell.locator("[data-tab-id]", { hasText: "Verification /first" }).click();
  await session.target((t) => t.kind === "tab" && t.url === `${site.url}/first` && t.visible);
});
