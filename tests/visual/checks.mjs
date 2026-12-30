/**
 * Automated Visual & DOM Sanity Checks for Baton Visual QA (`npm run qa:visual`).
 *
 * Every captured state runs the same baseline assertions:
 *  1. Zero console.error messages
 *  2. Zero uncaught pageerror exceptions
 *  3. Zero HTTP >= 500 responses
 *  4. Zero horizontal document / Studio overflow (scrollWidth <= clientWidth)
 *  5. Top Studio bar controls stay within bounds without broken clipping or overlap (Studio states)
 *  6. Non-zero rendered bounding boxes for required Studio / Admin landmarks & state selectors
 *  7. Core `--baton-*` semantic CSS tokens are loaded and non-empty at runtime
 *  8. WordPress admin color scheme anchoring (`--wp-admin-theme-color` propagates to `--baton-accent`)
 */

const REQUIRED_RUNTIME_TOKENS = [
	'--baton-surface',
	'--baton-border',
	'--baton-text',
	'--baton-accent',
	'--baton-success',
	'--baton-warning',
	'--baton-error',
	'--baton-loop-accent',
];

const THEME_OVERRIDE_HEX = '#dd823b';
const THEME_OVERRIDE_RGB = 'rgb(221, 130, 59)';

/**
 * Run all automated DOM/layout/runtime sanity checks on the current Playwright page.
 *
 * @param {import('@playwright/test').Page} page           Active Playwright page.
 * @param {Object}                         scenario       Scenario descriptor from `scenarios.mjs`.
 * @param {Object}                         runtimeCapture Captured console/page/HTTP errors for this state.
 * @return {Promise<Array<{ name: string, passed: boolean, message: string, details?: any }>>} Check results.
 */
