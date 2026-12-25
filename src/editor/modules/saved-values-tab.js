/**
 * Modular "Saved Values & Logs" Dev Console tab.
 *
 * Registered through the Studio ConsoleTabs registry rather than hardcoded
 * into ConsoleDrawer.js so persistence/observability stays cleanly detachable
 * for future Free/Pro boundaries. Renders structured JSON returned by
 * GET /baton/v1/workflows/{id}/viewer natively in React (zero
 * dangerouslySetInnerHTML, zero inline onclick handlers, strict-CSP safe).
 */

import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import { Button, Spinner } from '@wordpress/components';
import { __, _n, sprintf } from '@wordpress/i18n';
import { registerConsoleTab } from '../extensions';
import { isSafeAdminUrl } from '../utils';

function SavedValuesTab( { postId, viewerUrl, restNonce, runVersion } ) {
	const [ runs, setRuns ] = useState( null );
	const [ loading, setLoading ] = useState( false );
	const [ error, setError ] = useState( '' );
	const [ allExpanded, setAllExpanded ] = useState( false );
	const viewerRef = useRef( null );
	const abortControllerRef = useRef( null );
	const requestIdRef = useRef( 0 );

	const fetchViewer = useCallback( () => {
		if ( ! postId || ! viewerUrl || ! restNonce ) {
			return;
		}
		abortControllerRef.current?.abort();
		const controller =
			typeof window.AbortController === 'function'
				? new window.AbortController()
				: null;
		abortControllerRef.current = controller;
		const requestId = ++requestIdRef.current;

		setLoading( true );
		setError( '' );
		window
			.fetch( viewerUrl, {
				method: 'GET',
				headers: {
					'X-WP-Nonce': restNonce,
				},
				credentials: 'same-origin',
				signal: controller?.signal,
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
				if ( requestId !== requestIdRef.current ) {
					return;
				}
				setRuns( Array.isArray( data?.runs ) ? data.runs : [] );
				setAllExpanded( false );
			} )
			.catch( ( err ) => {
				if (
					err?.name === 'AbortError' ||
					requestId !== requestIdRef.current
				) {
					return;
				}
				setError(
					err?.message ||
						__( 'Could not load saved values & logs.', 'baton' )
				);
			} )
			.finally( () => {
				if ( requestId === requestIdRef.current ) {
					setLoading( false );
				}
			} );
	}, [ postId, viewerUrl, restNonce ] );

	useEffect( () => {
		fetchViewer();
		return () => {
			abortControllerRef.current?.abort();
		};
	}, [ fetchViewer, runVersion ] );

	const handleToggleAll = () => {
		const container = viewerRef.current;
		if ( ! container ) {
			return;
		}
		const runElements = container.querySelectorAll( 'details.baton-run' );
		const nextOpen = ! allExpanded;
		runElements.forEach( ( el ) => {
			el.open = nextOpen;
		} );
		setAllExpanded( nextOpen );
	};

	const handleConfirmDelete = ( event, message, stopPropagation = false ) => {
		if ( stopPropagation ) {
			event.stopPropagation();
		}
		// eslint-disable-next-line no-alert -- Native confirmation matches Baton's delete-link contract.
		if ( ! window.confirm( message ) ) {
			event.preventDefault();
		}
	};

	const runList = Array.isArray( runs ) ? runs : [];
	const hasRuns = runList.length > 0;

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

			{ loading && runs === null ? (
				<div className="baton-console__loading">
					<Spinner />
					<span>{ __( 'Loading run history…', 'baton' ) }</span>
				</div>
			) : (
				<div ref={ viewerRef } className="baton-console__viewer-markup">
					<div id="baton-saved-values" className="baton-runs-panel">
						<h2>{ __( 'Saved values & logs', 'baton' ) }</h2>
						<p className="description">
							{ __(
								'Values written by save-output and save-state steps, plus log entries, grouped by run (newest first). Deleting is permanent and removes only what you choose here.',
								'baton'
							) }
						</p>

						{ ! hasRuns ? (
							<p className="description baton-runs-panel__empty">
								{ __(
									'No saved values or logs yet. Run a workflow that includes save-output, save-state, or log steps and its output will appear here.',
									'baton'
								) }
							</p>
						) : (
							runList.map( ( run, runIndex ) => {
								const rowCount = Number( run.row_count ) || 0;
								const rows = Array.isArray( run.rows )
									? run.rows
									: [];
								const safeDeleteRunUrl = isSafeAdminUrl(
									run.delete_run_url
								)
									? run.delete_run_url
									: '';

								return (
									<details
										key={
											run.run_id || `run-${ runIndex }`
										}
										className="baton-run"
									>
										<summary className="baton-run__header">
											<span className="baton-run__id">
												<code>
													{ run.display_id ||
														__(
															'unknown run',
															'baton'
														) }
												</code>
											</span>
											<span className="baton-run__meta">
												{ sprintf(
													/* translators: %d: number of stored rows for this run. */
													_n(
														'%d row',
														'%d rows',
														rowCount,
														'baton'
													),
													rowCount
												) }
												{ run.latest_label
													? ` · ${ run.latest_label }`
													: '' }
											</span>
											{ safeDeleteRunUrl && (
												<a
													className="baton-run__delete"
													href={ safeDeleteRunUrl }
													onClick={ ( event ) =>
														handleConfirmDelete(
															event,
															__(
																'Delete every row from this run?',
																'baton'
															),
															true
														)
													}
												>
													{ __(
														'Delete run',
														'baton'
													) }
												</a>
											) }
										</summary>

										<ul className="baton-run__timeline">
											{ rows.map( ( row ) => {
												const kind =
													typeof row.kind === 'string'
														? row.kind
														: '';
												const safeDeleteUrl =
													isSafeAdminUrl(
														row.delete_url
													)
														? row.delete_url
														: '';

												return (
													<li
														key={ row.id }
														className={ `baton-run__row baton-run__row--${ kind }` }
													>
														<span
															className={ `baton-run__chip baton-run__chip--${ kind }` }
														>
															{ row.kind_label ||
																kind }
														</span>
														<span className="baton-run__label">
															{ row.label || '' }
														</span>
														<span className="baton-run__meta">
															{ row.time_label ||
																'' }
															{ row.step_id
																? ` · ${ sprintf(
																		/* translators: %s: editor node ID of the writing step. */
																		__(
																			'step %s',
																			'baton'
																		),
																		row.step_id
																	) }`
																: '' }
														</span>
														{ safeDeleteUrl && (
															<a
																className="baton-run__delete"
																href={
																	safeDeleteUrl
																}
																onClick={ (
																	event
																) =>
																	handleConfirmDelete(
																		event,
																		__(
																			'Delete this saved value?',
																			'baton'
																		),
																		false
																	)
																}
															>
																{ __(
																	'Delete',
																	'baton'
																) }
															</a>
														) }
														{ row.is_inline ? (
															<code className="baton-run__value-inline">
																{ row.value_full ||
																	'' }
															</code>
														) : (
															<details className="baton-run__value">
																<summary>
																	{ row.value_preview ||
																		'' }
																</summary>
																<pre>
																	{ row.value_full ||
																		'' }
																</pre>
															</details>
														) }
													</li>
												);
											} ) }
										</ul>
									</details>
								);
							} )
						) }
					</div>
				</div>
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
		label: __( 'Saved Values & Logs', 'baton' ),
		order: 20,
		render: ( props ) => <SavedValuesTab { ...props } />,
	} );
}
