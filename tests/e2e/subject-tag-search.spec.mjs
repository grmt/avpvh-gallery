// Searching the subject-tag checkboxes in the tagging panel
// (src/ts/frontend/shortcode/SubjectTagSearch.ts), with made-up tags.
import fs from 'node:fs';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { bundle, root } from './bundle.mjs';

const TREE = `<div id="root" class="avpvh-pswp-subject-tags">
	<details id="wat"><summary>Wat</summary>
		<details id="graven"><summary>Graven</summary>
			<details id="tools"><summary>Gereedschap</summary>
				<div class="avpvh-pswp-subject-tags-group">
					<label data-tag-search="Wat Graven Gereedschap Theodoliet"><input type="checkbox" value="theodoliet">Theodoliet</label>
					<label data-tag-search="Wat Graven Gereedschap Troffel"><input type="checkbox" value="troffel">Troffel</label>
				</div>
			</details>
		</details>
		<details id="eten" open><summary>Eten</summary>
			<div class="avpvh-pswp-subject-tags-group">
				<label data-tag-search="Wat Kamp Eten Kaas en wijn"><input type="checkbox" value="kaas">Kaas en wijn</label>
			</div>
		</details>
	</details>
	<details id="waar"><summary>Waar</summary>
		<div class="avpvh-pswp-subject-tags-group">
			<label data-tag-search="Waar Plek Reünie"><input type="checkbox" value="reunie">Reünie</label>
		</div>
	</details>
</div>`;

test('search finds tags by name, path and without accents, and restores the tree', async ({ page }) => {
	await page.setContent(TREE);
	await page.addStyleTag({ content: fs.readFileSync(path.join(root, 'src/css/frontend/shortcode.css'), 'utf8') });
	await page.addScriptTag({ content: await bundle('src/ts/frontend/shortcode/SubjectTagSearch.ts') });
	await page.evaluate(() => {
		window.changes = [];
		const tree = document.getElementById('root');
		tree.addEventListener('change', (event) => window.changes.push(event.target.value));
		window.mod.addSubjectTagSearch(tree);
		window.initial = Array.from(document.querySelectorAll('details')).map((node) => [node.id, node.open]);
	});

	const search = page.locator('.avpvh-pswp-subject-search');
	const visible = () =>
		page
			.locator('label')
			.evaluateAll((labels) =>
				labels.filter((label) => label.getClientRects().length > 0).map((label) => label.querySelector('input').value)
			);

	await search.fill('graven THEO');
	expect(await visible()).toEqual(['theodoliet']);
	expect(await page.locator('#tools').evaluate((node) => node.open)).toBe(true);

	// Enter ticks the only hit, through its own change handler.
	await search.press('Enter');
	expect(await page.evaluate(() => window.changes)).toEqual(['theodoliet']);
	await expect(page.locator('input[value="theodoliet"]')).toBeChecked();
	await search.press('ArrowDown');
	expect(await page.evaluate(() => document.activeElement.value)).toBe('theodoliet');

	await search.fill('gereedschap');
	expect(await visible()).toEqual(['theodoliet', 'troffel']);
	await search.fill('REUNIE');
	expect(await visible()).toEqual(['reunie']);
	await search.fill('nietsbestaat');
	expect(await visible()).toEqual([]);
	await expect(page.locator('.avpvh-pswp-subject-search-empty')).toBeVisible();

	await search.fill('');
	expect(await page.locator('details').evaluateAll((nodes) => nodes.map((node) => [node.id, node.open]))).toEqual(
		await page.evaluate(() => window.initial)
	);
	await expect(page.locator('input[value="theodoliet"]')).toBeChecked();
	await expect(page.locator('.avpvh-pswp-subject-search-empty')).toBeHidden();
});
