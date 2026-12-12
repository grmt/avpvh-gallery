// Synthetic browser checks for the curator-only star-voter filter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');
const ts = require('typescript');

async function main() {
  const root = path.resolve(__dirname, '../../..');
  const source = fs.readFileSync(path.join(root, 'src/ts/frontend/shortcode/PhotoFilter.ts'), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome', headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="fixture"></div>');
    await page.addScriptTag({ content: 'window.exports = {};\n' + js });
    await page.evaluate(() => {
      window.fetch = async () => ({ json: async () => ({ success: true, data: {
        marked_by: [{ value: '200', label: 'Fictieve Stergever', count: 2 }],
      } }) });
      window.options = {
        ajaxUrl: '/synthetic', canFilterVoters: false, conditions: [], total: null,
        scope: { selected: [], load: async () => [], onChange() {} },
        sort: { order: 'date', onChange() {} },
        share: { enabled: false },
        library: { filters: [], shared: [] },
        onChange: (conditions) => { window.chosen = conditions; },
      };
      document.getElementById('fixture').appendChild(window.exports.buildFilterBar(window.options));
    });
    assert.equal(await page.$('option[value="marked_by"]'), null);
    await page.evaluate(() => {
      window.options.canFilterVoters = true;
      document.getElementById('fixture').replaceChildren(window.exports.buildFilterBar(window.options));
    });
    assert.equal(await page.$eval('option[value="marked_by"]', (option) => option.textContent), 'Sterren van');
    await page.select('.avpvh-filter-add select:nth-child(2)', 'marked_by');
    await page.waitForSelector('.avpvh-filter-add select:nth-child(3) option[value="200"]');
    assert.equal(await page.$eval('.avpvh-filter-add select:nth-child(3) option[value="200"]', (option) => option.textContent), 'Fictieve Stergever (2)');
    await page.select('.avpvh-filter-add select:nth-child(3)', '200');
    await page.click('.avpvh-filter-add-button');
    assert.deepEqual(await page.evaluate(() => window.chosen), [
      { kind: 'marked_by', value: '200', op: 'and', label: 'Fictieve Stergever' },
    ]);
    await page.evaluate(() => {
      window.options.conditions = window.chosen;
      window.options.total = 2;
      document.getElementById('fixture').replaceChildren(window.exports.buildFilterBar(window.options));
    });
    assert.equal(await page.$eval('.avpvh-filter-chip', (chip) => chip.title), 'Alle · Sterren van');
    assert.match(await page.$eval('.avpvh-filter-chip', (chip) => chip.textContent), /Fictieve Stergever/);
    console.log('PASS voter filter visibility, options, selection and active-filter chip');
  } finally {
    await browser.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
