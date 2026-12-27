import { normalizeName } from '../photo-tagger/nameSearch';

// Narrows the existing checkboxes, so searching uses the same votes and save
// handlers as browsing the tree. Opening matches leaves the saved tree intact.
export function addSubjectTagSearch(root: HTMLElement): void {
	const input = document.createElement('input');
	input.type = 'search';
	input.className = 'avpvh-pswp-subject-search';
	input.placeholder = 'Tag zoeken…';
	input.setAttribute('aria-label', 'Tags zoeken');
	input.autocomplete = 'off';
	const empty = document.createElement('div');
	empty.className = 'avpvh-pswp-subject-search-empty';
	empty.setAttribute('role', 'status');
	empty.textContent = 'Geen tags gevonden.';
	empty.hidden = true;
	root.prepend(input, empty);
	const labels = Array.from(
		root.querySelectorAll<HTMLLabelElement>(
			'.avpvh-pswp-subject-tags-group > label'
		)
	);
	const sections = Array.from(root.querySelectorAll('details'));
	const opened = new Map<HTMLDetailsElement, boolean>();
	const firstMatch = (): HTMLInputElement | null =>
		root.querySelector<HTMLInputElement>(
			'.avpvh-pswp-subject-tags-group > label:not([hidden]) input'
		);
	input.addEventListener('input', () => {
		const words = normalizeName(input.value);
		const searching = words.length > 0;
		root.classList.toggle('avpvh-pswp-subject-searching', searching);
		labels.forEach((label) => {
			const text = normalizeName(label.dataset['tagSearch'] ?? '').join(
				' '
			);
			label.hidden = !words.every((word) => text.includes(word));
		});
		sections.forEach((section) => {
			if (searching && !opened.has(section)) {
				opened.set(section, section.open);
			}
			section.hidden =
				searching &&
				!labels.some(
					(label) => label.hidden === false && section.contains(label)
				);
			section.open = searching
				? !section.hidden
				: (opened.get(section) ?? section.open);
		});
		if (!searching) {
			opened.clear();
		}
		empty.hidden =
			!searching || labels.some((label) => label.hidden === false);
	});
	input.addEventListener('keydown', (event) => {
		if (input.value.trim() === '') {
			return;
		}
		if (event.key === 'Enter') {
			event.preventDefault();
			firstMatch()?.click();
		} else if (event.key === 'ArrowDown') {
			event.preventDefault();
			firstMatch()?.focus();
		}
	});
}