export async function runVisualSanityChecks( page, scenario, runtimeCapture ) {
	const results = [];

	// 1. Zero console.error
	const consoleErrors = runtimeCapture.consoleErrors || [];
	results.push( {
		name: 'console-errors',
		passed: consoleErrors.length === 0,
		message:
			consoleErrors.length === 0
				? 'Zero console.error messages'
				: `${ consoleErrors.length } console.error message(s): ${ consoleErrors
						.slice( 0, 3 )
						.join( ' | ' ) }`,
		details: consoleErrors.length ? consoleErrors : undefined,
	} );

	// 2. Zero uncaught pageerror
	const pageErrors = runtimeCapture.pageErrors || [];
	results.push( {
		name: 'page-errors',
		passed: pageErrors.length === 0,
		message:
			pageErrors.length === 0
				? 'Zero uncaught pageerror exceptions'
				: `${ pageErrors.length } uncaught pageerror(s): ${ pageErrors
						.slice( 0, 3 )
						.join( ' | ' ) }`,
		details: pageErrors.length ? pageErrors : undefined,
	} );

	// 3. Zero HTTP 5xx server failures
	const serverErrors = ( runtimeCapture.failedRequests || [] ).filter(
		( req ) => req.status >= 500
	);
	results.push( {
		name: 'http-5xx',
		passed: serverErrors.length === 0,
		message:
			serverErrors.length === 0
				? 'Zero HTTP 5xx server errors'
				: `${ serverErrors.length } HTTP 5xx response(s): ${ serverErrors
						.map( ( r ) => `${ r.status } ${ r.url }` )
						.join( ', ' ) }`,
		details: serverErrors.length ? serverErrors : undefined,
	} );

	// Evaluate layout, overflow, top-bar bounds, and landmarks inside the browser in one round-trip.
	const landmarksConfig = scenario.landmarks || {};
	const extraSelectors = Array.isArray( scenario.extraSelectors )
		? scenario.extraSelectors
		: [];

	const domReport = await page.evaluate(
		( { landmarks, selectors, requiredTokens, overrideHex, overrideRgb } ) => {
			const viewportWidth = window.innerWidth;
			const viewportHeight = window.innerHeight;

			const docEl = document.documentElement;
			const docScrollWidth = docEl ? docEl.scrollWidth : 0;
			const docClientWidth = docEl ? docEl.clientWidth : viewportWidth;

			const studio = document.querySelector( '.baton-studio' );
			const studioScrollWidth = studio ? studio.scrollWidth : 0;
			const studioClientWidth = studio
				? studio.clientWidth
				: viewportWidth;

			// Overflow check
			const overflowIssues = [];
			if ( docScrollWidth > docClientWidth ) {
				overflowIssues.push(
					`documentElement scrollWidth (${ docScrollWidth }) > clientWidth (${ docClientWidth })`
				);
			}
			if ( studio && studioScrollWidth > studioClientWidth ) {
				overflowIssues.push(
					`.baton-studio scrollWidth (${ studioScrollWidth }) > clientWidth (${ studioClientWidth })`
				);
			}

			// Top Studio bar bounds & clipping check (Studio screens only)
			const checkHeader = landmarks.header !== false;
			const header = document.querySelector( '.baton-studio__header' );
			const topBarIssues = [];
			let headerControlCount = 0;

			if ( checkHeader && ! header ) {
				topBarIssues.push(
					'Missing .baton-studio__header element'
				);
			} else if ( checkHeader && header ) {
				const hRect = header.getBoundingClientRect();
				if ( hRect.width <= 0 || hRect.height <= 0 ) {
					topBarIssues.push(
						`.baton-studio__header has zero size (${ Math.round( hRect.width ) }x${ Math.round( hRect.height ) })`
					);
				}
				if ( hRect.left < -1 || hRect.right > viewportWidth + 1 ) {
					topBarIssues.push(
						`.baton-studio__header exceeds viewport horizontally (${ Math.round( hRect.left ) }..${ Math.round( hRect.right ) } vs 0..${ viewportWidth })`
					);
				}

				const controlNodes = Array.from(
					header.querySelectorAll(
						'a[href], button, input, .baton-studio__channel-pill'
					)
				).filter( ( el ) => {
					const style = window.getComputedStyle( el );
					return (
						style.display !== 'none' &&
						style.visibility !== 'hidden' &&
						style.opacity !== '0'
					);
				} );

				const rects = [];
				for ( const el of controlNodes ) {
					headerControlCount += 1;
					const rect = el.getBoundingClientRect();
					const label = (
						el.getAttribute( 'aria-label' ) ||
						el.textContent ||
						el.getAttribute( 'placeholder' ) ||
						el.id ||
						el.tagName
					)
						.trim()
						.slice( 0, 40 );

					if ( rect.width <= 0 || rect.height <= 0 ) {
						topBarIssues.push(
							`Header control "${ label }" has zero rendered bounds`
						);
						continue;
					}

					// Within viewport and header bounds (1px rounding tolerance)
					if (
						rect.left < -1 ||
						rect.right > viewportWidth + 1 ||
						rect.top < -1 ||
						rect.bottom > viewportHeight + 1
					) {
						topBarIssues.push(
							`Header control "${ label }" overflows viewport (${ Math.round( rect.left ) },${ Math.round( rect.top ) } -> ${ Math.round( rect.right ) },${ Math.round( rect.bottom ) })`
						);
					}

					if (
						rect.left < hRect.left - 1 ||
						rect.right > hRect.right + 1 ||
						rect.top < hRect.top - 1 ||
						rect.bottom > hRect.bottom + 1
					) {
						topBarIssues.push(
							`Header control "${ label }" clipped outside .baton-studio__header`
						);
					}

					// Broken horizontal text clipping inside buttons/pills (skip <input> text fields)
					if (
						el.tagName !== 'INPUT' &&
						el.scrollWidth > el.clientWidth + 2
					) {
						topBarIssues.push(
							`Header control "${ label }" clips inner content (scrollWidth ${ el.scrollWidth } > clientWidth ${ el.clientWidth })`
						);
					}

					rects.push( { el, label, rect } );
				}

				// Detect accidental overlaps between non-nested header controls
				for ( let i = 0; i < rects.length; i++ ) {
					for ( let j = i + 1; j < rects.length; j++ ) {
						const a = rects[ i ];
						const b = rects[ j ];
						if (
							a.el.contains( b.el ) ||
							b.el.contains( a.el )
						) {
							continue;
						}
						const overlapX = Math.max(
							0,
							Math.min( a.rect.right, b.rect.right ) -
								Math.max( a.rect.left, b.rect.left )
						);
						const overlapY = Math.max(
							0,
							Math.min( a.rect.bottom, b.rect.bottom ) -
								Math.max( a.rect.top, b.rect.top )
						);
						if ( overlapX > 2 && overlapY > 2 ) {
							topBarIssues.push(
								`Header controls overlap: "${ a.label }" and "${ b.label }" (${ Math.round( overlapX ) }x${ Math.round( overlapY ) }px)`
							);
						}
					}
				}
			}

			// Key Studio landmarks check
			const requiredLandmarks = [];
			if ( landmarks.header !== false ) {
				requiredLandmarks.push( {
					label: 'Studio header',
					selector: '.baton-studio__header',
					minW: 300,
					minH: 36,
				} );
			}
			if ( landmarks.view === 'canvas' ) {
				requiredLandmarks.push( {
					label: 'Canvas workspace',
					selector: '.baton-studio-canvas-wrap',
					minW: 200,
					minH: 150,
				} );
			} else if ( landmarks.view === 'stack' ) {
				requiredLandmarks.push( {
					label: 'Stack scroll container',
					selector: '.baton-studio__stack-scroll',
					minW: 200,
					minH: 150,
				} );
				requiredLandmarks.push( {
					label: 'Stack step chain',
					selector: '.baton-editor__chain',
					minW: 200,
					minH: 100,
				} );
			}
			if ( landmarks.inserter ) {
				requiredLandmarks.push( {
					label: 'Ability Inserter',
					selector: 'aside.baton-canvas-palette',
					minW: 150,
					minH: 150,
				} );
			}
			if ( landmarks.inspector ) {
				requiredLandmarks.push( {
					label: 'Studio Inspector',
					selector: 'aside.baton-studio-inspector',
					minW: 200,
					minH: 150,
				} );
			}
			if ( landmarks.console ) {
				requiredLandmarks.push( {
					label: 'Dev Console drawer',
					selector: '#aw-run-panel.is-open .baton-console__body',
					minW: 200,
					minH: 80,
				} );
			}

			for ( const extra of selectors ) {
				requiredLandmarks.push( {
					label: extra.label || extra.selector,
					selector: extra.selector,
					minW: extra.minW ?? 1,
					minH: extra.minH ?? 1,
					minCount: extra.minCount ?? 1,
				} );
			}

			const landmarkIssues = [];
			const measuredLandmarks = [];

			for ( const lm of requiredLandmarks ) {
				const matches = Array.from(
					document.querySelectorAll( lm.selector )
				);
				const minCount = lm.minCount ?? 1;
				if ( matches.length < minCount ) {
					landmarkIssues.push(
						`${ lm.label } (${ lm.selector }): expected >= ${ minCount }, found ${ matches.length }`
					);
					continue;
				}
				const el = matches[ 0 ];
				const style = window.getComputedStyle( el );
				const rect = el.getBoundingClientRect();
				const ok =
					style.display !== 'none' &&
					style.visibility !== 'hidden' &&
					rect.width >= lm.minW &&
					rect.height >= lm.minH;

				measuredLandmarks.push( {
					label: lm.label,
					selector: lm.selector,
					count: matches.length,
					width: Math.round( rect.width ),
					height: Math.round( rect.height ),
					ok,
				} );

				if ( ! ok ) {
					landmarkIssues.push(
						`${ lm.label } (${ lm.selector }): rendered ${ Math.round( rect.width ) }x${ Math.round( rect.height ) }px (min ${ lm.minW }x${ lm.minH }px)`
					);
				}
			}

			// 7. Runtime semantic CSS token load check
			const rootStyle = window.getComputedStyle( docEl );
			const tokenValues = {};
			const missingTokens = [];
			for ( const name of requiredTokens ) {
				const value = rootStyle.getPropertyValue( name ).trim();
				tokenValues[ name ] = value;
				if ( ! value ) {
					missingTokens.push( name );
				}
			}

			// 8. WordPress admin color scheme anchoring check (restored immediately before screenshot)
			const themeIssues = [];
			let themeProbeSummary = '';
			const prevInlineTheme = docEl.style.getPropertyValue(
				'--wp-admin-theme-color'
			);
			const prevInlinePriority = docEl.style.getPropertyPriority(
				'--wp-admin-theme-color'
			);
			let probeEl = null;
			let suppressedTransitionEl = null;
			let prevInlineTransition = '';

			try {
				const liveAccentTargets = [
					{
						selector: '.baton-studio-inspector__tab.is-active',
						prop: 'borderBottomColor',
					},
					{
						selector: '.baton-console__tab.is-active',
						prop: 'borderBottomColor',
					},
					{
						selector:
							'.baton-compact-node--ability:not(.has-missing-input)',
						prop: 'borderTopColor',
					},
					{
						selector:
							'.baton-canvas-palette__expand-all:not(:hover)',
						prop: 'color',
					},
					{
						selector: '.baton-filter-node--configured',
						prop: 'borderLeftColor',
					},
				];

				let targetMatch = null;
				for ( const candidate of liveAccentTargets ) {
					const el = document.querySelector( candidate.selector );
					if ( el ) {
						targetMatch = { el, ...candidate };
						break;
					}
				}

				if ( targetMatch ) {
					suppressedTransitionEl = targetMatch.el;
					prevInlineTransition =
						suppressedTransitionEl.style.transition;
					suppressedTransitionEl.style.transition = 'none';
				}

				docEl.style.setProperty(
					'--wp-admin-theme-color',
					overrideHex
				);

				const rootAccent = window
					.getComputedStyle( docEl )
					.getPropertyValue( '--baton-accent' )
					.trim()
					.toLowerCase();
				const bodyAccent = window
					.getComputedStyle( document.body )
					.getPropertyValue( '--baton-accent' )
					.trim()
					.toLowerCase();

				if ( rootAccent !== overrideHex ) {
					themeIssues.push(
						`:root --baton-accent resolved to "${ rootAccent || '(empty)' }" instead of ${ overrideHex }`
					);
				}
				if ( bodyAccent !== overrideHex ) {
					themeIssues.push(
						`body --baton-accent resolved to "${ bodyAccent || '(empty)' }" instead of ${ overrideHex }`
					);
				}

				let checkedTarget = null;
				if ( targetMatch ) {
					const computed = window.getComputedStyle( targetMatch.el )[
						targetMatch.prop
					];
					checkedTarget = {
						selector: targetMatch.selector,
						prop: targetMatch.prop,
						computed,
					};
					if ( computed !== overrideRgb ) {
						themeIssues.push(
							`${ targetMatch.selector } ${ targetMatch.prop } resolved to "${ computed }" instead of ${ overrideRgb }`
						);
					}
				} else {
					probeEl = document.createElement( 'span' );
					probeEl.style.color = 'var(--baton-accent)';
					probeEl.style.position = 'fixed';
					probeEl.style.visibility = 'hidden';
					( studio || document.body ).appendChild( probeEl );
					const computed = window.getComputedStyle( probeEl ).color;
					checkedTarget = {
						selector: 'probe(var(--baton-accent))',
						prop: 'color',
						computed,
					};
					if ( computed !== overrideRgb ) {
						themeIssues.push(
							`probe var(--baton-accent) resolved to "${ computed }" instead of ${ overrideRgb }`
						);
					}
				}

				themeProbeSummary = `${ checkedTarget.selector } (${ checkedTarget.prop }=${ checkedTarget.computed })`;
			} finally {
				if ( probeEl && probeEl.parentNode ) {
					probeEl.parentNode.removeChild( probeEl );
				}
				if ( prevInlineTheme ) {
					docEl.style.setProperty(
						'--wp-admin-theme-color',
						prevInlineTheme,
						prevInlinePriority
					);
				} else {
					docEl.style.removeProperty( '--wp-admin-theme-color' );
				}
				if ( suppressedTransitionEl ) {
					// Flush restored styles before re-enabling transitions so screenshots capture zero mid-transition tint.
					void window.getComputedStyle( suppressedTransitionEl ).color;
					suppressedTransitionEl.style.transition =
						prevInlineTransition;
				}
			}

			return {
				viewport: { width: viewportWidth, height: viewportHeight },
				overflow: {
					docScrollWidth,
					docClientWidth,
					studioScrollWidth,
					studioClientWidth,
					issues: overflowIssues,
				},
				topBar: {
					skipped: ! checkHeader,
					controlCount: headerControlCount,
					issues: topBarIssues,
				},
				landmarks: {
					measured: measuredLandmarks,
					issues: landmarkIssues,
				},
				tokens: {
					checked: requiredTokens.length,
					values: tokenValues,
					missing: missingTokens,
				},
				themeAnchoring: {
					overrideHex,
					probe: themeProbeSummary,
					issues: themeIssues,
				},
			};
		},
		{
			landmarks: landmarksConfig,
			selectors: extraSelectors,
			requiredTokens: REQUIRED_RUNTIME_TOKENS,
			overrideHex: THEME_OVERRIDE_HEX,
			overrideRgb: THEME_OVERRIDE_RGB,
		}
	);

	// 4. Zero horizontal overflow
	results.push( {
		name: 'no-horizontal-overflow',
		passed: domReport.overflow.issues.length === 0,
		message:
			domReport.overflow.issues.length === 0
				? `No horizontal overflow (doc ${ domReport.overflow.docScrollWidth }/${ domReport.overflow.docClientWidth }px, studio ${ domReport.overflow.studioScrollWidth }/${ domReport.overflow.studioClientWidth }px)`
				: domReport.overflow.issues.join( '; ' ),
		details: domReport.overflow,
	} );

	// 5. Top Studio bar bounds & clipping
	results.push( {
		name: 'topbar-bounds-and-clipping',
		passed: domReport.topBar.issues.length === 0,
		message: domReport.topBar.skipped
			? 'N/A (non-Studio admin screen)'
			: domReport.topBar.issues.length === 0
			? `All ${ domReport.topBar.controlCount } top Studio bar controls within bounds without clipping or overlap`
			: domReport.topBar.issues.join( '; ' ),
		details: domReport.topBar,
	} );

	// 6. Key Studio / Admin landmarks
	results.push( {
		name: 'studio-landmarks',
		passed: domReport.landmarks.issues.length === 0,
		message:
			domReport.landmarks.issues.length === 0
				? `All ${ domReport.landmarks.measured.length } required landmark(s) rendered with non-zero bounds`
				: domReport.landmarks.issues.join( '; ' ),
		details: domReport.landmarks.measured,
	} );

	// 7. Runtime semantic CSS tokens loaded
	results.push( {
		name: 'css-tokens-loaded',
		passed: domReport.tokens.missing.length === 0,
		message:
			domReport.tokens.missing.length === 0
				? `All ${ domReport.tokens.checked } core --baton-* tokens resolved on :root`
				: `Missing runtime CSS token(s): ${ domReport.tokens.missing.join( ', ' ) }`,
		details: domReport.tokens,
	} );

	// 8. WordPress admin color scheme anchoring
	results.push( {
		name: 'wp-admin-theme-color-anchoring',
		passed: domReport.themeAnchoring.issues.length === 0,
		message:
			domReport.themeAnchoring.issues.length === 0
				? `Theme override (${ domReport.themeAnchoring.overrideHex }) propagated cleanly via --baton-accent to ${ domReport.themeAnchoring.probe }`
				: domReport.themeAnchoring.issues.join( '; ' ),
		details: domReport.themeAnchoring,
	} );

	return results;
}
