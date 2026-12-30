/**
 * Bottom Dev Console / Terminal drawer for the Baton Edit Workflow Studio.
 *
 * Collapsed by default to a slim status strip (toggled via click or Ctrl+`).
 * Expands upward with a @ui-sdk/core bindDrag resize handle and a tab bar:
 * - Built-in "Run" tab (Free): optional test-input JSON override + live
 *   step-by-step trace synced with canvas run badges.
 * - Registered tabs from extensions.js (e.g. modular "Saved Values & Logs"
 *   tab), keeping persistence/o11y decoupled for future Free/Pro splits.
 */

import {
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { Button, Notice, Spinner } from '@wordpress/components';
import { __, sprintf } from '@wordpress/i18n';
import { bindDrag } from '@ui-sdk/core';
import { useConsoleTabs } from './extensions';
import { useCopyFeedback } from './hooks';
import { extractRunLoopFailureDiagnostics } from './schema-form-utils';
import { handleScopedSelectAllKeyDown, stringifyJson } from './utils';

const MIN_DRAWER_HEIGHT = 180;
const MAX_DRAWER_HEIGHT = 520;
const DEFAULT_DRAWER_HEIGHT = 270;
const DISPLAY_TRUNCATE_CHARS = 100 * 1024;

const ConsoleStepIoBlock = memo( function ConsoleStepIoBlockInner( {
	label,
	copyAriaLabel,
	copiedAriaLabel,
	preAriaLabel,
	value,
	isCopied,
	onCopy,
} ) {
	const [ showFull, setShowFull ] = useState( false );
	const formatted = useMemo(
		() => ( value !== undefined ? stringifyJson( value ) : '' ),
		[ value ]
	);

	useEffect( () => {
		setShowFull( false );
	}, [ value ] );

	if ( value === undefined ) {
		return null;
	}

	const isTruncated = ! showFull && formatted.length > DISPLAY_TRUNCATE_CHARS;
	const displayText = isTruncated
		? `${ formatted.slice( 0, DISPLAY_TRUNCATE_CHARS ) }\n…`
		: formatted;

	return (
		<>
			<div className="baton-console__io-head">
				<span className="baton-console__io-label">{ label }</span>
				<button
					type="button"
					className="baton-console__link-btn"
					aria-label={ isCopied ? copiedAriaLabel : copyAriaLabel }
					onClick={ onCopy }
				>
					{ isCopied
						? __( 'Copied', 'baton' )
						: __( 'Copy', 'baton' ) }
				</button>
			</div>
			{ /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Scrollable JSON block focused to scope Cmd/Ctrl+A selection */ }
			<pre
				className="baton-console__pre"
				tabIndex={ 0 }
				aria-label={ preAriaLabel }
				onKeyDown={ handleScopedSelectAllKeyDown }
			>
				{ displayText }
			</pre>
			{ isTruncated && (
				<button
					type="button"
					className="baton-console__link-btn baton-console__show-full-btn"
					onClick={ () => setShowFull( true ) }
				>
					{ sprintf(
						/* translators: %d: total size in kilobytes */
						__( 'Show full JSON (%d KB)', 'baton' ),
						Math.ceil( formatted.length / 1024 )
					) }
				</button>
			) }
		</>
	);
} );

const EMPTY_DIAGNOSTICS = [];

const ConsoleStepTraceItem = memo( function ConsoleStepTraceItemInner( {
	step,
	idx,
	stepKey,
	isOpen,
	onToggleOpen,
	copiedKey,
	stepLoopDiagnostics,
	onCopyJson,
	onSelectStepIndex,
	onNavigateLoopMismatch,
} ) {
	const stepIdx = Number( step?.index ?? idx );
	const isLoop = step?.type === 'loop';
	const iterations = useMemo(
		() =>
			Array.isArray( step?.loop?.iterations ) ? step.loop.iterations : [],
		[ step?.loop?.iterations ]
	);
	const defaultIterIndex = useMemo( () => {
		const failedIdx = iterations.findIndex( ( it ) => ! it?.success );
		return failedIdx >= 0 ? failedIdx : 0;
	}, [ iterations ] );
	const [ selectedIterIdx, setSelectedIterIdx ] =
		useState( defaultIterIndex );

	useEffect( () => {
		setSelectedIterIdx( defaultIterIndex );
	}, [ defaultIterIndex, step ] );

	const activeIteration =
		iterations[ selectedIterIdx ] || iterations[ 0 ] || null;
	const stepCopyKey = `step-${ idx }`;
	const stepInputCopyKey = `step-${ idx }-input`;
	const stepOutputCopyKey = `step-${ idx }-output`;
	const isStepCopied = copiedKey === stepCopyKey;
	const isInputCopied = copiedKey === stepInputCopyKey;
	const isOutputCopied = copiedKey === stepOutputCopyKey;
	const warnings = Array.isArray( step?.warnings ) ? step.warnings : [];

	return (
		<details
			className={ `baton-console__step ${
				step?.success ? 'is-ok' : 'is-fail'
			}${ isLoop ? ' baton-console__step--loop' : '' }` }
			open={ isOpen }
			onToggle={ ( event ) => {
				const nextOpen = event.currentTarget.open;
				// Ignore the browser's async post-mount toggle event on
				// auto-opened failed steps so only genuine user toggles
				// are persisted across re-runs.
				if ( nextOpen === isOpen ) {
					return;
				}
				onToggleOpen( stepKey, nextOpen );
			} }
		>
			<summary className="baton-console__step-summary">
				<span className="baton-console__step-dot">
					{ step?.success ? '✓' : '✗' }
				</span>
				<strong>
					{ isLoop
						? sprintf(
								/* translators: 1: 1-based step number, 2: optional loop label */
								__( 'Step %1$d · %2$s', 'baton' ),
								stepIdx + 1,
								step?.label || __( 'Loop', 'baton' )
							)
						: sprintf(
								/* translators: %d: 1-based step number */
								__( 'Step %d', 'baton' ),
								stepIdx + 1
							) }
				</strong>
				{ isLoop && (
					<span className="baton-console__loop-badge">
						{ __( '↻ Loop', 'baton' ) }
					</span>
				) }
				{ ! isLoop && <code>{ step?.ability || '' }</code> }
				{ isLoop && step?.loop && (
					<span className="baton-console__loop-pill">
						{ sprintf(
							/* translators: 1: iteration count, 2: input count, 3: results count */
							__( '%1$d/%2$d iter · %3$d results', 'baton' ),
							Number( step.loop.iteration_count ?? 0 ),
							Number( step.loop.input_count ?? 0 ),
							Number( step.loop.results_count ?? 0 )
						) }
					</span>
				) }
				{ stepLoopDiagnostics.some( ( d ) => ! d.isResolved ) && (
					<span className="baton-console__warn-pill">
						{ __( 'Update for loop', 'baton' ) }
					</span>
				) }
				{ warnings.length > 0 && (
					<span className="baton-console__warn-pill">
						{ sprintf(
							/* translators: %d: warning count */
							__( '%d warning(s)', 'baton' ),
							warnings.length
						) }
					</span>
				) }
				<span className="baton-console__step-actions">
					<button
						type="button"
						className="baton-console__step-btn"
						aria-label={
							isStepCopied
								? sprintf(
										/* translators: %d: 1-based step number */
										__( 'Copied Step %d data', 'baton' ),
										stepIdx + 1
									)
								: sprintf(
										/* translators: %d: 1-based step number */
										__( 'Copy Step %d data', 'baton' ),
										stepIdx + 1
									)
						}
						onClick={ ( event ) => {
							event.preventDefault();
							event.stopPropagation();
							onCopyJson( stepCopyKey, step );
						} }
					>
						{ isStepCopied
							? __( 'Copied', 'baton' )
							: __( 'Copy step', 'baton' ) }
					</button>
					<button
						type="button"
						className="baton-console__step-btn baton-console__inspect-btn"
						title={ __( 'Open step in Inspector', 'baton' ) }
						onClick={ ( event ) => {
							event.preventDefault();
							event.stopPropagation();
							onSelectStepIndex( stepIdx );
						} }
					>
						{ __( 'Inspect Step', 'baton' ) }
					</button>
				</span>
			</summary>
			{ isOpen && (
				<div className="baton-console__step-body">
					{ step?.error && (
						<p className="baton-console__inline-err">
							{ step.error }
						</p>
					) }
					{ warnings.map( ( msg, wIdx ) => (
						<p
							key={ `warn-${ wIdx }` }
							className="baton-console__inline-warn"
						>
							{ msg }
						</p>
					) ) }
					<StepLoopActionRow
						diagnostics={ stepLoopDiagnostics }
						onNavigateLoopMismatch={ onNavigateLoopMismatch }
					/>
					{ isLoop && iterations.length > 0 && (
						<div className="baton-console__loop-iterations">
							<div className="baton-console__loop-iter-bar">
								<span className="baton-console__io-label">
									{ __( 'Iteration Inspector', 'baton' ) }
								</span>
								<select
									className="baton-console__iter-select"
									aria-label={ __(
										'Select loop iteration',
										'baton'
									) }
									value={ selectedIterIdx }
									onChange={ ( event ) =>
										setSelectedIterIdx(
											Number( event.target.value )
										)
									}
								>
									{ iterations.map( ( iter, iIdx ) => (
										<option
											key={ `iter-${ iter.iteration }` }
											value={ iIdx }
										>
											{ sprintf(
												/* translators: 1: 1-based iteration number, 2: status */
												__(
													'Iteration %1$d (%2$s)',
													'baton'
												),
												Number(
													iter.iteration ?? iIdx + 1
												),
												iter.success
													? __( 'ok', 'baton' )
													: __( 'failed', 'baton' )
											) }
										</option>
									) ) }
								</select>
								{ step?.loop?.iterations_truncated && (
									<span className="baton-console__iter-note">
										{ __(
											'Showing capped iteration sample.',
											'baton'
										) }
									</span>
								) }
							</div>

							{ activeIteration && (
								<div className="baton-console__iter-detail">
									<ConsoleStepIoBlock
										label={ sprintf(
											/* translators: %d: 1-based iteration number */
											__( 'Iteration %d item', 'baton' ),
											Number(
												activeIteration.iteration ?? 1
											)
										) }
										copyAriaLabel={ __(
											'Copy iteration item',
											'baton'
										) }
										copiedAriaLabel={ __(
											'Copied iteration item',
											'baton'
										) }
										preAriaLabel={ __(
											'Iteration item JSON',
											'baton'
										) }
										value={ activeIteration.item }
										isCopied={
											copiedKey ===
											`iter-item-${ idx }-${ activeIteration.iteration }`
										}
										onCopy={ () =>
											onCopyJson(
												`iter-item-${ idx }-${ activeIteration.iteration }`,
												activeIteration.item
											)
										}
									/>
									{ ( activeIteration.steps || [] ).map(
										( innerStep, inIdx ) => (
											<div
												key={ `inner-${ activeIteration.iteration }-${ inIdx }` }
												className={ `baton-console__inner-step ${
													innerStep?.success
														? 'is-ok'
														: 'is-fail'
												}` }
											>
												<div className="baton-console__inner-step-head">
													<span className="baton-console__step-dot">
														{ innerStep?.success
															? '✓'
															: '✗' }
													</span>
													<strong>
														{ sprintf(
															/* translators: %d: 1-based inner step number */
															__(
																'Loop Step %d',
																'baton'
															),
															inIdx + 1
														) }
													</strong>
													<code>
														{ innerStep?.ability ||
															'' }
													</code>
												</div>
												{ innerStep?.error && (
													<p className="baton-console__inline-err">
														{ innerStep.error }
													</p>
												) }
												{ (
													innerStep?.warnings || []
												).map( ( wMsg, wI ) => (
													<p
														key={ `iw-${ wI }` }
														className="baton-console__inline-warn"
													>
														{ wMsg }
													</p>
												) ) }
												<ConsoleStepIoBlock
													label={ __(
														'Input',
														'baton'
													) }
													copyAriaLabel={ __(
														'Copy inner step input',
														'baton'
													) }
													copiedAriaLabel={ __(
														'Copied inner step input',
														'baton'
													) }
													preAriaLabel={ __(
														'Inner step input JSON',
														'baton'
													) }
													value={ innerStep?.input }
													isCopied={
														copiedKey ===
														`iter-in-${ idx }-${ activeIteration.iteration }-${ inIdx }`
													}
													onCopy={ () =>
														onCopyJson(
															`iter-in-${ idx }-${ activeIteration.iteration }-${ inIdx }`,
															innerStep.input
														)
													}
												/>
												<ConsoleStepIoBlock
													label={ __(
														'Output',
														'baton'
													) }
													copyAriaLabel={ __(
														'Copy inner step output',
														'baton'
													) }
													copiedAriaLabel={ __(
														'Copied inner step output',
														'baton'
													) }
													preAriaLabel={ __(
														'Inner step output JSON',
														'baton'
													) }
													value={ innerStep?.output }
													isCopied={
														copiedKey ===
														`iter-out-${ idx }-${ activeIteration.iteration }-${ inIdx }`
													}
													onCopy={ () =>
														onCopyJson(
															`iter-out-${ idx }-${ activeIteration.iteration }-${ inIdx }`,
															innerStep.output
														)
													}
												/>
											</div>
										)
									) }
								</div>
							) }
						</div>
					) }

					<ConsoleStepIoBlock
						label={ __( 'Resolved input', 'baton' ) }
						copyAriaLabel={ sprintf(
							/* translators: %d: 1-based step number */
							__( 'Copy Step %d resolved input', 'baton' ),
							stepIdx + 1
						) }
						copiedAriaLabel={ sprintf(
							/* translators: %d: 1-based step number */
							__( 'Copied Step %d resolved input', 'baton' ),
							stepIdx + 1
						) }
						preAriaLabel={ sprintf(
							/* translators: %d: 1-based step number */
							__( 'Step %d resolved input JSON', 'baton' ),
							stepIdx + 1
						) }
						value={ step?.input }
						isCopied={ isInputCopied }
						onCopy={ () =>
							onCopyJson( stepInputCopyKey, step.input )
						}
					/>
					<ConsoleStepIoBlock
						label={ __( 'Output', 'baton' ) }
						copyAriaLabel={ sprintf(
							/* translators: %d: 1-based step number */
							__( 'Copy Step %d output', 'baton' ),
							stepIdx + 1
						) }
						copiedAriaLabel={ sprintf(
							/* translators: %d: 1-based step number */
							__( 'Copied Step %d output', 'baton' ),
							stepIdx + 1
						) }
						preAriaLabel={ sprintf(
							/* translators: %d: 1-based step number */
							__( 'Step %d output JSON', 'baton' ),
							stepIdx + 1
						) }
						value={ step?.output }
						isCopied={ isOutputCopied }
						onCopy={ () =>
							onCopyJson( stepOutputCopyKey, step.output )
						}
					/>
				</div>
			) }
		</details>
	);
} );

function StepLoopActionRow( { diagnostics, onNavigateLoopMismatch } ) {
	if ( ! Array.isArray( diagnostics ) || diagnostics.length === 0 ) {
		return null;
	}

	const unresolved = diagnostics.filter( ( d ) => ! d.isResolved );
	if ( unresolved.length === 0 ) {
		return (
			<p className="baton-console__inline-resolved" role="status">
				{ __(
					'Loop setting updated — run the workflow again to verify.',
					'baton'
				) }
			</p>
		);
	}

	if ( typeof onNavigateLoopMismatch !== 'function' ) {
		return null;
	}

	const multipleFilters =
		unresolved.filter( ( d ) => d.kind === 'mapping' ).length > 1;

	return (
		<div className="baton-console__step-loop-actions">
			{ unresolved.map( ( diag ) => {
				let label;
				if ( diag.kind === 'mapping' ) {
					label =
						multipleFilters && diag.upstreamStepNumber > 0
							? sprintf(
									/* translators: %d: 1-based upstream step number */
									__(
										'Update data filter from Step %d →',
										'baton'
									),
									diag.upstreamStepNumber
								)
							: __( 'Update data filter →', 'baton' );
				} else {
					label = __( 'Update step input →', 'baton' );
				}

				return (
					<Button
						key={ diag.key }
						variant="secondary"
						size="small"
						onClick={ () => onNavigateLoopMismatch( diag ) }
					>
						{ label }
					</Button>
				);
			} ) }
		</div>
	);
}

const RunOutputPane = memo( function RunOutputPaneInner( {
	running,
	runReport,
	runError,
	steps,
	edges,
	abilities,
	onClearRun,
	onSelectStepIndex,
	onNavigateLoopMismatch,
} ) {
	const { copiedKey, copyWithFeedback, resetCopied } = useCopyFeedback();
	// Persist user-toggled open/closed state per step across re-runs so an
	// expanded step stays open when the user re-runs with new input, while
	// untouched passing steps stay collapsed and lazily unmounted.
	const [ openStepsMap, setOpenStepsMap ] = useState( () => ( {} ) );

	useEffect( () => {
		resetCopied();
	}, [ runReport, runError, resetCopied ] );

	const handleToggleStepOpen = useCallback( ( stepKey, nextOpen ) => {
		setOpenStepsMap( ( prev ) =>
			prev[ stepKey ] === nextOpen
				? prev
				: { ...prev, [ stepKey ]: nextOpen }
		);
	}, [] );

	const handleClear = useCallback( () => {
		setOpenStepsMap( {} );
		onClearRun?.();
	}, [ onClearRun ] );

	const handleCopyTrace = useCallback( () => {
		const payload = runReport
			? stringifyJson( runReport )
			: stringifyJson( { error: runError } );
		copyWithFeedback( 'trace', payload );
	}, [ runReport, runError, copyWithFeedback ] );

	const handleCopyJson = useCallback(
		( key, value ) => {
			if ( value === undefined ) {
				return;
			}
			copyWithFeedback( key, stringifyJson( value ) );
		},
		[ copyWithFeedback ]
	);

	const reportSteps = useMemo(
		() => ( Array.isArray( runReport?.steps ) ? runReport.steps : [] ),
		[ runReport ]
	);

	const loopDiagnostics = useMemo(
		() =>
			extractRunLoopFailureDiagnostics( {
				runReport,
				steps,
				edges,
				abilities,
			} ),
		[ runReport, steps, edges, abilities ]
	);

	return (
		<div className="baton-console__run-output">
			<div className="baton-console__pane-head">
				<span className="baton-console__pane-title">
					{ __( 'Execution Output', 'baton' ) }
				</span>
				{ ( runReport || runError ) && (
					<div className="baton-console__pane-actions">
						<button
							type="button"
							className="baton-console__pane-btn"
							onClick={ handleCopyTrace }
						>
							{ copiedKey === 'trace'
								? __( 'Copied', 'baton' )
								: __( 'Copy full trace', 'baton' ) }
						</button>
						<button
							type="button"
							className="baton-console__pane-btn is-destructive"
							onClick={ handleClear }
						>
							{ __( 'Clear', 'baton' ) }
						</button>
					</div>
				) }
			</div>

			<div className="baton-console__output-body">
				{ running && (
					<div className="baton-console__loading">
						<Spinner />
						<span>{ __( 'Running workflow…', 'baton' ) }</span>
					</div>
				) }

				{ ! running && runError && (
					<Notice status="error" isDismissible={ false }>
						{ runError }
					</Notice>
				) }

				{ ! running && ! runError && ! runReport && (
					<p className="baton-console__placeholder">
						{ __(
							'Run the workflow to inspect step-by-step inputs, outputs, warnings, and canvas status badges.',
							'baton'
						) }
					</p>
				) }

				{ ! running && runReport && (
					<div className="baton-console__trace">
						<div
							className={ `baton-console__summary ${
								runReport.success ? 'is-ok' : 'is-fail'
							}` }
						>
							<strong>
								{ runReport.success
									? __(
											'Workflow completed successfully.',
											'baton'
										)
									: __( 'Workflow failed.', 'baton' ) }
							</strong>
							{ runReport.run_id && (
								<code className="baton-console__run-id">
									{ runReport.run_id }
								</code>
							) }
							{ runReport.error && (
								<span className="baton-console__summary-err">
									{ runReport.error }
								</span>
							) }
						</div>

						{ reportSteps.map( ( step, idx ) => {
							const stepIdx = Number( step?.index ?? idx );
							const stepKey = step?.step_id || `idx-${ idx }`;
							const isOpen = Object.prototype.hasOwnProperty.call(
								openStepsMap,
								stepKey
							)
								? Boolean( openStepsMap[ stepKey ] )
								: ! step?.success;
							const stepLoopDiagnostics =
								! step?.success && loopDiagnostics.length > 0
									? loopDiagnostics.filter(
											( d ) =>
												d.targetStepIndex === stepIdx ||
												( step?.step_id &&
													d.targetNodeId ===
														step.step_id )
										)
									: EMPTY_DIAGNOSTICS;
							return (
								<ConsoleStepTraceItem
									key={ `trace-${ stepKey }` }
									step={ step }
									idx={ idx }
									stepKey={ stepKey }
									isOpen={ isOpen }
									onToggleOpen={ handleToggleStepOpen }
									copiedKey={ copiedKey }
									stepLoopDiagnostics={ stepLoopDiagnostics }
									onCopyJson={ handleCopyJson }
									onSelectStepIndex={ onSelectStepIndex }
									onNavigateLoopMismatch={
										onNavigateLoopMismatch
									}
								/>
							);
						} ) }
					</div>
				) }
			</div>
		</div>
	);
} );

const RunConsoleTab = memo( function RunConsoleTabInner( {
	postId,
	isDirty,
	initialInput,
	steps,
	edges,
	abilities,
	running,
	runReport,
	runError,
	onRun,
	onClearRun,
	onSelectStepIndex,
	onNavigateLoopMismatch,
} ) {
	const [ overrideText, setOverrideText ] = useState( () =>
		stringifyJson( initialInput || {} )
	);
	const [ overrideDirty, setOverrideDirty ] = useState( false );
	const [ jsonError, setJsonError ] = useState( '' );

	// Keep the test input synced to workflow initialInput until the user types
	// an explicit per-run override.
	useEffect( () => {
		if ( ! overrideDirty ) {
			setOverrideText( stringifyJson( initialInput || {} ) );
			setJsonError( '' );
		}
	}, [ initialInput, overrideDirty ] );

	const handleRunClick = () => {
		if ( ! overrideText.trim() ) {
			setJsonError( '' );
			onRun( { initialInputOverride: {} } );
			return;
		}
		try {
			const parsed = JSON.parse( overrideText );
			if (
				! parsed ||
				typeof parsed !== 'object' ||
				Array.isArray( parsed )
			) {
				setJsonError(
					__(
						'Test input must be a JSON object (e.g. {"key": "value"}).',
						'baton'
					)
				);
				return;
			}
			setJsonError( '' );
			onRun( { initialInputOverride: parsed } );
		} catch {
			setJsonError(
				__( 'Test input must be valid JSON before running.', 'baton' )
			);
		}
	};

	const handleResetOverride = () => {
		setOverrideDirty( false );
		setOverrideText( stringifyJson( initialInput || {} ) );
		setJsonError( '' );
	};

	return (
		<div className="baton-console__run-split">
			<div className="baton-console__run-input">
				<div className="baton-console__pane-head">
					<span className="baton-console__pane-title">
						{ __( 'Test Input Override (JSON)', 'baton' ) }
					</span>
					{ overrideDirty && (
						<button
							type="button"
							className="baton-console__link-btn"
							onClick={ handleResetOverride }
						>
							{ __( 'Reset to workflow input', 'baton' ) }
						</button>
					) }
				</div>
				<textarea
					className="baton-console__textarea"
					rows={ 5 }
					value={ overrideText }
					aria-label={ __( 'Test input JSON override', 'baton' ) }
					onChange={ ( event ) => {
						setOverrideText( event.target.value );
						setOverrideDirty( true );
						setJsonError( '' );
					} }
				/>
				{ jsonError && (
					<p className="baton-console__inline-err">{ jsonError }</p>
				) }
				<div className="baton-console__run-actions">
					<Button
						variant="primary"
						size="compact"
						disabled={ running }
						onClick={ handleRunClick }
					>
						{ running && __( 'Running…', 'baton' ) }
						{ ! running &&
							( isDirty || ! postId ) &&
							__( 'Save & Run', 'baton' ) }
						{ ! running &&
							! isDirty &&
							postId > 0 &&
							__( 'Run Workflow', 'baton' ) }
					</Button>
					<span className="baton-console__run-hint">
						{ __(
							'Overrides initial_input for this test run only.',
							'baton'
						) }
					</span>
				</div>
			</div>

			<RunOutputPane
				running={ running }
				runReport={ runReport }
				runError={ runError }
				steps={ steps }
				edges={ edges }
				abilities={ abilities }
				onClearRun={ onClearRun }
				onSelectStepIndex={ onSelectStepIndex }
				onNavigateLoopMismatch={ onNavigateLoopMismatch }
			/>
		</div>
	);
} );

function ConsoleDrawer( {
	open,
	onToggleOpen,
	activeTab,
	onTabChange,
	postId,
	isDirty,
	initialInput,
	steps = [],
	edges = null,
	abilities = [],
	viewerUrl,
	restNonce,
	running,
	runReport,
	runError,
	runVersion,
	onRun,
	onClearRun,
	onSelectStepIndex,
	onNavigateLoopMismatch,
	statusLeft,
	statusRight,
} ) {
	const registeredTabs = useConsoleTabs();
	const [ height, setHeight ] = useState( DEFAULT_DRAWER_HEIGHT );
	const heightRef = useRef( DEFAULT_DRAWER_HEIGHT );
	const bodyRef = useRef( null );
	const resizeCleanupRef = useRef( null );

	useEffect( () => {
		return () => {
			resizeCleanupRef.current?.();
		};
	}, [] );

	const handleResizePointerDown = useCallback( ( event ) => {
		if ( event.button !== 0 ) {
			return;
		}
		const startY = event.clientY;
		const startHeight = heightRef.current;
		resizeCleanupRef.current?.();
		resizeCleanupRef.current = bindDrag(
			event.currentTarget,
			event.nativeEvent,
			{
				threshold: 1,
				onMove: ( { y } ) => {
					const next = Math.min(
						MAX_DRAWER_HEIGHT,
						Math.max(
							MIN_DRAWER_HEIGHT,
							startHeight + ( startY - y )
						)
					);
					heightRef.current = next;
					if ( bodyRef.current ) {
						bodyRef.current.style.height = `${ next }px`;
					}
				},
				onEnd: () => {
					resizeCleanupRef.current = null;
					setHeight( heightRef.current );
				},
			}
		);
	}, [] );

	const allTabs = [
		{
			id: 'run',
			label: __( 'Run', 'baton' ),
		},
		...registeredTabs,
	];

	const resolvedTab = allTabs.some( ( tab ) => tab.id === activeTab )
		? activeTab
		: 'run';
	const activeRegistered = registeredTabs.find(
		( tab ) => tab.id === resolvedTab
	);

	let statusBadge = null;
	if ( running ) {
		statusBadge = (
			<span className="baton-console__status-pill is-running">
				{ __( 'Running…', 'baton' ) }
			</span>
		);
	} else if ( runError ) {
		statusBadge = (
			<span className="baton-console__status-pill is-fail">
				{ __( 'Run error', 'baton' ) }
			</span>
		);
	} else if ( runReport ) {
		statusBadge = (
			<span
				className={ `baton-console__status-pill ${
					runReport.success ? 'is-ok' : 'is-fail'
				}` }
			>
				{ runReport.success
					? __( 'Last run passed', 'baton' )
					: __( 'Last run failed', 'baton' ) }
			</span>
		);
	}

	const ActiveTabComponent =
		activeRegistered && typeof activeRegistered.render === 'function'
			? activeRegistered.render
			: null;

	const handleBarClick = ( event ) => {
		if ( event.target.closest( 'button, a, input, select, textarea' ) ) {
			return;
		}
		onToggleOpen();
	};

	return (
		<section
			id="aw-run-panel"
			className={ `baton-console${ open ? ' is-open' : '' }` }
			aria-label={ __( 'Workflow console', 'baton' ) }
		>
			{ open && (
				<div
					className="baton-console__resize-handle"
					role="separator"
					aria-orientation="horizontal"
					aria-label={ __( 'Resize console drawer', 'baton' ) }
					onPointerDown={ handleResizePointerDown }
				/>
			) }

			{ /* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- Keyboard toggle is provided by the nested Console button and Ctrl+` shortcut */ }
			<div className="baton-console__bar" onClick={ handleBarClick }>
				<div className="baton-console__bar-left">
					<button
						type="button"
						className="baton-console__toggle"
						aria-expanded={ open }
						onClick={ onToggleOpen }
						title={ __( 'Toggle console (Ctrl+`)', 'baton' ) }
					>
						<span aria-hidden="true">{ open ? '▾' : '▸' }</span>
						<span>{ __( 'Console', 'baton' ) }</span>
					</button>

					{ open ? (
						<div
							className="baton-console__tabs"
							role="tablist"
							aria-label={ __( 'Console tabs', 'baton' ) }
						>
							{ allTabs.map( ( tab ) => (
								<button
									key={ tab.id }
									type="button"
									role="tab"
									aria-selected={ resolvedTab === tab.id }
									className={ `baton-console__tab${
										resolvedTab === tab.id
											? ' is-active'
											: ''
									}` }
									onClick={ () => onTabChange( tab.id ) }
								>
									{ tab.label }
								</button>
							) ) }
						</div>
					) : (
						<>
							{ statusBadge }
							{ statusLeft }
						</>
					) }
				</div>

				<div className="baton-console__bar-right">
					{ statusRight }
					{ open && (
						<button
							type="button"
							className="baton-console__close"
							aria-label={ __( 'Collapse console', 'baton' ) }
							onClick={ onToggleOpen }
						>
							×
						</button>
					) }
				</div>
			</div>

			{ open && (
				<div
					ref={ bodyRef }
					className="baton-console__body"
					style={ { height: `${ height }px` } }
				>
					{ 'run' === resolvedTab && (
						<RunConsoleTab
							postId={ postId }
							isDirty={ isDirty }
							initialInput={ initialInput }
							steps={ steps }
							edges={ edges }
							abilities={ abilities }
							running={ running }
							runReport={ runReport }
							runError={ runError }
							onRun={ onRun }
							onClearRun={ onClearRun }
							onSelectStepIndex={ onSelectStepIndex }
							onNavigateLoopMismatch={ onNavigateLoopMismatch }
						/>
					) }

					{ ActiveTabComponent && (
						<ActiveTabComponent
							key={ activeRegistered.id }
							postId={ postId }
							viewerUrl={ viewerUrl }
							restNonce={ restNonce }
							runVersion={ runVersion }
							runReport={ runReport }
						/>
					) }
				</div>
			) }
		</section>
	);
}

export default memo( ConsoleDrawer );
