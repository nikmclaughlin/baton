/**
 * Baton — admin Command Palette bridge.
 *
 * Registers one "Run workflow: {title}" command per published workflow on
 * the core command palette (wp.commands). Deliberately NOT part of the
 * React editor build: a tiny always-on script for admins.
 *
 * Lazy-loading contract: performs zero REST fetches and zero Redux command
 * dispatches on idle admin pages. Subscribes to core/commands isOpen() and
 * loads workflows on demand when the user opens the palette, backed by a
 * short-TTL sessionStorage cache invalidated on workflow save/delete.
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
	const CACHE_KEY_PREFIX = 'baton_palette_workflows_cache:';
	const CACHE_KEY = CACHE_KEY_PREFIX + REST_PATH;
	const CACHE_TTL_MS = 60000;
	const FETCH_TIMEOUT_MS = 10000;

	let inFlight = null;
	let commandsRegistered = false;
	const registeredNames = new Set();

	function clearCache() {
		try {
			window.sessionStorage.removeItem( CACHE_KEY );
		} catch {
			// Ignore storage errors (private browsing, disabled storage).
		}
		commandsRegistered = false;
	}

	function readCache() {
		try {
			const raw = window.sessionStorage.getItem( CACHE_KEY );
			if ( ! raw ) {
				return null;
			}
			const parsed = JSON.parse( raw );
			if (
				! parsed ||
				! Array.isArray( parsed.items ) ||
				typeof parsed.expiresAt !== 'number' ||
				parsed.expiresAt < Date.now()
			) {
				window.sessionStorage.removeItem( CACHE_KEY );
				return null;
			}
			return parsed.items;
		} catch {
			return null;
		}
	}

	function writeCache( items ) {
		try {
			window.sessionStorage.setItem(
				CACHE_KEY,
				JSON.stringify( {
					items,
					expiresAt: Date.now() + CACHE_TTL_MS,
				} )
			);
		} catch {
			// Ignore storage quota or private-browsing errors.
		}
	}

	function maybeInvalidateOnDelete() {
		try {
			const params = new URLSearchParams( window.location.search );
			if ( params.get( 'page' ) === 'baton' && params.has( 'deleted' ) ) {
				clearCache();
			}
		} catch {
			// Ignore URL/storage errors.
		}
	}

	function registerFor( items ) {
		if ( ! Array.isArray( items ) || ! EDIT_URL ) {
			return;
		}

		const dispatch = window.wp.data.dispatch( window.wp.commands.store );
		const nextNames = new Set();

		items.forEach( function ( item ) {
			const id = parseInt( item && item.id, 10 );
			const title =
				item && typeof item.title === 'string' ? item.title : '';

			if ( ! Number.isSafeInteger( id ) || id <= 0 ) {
				return;
			}

			const name = 'baton/run-workflow-' + id;
			nextNames.add( name );

			dispatch.registerCommand( {
				name,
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

		// Unregister any previously registered Baton commands that no longer exist.
		if ( typeof dispatch.unregisterCommand === 'function' ) {
			registeredNames.forEach( function ( prevName ) {
				if ( ! nextNames.has( prevName ) ) {
					dispatch.unregisterCommand( prevName );
				}
			} );
		}

		registeredNames.clear();
		nextNames.forEach( function ( name ) {
			registeredNames.add( name );
		} );
		commandsRegistered = true;
	}

	function ensureLoaded() {
		if ( inFlight ) {
			return inFlight;
		}

		const cached = readCache();
		if ( cached !== null ) {
			if ( ! commandsRegistered ) {
				registerFor( cached );
			}
			return Promise.resolve();
		}

		const controller =
			typeof window.AbortController === 'function'
				? new window.AbortController()
				: null;
		const timeoutId = controller
			? window.setTimeout( function () {
					controller.abort();
				}, FETCH_TIMEOUT_MS )
			: null;

		const fetchOptions = { path: REST_PATH };
		if ( controller ) {
			fetchOptions.signal = controller.signal;
		}

		inFlight = window.wp
			.apiFetch( fetchOptions )
			.then( function ( items ) {
				if ( Array.isArray( items ) ) {
					writeCache( items );
					registerFor( items );
				}
			} )
			.catch( function () {
				// Silent: the palette simply offers no Baton commands; next open can retry.
			} )
			.finally( function () {
				if ( timeoutId !== null ) {
					window.clearTimeout( timeoutId );
				}
				inFlight = null;
			} );

		return inFlight;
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

		maybeInvalidateOnDelete();

		// Same-tab invalidation from the React editor when a workflow is saved.
		window.addEventListener( 'baton:workflows-changed', function () {
			clearCache();
		} );

		const selectStore =
			typeof window.wp.data.select === 'function'
				? window.wp.data.select( window.wp.commands.store )
				: null;

		// Lazy-load workflows only when the Command Palette is actually opened.
		if (
			selectStore &&
			typeof selectStore.isOpen === 'function' &&
			typeof window.wp.data.subscribe === 'function'
		) {
			let wasOpen = false;

			const checkPaletteOpen = function () {
				const isOpen = Boolean(
					window.wp.data.select( window.wp.commands.store ).isOpen()
				);
				const justOpened = isOpen && ! wasOpen;
				wasOpen = isOpen;
				if ( justOpened ) {
					ensureLoaded();
				}
			};

			window.wp.data.subscribe( checkPaletteOpen );
			checkPaletteOpen();
			return;
		}

		// Graceful fallback for custom builds lacking the isOpen() selector.
		ensureLoaded();
	}

	boot.attempts = 0;
	boot();
} )();
