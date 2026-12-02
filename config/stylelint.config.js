/** @type {import('stylelint').Config} */
export default {
	extends: [
		'stylelint-config-standard',
		'@stylistic/stylelint-config',
	],
	plugins: ['stylelint-no-unsupported-browser-features'],
	rules: {
		// WordPress coding standards: tabs.
		'@stylistic/indentation': 'tab',
		// Not enforced by WordPress's CSS standards either.
		'@stylistic/max-line-length': null,
		'color-function-notation': 'legacy',
		'plugin/no-unsupported-browser-features': [
			true,
			{
				severity: 'warning',
				ignore: 'css-sel2',
			},
		],
	},
};
