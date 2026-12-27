// Creates a folder in Google Drive through the Drive web UI, in a Chrome you
// started with --remote-debugging-port=9222 and are logged in to:
//   node drive_ui_create.mjs <folder name> <parent folder id>
// Prints {status: EXISTS|CREATED, id, name} as JSON.
import { chromium } from '@playwright/test';

const folderName = process.argv[2];
const parentId = process.argv[3];
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const context = browser.contexts()[0] ?? (await browser.newContext());
const page =
	context.pages().find((p) => p.url().includes('drive.google.com/drive/folders/')) ?? (await context.newPage());
await page.setViewportSize({ width: 1800, height: 1400 });
await page.goto(`https://drive.google.com/drive/folders/${parentId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(2500);

const findId = (name) =>
	page.evaluate(
		(n) =>
			[...document.querySelectorAll('tr[data-id]')].find((row) => {
				const strong = row.querySelector('strong');
				return strong && strong.textContent.trim() === n;
			})?.dataset.id || null,
		name
	);

const existing = await findId(folderName);
if (existing) {
	console.log(JSON.stringify({ status: 'EXISTS', id: existing, name: folderName }));
	await browser.close();
	process.exit(0);
}

await page.click('button[guidedhelpid="new_menu_button"]');
await page.getByRole('menuitem').filter({ hasText: /^New folder/ }).first().click({ timeout: 10000 });
const input = page.locator('[role=dialog] input');
await input.waitFor({ state: 'visible', timeout: 10000 });
await input.fill(folderName);
await page.keyboard.press('Enter');
await page.waitForFunction(
	(name) =>
		[...document.querySelectorAll('tr[data-id]')].some((row) => {
			const strong = row.querySelector('strong');
			return strong && strong.textContent.trim() === name;
		}),
	folderName,
	{ timeout: 30000 }
);
const id = await findId(folderName);
console.log(JSON.stringify({ status: 'CREATED', id, name: folderName }));
// Over CDP, close() only disconnects: the user's Chrome stays open.
await browser.close();
