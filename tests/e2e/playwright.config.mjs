// Browser tests for the gallery's front-end components (npm run test:e2e).
// They need no WordPress and no Google Drive: each test bundles one TypeScript
// module from src/ts with Vite (see bundle.mjs), loads it into a blank page
// with made-up data and drives it in Chromium. E2E_BROWSER_CHANNEL=chrome uses
// the installed Google Chrome instead of Playwright's own Chromium.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from '@playwright/test';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '../..');

export default defineConfig({
	testDir: dir,
	outputDir: path.join(root, 'test-results', 'e2e'),
	timeout: 30_000,
	fullyParallel: true,
	forbidOnly: Boolean(process.env.CI),
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI
		? [['list'], ['html', { open: 'never', outputFolder: path.join(root, 'playwright-report') }]]
		: [['list']],
	use: {
		browserName: 'chromium',
		channel: process.env.E2E_BROWSER_CHANNEL || undefined,
		screenshot: 'only-on-failure',
		trace: 'retain-on-failure',
	},
});
