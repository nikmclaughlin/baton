/**
 * Automated Visual & DOM Sanity Checks for Baton Visual QA (`npm run qa:visual`).
 *
 * Every captured state runs the same baseline assertions:
 *  1. Zero console.error messages
 *  2. Zero uncaught pageerror exceptions
 *  3. Zero HTTP >= 500 responses
 *  4. Zero horizontal document / Studio overflow (scrollWidth <= clientWidth)
 *  5. Top Studio bar controls stay within bounds without broken clipping or overlap
 *  6. Non-zero rendered bounding boxes for required Studio landmarks & state selectors
 */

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
		( { landmarks, selectors } ) => {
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

			// Top Studio bar bounds & clipping check
			const header = document.querySelector( '.baton-studio__header' );
			const topBarIssues = [];
			let headerControlCount = 0;

			if ( ! header ) {
				topBarIssues.push(
					'Missing .baton-studio__header element'
				);
			} else {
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
					controlCount: headerControlCount,
					issues: topBarIssues,
				},
				landmarks: {
					measured: measuredLandmarks,
					issues: landmarkIssues,
				},
			};
		},
		{ landmarks: landmarksConfig, selectors: extraSelectors }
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
		message:
			domReport.topBar.issues.length === 0
				? `All ${ domReport.topBar.controlCount } top Studio bar controls within bounds without clipping or overlap`
				: domReport.topBar.issues.join( '; ' ),
		details: domReport.topBar,
	} );

	// 6. Key Studio landmarks
	results.push( {
		name: 'studio-landmarks',
		passed: domReport.landmarks.issues.length === 0,
		message:
			domReport.landmarks.issues.length === 0
				? `All ${ domReport.landmarks.measured.length } required landmark(s) rendered with non-zero bounds`
				: domReport.landmarks.issues.join( '; ' ),
		details: domReport.landmarks.measured,
	} );

	return results;
}
