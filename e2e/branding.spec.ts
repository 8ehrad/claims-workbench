import { expect, test } from "@playwright/test";

test("the generic identity is clear on the workspace and sign-in page", async ({
  browser,
  page,
  request,
}, testInfo) => {
  for (const iconPath of ["/favicon.ico", "/favicon.svg"]) {
    const icon = await request.get(iconPath);
    expect(icon.ok(), `${iconPath} should be served`).toBe(true);
  }
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await expect(page.locator(".brand-name")).toHaveText("Claims Workbench");
  await expect(page.locator(".brand img, .brand-caption")).toHaveCount(0);
  await expect(page.getByText("Interview demo", { exact: true })).toHaveCount(
    0,
  );
  await expect(page).toHaveTitle("Claims Workbench");
  await expect(
    page.getByRole("heading", { name: "Claims queue" }),
  ).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(26);
  await page.screenshot({
    path: testInfo.outputPath("claims-queue.png"),
    fullPage: true,
  });

  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const visitor = await context.newPage();
  await visitor.goto("/sign-in");
  await expect(visitor.locator(".brand-name")).toHaveText("Claims Workbench");
  await expect(visitor.locator(".brand img, .brand-caption")).toHaveCount(0);
  await expect(
    visitor.getByRole("textbox", { name: "Email", exact: true }),
  ).toBeVisible();
  await expect(visitor.getByLabel("Password", { exact: true })).toBeVisible();
  await expect(
    visitor.getByText("Interview demo", { exact: true }),
  ).toHaveCount(0);
  await expect(
    visitor.getByText(
      "Independent interview demo prepared for an insurer by Behrad Zabihi.",
    ),
  ).toHaveCount(0);
  await expect(
    visitor.getByText("Synthetic policies and claims. No real payments."),
  ).toHaveCount(0);
  await visitor.screenshot({
    path: testInfo.outputPath("sign-in.png"),
    fullPage: true,
  });
  await context.close();
});

test("the generic presentation fits phone and tablet widths in light and dark mode", async ({
  page,
}) => {
  for (const width of [375, 1024, 1100, 1152]) {
    await page.setViewportSize({ width, height: 812 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.goto("/");
      await expect(page.locator(".brand-name")).toHaveText("Claims Workbench");
      await expect(page.locator(".brand img, .brand-caption")).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
  }
});
