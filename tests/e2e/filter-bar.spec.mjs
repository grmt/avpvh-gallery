// The photo filter bar (src/ts/frontend/shortcode/PhotoFilter.ts) with made-up
// data: no login, no real photos and no Drive requests.
import { expect, test } from '@playwright/test';

import { bundle } from './bundle.mjs';

const MODULE = 'src/ts/frontend/shortcode/PhotoFilter.ts';

/**
 * Loads the module into a blank page, with a fetch() stub that records the
 * request bodies and answers `answer`.
 *
 * @param {import('@playwright/test').Page} page
 * @param {object} answer The `data` of the AJAX answer.
 */
async function load(page, answer) {
	await page.setContent('<div id="fixture"></div><button id="outside">Outside</button>');
	await page.addScriptTag({ content: await bundle(MODULE) });
	await page.addScriptTag({ content: `window.defineOptions = ${defineOptions.toString()};` });
	await page.evaluate((data) => {
		window.requests = [];
		window.fetch = async (url, init) => {
			window.requests.push(init?.body ?? null);
			return { json: async () => ({ success: true, data }) };
		};
	}, answer);
}

/**
 * Runs in the page: options for buildFilterBar(); a test adjusts
 * window.options and calls window.render() again.
 */
function defineOptions() {
	const child = { id: 'child', name: 'Child', path: 'Parent/Child' };
	window.chosen = null;
	window.changes = [];
	window.options = {
		ajaxUrl: '/synthetic',
		canFilterVoters: false,
		conditions: [],
		total: null,
		scope: {
			selected: [child],
			load: async (folder) => (folder === '' ? [{ id: 'parent', name: 'Parent', path: 'Parent' }] : [child]),
			onChange: (selected) => window.changes.push(selected),
		},
		sort: { order: 'date', onChange() {} },
		share: {
			enabled: true,
			captions: true,
			google: 'test@example.invalid',
			folders: [child],
			sort: 'date',
			nonce: 'synthetic',
		},
		library: {
			filters: [],
			shared: [],
			recipients: async () => ({ users: [], groups: [] }),
			onShare: async () => [],
			onApply() {},
			onDelete: async () => [],
			onSave: async () => [],
		},
		onChange: (conditions) => {
			window.chosen = conditions;
		},
	};
	window.render = () => {
		document.getElementById('fixture').replaceChildren(window.mod.buildFilterBar(window.options));
	};
	window.render();
}

test('the star-voter filter is only offered to curators, and becomes a chip', async ({ page }) => {
	await load(page, { marked_by: [{ value: '200', label: 'Fictieve Stergever', count: 2 }] });
	await page.evaluate(() => window.defineOptions());
	await expect(page.locator('option[value="marked_by"]')).toHaveCount(0);

	await page.evaluate(() => {
		window.options.canFilterVoters = true;
		window.render();
	});
	await expect(page.locator('option[value="marked_by"]')).toHaveText('Sterren van');

	const selects = page.locator('.avpvh-filter-add select');
	await selects.nth(1).selectOption('marked_by');
	await expect(selects.nth(2).locator('option[value="200"]')).toHaveText('Fictieve Stergever (2)');
	await selects.nth(2).selectOption('200');
	await page.click('.avpvh-filter-add-button');
	expect(await page.evaluate(() => window.chosen)).toEqual([
		{ kind: 'marked_by', value: '200', op: 'and', label: 'Fictieve Stergever' },
	]);

	await page.evaluate(() => {
		window.options.conditions = window.chosen;
		window.options.total = 2;
		window.render();
	});
	const chip = page.locator('.avpvh-filter-chip');
	await expect(chip).toHaveAttribute('title', 'Alle · Sterren van');
	await expect(chip).toContainText('Fictieve Stergever');
});

test('sharing offers A4 and year/place captions and sends both to the server', async ({ page }) => {
	await load(page, { recipient: 'test@example.invalid' });
	await page.evaluate(() => {
		window.defineOptions();
		window.options.conditions = [{ kind: 'tag', value: 'fixture', op: 'and', label: 'Example' }];
		window.options.total = 5;
		window.render();
	});
	await page.click('.avpvh-filter-share');
	const labels = page.locator('.avpvh-filter-share-captions');
	await expect(labels.filter({ hasText: 'jaar en plaats' })).toHaveCount(1);
	await expect(labels.filter({ hasText: 'A4-jpg' }).filter({ hasText: '80 MB' })).toHaveCount(1);

	for (const box of await labels.locator('input').all()) {
		await box.check();
	}
	await page.click('.avpvh-filter-share');
	await expect.poll(() => page.evaluate(() => window.requests.length)).toBeGreaterThan(0);
	const request = new URLSearchParams(await page.evaluate(() => window.requests.at(-1)));
	expect(request.get('a4')).toBe('1');
	expect(request.get('captions')).toBe('1');
});

test('the folder picker restores its state and applies on the button or after five seconds', async ({ page }) => {
	await load(page, {});
	// The picker is only there while a filter is active.
	await page.evaluate(() => {
		window.defineOptions();
		window.options.conditions = [{ kind: 'tag', value: 'fixture', op: 'and', label: 'Example' }];
		window.render();
	});

	await page.click('.avpvh-filter-folders summary');
	const child = page.locator('button[data-folder-id="child"]');
	const parent = page.locator('button[data-folder-id="parent"]');
	// The chosen child is shown ticked, inside an opened parent marked as partial.
	await expect(child).toHaveAttribute('data-state', 'in');
	await expect(parent).toHaveAttribute('data-state', 'none');
	await expect(parent).toHaveClass(/avpvh-filter-folder-partial/);
	expect(await parent.evaluate((box) => box.closest('li').classList.contains('closed'))).toBe(false);

	// Taking in the parent makes the same choice below it redundant.
	await parent.click();
	await expect(parent).toHaveAttribute('data-state', 'in');
	await expect(child).toHaveAttribute('data-state', 'none');
	expect(await page.evaluate(() => window.changes.length)).toBe(0);
	await page.click('.avpvh-filter-folder-apply');
	expect(await page.evaluate(() => window.changes[0].map((folder) => folder.id))).toEqual(['parent']);

	// Without Apply, a change is applied after the five-second pause.
	await page.click('.avpvh-filter-folders summary');
	await parent.click();
	await expect(parent).toHaveAttribute('data-state', 'out');
	await page.waitForTimeout(4000);
	expect(await page.evaluate(() => window.changes.length)).toBe(1);
	await expect.poll(() => page.evaluate(() => window.changes.length), { timeout: 3000 }).toBe(2);
	expect(await page.evaluate(() => window.changes[1])).toEqual([
		{ id: 'parent', name: 'Parent', path: 'Parent', exclude: true },
	]);
});
