/**
 * Freeform node-canvas view powered by @ui-sdk/core headless primitives
 * and rendered with @wordpress/element + @wordpress/components.
 *
 * Compact scannable canvas nodes pair with the Studio's contextual right
 * Inspector:
 * - Pan/zoom/pinch/fit via createViewport (wheel, Space+drag, middle-click)
 * - Freeform single & multi-node drag + snap guides + Alt+Arrows via createMove
 * - Freeform non-linear port-to-port wiring (+ keyboard wiring) via createConnect
 * - Marquee multi-selection via createLasso (Select tool or Shift+drag)
 * - Drag-to-canvas ability library via bindDrag + bindDragPreview
 * - Canvas undo/redo via createUndoStack + matchesShortcut
 */

import {
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { __, _n, sprintf } from '@wordpress/i18n';
import {
	announce,
	bindDrag,
	bindDragPreview,
	createUndoStack,
	dragThreshold,
	matchesShortcut,
} from '@ui-sdk/core';
import {
	applyAbilityChange,
	connectorSummary,
	defaultLoopContainer,
	defaultLoopId,
	defaultStep,
	defaultStepId,
	getAbility,
	getAbilitySafetyBadgeKeys,
	groupAbilitiesByCategory,
	isLoopContainer,
} from './utils';
import { AbilityAnnotationBadges } from './components';
import {
	defaultLinearEdges,
	getCycleBlockingNodeIds,
	isNonLinearGraph,
	mappingsForEdge,
	normalizeEdges,
	pruneOrphanedMappings,
	resolveLayout,
	resolveStepNodeIds,
	wouldCreateCycle,
} from './graph';
import {
	buildWorkflowGraphIndex,
	extractRunLoopFailureDiagnostics,
	getLoopPathMismatch,
	validateStepInputs,
} from './schema-form-utils';
import {
	DEFAULT_NODE_HEIGHT,
	DEFAULT_NODE_WIDTH,
	GRID_STEP,
	INPUT_NODE_WIDTH,
	autoArrangeGraph,
	computeBezierEdge,
	createCanvasEngine,
	getNodeSize,
	normalizeConnection,
	parsePortKey,
} from './canvas-engine';

const INTERACTIVE_SELECTOR =
	'button, input, select, textarea, label, a[href], [data-port], [data-no-drag]';

function isTypingTarget( target ) {
	if ( ! target || ! target.closest ) {
		return false;
	}
	return Boolean(
		target.closest(
			'input, textarea, select, [contenteditable="true"], [contenteditable=""]'
		)
	);
}

function hasStaticInput( input ) {
	if ( input === null || input === undefined || input === '' ) {
		return false;
	}
	if ( typeof input === 'object' ) {
		return Object.keys( input ).length > 0;
	}
	return true;
}

function initialInputSummary( initialInput ) {
	if ( ! initialInput || typeof initialInput !== 'object' ) {
		return '{}';
	}
	const keys = Object.keys( initialInput );
	if ( ! keys.length ) {
		return '{}';
	}
	if ( keys.length <= 2 ) {
		return `{ ${ keys.join( ', ' ) } }`;
	}
	return sprintf(
		/* translators: %d: number of keys in initial_input */
		__( '%d keys', 'baton' ),
		keys.length
	);
}

function RunBadge( { runStep } ) {
	const warnings = Array.isArray( runStep.warnings ) ? runStep.warnings : [];
	let state = 'error';
	if ( runStep.success ) {
		state = warnings.length ? 'warn' : 'ok';
	}
	const glyph = { ok: '✓', warn: '!', error: '✗' }[ state ];
	let title = runStep.error || '';
	if ( ! title && warnings.length ) {
		title = warnings.join( ' ' );
	}

	return (
		<span
			className={ `baton-node__run-badge baton-run-badge--${ state }` }
			title={ title }
		>
			{ glyph }
		</span>
	);
}

function ValidationBadge( { title } ) {
	if ( ! title ) {
		return null;
	}

	return (
		<span
			className="baton-node__run-badge baton-run-badge--prewarn"
			title={ title }
			aria-label={ title }
		>
			!
		</span>
	);
}

const PortHandle = memo( function PortHandleInner( {
	portKey,
	side,
	label,
	roleState,
	registerPort,
	onPointerDown,
	onKeyDown,
	onClick,
} ) {
	const refCallback = useCallback(
		( el ) => registerPort( portKey, el ),
		[ portKey, registerPort ]
	);

	return (
		<button
			ref={ refCallback }
			type="button"
			className={ `baton-canvas-port baton-canvas-port--${ side }` }
			data-port={ portKey }
			data-connect={ roleState || undefined }
			aria-label={ label }
			title={ label }
			onPointerDown={ ( event ) => onPointerDown( event, portKey ) }
			onKeyDown={ ( event ) => onKeyDown( event, portKey ) }
			onClick={ onClick }
		>
			<span className="baton-canvas-port__dot" aria-hidden="true" />
		</button>
	);
} );

const CanvasEdgePath = memo( function CanvasEdgePathInner( {
	edgeId,
	path,
	isSelected,
	hasLoopMismatch,
	causedRunFailure,
	onSelectEdge,
} ) {
	let edgeStateClass = '';
	if ( causedRunFailure ) {
		edgeStateClass = ' is-loop-fail';
	} else if ( hasLoopMismatch ) {
		edgeStateClass = ' is-loop-mismatch';
	}
	return (
		<g
			className={ `baton-freeform__edge${
				isSelected ? ' is-selected' : ''
			}${ edgeStateClass }` }
		>
			<path
				d={ path }
				className="baton-freeform__edge-hit"
				onClick={ ( event ) => {
					event.stopPropagation();
					onSelectEdge( edgeId );
				} }
			/>
			<path
				d={ path }
				className="baton-freeform__edge-path"
				markerEnd={
					isSelected
						? 'url(#baton-arrow-active)'
						: 'url(#baton-arrow)'
				}
			/>
		</g>
	);
} );

const CanvasEdgeLabel = memo( function CanvasEdgeLabelInner( {
	edgeId,
	labelX,
	labelY,
	summary,
	isSelected,
	hasLoopMismatch,
	causedRunFailure,
	onSelectEdge,
	onDeleteEdge,
} ) {
	let chipStateClass = '';
	if ( causedRunFailure ) {
		chipStateClass = ' baton-edge-chip--fail';
	} else if ( hasLoopMismatch ) {
		chipStateClass = ' baton-edge-chip--warn';
	}
	return (
		<div
			className={ `baton-freeform__edge-chip-wrap${
				isSelected ? ' is-selected' : ''
			}` }
			style={ {
				transform: `translate(-50%, -50%) translate3d(${ labelX }px, ${ labelY }px, 0)`,
			} }
		>
			<button
				type="button"
				className={ `baton-edge-chip${
					summary ? '' : ' baton-edge-chip--empty'
				}${ chipStateClass }` }
				title={
					causedRunFailure || hasLoopMismatch
						? __(
								'Open filter to update for upstream loop',
								'baton'
							)
						: undefined
				}
				onClick={ ( event ) => {
					event.stopPropagation();
					onSelectEdge( edgeId );
				} }
			>
				{ causedRunFailure || hasLoopMismatch
					? `! ${ summary || __( 'Update for loop', 'baton' ) }`
					: summary || __( '+ Data filter', 'baton' ) }
			</button>
			<button
				type="button"
				className="baton-freeform__edge-delete"
				aria-label={ __( 'Disconnect edge', 'baton' ) }
				title={ __( 'Disconnect wire', 'baton' ) }
				onClick={ ( event ) => {
					event.stopPropagation();
					onDeleteEdge( edgeId );
				} }
			>
				×
			</button>
		</div>
	);
} );

const CanvasInputNode = memo( function CanvasInputNodeInner( {
	baseX,
	baseY,
	dragDx,
	dragDy,
	isSelected,
	isDragging,
	outRole,
	initialInput,
	nodeRef,
	registerPort,
	onNodePointerDown,
	onRequestInspector,
	onNodeKeyDown,
	onPortPointerDown,
	onPortKeyDown,
	onPortClick,
} ) {
	const style = {
		left: `${ baseX }px`,
		top: `${ baseY }px`,
		width: `${ INPUT_NODE_WIDTH }px`,
	};
	if ( isDragging && ( dragDx !== 0 || dragDy !== 0 ) ) {
		style.transform = `translate3d(${ dragDx }px, ${ dragDy }px, 0)`;
	}

	return (
		/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Draggable freeform node with keyboard nudging */
		<div
			ref={ nodeRef }
			data-node-id="input"
			tabIndex={ 0 }
			role="group"
			aria-label={ __( 'Workflow input node', 'baton' ) }
			className={ `baton-compact-node baton-compact-node--input${
				isSelected ? ' is-selected' : ''
			}${ isDragging ? ' is-dragging' : '' }` }
			style={ style }
			onPointerDown={ ( event ) => onNodePointerDown( event, 'input' ) }
			onDoubleClick={ () => onRequestInspector?.() }
			onKeyDown={ ( event ) => onNodeKeyDown( event, 'input' ) }
		>
			<div className="baton-compact-node__top">
				<span className="baton-compact-node__kicker">
					{ __( 'Trigger / Input', 'baton' ) }
				</span>
			</div>
			<div className="baton-compact-node__title">
				{ __( 'Workflow input', 'baton' ) }
			</div>
			<code className="baton-compact-node__slug">
				{ `initial_input · ${ initialInputSummary( initialInput ) }` }
			</code>
			<PortHandle
				portKey="input:out"
				side="out"
				label={ __(
					'Connect from Workflow input output port',
					'baton'
				) }
				roleState={ outRole }
				registerPort={ registerPort }
				onPointerDown={ onPortPointerDown }
				onKeyDown={ onPortKeyDown }
				onClick={ onPortClick }
			/>
		</div>
	);
} );

const CanvasStepNode = memo( function CanvasStepNodeInner( {
	nodeId,
	stepIndex,
	step,
	ability,
	baseX,
	baseY,
	dragDx,
	dragDy,
	isSelected,
	isDragging,
	inRole,
	outRole,
	runStep,
	missingCount,
	firstMissingPath,
	missingPathsStr,
	loopMismatchKind,
	nodeRef,
	registerPort,
	onNodePointerDown,
	onRequestInspector,
	onNodeKeyDown,
	onPortPointerDown,
	onPortKeyDown,
	onPortClick,
} ) {
	const hasInput = hasStaticInput( step.input );
	const hasLoop = Boolean( step.loop?.field );
	const filterCount = ( step.input_mappings || [] ).length;
	const hasMissing = missingCount > 0;
	const hasLoopMismatch = Boolean( loopMismatchKind );
	const hasAnnotationBadge = getAbilitySafetyBadgeKeys( ability ).length > 0;
	const missingTooltip = hasMissing
		? sprintf(
				/* translators: %s: comma-separated list of missing required input paths */
				__( 'Missing required input: %s', 'baton' ),
				missingPathsStr
			)
		: '';
	let loopMismatchTooltip = '';
	if ( loopMismatchKind === 'both' ) {
		loopMismatchTooltip = __(
			'An upstream step’s loop changed — open the data filter or step to update it.',
			'baton'
		);
	} else if ( loopMismatchKind === 'missing' ) {
		loopMismatchTooltip = __(
			'An upstream step loops — open the data filter or step to choose the first item or each iteration.',
			'baton'
		);
	} else if ( loopMismatchKind === 'stale' ) {
		loopMismatchTooltip = __(
			'An upstream step no longer loops — open the data filter or step to use its single result.',
			'baton'
		);
	}

	const style = {
		left: `${ baseX }px`,
		top: `${ baseY }px`,
		width: `${ DEFAULT_NODE_WIDTH }px`,
	};
	if ( isDragging && ( dragDx !== 0 || dragDy !== 0 ) ) {
		style.transform = `translate3d(${ dragDx }px, ${ dragDy }px, 0)`;
	}

	return (
		/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Draggable freeform node with keyboard nudging */
		<div
			ref={ nodeRef }
			data-node-id={ nodeId }
			tabIndex={ 0 }
			role="group"
			aria-label={
				ability?.label ||
				sprintf(
					/* translators: %d: 1-based step number */
					__( 'Step %d', 'baton' ),
					stepIndex + 1
				)
			}
			className={ `baton-compact-node baton-compact-node--ability${
				isSelected ? ' is-selected' : ''
			}${ isDragging ? ' is-dragging' : '' }${
				hasMissing && ! runStep ? ' has-missing-input' : ''
			}` }
			style={ style }
			onPointerDown={ ( event ) => onNodePointerDown( event, nodeId ) }
			onDoubleClick={ () => onRequestInspector?.() }
			onKeyDown={ ( event ) => onNodeKeyDown( event, nodeId ) }
		>
			<PortHandle
				portKey={ `${ nodeId }:in` }
				side="in"
				label={ sprintf(
					/* translators: %d: 1-based step number */
					__( 'Step %d input port', 'baton' ),
					stepIndex + 1
				) }
				roleState={ inRole }
				registerPort={ registerPort }
				onPointerDown={ onPortPointerDown }
				onKeyDown={ onPortKeyDown }
				onClick={ onPortClick }
			/>

			<div className="baton-compact-node__top">
				<span className="baton-compact-node__kicker">
					<span
						className="baton-freeform-node__grip"
						aria-hidden="true"
					>
						⋮⋮
					</span>
					{ sprintf(
						/* translators: %d: 1-based step number */
						__( 'Step %d', 'baton' ),
						stepIndex + 1
					) }
				</span>
				{ runStep ? (
					<RunBadge runStep={ runStep } />
				) : (
					<ValidationBadge title={ missingTooltip } />
				) }
			</div>

			<div
				className={ `baton-compact-node__title${
					ability ? '' : ' is-unset'
				}` }
			>
				{ ability?.label || __( 'Select an ability…', 'baton' ) }
			</div>

			{ step.ability && (
				<code className="baton-compact-node__slug">
					{ step.ability }
				</code>
			) }

			{ ( hasAnnotationBadge ||
				hasLoop ||
				hasInput ||
				filterCount > 0 ||
				hasMissing ||
				hasLoopMismatch ) && (
				<div className="baton-compact-node__meta">
					<AbilityAnnotationBadges
						ability={ ability }
						variant="chip"
						inline
					/>
					{ hasMissing && (
						<span
							className="baton-compact-node__chip baton-compact-node__chip--warn"
							title={ missingTooltip }
						>
							{ missingCount === 1
								? sprintf(
										/* translators: %s: missing required input path */
										__( 'Missing: %s', 'baton' ),
										firstMissingPath
									)
								: sprintf(
										/* translators: %d: count of missing required fields */
										_n(
											'%d required',
											'%d required',
											missingCount,
											'baton'
										),
										missingCount
									) }
						</span>
					) }
					{ hasLoopMismatch && (
						<span
							className="baton-compact-node__chip baton-compact-node__chip--warn"
							title={ loopMismatchTooltip }
						>
							{ __( 'Update for loop', 'baton' ) }
						</span>
					) }
					{ hasLoop && (
						<span className="baton-compact-node__chip baton-compact-node__chip--loop">
							{ __( '↻ Loop', 'baton' ) }
						</span>
					) }
					{ hasInput && (
						<span className="baton-compact-node__chip">
							{ __( 'Input', 'baton' ) }
						</span>
					) }
					{ filterCount > 0 && (
						<span className="baton-compact-node__chip baton-compact-node__chip--filter">
							{ sprintf(
								/* translators: %d: number of data filter mappings */
								__( '%d mapped', 'baton' ),
								filterCount
							) }
						</span>
					) }
				</div>
			) }

			<PortHandle
				portKey={ `${ nodeId }:out` }
				side="out"
				label={ sprintf(
					/* translators: %d: 1-based step number */
					__( 'Step %d output port', 'baton' ),
					stepIndex + 1
				) }
				roleState={ outRole }
				registerPort={ registerPort }
				onPointerDown={ onPortPointerDown }
				onKeyDown={ onPortKeyDown }
				onClick={ onPortClick }
			/>
		</div>
	);
} );

function formatCanvasLoopSource( loopCfg ) {
	if ( ! loopCfg || typeof loopCfg !== 'object' ) {
		return '$';
	}
	if ( loopCfg.source === 'static' ) {
		const count = Array.isArray( loopCfg.static )
			? loopCfg.static.length
			: 0;
		return sprintf(
			/* translators: %d: number of items */
			__( 'Static (%d)', 'baton' ),
			count
		);
	}
	return loopCfg.path || '$';
}

const CanvasLoopNode = memo( function CanvasLoopNodeInner( {
	nodeId,
	stepIndex,
	step,
	abilities,
	baseX,
	baseY,
	dragDx,
	dragDy,
	isSelected,
	isDragging,
	inRole,
	outRole,
	runStep,
	nodeRef,
	registerPort,
	onNodePointerDown,
	onRequestInspector,
	onNodeKeyDown,
	onPortPointerDown,
	onPortKeyDown,
	onPortClick,
	onSelectInnerStep,
	onSelectInnerEdge,
	onAddInnerStep,
	onRemoveInnerStep,
} ) {
	const innerSteps = useMemo(
		() => ( Array.isArray( step?.steps ) ? step.steps : [] ),
		[ step?.steps ]
	);
	const innerNodeIds = useMemo(
		() => resolveStepNodeIds( innerSteps ),
		[ innerSteps ]
	);
	const innerEdges = useMemo(
		() => normalizeEdges( step?.edges, innerNodeIds, 'loop' ),
		[ step?.edges, innerNodeIds ]
	);

	const title =
		step?.label ||
		sprintf(
			/* translators: %d: 1-based step number */
			__( 'Loop %d', 'baton' ),
			stepIndex + 1
		);
	const sourceLabel = formatCanvasLoopSource( step?.loop );

	return (
		// eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Canvas node handles drag/selection/keyboard nudging
		<div
			ref={ nodeRef }
			data-node-id={ nodeId }
			tabIndex={ 0 }
			role="group"
			aria-label={ sprintf(
				/* translators: 1: loop title, 2: inner step count */
				__( '%1$s loop container (%2$d steps)', 'baton' ),
				title,
				innerSteps.length
			) }
			className={ `baton-freeform__node baton-loop-node${
				isSelected ? ' is-selected' : ''
			}${ isDragging ? ' is-dragging' : '' }` }
			style={ {
				transform: `translate3d(${ baseX + dragDx }px, ${
					baseY + dragDy
				}px, 0)`,
			} }
			onPointerDown={ ( event ) => onNodePointerDown( event, nodeId ) }
			onDoubleClick={ () => onRequestInspector?.() }
			onKeyDown={ ( event ) => onNodeKeyDown( event, nodeId ) }
		>
			<PortHandle
				portKey={ `${ nodeId }:in` }
				side="in"
				label={ sprintf(
					/* translators: %s: loop title */
					__( '%s input port', 'baton' ),
					title
				) }
				roleState={ inRole }
				registerPort={ registerPort }
				onPointerDown={ onPortPointerDown }
				onKeyDown={ onPortKeyDown }
				onClick={ onPortClick }
			/>

			<div className="baton-loop-node__header">
				<div className="baton-loop-node__title-row">
					<span className="baton-loop-node__badge">
						{ __( '↻ Loop', 'baton' ) }
					</span>
					<strong className="baton-loop-node__title">
						{ title }
					</strong>
					{ runStep && <RunBadge runStep={ runStep } /> }
				</div>
				<div className="baton-loop-node__meta">
					<span className="baton-compact-node__chip baton-compact-node__chip--loop">
						{ sourceLabel }
					</span>
					<span className="baton-compact-node__chip">
						{ sprintf(
							/* translators: %d: number of inner steps */
							_n(
								'%d step',
								'%d steps',
								innerSteps.length,
								'baton'
							),
							innerSteps.length
						) }
					</span>
				</div>
			</div>

			<div className="baton-loop-node__body" data-no-drag="1">
				<div className="baton-loop-node__entry">
					<code>loop.item</code>
					<span>{ __( 'per item', 'baton' ) }</span>
				</div>

				{ innerSteps.length === 0 ? (
					<div className="baton-loop-node__empty">
						{ __( 'Drop or add a step inside', 'baton' ) }
					</div>
				) : (
					<div className="baton-loop-node__inner-list">
						{ innerSteps.map( ( innerStep, innerIdx ) => {
							const innerId = innerNodeIds[ innerIdx ];
							const innerAbility = getAbility(
								abilities,
								innerStep?.ability
							);
							const incomingForInner = innerEdges.filter(
								( e ) => e.target === innerId
							);
							const edgeSource =
								innerIdx === 0
									? 'loop'
									: innerNodeIds[ innerIdx - 1 ] || 'loop';
							const scopedMappings = mappingsForEdge(
								innerStep?.input_mappings,
								edgeSource,
								innerIdx,
								innerNodeIds,
								incomingForInner,
								'loop'
							);
							const filterLabel = connectorSummary(
								scopedMappings,
								innerAbility
							);

							return (
								<div
									key={ innerId || `inner-${ innerIdx }` }
									className="baton-loop-node__inner-slot"
								>
									<button
										type="button"
										className={ `baton-loop-node__filter-chip${
											filterLabel ? ' is-configured' : ''
										}` }
										onClick={ ( event ) => {
											event.stopPropagation();
											onSelectInnerEdge?.( {
												type: 'innerEdge',
												containerIndex: stepIndex,
												edgeId: `edge-${ edgeSource }-to-${ innerId }`,
												source: edgeSource,
												target: innerId,
												targetStepIndex: innerIdx,
											} );
										} }
									>
										{ filterLabel ||
											__( '+ Data filter', 'baton' ) }
									</button>

									<div
										className="baton-loop-node__inner-card"
										role="button"
										tabIndex={ 0 }
										onClick={ ( event ) => {
											event.stopPropagation();
											onSelectInnerStep?.(
												stepIndex,
												innerIdx
											);
										} }
										onKeyDown={ ( event ) => {
											if (
												event.key === 'Enter' ||
												event.key === ' '
											) {
												event.preventDefault();
												event.stopPropagation();
												onSelectInnerStep?.(
													stepIndex,
													innerIdx
												);
											}
										} }
									>
										<div className="baton-loop-node__inner-card-head">
											<span className="baton-loop-node__inner-index">
												{ innerIdx + 1 }
											</span>
											<span className="baton-loop-node__inner-title">
												{ innerAbility?.label ||
													innerStep?.ability ||
													__(
														'Choose an ability',
														'baton'
													) }
											</span>
											<button
												type="button"
												className="baton-loop-node__inner-remove"
												aria-label={ __(
													'Remove inner step',
													'baton'
												) }
												title={ __(
													'Remove step from loop',
													'baton'
												) }
												onClick={ ( event ) => {
													event.stopPropagation();
													onRemoveInnerStep?.(
														stepIndex,
														innerIdx
													);
												} }
											>
												×
											</button>
										</div>
										{ innerAbility?.slug && (
											<div className="baton-loop-node__inner-slug">
												{ innerAbility.slug }
											</div>
										) }
									</div>
								</div>
							);
						} ) }
					</div>
				) }

				<button
					type="button"
					className="baton-loop-node__add-btn"
					onClick={ ( event ) => {
						event.stopPropagation();
						onAddInnerStep?.( stepIndex );
					} }
				>
					{ __( '+ Add step', 'baton' ) }
				</button>
			</div>

			<PortHandle
				portKey={ `${ nodeId }:out` }
				side="out"
				label={ sprintf(
					/* translators: %s: loop title */
					__( '%s output port', 'baton' ),
					title
				) }
				roleState={ outRole }
				registerPort={ registerPort }
				onPointerDown={ onPortPointerDown }
				onKeyDown={ onPortKeyDown }
				onClick={ onPortClick }
			/>
		</div>
	);
} );

function AbilityPalette( {
	abilities,
	onDragAbilityStart,
	onQuickAddAbility,
	onQuickAddBlank,
	onQuickAddLoop,
	onClose,
} ) {
	const [ query, setQuery ] = useState( '' );
	const [ openGroups, setOpenGroups ] = useState( () => ( {} ) );

	const needle = query.trim().toLowerCase();

	const filtered = useMemo( () => {
		if ( ! needle ) {
			return abilities;
		}
		return abilities.filter(
			( ability ) =>
				ability.label?.toLowerCase().includes( needle ) ||
				ability.slug?.toLowerCase().includes( needle ) ||
				ability.category?.toLowerCase().includes( needle )
		);
	}, [ abilities, needle ] );

	const groups = useMemo(
		() => groupAbilitiesByCategory( filtered, __( 'Other', 'baton' ) ),
		[ filtered ]
	);

	const allExpanded =
		groups.length > 0 &&
		groups.every( ( group ) => Boolean( openGroups[ group.label ] ) );

	const toggleGroup = ( label ) => {
		setOpenGroups( ( prev ) => ( {
			...prev,
			[ label ]: ! prev[ label ],
		} ) );
	};

	const toggleAllGroups = () => {
		if ( allExpanded ) {
			setOpenGroups( {} );
			return;
		}
		const next = {};
		groups.forEach( ( group ) => {
			next[ group.label ] = true;
		} );
		setOpenGroups( next );
	};

	return (
		<aside
			className="baton-canvas-palette"
			aria-label={ __( 'Ability inserter', 'baton' ) }
		>
			<div className="baton-canvas-palette__header">
				<div className="baton-canvas-palette__heading">
					<strong className="baton-canvas-palette__title">
						{ __( 'Abilities', 'baton' ) }
					</strong>
					<span className="baton-canvas-palette__count">
						{ filtered.length }
					</span>
				</div>
				<button
					type="button"
					className="baton-canvas-palette__close"
					aria-label={ __( 'Close abilities panel', 'baton' ) }
					onClick={ onClose }
				>
					×
				</button>
			</div>
			<div className="baton-canvas-palette__search">
				<input
					type="search"
					className="baton-canvas-palette__search-input"
					value={ query }
					onChange={ ( event ) => setQuery( event.target.value ) }
					placeholder={ __( 'Filter abilities…', 'baton' ) }
					aria-label={ __( 'Filter abilities', 'baton' ) }
				/>
			</div>
			<div className="baton-canvas-palette__subbar">
				<span className="baton-canvas-palette__hint">
					{ __( 'Drag or click to add', 'baton' ) }
				</span>
				{ ! needle && groups.length > 1 && (
					<button
						type="button"
						className="baton-canvas-palette__expand-all"
						onClick={ toggleAllGroups }
					>
						{ allExpanded
							? __( 'Collapse all', 'baton' )
							: __( 'Expand all', 'baton' ) }
					</button>
				) }
			</div>
			<div className="baton-canvas-palette__list">
				<button
					type="button"
					className="baton-palette-item baton-palette-item--blank"
					onPointerDown={ ( event ) =>
						onDragAbilityStart( event, null )
					}
					onClick={ onQuickAddBlank }
					title={ __(
						'Add an empty step and pick an ability in the Inspector',
						'baton'
					) }
				>
					<span
						className="baton-palette-item__grip"
						aria-hidden="true"
					>
						⋮⋮
					</span>
					<span className="baton-palette-item__label">
						{ __( 'Blank step', 'baton' ) }
					</span>
				</button>

				<button
					type="button"
					className="baton-palette-item baton-palette-item--loop"
					onPointerDown={ ( event ) =>
						onDragAbilityStart( event, '__loop__' )
					}
					onClick={ onQuickAddLoop }
					title={ __(
						'Add a Loop Container that runs one or more inner steps per array item',
						'baton'
					) }
				>
					<span
						className="baton-palette-item__grip"
						aria-hidden="true"
					>
						↻
					</span>
					<span className="baton-palette-item__label">
						{ __( 'Loop Container', 'baton' ) }
					</span>
				</button>

				{ groups.map( ( group ) => {
					const isOpen =
						Boolean( needle ) ||
						Boolean( openGroups[ group.label ] );

					return (
						<div
							key={ group.label }
							className={ `baton-canvas-palette__group${
								isOpen ? ' is-open' : ''
							}` }
						>
							<button
								type="button"
								className="baton-canvas-palette__group-toggle"
								aria-expanded={ isOpen }
								onClick={ () => toggleGroup( group.label ) }
							>
								<span
									className="baton-canvas-palette__chevron"
									aria-hidden="true"
								>
									{ isOpen ? '▾' : '▸' }
								</span>
								<span className="baton-canvas-palette__group-name">
									{ group.label }
								</span>
								<span className="baton-canvas-palette__group-count">
									{ group.abilities.length }
								</span>
							</button>

							{ isOpen && (
								<div className="baton-canvas-palette__group-items">
									{ group.abilities.map( ( ability ) => {
										const tooltip = ability.description
											? `${ ability.label } (${ ability.slug }) — ${ ability.description }`
											: `${ ability.label } (${ ability.slug })`;

										return (
											<button
												key={ ability.slug }
												type="button"
												className="baton-palette-item"
												title={ tooltip }
												onPointerDown={ ( event ) =>
													onDragAbilityStart(
														event,
														ability
													)
												}
												onClick={ () =>
													onQuickAddAbility( ability )
												}
											>
												<span
													className="baton-palette-item__grip"
													aria-hidden="true"
												>
													⋮⋮
												</span>
												<span className="baton-palette-item__body">
													<span className="baton-palette-item__label">
														{ ability.label }
													</span>
													<AbilityAnnotationBadges
														ability={ ability }
														variant="mini"
														showOpenWorld
													/>
												</span>
											</button>
										);
									} ) }
								</div>
							) }
						</div>
					);
				} ) }

				{ ! groups.length && (
					<p className="baton-canvas-palette__empty">
						{ __( 'No matching abilities.', 'baton' ) }
					</p>
				) }
			</div>
		</aside>
	);
}

function NodeView( {
	abilities,
	steps,
	setSteps,
	edges,
	setEdges,
	savedLayout,
	initialInput,
	runReport,
	multiRootWarning = '',
	inserterOpen = false,
	toolMode = 'pan',
	snapEnabled = true,
	onCloseInserter,
	onSelectionChange,
	onRequestInspector,
	onAddInnerStep,
	onRemoveInnerStep,
	onLayoutChange,
	onMetaChange,
	onCycleBlocked,
	canvasActionsRef,
} ) {
	const workflowIndex = useMemo(
		() => buildWorkflowGraphIndex( steps, edges, abilities ),
		[ steps, edges, abilities ]
	);
	const stepNodeIds = workflowIndex.stepNodeIds;
	const allNodeIds = useMemo(
		() => [ 'input', ...stepNodeIds ],
		[ stepNodeIds ]
	);

	const [ positions, setPositions ] = useState( () => {
		const hasSaved =
			savedLayout &&
			typeof savedLayout === 'object' &&
			Object.keys( savedLayout ).length > 0;
		if ( hasSaved ) {
			return resolveLayout( steps, savedLayout );
		}
		return autoArrangeGraph( [ 'input', ...stepNodeIds ], edges, {} );
	} );

	const [ nodeSizes, setNodeSizes ] = useState( {} );
	const [ selectedIds, setSelectedIds ] = useState( [] );
	const [ selectedEdgeId, setSelectedEdgeId ] = useState( null );
	const [ paletteGhost, setPaletteGhost ] = useState( null );
	const [ undoMeta, setUndoMeta ] = useState( {
		canUndo: false,
		canRedo: false,
	} );
	const [ zoomPercent, setZoomPercent ] = useState( 100 );

	const surfaceRef = useRef( null );
	const worldRef = useRef( null );
	const resizeObserverRef = useRef( null );
	const observedNodesRef = useRef( new Map() );
	const nodeRefCallbacksRef = useRef( new Map() );
	const portElementsRef = useRef( new Map() );
	const prevConnectDraftRef = useRef( null );
	const connectCycleCacheRef = useRef( {
		fromKey: null,
		edges: null,
		blocked: null,
		edgeSet: null,
		side: null,
	} );
	const lastEmittedLayoutRef = useRef( '' );
	const lastEmittedSelRef = useRef( '' );
	const paletteDragCleanupRef = useRef( null );
	const hasFittedRef = useRef( false );

	const latestRef = useRef( {} );
	latestRef.current = {
		steps,
		stepNodeIds,
		allNodeIds,
		positions,
		edges,
		nodeSizes,
		selectedIds,
		snapEnabled,
		abilities,
		onCycleBlocked,
		onAddInnerStep,
	};

	const undoStackRef = useRef( null );
	if ( ! undoStackRef.current ) {
		undoStackRef.current = createUndoStack(
			{ steps, positions, edges },
			{ limit: 60 }
		);
	}
	const lastRecordedStepsRef = useRef( steps );
	const lastRecordedEdgesRef = useRef( edges );

	const syncUndoMeta = useCallback( () => {
		const stack = undoStackRef.current;
		if ( ! stack ) {
			return;
		}
		const canUndo = stack.canUndo();
		const canRedo = stack.canRedo();
		setUndoMeta( ( prev ) =>
			prev.canUndo === canUndo && prev.canRedo === canRedo
				? prev
				: { canUndo, canRedo }
		);
	}, [] );

	const recordHistory = useCallback(
		( snapshot, group ) => {
			const stack = undoStackRef.current;
			if ( ! stack ) {
				return;
			}
			lastRecordedStepsRef.current = snapshot.steps;
			lastRecordedEdgesRef.current = snapshot.edges;
			stack.record( snapshot, group ? { group } : undefined );
			syncUndoMeta();
		},
		[ syncUndoMeta ]
	);

	// Sync external mutations (Inspector / modal edits to steps or edges) into
	// the undo stack so undoing a subsequent canvas drag never reverts them.
	// Group consecutive config/typing edits to the same step structure so rapid
	// keystrokes coalesce into a single undo entry instead of flooding history.
	useEffect( () => {
		if (
			steps === lastRecordedStepsRef.current &&
			edges === lastRecordedEdgesRef.current
		) {
			return;
		}
		const prevSteps = lastRecordedStepsRef.current;
		const sameStructure =
			edges === lastRecordedEdgesRef.current &&
			Array.isArray( prevSteps ) &&
			prevSteps.length === steps.length &&
			steps.every( ( s, i ) => s?.id === prevSteps[ i ]?.id );
		recordHistory(
			{
				steps,
				positions: latestRef.current.positions,
				edges,
			},
			sameStructure ? 'step-edit' : undefined
		);
	}, [ steps, edges, recordHistory ] );

	// Emit normalized selection to the Studio Shell only when selection changes.
	useEffect( () => {
		if ( ! onSelectionChange ) {
			return;
		}
		let next = null;
		if ( selectedEdgeId ) {
			const edge = edges.find( ( e ) => e.id === selectedEdgeId );
			if ( edge ) {
				next = {
					type: 'edge',
					edgeId: edge.id,
					source: edge.source,
					target: edge.target,
					targetStepIndex: stepNodeIds.indexOf( edge.target ),
				};
			}
		} else if ( selectedIds.length === 1 ) {
			const id = selectedIds[ 0 ];
			if ( 'input' === id ) {
				next = { type: 'input', nodeId: 'input' };
			} else {
				const stepIndex = stepNodeIds.indexOf( id );
				if ( stepIndex >= 0 ) {
					next = { type: 'step', nodeId: id, stepIndex };
				}
			}
		}
		const key = next ? JSON.stringify( next ) : 'null';
		if ( key === lastEmittedSelRef.current ) {
			return;
		}
		lastEmittedSelRef.current = key;
		onSelectionChange( next );
	}, [ selectedIds, selectedEdgeId, edges, stepNodeIds, onSelectionChange ] );

	const engineRef = useRef( null );
	if ( ! engineRef.current ) {
		engineRef.current = createCanvasEngine( {
			initialViewport: { x: 48, y: 32, zoom: 1 },
			initialPositions: positions,
			getSurface: () => surfaceRef.current,
			getSizes: () => latestRef.current.nodeSizes,
			getSnapEnabled: () => latestRef.current.snapEnabled,
			getSelectedIds: () => latestRef.current.selectedIds,
			getMoveGroup: ( key ) => {
				const sel = latestRef.current.selectedIds;
				return sel.includes( key ) ? sel : [ key ];
			},
			getNodeLabel: ( key ) => {
				if ( 'input' === key ) {
					return __( 'Workflow input', 'baton' );
				}
				const idx = latestRef.current.stepNodeIds.indexOf( key );
				if ( idx < 0 ) {
					return key;
				}
				const step = latestRef.current.steps[ idx ];
				const ability = getAbility(
					latestRef.current.abilities,
					step?.ability
				);
				return (
					ability?.label ||
					sprintf(
						/* translators: %d: 1-based step number */
						__( 'Step %d', 'baton' ),
						idx + 1
					)
				);
			},
			getPortLabel: ( portKey ) => {
				const parsed = parsePortKey( portKey );
				if ( ! parsed ) {
					return portKey;
				}
				const sideLabel =
					'in' === parsed.side
						? __( 'input port', 'baton' )
						: __( 'output port', 'baton' );
				if ( 'input' === parsed.nodeId ) {
					return `${ __(
						'Workflow input',
						'baton'
					) } ${ sideLabel }`;
				}
				const idx = latestRef.current.stepNodeIds.indexOf(
					parsed.nodeId
				);
				const stepLabel =
					idx >= 0
						? sprintf(
								/* translators: %d: 1-based step number */
								__( 'Step %d', 'baton' ),
								idx + 1
							)
						: parsed.nodeId;
				return `${ stepLabel } ${ sideLabel }`;
			},
			canConnectPorts: ( fromKey, toKey ) => {
				const normalized = normalizeConnection( fromKey, toKey );
				if ( ! normalized || 'input' === normalized.target ) {
					return false;
				}
				const curEdges = latestRef.current.edges;
				let cache = connectCycleCacheRef.current;
				if ( cache.fromKey !== fromKey || cache.edges !== curEdges ) {
					const parsedFrom = parsePortKey( fromKey );
					const edgeSet = new Set();
					for ( let i = 0; i < curEdges.length; i += 1 ) {
						edgeSet.add(
							`${ curEdges[ i ].source }->${ curEdges[ i ].target }`
						);
					}
					cache = {
						fromKey,
						edges: curEdges,
						side: parsedFrom?.side || null,
						blocked: parsedFrom
							? getCycleBlockingNodeIds(
									curEdges,
									parsedFrom.nodeId,
									parsedFrom.side
								)
							: new Set(),
						edgeSet,
					};
					connectCycleCacheRef.current = cache;
				}
				if (
					cache.edgeSet.has(
						`${ normalized.source }->${ normalized.target }`
					)
				) {
					return false;
				}
				const otherNodeId =
					'out' === cache.side
						? normalized.target
						: normalized.source;
				return ! cache.blocked.has( otherNodeId );
			},
			onConnectPorts: ( fromKey, toKey ) => {
				const normalized = normalizeConnection( fromKey, toKey );
				if ( ! normalized || 'input' === normalized.target ) {
					return false;
				}
				const newEdge = {
					id: `edge-${ normalized.source }-to-${ normalized.target }`,
					source: normalized.source,
					target: normalized.target,
				};
				const nextEdges = [ ...latestRef.current.edges, newEdge ];
				setEdges( nextEdges );
				setSelectedEdgeId( newEdge.id );
				setSelectedIds( [] );
				recordHistory( {
					steps: latestRef.current.steps,
					positions: latestRef.current.positions,
					edges: nextEdges,
				} );
				return true;
			},
			onPositionsCommit: ( nextPositions, details ) => {
				setPositions( nextPositions );
				recordHistory(
					{
						steps: latestRef.current.steps,
						positions: nextPositions,
						edges: latestRef.current.edges,
					},
					'move-key' === details?.reason ? 'nudge' : undefined
				);
			},
			onSelectionChange: ( keys ) => {
				setSelectedIds( keys );
				setSelectedEdgeId( null );
			},
		} );
	}

	const engine = engineRef.current;
	const [ draftState, setDraftState ] = useState( () => {
		const initial = engine.store.get();
		return {
			moveDraft: initial.moveDraft,
			connectDraft: initial.connectDraft,
			lassoDraft: initial.lassoDraft,
		};
	} );

	const applyViewportToDom = useCallback( ( vp ) => {
		if ( ! vp ) {
			return;
		}
		const world = worldRef.current;
		if ( world ) {
			world.style.transform = `translate3d(${ vp.x }px, ${ vp.y }px, 0) scale(${ vp.zoom })`;
		}
		const surface = surfaceRef.current;
		if ( surface ) {
			const gridSize = Math.max( 8, 20 * vp.zoom );
			surface.style.backgroundPosition = `${ vp.x }px ${ vp.y }px`;
			surface.style.backgroundSize = `${ gridSize }px ${ gridSize }px`;
		}
	}, [] );

	useEffect( () => {
		applyViewportToDom( engine.store.get().viewport );
	}, [ engine, applyViewportToDom ] );

	useEffect( () => {
		let prev = engine.store.get();
		let draftRafId = 0;
		let pendingDraft = null;
		let zoomRafId = 0;
		let lastZoomPct = Math.round( ( prev.viewport?.zoom ?? 1 ) * 100 );

		const flushDraft = () => {
			draftRafId = 0;
			if ( pendingDraft ) {
				const nextDraft = pendingDraft;
				pendingDraft = null;
				setDraftState( nextDraft );
			}
		};

		const unsubscribe = engine.store.subscribe( ( next ) => {
			// Apply viewport pan/zoom directly to DOM so panning & zooming
			// trigger 0 React re-renders.
			if ( next.viewport !== prev.viewport ) {
				applyViewportToDom( next.viewport );
				const nextZoomPct = Math.round(
					( next.viewport?.zoom ?? 1 ) * 100
				);
				if ( nextZoomPct !== lastZoomPct ) {
					lastZoomPct = nextZoomPct;
					if ( ! zoomRafId ) {
						zoomRafId = window.requestAnimationFrame( () => {
							zoomRafId = 0;
							setZoomPercent( lastZoomPct );
						} );
					}
				}
			}

			const draftChanged =
				next.moveDraft !== prev.moveDraft ||
				next.connectDraft !== prev.connectDraft ||
				next.lassoDraft !== prev.lassoDraft;

			if ( draftChanged ) {
				const isLifecycleTransition =
					Boolean( next.moveDraft ) !== Boolean( prev.moveDraft ) ||
					Boolean( next.connectDraft ) !==
						Boolean( prev.connectDraft ) ||
					Boolean( next.lassoDraft ) !== Boolean( prev.lassoDraft ) ||
					next.connectDraft?.to !== prev.connectDraft?.to;

				const nextDraft = {
					moveDraft: next.moveDraft,
					connectDraft: next.connectDraft,
					lassoDraft: next.lassoDraft,
				};

				if ( isLifecycleTransition ) {
					if ( draftRafId ) {
						window.cancelAnimationFrame( draftRafId );
						draftRafId = 0;
					}
					pendingDraft = null;
					setDraftState( nextDraft );
				} else {
					pendingDraft = nextDraft;
					if ( ! draftRafId ) {
						draftRafId = window.requestAnimationFrame( flushDraft );
					}
				}
			}

			prev = next;
		} );

		return () => {
			if ( draftRafId ) {
				window.cancelAnimationFrame( draftRafId );
			}
			if ( zoomRafId ) {
				window.cancelAnimationFrame( zoomRafId );
			}
			unsubscribe();
			engine.destroy();
			paletteDragCleanupRef.current?.();
		};
	}, [ engine, applyViewportToDom ] );

	useEffect( () => {
		engine.syncPositions( positions );
	}, [ engine, positions ] );

	// Ensure newly-added steps get a position and prune stale positions/edges/selection.
	useEffect( () => {
		const validSet = new Set( allNodeIds );
		setPositions( ( prev ) => {
			let changed = false;
			const next = {};
			Object.keys( prev ).forEach( ( id ) => {
				if ( validSet.has( id ) ) {
					next[ id ] = prev[ id ];
				} else {
					changed = true;
				}
			} );
			if ( ! next.input ) {
				next.input = { x: 320, y: 48 };
				changed = true;
			}
			let maxY = next.input.y + getNodeSize( nodeSizes, 'input' ).height;
			Object.keys( next ).forEach( ( id ) => {
				const sz = getNodeSize( nodeSizes, id ).height;
				maxY = Math.max( maxY, next[ id ].y + sz );
			} );
			stepNodeIds.forEach( ( id ) => {
				if ( ! next[ id ] ) {
					next[ id ] = {
						x: next.input.x - 10,
						y: Math.round( ( maxY + 64 ) / GRID_STEP ) * GRID_STEP,
					};
					maxY = next[ id ].y + DEFAULT_NODE_HEIGHT;
					changed = true;
				}
			} );
			return changed ? next : prev;
		} );

		setEdges( ( prev ) => {
			const pruned = prev.filter(
				( edge ) =>
					validSet.has( edge.source ) && validSet.has( edge.target )
			);
			return pruned.length === prev.length ? prev : pruned;
		} );
		setSelectedIds( ( prev ) => {
			const kept = prev.filter( ( id ) => validSet.has( id ) );
			return kept.length === prev.length ? prev : kept;
		} );
	}, [ allNodeIds, stepNodeIds, nodeSizes, setEdges ] );

	// Sync clean layout map up to Shell state only when coordinates change.
	useEffect( () => {
		const clean = {};
		allNodeIds.forEach( ( id ) => {
			const pos = positions[ id ];
			if ( pos && Number.isFinite( pos.x ) && Number.isFinite( pos.y ) ) {
				clean[ id ] = {
					x: Math.round( pos.x * 100 ) / 100,
					y: Math.round( pos.y * 100 ) / 100,
				};
			}
		} );
		const serialized = JSON.stringify( clean );
		if ( serialized === lastEmittedLayoutRef.current ) {
			return;
		}
		lastEmittedLayoutRef.current = serialized;
		onLayoutChange?.( clean );
	}, [ positions, allNodeIds, onLayoutChange ] );

	// Bind non-passive wheel listener + Space/middle-click pan.
	useEffect( () => {
		const surface = surfaceRef.current;
		if ( ! surface ) {
			return undefined;
		}
		const handleWheel = ( event ) => engine.viewport.wheel( event );
		surface.addEventListener( 'wheel', handleWheel, { passive: false } );
		const unbindPan = engine.viewport.bindPan( surface );
		return () => {
			surface.removeEventListener( 'wheel', handleWheel );
			unbindPan();
		};
	}, [ engine ] );

	// Track live node dimensions in unscaled canvas units.
	useEffect( () => {
		if ( typeof window.ResizeObserver === 'undefined' ) {
			return undefined;
		}
		const observer = new window.ResizeObserver( ( entries ) => {
			setNodeSizes( ( prev ) => {
				let changed = false;
				const next = { ...prev };
				entries.forEach( ( entry ) => {
					const el = entry.target;
					const id = el.getAttribute( 'data-node-id' );
					if ( ! id ) {
						return;
					}
					const width = el.offsetWidth;
					const height = el.offsetHeight;
					if (
						width > 0 &&
						height > 0 &&
						( prev[ id ]?.width !== width ||
							prev[ id ]?.height !== height )
					) {
						next[ id ] = { width, height };
						changed = true;
					}
				} );
				return changed ? next : prev;
			} );
		} );
		resizeObserverRef.current = observer;
		observedNodesRef.current.forEach( ( el ) => observer.observe( el ) );
		return () => {
			observer.disconnect();
			resizeObserverRef.current = null;
		};
	}, [] );

	const fitCanvas = useCallback( () => {
		const curPositions = latestRef.current.positions;
		const curSizes = latestRef.current.nodeSizes;
		const ids = latestRef.current.allNodeIds;
		if ( ! ids.length ) {
			return;
		}
		let left = Infinity;
		let top = Infinity;
		let right = -Infinity;
		let bottom = -Infinity;

		ids.forEach( ( id ) => {
			const pos = curPositions[ id ];
			if ( ! pos ) {
				return;
			}
			const sz = getNodeSize( curSizes, id );
			left = Math.min( left, pos.x );
			top = Math.min( top, pos.y );
			right = Math.max( right, pos.x + sz.width );
			bottom = Math.max( bottom, pos.y + sz.height );
		} );

		if ( Number.isFinite( left ) ) {
			engine.viewport.fit(
				{ left, top, right, bottom },
				{ padding: 56, maxZoom: 1 }
			);
		}
	}, [ engine ] );

	useEffect( () => {
		if ( hasFittedRef.current ) {
			return undefined;
		}
		const raf = window.requestAnimationFrame( () => {
			hasFittedRef.current = true;
			fitCanvas();
		} );
		return () => window.cancelAnimationFrame( raf );
	}, [ fitCanvas ] );

	const registerNodeRef = useCallback(
		( nodeId, el ) => {
			engine.registerPart( 'node', nodeId, el );
			const prevEl = observedNodesRef.current.get( nodeId );
			if ( prevEl && prevEl !== el ) {
				resizeObserverRef.current?.unobserve( prevEl );
				observedNodesRef.current.delete( nodeId );
			}
			if ( el ) {
				observedNodesRef.current.set( nodeId, el );
				resizeObserverRef.current?.observe( el );
			}
		},
		[ engine ]
	);

	// Return a stable ref callback per nodeId so React never detaches and
	// re-attaches DOM refs across re-renders.
	const getNodeRef = useCallback(
		( nodeId ) => {
			let fn = nodeRefCallbacksRef.current.get( nodeId );
			if ( ! fn ) {
				fn = ( el ) => registerNodeRef( nodeId, el );
				nodeRefCallbacksRef.current.set( nodeId, fn );
			}
			return fn;
		},
		[ registerNodeRef ]
	);

	const registerPortRef = useCallback(
		( portKey, el ) => {
			engine.registerPart( 'port', portKey, el );
			if ( el ) {
				portElementsRef.current.set( portKey, el );
			} else {
				portElementsRef.current.delete( portKey );
			}
		},
		[ engine ]
	);

	const applyUndoSnapshot = useCallback(
		( snapshot ) => {
			if ( ! snapshot ) {
				return;
			}
			lastRecordedStepsRef.current = snapshot.steps;
			lastRecordedEdgesRef.current = snapshot.edges;
			setSteps( snapshot.steps );
			setPositions( snapshot.positions );
			setEdges( snapshot.edges );
			setSelectedEdgeId( null );
			syncUndoMeta();
		},
		[ setSteps, setEdges, syncUndoMeta ]
	);

	const handleUndo = useCallback( () => {
		const prev = undoStackRef.current?.undo();
		if ( prev ) {
			applyUndoSnapshot( prev );
			announce( __( 'Undid canvas change.', 'baton' ) );
		}
	}, [ applyUndoSnapshot ] );

	const handleRedo = useCallback( () => {
		const next = undoStackRef.current?.redo();
		if ( next ) {
			applyUndoSnapshot( next );
			announce( __( 'Redid canvas change.', 'baton' ) );
		}
	}, [ applyUndoSnapshot ] );

	const addStepAtPosition = useCallback(
		( ability, point, autoConnectFrom ) => {
			let newStep;
			if ( ability === '__loop__' ) {
				const src =
					autoConnectFrom && autoConnectFrom !== 'input'
						? 'previous'
						: 'initial';
				newStep = defaultLoopContainer( src, '$' );
			} else {
				const base = defaultStep();
				newStep = ability
					? applyAbilityChange( base, ability.slug, abilities )
					: base;
			}
			const snap = latestRef.current.snapEnabled;
			const placed = {
				x: snap
					? Math.round( point.x / GRID_STEP ) * GRID_STEP
					: Math.round( point.x ),
				y: snap
					? Math.round( point.y / GRID_STEP ) * GRID_STEP
					: Math.round( point.y ),
			};
			const nextSteps = [ ...latestRef.current.steps, newStep ];
			const nextPositions = {
				...latestRef.current.positions,
				[ newStep.id ]: placed,
			};
			let nextEdges = latestRef.current.edges;
			if ( autoConnectFrom ) {
				nextEdges = [
					...nextEdges,
					{
						id: `edge-${ autoConnectFrom }-to-${ newStep.id }`,
						source: autoConnectFrom,
						target: newStep.id,
					},
				];
			}
			setSteps( nextSteps );
			setPositions( nextPositions );
			setEdges( nextEdges );
			setSelectedIds( [ newStep.id ] );
			setSelectedEdgeId( null );
			recordHistory( {
				steps: nextSteps,
				positions: nextPositions,
				edges: nextEdges,
			} );
			let announcement = __( 'Added blank step to canvas.', 'baton' );
			if ( ability === '__loop__' ) {
				announcement = __( 'Added Loop Container to canvas.', 'baton' );
			} else if ( ability ) {
				announcement = sprintf(
					/* translators: %s: ability label */
					__( 'Added %s step to canvas.', 'baton' ),
					ability.label
				);
			}
			announce( announcement );
		},
		[ abilities, setSteps, setEdges, recordHistory ]
	);

	const handleQuickAdd = useCallback(
		( ability ) => {
			const sel = latestRef.current.selectedIds;
			const curPositions = latestRef.current.positions;
			const curSizes = latestRef.current.nodeSizes;
			const ids = latestRef.current.allNodeIds;

			let anchorId = sel.length === 1 ? sel[ 0 ] : null;
			if ( ! anchorId ) {
				let lowestY = -Infinity;
				ids.forEach( ( id ) => {
					const pos = curPositions[ id ];
					if ( pos && pos.y >= lowestY ) {
						lowestY = pos.y;
						anchorId = id;
					}
				} );
			}
			const anchorPos = curPositions[ anchorId ] || { x: 280, y: 64 };
			const anchorSize = getNodeSize( curSizes, anchorId );

			const siblingCount = latestRef.current.edges.filter(
				( edge ) => edge.source === anchorId
			).length;

			const point = {
				x:
					anchorPos.x +
					( anchorSize.width - DEFAULT_NODE_WIDTH ) / 2 +
					siblingCount * 48,
				y: anchorPos.y + anchorSize.height + 72,
			};

			addStepAtPosition(
				ability,
				point,
				sel.length === 1 ? anchorId : null
			);
		},
		[ addStepAtPosition ]
	);

	const handleDuplicateStep = useCallback(
		( stepIndex ) => {
			const sourceStep = latestRef.current.steps[ stepIndex ];
			const sourceId = latestRef.current.stepNodeIds[ stepIndex ];
			if ( ! sourceStep || ! sourceId ) {
				return;
			}
			let clone;
			if ( isLoopContainer( sourceStep ) ) {
				const oldToNew = new Map();
				const clonedInner = ( sourceStep.steps || [] ).map(
					( inner ) => {
						const newId = defaultStepId();
						if ( inner?.id ) {
							oldToNew.set( inner.id, newId );
						}
						return { ...inner, id: newId };
					}
				);
				const clonedInnerEdges = Array.isArray( sourceStep.edges )
					? sourceStep.edges.map( ( e ) => ( {
							source: oldToNew.get( e.source ) || e.source,
							target: oldToNew.get( e.target ) || e.target,
						} ) )
					: defaultLinearEdges(
							resolveStepNodeIds( clonedInner ),
							'loop'
						);
				clone = {
					...sourceStep,
					id: defaultLoopId(),
					loop: sourceStep.loop
						? { ...sourceStep.loop }
						: { source: 'previous', path: '$' },
					steps: clonedInner,
					edges: clonedInnerEdges,
				};
			} else {
				clone = {
					...sourceStep,
					id: defaultStepId(),
					input_mappings: [],
				};
			}
			const sourcePos = latestRef.current.positions[ sourceId ] || {
				x: 160,
				y: 160,
			};
			const nextSteps = [ ...latestRef.current.steps, clone ];
			const nextPositions = {
				...latestRef.current.positions,
				[ clone.id ]: {
					x: sourcePos.x + 48,
					y: sourcePos.y + 48,
				},
			};
			setSteps( nextSteps );
			setPositions( nextPositions );
			setSelectedIds( [ clone.id ] );
			setSelectedEdgeId( null );
			recordHistory( {
				steps: nextSteps,
				positions: nextPositions,
				edges: latestRef.current.edges,
			} );
		},
		[ setSteps, recordHistory ]
	);

	const handleRemoveStepIds = useCallback(
		( idsToRemove ) => {
			const removable = idsToRemove.filter( ( id ) => 'input' !== id );
			if ( ! removable.length ) {
				return;
			}
			const removeSet = new Set( removable );
			const curSteps = latestRef.current.steps;
			const curStepIds = latestRef.current.stepNodeIds;
			const keptSteps = curSteps.filter(
				( _, idx ) => ! removeSet.has( curStepIds[ idx ] )
			);
			let nextSteps;
			let nextEdges;
			if ( keptSteps.length ) {
				nextEdges = latestRef.current.edges.filter(
					( edge ) =>
						! removeSet.has( edge.source ) &&
						! removeSet.has( edge.target )
				);
				const nextStepIds = resolveStepNodeIds( keptSteps );
				nextSteps = pruneOrphanedMappings(
					keptSteps,
					nextStepIds,
					nextEdges
				);
			} else {
				const fresh = defaultStep();
				nextSteps = [ fresh ];
				nextEdges = defaultLinearEdges( [ fresh.id ] );
			}
			setSelectedIds( [] );
			setSelectedEdgeId( null );
			setSteps( nextSteps );
			setEdges( nextEdges );
			recordHistory( {
				steps: nextSteps,
				positions: latestRef.current.positions,
				edges: nextEdges,
			} );
		},
		[ setSteps, setEdges, recordHistory ]
	);

	const handleRemoveStepIndex = useCallback(
		( idx ) => {
			const id = latestRef.current.stepNodeIds[ idx ];
			if ( id ) {
				handleRemoveStepIds( [ id ] );
			}
		},
		[ handleRemoveStepIds ]
	);

	const handleDeleteEdge = useCallback(
		( edgeId ) => {
			const nextEdges = latestRef.current.edges.filter(
				( edge ) => edge.id !== edgeId
			);
			if ( nextEdges.length === latestRef.current.edges.length ) {
				return;
			}
			const nextSteps = pruneOrphanedMappings(
				latestRef.current.steps,
				latestRef.current.stepNodeIds,
				nextEdges
			);
			setEdges( nextEdges );
			if ( nextSteps !== latestRef.current.steps ) {
				setSteps( nextSteps );
			}
			if ( selectedEdgeId === edgeId ) {
				setSelectedEdgeId( null );
			}
			recordHistory( {
				steps: nextSteps,
				positions: latestRef.current.positions,
				edges: nextEdges,
			} );
		},
		[ selectedEdgeId, setSteps, setEdges, recordHistory ]
	);

	const handleAutoArrange = useCallback( () => {
		const arranged = autoArrangeGraph(
			latestRef.current.allNodeIds,
			latestRef.current.edges,
			latestRef.current.nodeSizes
		);
		setPositions( arranged );
		recordHistory( {
			steps: latestRef.current.steps,
			positions: arranged,
			edges: latestRef.current.edges,
		} );
		window.requestAnimationFrame( () => fitCanvas() );
	}, [ recordHistory, fitCanvas ] );

	const selectStepIndex = useCallback(
		( idx ) => {
			const id = latestRef.current.stepNodeIds[ idx ];
			if ( ! id ) {
				return;
			}
			setSelectedIds( [ id ] );
			setSelectedEdgeId( null );
			onRequestInspector?.();
		},
		[ onRequestInspector ]
	);

	const selectEdge = useCallback(
		( sourceId, targetId ) => {
			const edge = ( latestRef.current.edges || [] ).find(
				( e ) => e.source === sourceId && e.target === targetId
			);
			if ( ! edge ) {
				return false;
			}
			setSelectedIds( [] );
			setSelectedEdgeId( edge.id );
			onRequestInspector?.();
			return true;
		},
		[ onRequestInspector ]
	);

	// Expose imperative canvas actions to the Studio Shell, Inspector, and Console.
	useEffect( () => {
		if ( ! canvasActionsRef ) {
			return;
		}
		canvasActionsRef.current = {
			duplicateStep: handleDuplicateStep,
			removeStepIndex: handleRemoveStepIndex,
			disconnectEdge: handleDeleteEdge,
			selectStepIndex,
			selectEdge,
			undo: handleUndo,
			redo: handleRedo,
			autoArrange: handleAutoArrange,
			addBlankStep: () => handleQuickAdd( null ),
			addLoopContainer: () => handleQuickAdd( '__loop__' ),
			zoomIn: () => engine.viewport.zoomBy( 1.18 ),
			zoomOut: () => engine.viewport.zoomBy( 0.85 ),
			zoomReset: () => engine.viewport.zoomTo( 1 ),
			fit: fitCanvas,
		};
	}, [
		canvasActionsRef,
		handleDuplicateStep,
		handleRemoveStepIndex,
		handleDeleteEdge,
		selectStepIndex,
		selectEdge,
		handleUndo,
		handleRedo,
		handleAutoArrange,
		handleQuickAdd,
		engine,
		fitCanvas,
	] );

	// Drag an ability from the left Inserter onto any (x, y) on the canvas.
	const handlePaletteDragStart = useCallback(
		( event, ability ) => {
			if ( event.button !== 0 ) {
				return;
			}
			const itemEl = event.currentTarget;
			const startX = event.clientX;
			const startY = event.clientY;
			let preview = null;

			const clientPointToCanvas = ( x, y ) => {
				const surface = surfaceRef.current;
				if ( ! surface ) {
					return null;
				}
				const box = surface.getBoundingClientRect();
				if (
					x < box.left ||
					x > box.right ||
					y < box.top ||
					y > box.bottom
				) {
					return null;
				}
				return engine.viewport.toCanvas( x, y );
			};

			paletteDragCleanupRef.current?.();
			paletteDragCleanupRef.current = bindDrag(
				itemEl,
				event.nativeEvent,
				{
					threshold: dragThreshold,
					cancelOnEscape: true,
					onStart: () => {
						preview = bindDragPreview( itemEl, {
							x: startX,
							y: startY,
						} );
						preview.el.classList.add(
							'baton-palette-drag-preview'
						);
					},
					onMove: ( { x, y } ) => {
						preview?.move( x, y );
						const canvasPt = clientPointToCanvas( x, y );
						if ( canvasPt ) {
							const snap = latestRef.current.snapEnabled;
							const rawX = canvasPt.x - DEFAULT_NODE_WIDTH / 2;
							const rawY = canvasPt.y - DEFAULT_NODE_HEIGHT / 2;
							setPaletteGhost( {
								x: snap
									? Math.round( rawX / GRID_STEP ) * GRID_STEP
									: rawX,
								y: snap
									? Math.round( rawY / GRID_STEP ) * GRID_STEP
									: rawY,
								label:
									ability === '__loop__'
										? __( 'Loop Container', 'baton' )
										: ability?.label ||
											__( 'Blank step', 'baton' ),
							} );
						} else {
							setPaletteGhost( null );
						}
					},
					onEnd: ( endEvent, canceled ) => {
						preview?.remove();
						preview = null;
						setPaletteGhost( null );
						paletteDragCleanupRef.current = null;
						if ( canceled ) {
							return;
						}
						const canvasPt = clientPointToCanvas(
							endEvent.clientX,
							endEvent.clientY
						);
						if ( ! canvasPt ) {
							return;
						}
						// Dropping a regular ability directly onto a Loop
						// Container frame adds it inside that container.
						const addInnerStep = latestRef.current.onAddInnerStep;
						if (
							ability !== '__loop__' &&
							typeof addInnerStep === 'function'
						) {
							const curSteps = latestRef.current.steps || [];
							const curIds = latestRef.current.stepNodeIds || [];
							const curPos = latestRef.current.positions || {};
							const curSizes = latestRef.current.nodeSizes || {};
							for ( let i = 0; i < curSteps.length; i += 1 ) {
								if ( ! isLoopContainer( curSteps[ i ] ) ) {
									continue;
								}
								const cId = curIds[ i ];
								const pos = curPos[ cId ];
								if ( ! pos ) {
									continue;
								}
								const sz = getNodeSize( curSizes, cId );
								if (
									canvasPt.x >= pos.x &&
									canvasPt.x <= pos.x + sz.width &&
									canvasPt.y >= pos.y &&
									canvasPt.y <= pos.y + sz.height
								) {
									addInnerStep( i, ability?.slug || '' );
									return;
								}
							}
						}
						addStepAtPosition(
							ability,
							{
								x: canvasPt.x - DEFAULT_NODE_WIDTH / 2,
								y: canvasPt.y - DEFAULT_NODE_HEIGHT / 2,
							},
							null
						);
					},
				}
			);
		},
		[ engine, addStepAtPosition ]
	);

	const handleSurfacePointerDown = useCallback(
		( event ) => {
			if (
				event.target !== event.currentTarget &&
				! event.target.hasAttribute( 'data-canvas-backdrop' )
			) {
				return;
			}
			surfaceRef.current?.focus( { preventScroll: true } );
			if ( event.shiftKey || 'select' === toolMode ) {
				engine.lasso.pointerdown(
					event.nativeEvent,
					surfaceRef.current
				);
			} else {
				engine.viewport.pointerdown( event.nativeEvent );
			}
		},
		[ engine, toolMode ]
	);

	const handleSurfaceClick = useCallback( ( event ) => {
		if (
			event.target === event.currentTarget ||
			event.target.hasAttribute( 'data-canvas-backdrop' )
		) {
			setSelectedIds( [] );
			setSelectedEdgeId( null );
		}
	}, [] );

	const handleNodePointerDown = useCallback(
		( event, nodeId ) => {
			if ( event.button !== 0 ) {
				return;
			}
			if ( event.target.closest( INTERACTIVE_SELECTOR ) ) {
				return;
			}
			event.stopPropagation();

			if ( event.shiftKey ) {
				setSelectedIds( ( prev ) =>
					prev.includes( nodeId )
						? prev.filter( ( id ) => id !== nodeId )
						: [ ...prev, nodeId ]
				);
			} else if ( ! latestRef.current.selectedIds.includes( nodeId ) ) {
				setSelectedIds( [ nodeId ] );
			}
			setSelectedEdgeId( null );

			engine.move.pointerdown(
				event.nativeEvent,
				nodeId,
				event.currentTarget
			);
		},
		[ engine ]
	);

	const handleNodeKeyDown = useCallback(
		( event, nodeId ) => {
			if ( isTypingTarget( event.target ) ) {
				return;
			}
			if ( engine.connect.active() ) {
				event.stopPropagation();
				engine.connect.keydown( event.nativeEvent );
				return;
			}
			if ( engine.move.keydown( event.nativeEvent, nodeId ) ) {
				return;
			}
			if ( 'Enter' === event.key || ' ' === event.key ) {
				if ( event.target === event.currentTarget ) {
					event.preventDefault();
					setSelectedIds( [ nodeId ] );
					setSelectedEdgeId( null );
					onRequestInspector?.();
				}
			}
		},
		[ engine, onRequestInspector ]
	);

	const handlePortPointerDown = useCallback(
		( event, portKey ) => {
			event.stopPropagation();
			engine.connect.pointerdown(
				event.nativeEvent,
				portKey,
				event.currentTarget
			);
		},
		[ engine ]
	);

	const handlePortKeyDown = useCallback(
		( event, portKey ) => {
			if ( engine.connect.active() ) {
				event.stopPropagation();
				engine.connect.keydown( event.nativeEvent );
				return;
			}
			if ( 'Enter' === event.key || ' ' === event.key ) {
				event.preventDefault();
				event.stopPropagation();
				const started = engine.connect.start( portKey );
				if ( ! started ) {
					// Check if any port was excluded solely due to creating a cycle.
					let blockedByCycle = false;
					portElementsRef.current.forEach( ( _, candidateKey ) => {
						const normalized = normalizeConnection(
							portKey,
							candidateKey
						);
						if (
							normalized &&
							'input' !== normalized.target &&
							wouldCreateCycle(
								latestRef.current.edges,
								normalized.source,
								normalized.target
							)
						) {
							blockedByCycle = true;
						}
					} );
					if ( blockedByCycle ) {
						announce(
							__(
								'Cannot connect: available ports would create a cycle.',
								'baton'
							),
							{ priority: 'assertive' }
						);
						latestRef.current.onCycleBlocked?.();
					}
				}
			}
		},
		[ engine ]
	);

	const handlePortClick = useCallback( ( event ) => {
		event.stopPropagation();
	}, [] );

	const handleCanvasKeyDown = useCallback(
		( event ) => {
			if ( isTypingTarget( event.target ) ) {
				return;
			}
			if ( engine.connect.active() ) {
				if ( engine.connect.keydown( event.nativeEvent ) ) {
					return;
				}
			}
			if (
				matchesShortcut( event.nativeEvent, 'mod+shift+z' ) ||
				matchesShortcut( event.nativeEvent, 'ctrl+y' )
			) {
				event.preventDefault();
				handleRedo();
				return;
			}
			if ( matchesShortcut( event.nativeEvent, 'mod+z' ) ) {
				event.preventDefault();
				handleUndo();
				return;
			}
			if ( 'Escape' === event.key ) {
				setSelectedIds( [] );
				setSelectedEdgeId( null );
				return;
			}
			if ( 'Delete' === event.key || 'Backspace' === event.key ) {
				if ( selectedEdgeId ) {
					event.preventDefault();
					handleDeleteEdge( selectedEdgeId );
					return;
				}
				const deletable = latestRef.current.selectedIds.filter(
					( id ) => 'input' !== id
				);
				if ( deletable.length ) {
					event.preventDefault();
					handleRemoveStepIds( deletable );
					return;
				}
			}
			engine.viewport.keydown( event.nativeEvent );
		},
		[
			engine,
			handleRedo,
			handleUndo,
			selectedEdgeId,
			handleDeleteEdge,
			handleRemoveStepIds,
		]
	);

	const { moveDraft, connectDraft, lassoDraft } = draftState;

	// Notify the user when they drop a dragged wire near a port that was
	// rejected solely because it would create a cycle.
	useEffect( () => {
		const prev = prevConnectDraftRef.current;
		prevConnectDraftRef.current = connectDraft;
		if ( ! prev || connectDraft || prev.to || prev.keyboard ) {
			return;
		}
		const currentZoom = engine.store.get().viewport?.zoom ?? 1;
		const radius = 34 / Math.max( currentZoom, 0.35 );
		let hitCyclePort = false;
		portElementsRef.current.forEach( ( el, candidateKey ) => {
			if ( hitCyclePort || candidateKey === prev.from ) {
				return;
			}
			const normalized = normalizeConnection( prev.from, candidateKey );
			if ( ! normalized || 'input' === normalized.target ) {
				return;
			}
			if (
				! wouldCreateCycle(
					latestRef.current.edges,
					normalized.source,
					normalized.target
				)
			) {
				return;
			}
			const box = el.getBoundingClientRect();
			const pt = engine.viewport.toCanvas(
				box.left + box.width / 2,
				box.top + box.height / 2
			);
			const dist = Math.hypot( pt.x - prev.x, pt.y - prev.y );
			if ( dist <= radius ) {
				hitCyclePort = true;
			}
		} );
		if ( hitCyclePort ) {
			announce(
				__(
					'Cannot connect: this wire would create a cycle.',
					'baton'
				),
				{ priority: 'assertive' }
			);
			latestRef.current.onCycleBlocked?.();
		}
	}, [ connectDraft, engine ] );

	const selectedIdSet = useMemo(
		() => new Set( selectedIds ),
		[ selectedIds ]
	);

	const movedKeySet = useMemo(
		() => ( moveDraft?.keys?.length ? new Set( moveDraft.keys ) : null ),
		[ moveDraft ]
	);

	const handleSelectEdge = useCallback(
		( edgeId ) => {
			setSelectedEdgeId( edgeId );
			setSelectedIds( [] );
			onRequestInspector?.();
		},
		[ onRequestInspector ]
	);

	const runStepLookup = useMemo( () => {
		const byId = new Map();
		const byIndex = new Map();
		const reportSteps = runReport?.steps || [];
		for ( let i = 0; i < reportSteps.length; i += 1 ) {
			const rs = reportSteps[ i ];
			if ( ! rs ) {
				continue;
			}
			if ( rs.step_id && ! byId.has( rs.step_id ) ) {
				byId.set( rs.step_id, rs );
			}
			const idx = Number( rs.index );
			if ( Number.isInteger( idx ) && ! byIndex.has( idx ) ) {
				byIndex.set( idx, rs );
			}
		}
		return { byId, byIndex };
	}, [ runReport ] );

	// Precompute per-step validations strictly from workflow data — never
	// invalidated by pan, zoom, drag, lasso, or wire-connect drafts.
	const stepValidations = useMemo( () => {
		const graphContext = { precomputed: workflowIndex };
		return steps.map( ( step, stepIndex ) => {
			const ability = workflowIndex.abilitiesByStep[ stepIndex ];
			return validateStepInputs( step, ability, stepIndex, graphContext );
		} );
	}, [ steps, workflowIndex ] );

	// Precompute static edge metadata strictly from workflow data — never
	// invalidated by pan, zoom, drag, lasso, or wire-connect drafts.
	const staticEdgeMeta = useMemo( () => {
		const failedLoopEdgePairs = new Set();
		extractRunLoopFailureDiagnostics( {
			runReport,
			steps,
			edges,
			abilities,
			precomputed: workflowIndex,
		} ).forEach( ( diag ) => {
			if (
				diag.kind === 'mapping' &&
				! diag.isResolved &&
				diag.upstreamNodeId &&
				diag.targetNodeId
			) {
				failedLoopEdgePairs.add(
					`${ diag.upstreamNodeId }->${ diag.targetNodeId }`
				);
			}
		} );

		const stepIndexByNodeId = workflowIndex.stepIndexById;

		return edges.map( ( edge ) => {
			const targetStepIndex = stepIndexByNodeId.has( edge.target )
				? stepIndexByNodeId.get( edge.target )
				: -1;
			const targetStep =
				targetStepIndex >= 0 ? steps[ targetStepIndex ] : null;
			const targetAbility =
				targetStepIndex >= 0
					? workflowIndex.abilitiesByStep[ targetStepIndex ]
					: null;
			const incomingForTarget =
				workflowIndex.incomingByTarget.get( edge.target ) || [];
			const scopedMappings = targetStep
				? mappingsForEdge(
						targetStep.input_mappings,
						edge.source,
						targetStepIndex,
						stepNodeIds,
						incomingForTarget
					)
				: [];
			const targetIsLoop = isLoopContainer( targetStep );
			let summary = '';
			if ( targetIsLoop ) {
				summary = sprintf(
					/* translators: %s: loop source path */
					__( 'Loop: %s', 'baton' ),
					formatCanvasLoopSource( targetStep.loop )
				);
			} else if ( targetStep ) {
				summary = connectorSummary( scopedMappings, targetAbility );
			}

			const sourceStepIndex =
				'input' !== edge.source && stepIndexByNodeId.has( edge.source )
					? stepIndexByNodeId.get( edge.source )
					: -1;
			const sourceStep =
				sourceStepIndex >= 0 ? steps[ sourceStepIndex ] : null;
			const sourceAbility =
				sourceStepIndex >= 0
					? workflowIndex.abilitiesByStep[ sourceStepIndex ]
					: null;
			const sourceLoops = Boolean( sourceStep?.loop?.field );
			const hasLoopMismatch =
				sourceStepIndex >= 0 &&
				scopedMappings.some( ( row ) =>
					Boolean(
						getLoopPathMismatch(
							row.path,
							sourceLoops,
							sourceAbility
						)
					)
				);
			const causedRunFailure = failedLoopEdgePairs.has(
				`${ edge.source }->${ edge.target }`
			);

			return {
				...edge,
				targetStepIndex,
				summary,
				hasLoopMismatch,
				causedRunFailure,
			};
		} );
	}, [ edges, stepNodeIds, steps, abilities, runReport, workflowIndex ] );

	// Compute base edge geometry from committed positions & sizes (stable
	// during drag, connect, lasso, pan, and zoom).
	const baseRenderedEdges = useMemo( () => {
		const getBaseAnchor = ( nodeId, side ) => {
			const pos = positions[ nodeId ] || { x: 40, y: 40 };
			const sz = getNodeSize( nodeSizes, nodeId );
			return {
				x: pos.x + sz.width / 2,
				y: 'in' === side ? pos.y : pos.y + sz.height,
			};
		};
		return staticEdgeMeta.map( ( meta ) => {
			const start = getBaseAnchor( meta.source, 'out' );
			const end = getBaseAnchor( meta.target, 'in' );
			const { path, labelX, labelY } = computeBezierEdge(
				start,
				end,
				'down'
			);
			return {
				...meta,
				path,
				labelX,
				labelY,
			};
		} );
	}, [ staticEdgeMeta, positions, nodeSizes ] );

	// During moveDraft, only recompute geometry for edges incident to moved
	// nodes; all other edges retain their exact object reference for React.memo.
	const renderedEdges = useMemo( () => {
		if ( ! movedKeySet || ! moveDraft ) {
			return baseRenderedEdges;
		}
		const dx = moveDraft.dx;
		const dy = moveDraft.dy;
		const getDraftAnchor = ( nodeId, side ) => {
			const base = positions[ nodeId ] || { x: 40, y: 40 };
			const sz = getNodeSize( nodeSizes, nodeId );
			const moved = movedKeySet.has( nodeId );
			return {
				x: base.x + ( moved ? dx : 0 ) + sz.width / 2,
				y:
					base.y +
					( moved ? dy : 0 ) +
					( 'in' === side ? 0 : sz.height ),
			};
		};
		return baseRenderedEdges.map( ( edge ) => {
			if (
				! movedKeySet.has( edge.source ) &&
				! movedKeySet.has( edge.target )
			) {
				return edge;
			}
			const start = getDraftAnchor( edge.source, 'out' );
			const end = getDraftAnchor( edge.target, 'in' );
			const { path, labelX, labelY } = computeBezierEdge(
				start,
				end,
				'down'
			);
			return {
				...edge,
				path,
				labelX,
				labelY,
			};
		} );
	}, [ baseRenderedEdges, movedKeySet, moveDraft, positions, nodeSizes ] );

	const draftWire = useMemo( () => {
		if ( ! connectDraft ) {
			return null;
		}
		const fromParsed = parsePortKey( connectDraft.from );
		if ( ! fromParsed ) {
			return null;
		}
		const base = positions[ fromParsed.nodeId ] || { x: 40, y: 40 };
		const sz = getNodeSize( nodeSizes, fromParsed.nodeId );
		const moved = Boolean( movedKeySet?.has( fromParsed.nodeId ) );
		const start = {
			x: base.x + ( moved ? moveDraft.dx : 0 ) + sz.width / 2,
			y:
				base.y +
				( moved ? moveDraft.dy : 0 ) +
				( 'in' === fromParsed.side ? 0 : sz.height ),
		};
		const end = { x: connectDraft.x, y: connectDraft.y };
		const dir = 'in' === fromParsed.side ? 'up' : 'down';
		const { path } = computeBezierEdge( start, end, dir );
		return {
			path,
			snapped: Boolean( connectDraft.to ),
		};
	}, [ connectDraft, positions, nodeSizes, movedKeySet, moveDraft ] );

	const nonLinear = useMemo(
		() => isNonLinearGraph( stepNodeIds, edges ),
		[ stepNodeIds, edges ]
	);

	useEffect( () => {
		onMetaChange?.( {
			edgeCount: edges.length,
			nonLinear,
			selectedCount: selectedIds.length,
			zoomPercent,
			canUndo: undoMeta.canUndo,
			canRedo: undoMeta.canRedo,
		} );
	}, [
		edges.length,
		nonLinear,
		selectedIds.length,
		zoomPercent,
		undoMeta.canUndo,
		undoMeta.canRedo,
		onMetaChange,
	] );

	const lassoStyle = lassoDraft
		? {
				left: `${ lassoDraft.left }px`,
				top: `${ lassoDraft.top }px`,
				width: `${ lassoDraft.right - lassoDraft.left }px`,
				height: `${ lassoDraft.bottom - lassoDraft.top }px`,
			}
		: null;

	const liveEngineState =
		connectDraft || lassoDraft ? engine.store.get() : null;
	const inputBasePos = positions.input || { x: 40, y: 40 };
	const inputIsDragging = Boolean( movedKeySet?.has( 'input' ) );
	const inputIsSelected =
		selectedIdSet.has( 'input' ) ||
		Boolean(
			lassoDraft && engine.lasso.touches( liveEngineState, 'input' )
		);
	const inputOutRole = connectDraft
		? engine.connect.role( liveEngineState, 'input:out' )
		: undefined;

	return (
		<div className="baton-studio-canvas-wrap">
			{ inserterOpen && (
				<AbilityPalette
					abilities={ abilities }
					onDragAbilityStart={ handlePaletteDragStart }
					onQuickAddAbility={ ( ability ) =>
						handleQuickAdd( ability )
					}
					onQuickAddBlank={ () => handleQuickAdd( null ) }
					onQuickAddLoop={ () => handleQuickAdd( '__loop__' ) }
					onClose={ onCloseInserter }
				/>
			) }

			<div className="baton-studio-canvas-stage">
				{ /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Canvas surface takes pointer/keyboard pan, zoom, and marquee selection */ }
				<div
					ref={ surfaceRef }
					className={ `baton-freeform__surface baton-freeform__surface--${ toolMode }${
						paletteGhost ? ' is-drop-active' : ''
					}` }
					tabIndex={ 0 }
					role="application"
					aria-label={ __( 'Freeform workflow canvas', 'baton' ) }
					onPointerDown={ handleSurfacePointerDown }
					onClick={ handleSurfaceClick }
					onKeyDown={ handleCanvasKeyDown }
				>
					<div
						ref={ worldRef }
						className="baton-freeform__world"
						data-canvas-backdrop="1"
					>
						<svg
							className="baton-freeform__edges"
							aria-hidden="true"
						>
							<defs>
								<marker
									id="baton-arrow"
									viewBox="0 0 10 10"
									refX="8"
									refY="5"
									markerWidth="6"
									markerHeight="6"
									orient="auto-start-reverse"
								>
									<path
										d="M 0 1.5 L 8.5 5 L 0 8.5 z"
										fill="#8c8f94"
									/>
								</marker>
								<marker
									id="baton-arrow-active"
									viewBox="0 0 10 10"
									refX="8"
									refY="5"
									markerWidth="6"
									markerHeight="6"
									orient="auto-start-reverse"
								>
									<path
										d="M 0 1.5 L 8.5 5 L 0 8.5 z"
										fill="#2271b1"
									/>
								</marker>
							</defs>

							{ renderedEdges.map( ( edge ) => (
								<CanvasEdgePath
									key={ edge.id }
									edgeId={ edge.id }
									path={ edge.path }
									isSelected={ selectedEdgeId === edge.id }
									hasLoopMismatch={ edge.hasLoopMismatch }
									causedRunFailure={ edge.causedRunFailure }
									onSelectEdge={ handleSelectEdge }
								/>
							) ) }

							{ draftWire && (
								<path
									d={ draftWire.path }
									className={ `baton-freeform__edge-draft${
										draftWire.snapped ? ' is-snapped' : ''
									}` }
									markerEnd="url(#baton-arrow-active)"
								/>
							) }

							{ ( moveDraft?.guides || [] ).map(
								( guide, idx ) => (
									<line
										key={ `guide-${ idx }` }
										x1={ guide.x1 }
										y1={ guide.y1 }
										x2={ guide.x2 }
										y2={ guide.y2 }
										className="baton-freeform__guide"
									/>
								)
							) }
						</svg>

						<div className="baton-freeform__edge-labels">
							{ renderedEdges.map( ( edge ) => (
								<CanvasEdgeLabel
									key={ `label-${ edge.id }` }
									edgeId={ edge.id }
									labelX={ edge.labelX }
									labelY={ edge.labelY }
									summary={ edge.summary }
									isSelected={ selectedEdgeId === edge.id }
									hasLoopMismatch={ edge.hasLoopMismatch }
									causedRunFailure={ edge.causedRunFailure }
									onSelectEdge={ handleSelectEdge }
									onDeleteEdge={ handleDeleteEdge }
								/>
							) ) }
						</div>

						{ paletteGhost && (
							<div
								className="baton-freeform__drop-ghost"
								style={ {
									left: `${ paletteGhost.x }px`,
									top: `${ paletteGhost.y }px`,
									width: `${ DEFAULT_NODE_WIDTH }px`,
									height: `${ DEFAULT_NODE_HEIGHT }px`,
								} }
								aria-hidden="true"
							>
								<span>{ paletteGhost.label }</span>
							</div>
						) }

						{ /* Compact Workflow input node */ }
						<CanvasInputNode
							baseX={ inputBasePos.x }
							baseY={ inputBasePos.y }
							dragDx={ inputIsDragging ? moveDraft.dx : 0 }
							dragDy={ inputIsDragging ? moveDraft.dy : 0 }
							isSelected={ inputIsSelected }
							isDragging={ inputIsDragging }
							outRole={ inputOutRole }
							initialInput={ initialInput }
							nodeRef={ getNodeRef( 'input' ) }
							registerPort={ registerPortRef }
							onNodePointerDown={ handleNodePointerDown }
							onRequestInspector={ onRequestInspector }
							onNodeKeyDown={ handleNodeKeyDown }
							onPortPointerDown={ handlePortPointerDown }
							onPortKeyDown={ handlePortKeyDown }
							onPortClick={ handlePortClick }
						/>

						{ /* Compact Ability step nodes */ }
						{ steps.map( ( step, stepIndex ) => {
							const nodeId = stepNodeIds[ stepIndex ];
							const basePos = positions[ nodeId ] || {
								x: 40,
								y: 40,
							};
							const isDragging = Boolean(
								movedKeySet?.has( nodeId )
							);
							const isSelected =
								selectedIdSet.has( nodeId ) ||
								Boolean(
									lassoDraft &&
									engine.lasso.touches(
										liveEngineState,
										nodeId
									)
								);
							const inRole = connectDraft
								? engine.connect.role(
										liveEngineState,
										`${ nodeId }:in`
									)
								: undefined;
							const outRole = connectDraft
								? engine.connect.role(
										liveEngineState,
										`${ nodeId }:out`
									)
								: undefined;
							const runStep =
								runStepLookup.byId.get( nodeId ) ||
								runStepLookup.byIndex.get( stepIndex ) ||
								null;

							const val = stepValidations[ stepIndex ];
							const missingArr = val?.missing || [];
							const missingCount = missingArr.length;
							const firstMissingPath =
								missingCount > 0 ? missingArr[ 0 ].path : '';
							const missingPathsStr =
								missingCount > 0
									? missingArr
											.map( ( m ) => m.path )
											.join( ', ' )
									: '';
							const lm = val?.loopMismatches || [];
							let loopMismatchKind = '';
							if ( lm.length > 0 ) {
								const hasMissingChoice = lm.some(
									( m ) => m.reason === 'missing_loop_prefix'
								);
								const hasStaleLoop = lm.some(
									( m ) => m.reason === 'stale_loop_prefix'
								);
								if ( hasMissingChoice && hasStaleLoop ) {
									loopMismatchKind = 'both';
								} else if ( hasMissingChoice ) {
									loopMismatchKind = 'missing';
								} else {
									loopMismatchKind = 'stale';
								}
							}

							if ( isLoopContainer( step ) ) {
								return (
									<CanvasLoopNode
										key={ nodeId }
										nodeId={ nodeId }
										stepIndex={ stepIndex }
										step={ step }
										abilities={ abilities }
										baseX={ basePos.x }
										baseY={ basePos.y }
										dragDx={ isDragging ? moveDraft.dx : 0 }
										dragDy={ isDragging ? moveDraft.dy : 0 }
										isSelected={ isSelected }
										isDragging={ isDragging }
										inRole={ inRole }
										outRole={ outRole }
										runStep={ runStep }
										nodeRef={ getNodeRef( nodeId ) }
										registerPort={ registerPortRef }
										onNodePointerDown={
											handleNodePointerDown
										}
										onRequestInspector={
											onRequestInspector
										}
										onNodeKeyDown={ handleNodeKeyDown }
										onPortPointerDown={
											handlePortPointerDown
										}
										onPortKeyDown={ handlePortKeyDown }
										onPortClick={ handlePortClick }
										onSelectInnerStep={ ( cIdx, iIdx ) => {
											setSelectedIds( [] );
											setSelectedEdgeId( null );
											onSelectionChange?.( {
												type: 'innerStep',
												containerIndex: cIdx,
												innerIndex: iIdx,
											} );
											onRequestInspector?.();
										} }
										onSelectInnerEdge={ ( edgeSel ) => {
											setSelectedIds( [] );
											setSelectedEdgeId( null );
											onSelectionChange?.( edgeSel );
											onRequestInspector?.();
										} }
										onAddInnerStep={ onAddInnerStep }
										onRemoveInnerStep={ onRemoveInnerStep }
									/>
								);
							}

							return (
								<CanvasStepNode
									key={ nodeId }
									nodeId={ nodeId }
									stepIndex={ stepIndex }
									step={ step }
									ability={
										workflowIndex.abilitiesByStep[
											stepIndex
										]
									}
									baseX={ basePos.x }
									baseY={ basePos.y }
									dragDx={ isDragging ? moveDraft.dx : 0 }
									dragDy={ isDragging ? moveDraft.dy : 0 }
									isSelected={ isSelected }
									isDragging={ isDragging }
									inRole={ inRole }
									outRole={ outRole }
									runStep={ runStep }
									missingCount={ missingCount }
									firstMissingPath={ firstMissingPath }
									missingPathsStr={ missingPathsStr }
									loopMismatchKind={ loopMismatchKind }
									nodeRef={ getNodeRef( nodeId ) }
									registerPort={ registerPortRef }
									onNodePointerDown={ handleNodePointerDown }
									onRequestInspector={ onRequestInspector }
									onNodeKeyDown={ handleNodeKeyDown }
									onPortPointerDown={ handlePortPointerDown }
									onPortKeyDown={ handlePortKeyDown }
									onPortClick={ handlePortClick }
								/>
							);
						} ) }
					</div>

					{ lassoStyle && (
						<div
							className="baton-freeform__lasso"
							style={ lassoStyle }
							aria-hidden="true"
						/>
					) }

					{ multiRootWarning && (
						<div
							className="baton-freeform__floating-note"
							role="status"
						>
							{ multiRootWarning }
						</div>
					) }
				</div>
			</div>
		</div>
	);
}

export default memo( NodeView );
