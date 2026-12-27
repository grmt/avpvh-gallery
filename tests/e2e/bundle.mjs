// Bundles one module from src/ts, with its imports, into a script that puts
// its exports on window.mod, for page.addScriptTag(). Bundled once per module.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cache = new Map();

/**
 * @param {string} entry Path from the repo root, e.g. 'src/ts/frontend/shortcode/PhotoFilter.ts'.
 * @return {Promise<string>} The script.
 */
export function bundle(entry) {
	if (!cache.has(entry)) {
		cache.set(
			entry,
			build({
				configFile: false,
				logLevel: 'silent',
				root,
				build: {
					write: false,
					minify: false,
					lib: { entry: path.join(root, entry), formats: ['iife'], name: 'mod' },
				},
			}).then((result) => {
				const output = Array.isArray(result) ? result[0] : result;
				return output.output[0].code;
			})
		);
	}
	return cache.get(entry);
}

/** Root of the repo, for reading CSS and the like. */
export { root };
