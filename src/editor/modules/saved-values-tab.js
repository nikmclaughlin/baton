/**
 * Modular "Saved Values & Logs" Dev Console tab.
 *
 * Registered through the Studio ConsoleTabs registry rather than hardcoded
 * into ConsoleDrawer.js so persistence/observability stays cleanly detachable
 * for future Free/Pro boundaries. Reuses Baton's existing server-escaped
 * GET /baton/v1/workflows/{id}/viewer endpoint.
 */

import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import { Button, Spinner } from '@wordpress/components';
import { __ } from '@wordpress/i18n';
import { registerConsoleTab } from '../extensions';

function SavedValuesTab( { postId, viewerUrl, restNonce, runVersion } ) {
	const [ html, setHtml ] = useState( '' );
	const [ loading, setLoading ] = useState( false );
	const [ error, setError ] = useState( '' );
	const [ allExpanded, setAllExpanded ] = useState( false );
	const viewerRef = useRef( null );

	const fetchViewer = useCallback( () => {
		if ( ! postId || ! viewerUrl || ! restNonce ) {
			return;
		}
		setLoading( true );
		setError( '' );
		window
			.fetch( viewerUrl, {
				method: 'GET',
				headers: {
					'X-WP-Nonce': restNonce,
				},
				credentials: 'same-origin',
			} )
			.then( ( response ) => {
				if ( ! response.ok ) {
					throw new Error(
						__( 'Could not load saved values & logs.', 'baton' )
					);
				}
				return response.json();
			} )
			.then( ( data ) => {
				setHtml( typeof data?.html === 'string' ? data.html : '' );
				setAllExpanded( false );
			} )
			.catch( ( err ) => {
				setError(
					err?.message ||
						__( 'Could not load saved values & logs.', 'baton' )
				);
			} )
			.finally( () => {
				setLoading( false );
			} );
	}, [ postId, viewerUrl, restNonce ] );

	useEffect( () => {
		fetchViewer();
	}, [ fetchViewer, runVersion ] );

	const handleToggleAll = () => {
		const container = viewerRef.current;
		if ( ! container ) {
			return;
		}
		const runs = container.querySelectorAll( 'details.baton-run' );
		const nextOpen = ! allExpanded;
		runs.forEach( ( el ) => {
			el.open = nextOpen;
		} );
		setAllExpanded( nextOpen );
	};

	const hasRuns = html.includes( 'class="baton-run"' );

	if ( ! postId ) {
		return (
			<div className="baton-console__empty">
				<p>
					{ __(
						'Save and run this workflow to view saved outputs, state, and external run logs here.',
						'baton'
					) }
				</p>
			</div>
		);
	}

	return (
		<div className="baton-console__saved-values">
			<div className="baton-console__saved-bar">
				<span className="baton-console__saved-hint">
					{ __(
						'Values written by save-output/save-state steps and external run logs (newest first).',
						'baton'
					) }
				</span>
				<div className="baton-console__saved-actions">
					{ hasRuns && (
						<button
							type="button"
							className="baton-console__link-btn"
							onClick={ handleToggleAll }
						>
							{ allExpanded
								? __( 'Collapse all', 'baton' )
								: __( 'Expand all', 'baton' ) }
						</button>
					) }
					<Button
						variant="secondary"
						size="compact"
						onClick={ fetchViewer }
						disabled={ loading }
					>
						{ loading
							? __( 'Refreshing…', 'baton' )
							: __( 'Refresh', 'baton' ) }
					</Button>
				</div>
			</div>

			{ error && (
				<div className="baton-console__error" role="alert">
					{ error }
				</div>
			) }

			{ loading && ! html ? (
				<div className="baton-console__loading">
					<Spinner />
					<span>{ __( 'Loading run history…', 'baton' ) }</span>
				</div>
			) : (
				<div
					ref={ viewerRef }
					className="baton-console__viewer-markup"
					// Server-escaped HTML produced by Baton_Run_Viewer::viewer_markup().
					dangerouslySetInnerHTML={ { __html: html } }
				/>
			) }
		</div>
	);
}

let registered = false;

/**
 * Register the Saved Values & Logs console tab (idempotent).
 */
export function registerSavedValuesTab() {
	if ( registered ) {
		return;
	}
	registered = true;

	registerConsoleTab( {
		id: 'saved-values',
		order: 20,
		label: __( 'Saved Values & Logs', 'baton' ),
		render: SavedValuesTab,
	} );
}
