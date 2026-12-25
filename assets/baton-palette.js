/**
 * Baton — admin Command Palette bridge.
 *
 * Registers one "Run workflow: {title}" command per published workflow on
 * the core command palette (wp.commands). Deliberately NOT part of the
 * React editor build: a tiny always-on script for admins.
 *
 * Tolerance contract: wherever wp.commands is absent (older cores, builds
 * without the palette, or pages where the palette machinery never loads)
 * this stays a silent no-op.
 */
( function () {
	'use strict';

	const cfg = window.BatonPalette || {};
	const REST_PATH = typeof cfg.restPath === 'string' ? cfg.restPath : '';
	const EDIT_URL = typeof cfg.editUrl === 'string' ? cfg.editUrl : '';
	const RUN_NONCE = typeof cfg.runNonce === 'string' ? cfg.runNonce : '';
	const RUN_LABEL = ( cfg.strings && cfg.strings.run ) || 'Run workflow: %s';
	const PALETTE_INTENT_KEY = 'baton_palette_run_intent';
	const PALETTE_INTENT_TTL_MS = 15000;

	function registerFor( items ) {
		if ( ! Array.isArray( items ) || ! items.length || ! EDIT_URL ) {
			return;
		}

		const dispatch = window.wp.data.dispatch( window.wp.commands.store );

		items.forEach( function ( item ) {
			const id = parseInt( item && item.id, 10 );
			const title =
				item && typeof item.title === 'string' ? item.title : '';

			if ( ! Number.isSafeInteger( id ) || id <= 0 ) {
				return;
			}

			dispatch.registerCommand( {
				name: 'baton/run-workflow-' + id,
				label: RUN_LABEL.replace( '%s', function () {
					return title;
				} ),
				keywords: [ title.toLowerCase(), 'baton', 'workflow' ],
				category: 'action',
				callback( options ) {
					if ( options && typeof options.close === 'function' ) {
						options.close();
					}

					if ( ! RUN_NONCE ) {
						return;
					}

					// Two-layer CSRF guard for auto-run handoff:
					// 1) short-lived same-origin sessionStorage intent token,
					// 2) server-verified _baton_palette_nonce query parameter.
					try {
						window.sessionStorage.setItem(
							PALETTE_INTENT_KEY,
							JSON.stringify( {
								workflowId: id,
								expiresAt: Date.now() + PALETTE_INTENT_TTL_MS,
							} )
						);
					} catch {
						// Ignore storage errors; server nonce still gates navigation.
					}

					const rawTarget =
						EDIT_URL.replace( '%d', String( id ) ) +
						'&baton_run=palette&_baton_palette_nonce=' +
						encodeURIComponent( RUN_NONCE );

					let resolvedUrl;
					try {
						resolvedUrl = new URL(
							rawTarget,
							window.location.origin
						);
					} catch {
						return;
					}

					if (
						resolvedUrl.origin !== window.location.origin ||
						( resolvedUrl.protocol !== 'http:' &&
							resolvedUrl.protocol !== 'https:' )
					) {
						return;
					}

					// The workflow CPT has no core post.php screen, so
					// commands open Baton's own edit screen
					// (tools.php?page=baton&action=edit&workflow_id={id});
					// its run panel verifies both the server nonce and
					// sessionStorage intent before auto-triggering the run.
					window.location.href = resolvedUrl.href;
				},
			} );
		} );
	}

	function boot() {
		// Gate on the core palette being present; retry briefly because the
		// palette machinery can load after this script on some screens.
		if (
			! window.wp ||
			! window.wp.commands ||
			! window.wp.commands.store ||
			! window.wp.data ||
			! window.wp.data.dispatch
		) {
			if ( boot.attempts < 5 ) {
				boot.attempts += 1;
				window.setTimeout( boot, 50 * boot.attempts );
			}
			return;
		}

		if ( ! REST_PATH ) {
			return;
		}

		window.wp
			.apiFetch( { path: REST_PATH } )
			.then( registerFor )
			.catch( function () {
				// Silent: the palette simply offers no Baton commands.
			} );
	}

	boot.attempts = 0;
	boot();
} )();
