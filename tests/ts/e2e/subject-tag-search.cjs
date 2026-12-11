// Search the real tag checkboxes without changing their save handlers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');
const ts = require('typescript');

async function main() {
  const root = path.resolve(__dirname, '../../..');
  const compile = (file) => ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome', headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div id="root" class="avpvh-pswp-subject-tags">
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
    </div>`);
    await page.addStyleTag({ content: fs.readFileSync(path.join(root, 'src/css/frontend/shortcode.css'), 'utf8') });
    await page.addScriptTag({ content: 'window.exports = {};\n' + compile('src/ts/frontend/photo-tagger/nameSearch.ts') });
    await page.evaluate(() => { window.nameSearch = window.exports; window.exports = {}; window.require = () => window.nameSearch; });
    await page.addScriptTag({ content: compile('src/ts/frontend/shortcode/SubjectTagSearch.ts') });
    await page.evaluate(() => {
      window.changes = [];
      document.getElementById('root').addEventListener('change', (event) => window.changes.push(event.target.value));
      window.exports.addSubjectTagSearch(document.getElementById('root'));
      window.initial = Array.from(document.querySelectorAll('details')).map((node) => [node.id, node.open]);
    });
    const search = async (value) => page.$eval('.avpvh-pswp-subject-search', (input, text) => {
      input.value = text;
      input.dispatchEvent(new Event('input'));
    }, value);
    const visible = async () => page.$$eval('label', (labels) => labels.filter((label) => label.getClientRects().length > 0).map((label) => label.querySelector('input').value));
    await search('graven THEO');
    assert.deepEqual(await visible(), ['theodoliet']);
    assert.equal(await page.$eval('#tools', (node) => node.open), true);
    await page.focus('.avpvh-pswp-subject-search');
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.changes), ['theodoliet']);
    assert.equal(await page.$eval('input[value="theodoliet"]', (input) => input.checked), true);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.value), 'theodoliet');
    await search('gereedschap');
    assert.deepEqual(await visible(), ['theodoliet', 'troffel']);
    await search('REUNIE');
    assert.deepEqual(await visible(), ['reunie']);
    await search('nietsbestaat');
    assert.deepEqual(await visible(), []);
    assert.equal(await page.$eval('.avpvh-pswp-subject-search-empty', (node) => node.hidden), false);
    await search('');
    assert.deepEqual(await page.$$eval('details', (nodes) => nodes.map((node) => [node.id, node.open])), await page.evaluate(() => window.initial));
    assert.equal(await page.$eval('input[value="theodoliet"]', (input) => input.checked), true);
    assert.equal(await page.$eval('.avpvh-pswp-subject-search-empty', (node) => node.hidden), true);
    console.log('PASS tag/name/path search, accents, live checkboxes, keyboard, empty state and restored tree');
  } finally {
    await browser.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
