/**
 * ESLint flat config. Extends the @wordpress/scripts default with
 * project-level security and hygiene rules across src/ and assets/baton-palette.js.
 */
const { hasBabelConfig } = require( '@wordpress/scripts/utils' );
const wpPlugin = require( '@wordpress/eslint-plugin' );

const config = [
	// Global ignores (keep assets/baton-palette.js linted).
	{
		ignores: [
			'**/build/**',
			'**/node_modules/**',
			'**/vendor/**',
			'**/.cache/**',
			'assets/**/*.css',
			'assets/images/**',
		],
	},

	// Base recommended config from @wordpress/eslint-plugin.
	...wpPlugin.configs.recommended,

	// Project rule overrides + zero-dependency security guardrails.
	{
		rules: {
			'jsdoc/require-returns-description': 'off',
			'no-eval': 'error',
			'no-implied-eval': 'error',
			'no-new-func': 'error',
			'no-script-url': 'error',
			'no-restricted-properties': [
				'error',
				{
					property: 'innerHTML',
					message:
						'Avoid innerHTML — render via React elements or textContent to prevent DOM XSS.',
				},
				{
					property: 'outerHTML',
					message:
						'Avoid outerHTML — render via React elements to prevent DOM XSS.',
				},
				{
					object: 'document',
					property: 'write',
					message: 'Avoid document.write() (DOM XSS sink).',
				},
				{
					object: 'document',
					property: 'writeln',
					message: 'Avoid document.writeln() (DOM XSS sink).',
				},
			],
			'no-restricted-syntax': [
				'error',
				{
					selector:
						'JSXAttribute[name.name="dangerouslySetInnerHTML"]',
					message:
						'Avoid dangerouslySetInnerHTML — render structured JSON natively in React.',
				},
			],
		},
	},
];

// If the project has no Babel config, provide defaults (matches wp-scripts).
if ( ! hasBabelConfig() ) {
	config.push( {
		languageOptions: {
			parserOptions: {
				requireConfigFile: false,
				babelOptions: {
					presets: [
						require.resolve( '@wordpress/babel-preset-default' ),
					],
				},
			},
		},
	} );
}

module.exports = config;
