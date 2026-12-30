import { memo, useCallback, useMemo, useRef } from '@wordpress/element';
import {
	Button,
	Card,
	CardBody,
	CardHeader,
	Notice,
} from '@wordpress/components';
import { __, sprintf } from '@wordpress/i18n';
import {
	applyAbilityChange,
	defaultStep,
	getAbility,
	groupAbilitiesByCategory,
	isLoopContainer,
	mappingRowLabel,
} from './utils';
import {
	defaultLinearEdges,
	mappingsForEdge,
	normalizeEdges,
	pruneOrphanedMappings,
	replaceMappingsForEdge,
	resolveStepNodeIds,
} from './graph';
import {
	buildWorkflowGraphIndex,
	getLoopPathMismatch,
	rewriteDownstreamLoopReferences,
	validateStepInputs,
} from './schema-form-utils';
import {
	AbilityAnnotationBadges,
	AbilitySelect,
	IoChip,
	StepLoopWarning,
} from './components';

const EMPTY_ARRAY = [];

function FlowLine() {
	return <div className="baton-flow-line" aria-hidden="true" />;
}

function formatSourceLabel( sourceNodeId, stepNodeIds, steps, abilities ) {
	const idx = stepNodeIds.indexOf( sourceNodeId );
	if ( idx < 0 ) {
		return sourceNodeId;
	}
	const ability = getAbility( abilities, steps[ idx ]?.ability );
	return ability?.label
		? sprintf(
				/* translators: 1: 1-based step number, 2: ability label */
				__( 'Step %1$d (%2$s)', 'baton' ),
				idx + 1,
				ability.label
			)
		: sprintf(
				/* translators: %d: 1-based step number */
				__( 'Step %d', 'baton' ),
				idx + 1
			);
}

const DataFilterSlot = memo( function DataFilterSlotInner( {
	downstreamIndex,
	sourceNodeId,
	steps,
	stepNodeIds,
	incomingEdges,
	abilities,
	onOpenFilterModal,
	onChangeMappings,
} ) {
	const downstream = steps[ downstreamIndex ];
	const mappings = mappingsForEdge(
		downstream?.input_mappings,
		sourceNodeId,
		downstreamIndex,
		stepNodeIds,
		incomingEdges
	);
	const hasMappings = mappings.length > 0;
	const handleConfigure = () =>
		onOpenFilterModal( downstreamIndex, sourceNodeId );
	const handleRemove = () =>
		onChangeMappings( downstreamIndex, [], sourceNodeId );

	if ( ! hasMappings ) {
		return (
			<div className="baton-filter-slot baton-filter-slot--empty">
				<FlowLine />
				<div className="baton-filter-slot__compact">
					<Button
						variant="secondary"
						className="baton-filter-slot__btn"
						onClick={ handleConfigure }
						size="compact"
					>
						+
					</Button>
					<button
						type="button"
						className="baton-filter-slot__label-btn"
						onClick={ handleConfigure }
					>
						{ __( 'Add data filter', 'baton' ) }
					</button>
				</div>
				<FlowLine />
			</div>
		);
	}

	return (
		<div className="baton-filter-slot baton-filter-slot--configured">
			<FlowLine />
			<DataFilterNode
				downstreamIndex={ downstreamIndex }
				sourceNodeId={ sourceNodeId }
				mappings={ mappings }
				steps={ steps }
				stepNodeIds={ stepNodeIds }
				abilities={ abilities }
				onConfigure={ handleConfigure }
				onRemove={ handleRemove }
			/>
			<FlowLine />
		</div>
	);
} );

function DataFilterNode( {
	downstreamIndex,
	sourceNodeId,
	mappings,
	steps,
	stepNodeIds,
	abilities,
	onConfigure,
	onRemove,
} ) {
	const downstream = steps[ downstreamIndex ];
	const downstreamAbility = getAbility( abilities, downstream?.ability );
	const upstreamIdx =
		'input' === sourceNodeId ? -1 : stepNodeIds.indexOf( sourceNodeId );
	const upstream = upstreamIdx >= 0 ? steps[ upstreamIdx ] : null;
	const upstreamAbility = upstream
		? getAbility( abilities, upstream.ability )
		: null;
	const upstreamIsLoopContainer = upstream?.type === 'loop';
	const upstreamLoops =
		upstreamIsLoopContainer || Boolean( upstream?.loop?.field );
	const loopMismatchCount =
		'input' === sourceNodeId
			? 0
			: mappings.filter( ( m ) =>
					Boolean(
						getLoopPathMismatch(
							m.path,
							upstreamLoops,
							upstreamAbility,
							upstreamIsLoopContainer
						)
					)
				).length;

	const fromLabel =
		'input' === sourceNodeId
			? __( 'From workflow input', 'baton' )
			: `${ __( 'From', 'baton' ) } ${ formatSourceLabel(
					sourceNodeId,
					stepNodeIds,
					steps,
					abilities
				) }`;

	const toLabel = downstreamAbility
		? `${ __( 'Into', 'baton' ) } ${ __( 'Step', 'baton' ) } ${
				downstreamIndex + 1
			}: ${ downstreamAbility.label }`
		: `${ __( 'Into', 'baton' ) } ${ __( 'Step', 'baton' ) } ${
				downstreamIndex + 1
			}`;

	return (
		<Card className="baton-filter-node baton-filter-node--configured">
			<CardHeader>
				<div className="baton-filter-node__header">
					<div>
						<span className="baton-filter-node__type">
							{ __( 'Data filter', 'baton' ) }
						</span>
						<strong className="baton-filter-node__title">
							{ __( 'Data flow', 'baton' ) }
						</strong>
					</div>
					<div className="baton-filter-node__actions">
						<Button
							variant="link"
							isDestructive
							onClick={ onRemove }
							size="small"
						>
							{ __( 'Clear', 'baton' ) }
						</Button>
						<Button
							variant="secondary"
							onClick={ onConfigure }
							size="small"
						>
							{ __( 'Edit mapping', 'baton' ) }
						</Button>
					</div>
				</div>
			</CardHeader>
			<CardBody>
				<div className="baton-filter-node__route">
					<span className="baton-filter-node__endpoint">
						{ fromLabel }
					</span>
					<span
						className="baton-filter-node__arrow"
						aria-hidden="true"
					>
						→
					</span>
					<span className="baton-filter-node__endpoint">
						{ toLabel }
					</span>
				</div>
				<ul className="baton-filter-node__mappings">
					{ mappings.map( ( mapping, i ) => (
						<li key={ i }>
							<code>
								{ mappingRowLabel(
									mapping,
									downstreamAbility
								) }
							</code>
						</li>
					) ) }
				</ul>
				{ loopMismatchCount > 0 && (
					<div className="baton-filter-node__warning" role="status">
						{ upstreamLoops
							? __(
									'The previous step loops — edit this filter to choose the first item or each iteration.',
									'baton'
								)
							: __(
									'The previous step no longer loops — edit this filter to use its single result.',
									'baton'
								) }
					</div>
				) }
			</CardBody>
		</Card>
	);
}

const StepCard = memo( function StepCardInner( {
	step,
	index,
	ability,
	abilities,
	abilityGroups,
	deferAbilityOptions,
	validation,
	totalSteps,
	isLinear,
	upstreamSources,
	onConfigureEdgeFilter,
	onAbilityChange,
	onIoClick,
	onMoveStep,
	onRemoveStep,
	onFixTemplateLoopChoice,
} ) {
	const inputSummary =
		ability?.input_summary?.summary || __( 'No input', 'baton' );
	const outputSummary =
		ability?.output_summary?.summary || __( 'Unknown', 'baton' );
	const isSingleInput = ability?.input_summary?.kind === 'single_value';
	const missingFields = validation?.missing || [];
	const incomingLoopMismatches = useMemo(
		() => validation?.loopMismatches || [],
		[ validation?.loopMismatches ]
	);
	const incomingMappingEdgeWarnings = useMemo( () => {
		if ( isLinear ) {
			return [];
		}
		const seen = new Map();
		incomingLoopMismatches.forEach( ( item ) => {
			if ( item.kind !== 'mapping' ) {
				return;
			}
			const key = `${ item.upstreamNodeId }:${ item.reason }`;
			if ( ! seen.has( key ) ) {
				seen.set( key, item );
			}
		} );
		return Array.from( seen.values() );
	}, [ isLinear, incomingLoopMismatches ] );

	return (
		<Card
			className={ `baton-step-card${
				missingFields.length > 0 ? ' has-missing-input' : ''
			}` }
		>
			<CardHeader>
				<div className="baton-step-card__header">
					<div>
						<span className="baton-step-card__type">
							{ __( 'Ability step', 'baton' ) }
						</span>
						<strong>
							{ __( 'Step', 'baton' ) } { index + 1 }
							{ ability ? `: ${ ability.label }` : '' }
						</strong>
						{ ability && (
							<div className="baton-step-card__slug">
								<code>{ ability.slug }</code>
								<AbilityAnnotationBadges
									ability={ ability }
									variant="badge"
								/>
							</div>
						) }
						{ ! isLinear && (
							<div className="baton-step-card__sources">
								<span className="baton-step-card__sources-label">
									{ __( 'From:', 'baton' ) }
								</span>
								{ upstreamSources.length > 0 ? (
									upstreamSources.map( ( src ) => (
										<button
											key={ src.id }
											type="button"
											className="baton-step-card__source-chip"
											title={
												src.tooltip ||
												__(
													'Edit data filter for this connection',
													'baton'
												)
											}
											onClick={ () =>
												onConfigureEdgeFilter(
													index,
													src.id
												)
											}
										>
											{ src.label }
											{ src.mappingCount > 0
												? ` (${ src.mappingCount })`
												: '' }
										</button>
									) )
								) : (
									<span className="baton-step-card__source-chip baton-step-card__source-chip--root">
										{ __(
											'None (runs at start)',
											'baton'
										) }
									</span>
								) }
							</div>
						) }
					</div>
					<div className="baton-step-card__actions">
						{ isLinear && (
							<>
								<Button
									icon="arrow-up-alt2"
									label={ __( 'Move up', 'baton' ) }
									onClick={ () => onMoveStep( index, -1 ) }
									disabled={ index === 0 }
									size="small"
								/>
								<Button
									icon="arrow-down-alt2"
									label={ __( 'Move down', 'baton' ) }
									onClick={ () => onMoveStep( index, 1 ) }
									disabled={ index >= totalSteps - 1 }
									size="small"
								/>
							</>
						) }
						<Button
							variant="link"
							isDestructive
							onClick={ () => onRemoveStep( index ) }
							size="small"
						>
							{ __( 'Remove', 'baton' ) }
						</Button>
					</div>
				</div>
			</CardHeader>
			<CardBody>
				<AbilitySelect
					value={ step.ability }
					abilities={ abilities }
					abilityGroups={ abilityGroups }
					deferred={ deferAbilityOptions }
					onChange={ ( slug ) => onAbilityChange( index, slug ) }
				/>
				{ missingFields.length > 0 && (
					<button
						type="button"
						className="baton-step-card__missing-banner"
						onClick={ () => onIoClick( index, 'input' ) }
					>
						<span
							className="baton-step-card__missing-dot"
							aria-hidden="true"
						>
							!
						</span>
						<span>
							{ sprintf(
								/* translators: %s: comma-separated list of missing required input paths */
								__( 'Missing required input: %s', 'baton' ),
								missingFields
									.map( ( m ) => m.path )
									.join( ', ' )
							) }
						</span>
						<span className="baton-step-card__missing-cta">
							{ __( 'Configure →', 'baton' ) }
						</span>
					</button>
				) }
				<StepLoopWarning
					mismatches={ incomingLoopMismatches }
					onApplyChoice={ ( upstreamStepIndex, prefix ) =>
						onFixTemplateLoopChoice(
							index,
							upstreamStepIndex,
							prefix
						)
					}
				/>
				{ incomingMappingEdgeWarnings.map( ( item ) => {
					const upstreamLabel = item.upstreamAbilityLabel
						? sprintf(
								/* translators: 1: 1-based step number, 2: ability label */
								__( 'Step %1$d (%2$s)', 'baton' ),
								item.upstreamStepNumber,
								item.upstreamAbilityLabel
							)
						: sprintf(
								/* translators: %d: 1-based step number */
								__( 'Step %d', 'baton' ),
								item.upstreamStepNumber
							);
					const isMissing = item.reason === 'missing_loop_prefix';

					return (
						<div
							key={ `${ item.upstreamNodeId }:${ item.reason }` }
							className="baton-mapping-warning baton-step-loop-warning"
							role="status"
						>
							<p className="baton-mapping-warning__text">
								{ isMissing
									? sprintf(
											/* translators: %s: upstream step label */
											__(
												'%s has a loop that flows into this step’s filter. Open the filter to choose the first item or each iteration.',
												'baton'
											),
											upstreamLabel
										)
									: sprintf(
											/* translators: %s: upstream step label */
											__(
												'%s no longer loops, so this step’s filter should use its single result instead.',
												'baton'
											),
											upstreamLabel
										) }
							</p>
							<div className="baton-mapping-warning__actions">
								<Button
									variant="secondary"
									size="small"
									onClick={ () =>
										onConfigureEdgeFilter(
											index,
											item.upstreamNodeId
										)
									}
								>
									{ __( 'Open data filter', 'baton' ) }
								</Button>
							</div>
						</div>
					);
				} ) }
				<div className="baton-schema-section">
					<p className="baton-schema-section__heading">
						{ __( 'Ability contract (schema)', 'baton' ) }
					</p>
					<p className="baton-schema-section__help description">
						{ __(
							'What this ability is designed to accept and return. Use data filter nodes between steps to map actual values at run time.',
							'baton'
						) }
					</p>
					<div className="baton-io-row">
						<IoChip
							label={ __( 'Input & schema', 'baton' ) }
							sublabel={ __( 'static input · schema', 'baton' ) }
							summary={ inputSummary }
							isSingleValue={ isSingleInput }
							onClick={ () => onIoClick( index, 'input' ) }
						/>
						<IoChip
							label={ __( 'Output schema', 'baton' ) }
							sublabel={ __( 'declared output', 'baton' ) }
							summary={ outputSummary }
							isSingleValue={
								ability?.output_summary?.kind === 'single_value'
							}
							onClick={ () => onIoClick( index, 'output' ) }
						/>
					</div>
				</div>
			</CardBody>
		</Card>
	);
} );

function formatLoopSourceSummary( loopCfg ) {
	if ( ! loopCfg || typeof loopCfg !== 'object' ) {
		return __( 'Previous step ($)', 'baton' );
	}
	if ( loopCfg.source === 'static' ) {
		const count = Array.isArray( loopCfg.static )
			? loopCfg.static.length
			: 0;
		return sprintf(
			/* translators: %d: number of items in static array */
			__( 'Static array (%d items)', 'baton' ),
			count
		);
	}
	const path = loopCfg.path || '$';
	if ( loopCfg.source === 'initial' ) {
		return sprintf(
			/* translators: %s: path inside workflow input */
			__( 'Workflow input · %s', 'baton' ),
			path
		);
	}
	if ( ! loopCfg.source || loopCfg.source === 'previous' ) {
		return sprintf(
			/* translators: %s: path inside previous step output */
			__( 'Previous step · %s', 'baton' ),
			path
		);
	}
	return `${ loopCfg.source } · ${ path }`;
}

const LoopContainerCard = memo( function LoopContainerCardInner( {
	step,
	index,
	totalSteps,
	isLinear,
	abilities,
	abilityGroups,
	deferAbilityOptions,
	onSelectContainer,
	onSelectInnerStep,
	onSelectInnerEdge,
	onAddInnerStep,
	onUpdateInnerStep,
	onMoveInnerStep,
	onRemoveInnerStep,
	onMoveStep,
	onRemoveStep,
} ) {
	const innerSteps = useMemo(
		() => ( Array.isArray( step.steps ) ? step.steps : [] ),
		[ step.steps ]
	);
	const innerNodeIds = useMemo(
		() => resolveStepNodeIds( innerSteps ),
		[ innerSteps ]
	);
	const innerEdges = useMemo(
		() => normalizeEdges( step.edges, innerNodeIds, 'loop' ),
		[ step.edges, innerNodeIds ]
	);
	const sourceSummary = formatLoopSourceSummary( step.loop );

	return (
		<Card className="baton-step-card baton-stack-loop-card">
			<CardHeader>
				<div className="baton-step-card__header">
					<div className="baton-stack-loop-card__title-group">
						<span className="baton-stack-loop-card__badge">
							{ __( '↻ Loop', 'baton' ) }
						</span>
						<strong className="baton-step-card__title">
							{ step.label ||
								sprintf(
									/* translators: %d: 1-based step number */
									__( 'Step %d · Loop Container', 'baton' ),
									index + 1
								) }
						</strong>
						<span className="baton-stack-loop-card__source">
							{ sourceSummary }
						</span>
					</div>
					<div className="baton-step-card__actions">
						<Button
							variant="secondary"
							onClick={ () => onSelectContainer?.( index ) }
							size="small"
						>
							{ __( 'Configure', 'baton' ) }
						</Button>
						{ isLinear && (
							<>
								<Button
									variant="tertiary"
									onClick={ () => onMoveStep( index, -1 ) }
									disabled={ index === 0 }
									size="small"
								>
									{ __( 'Up', 'baton' ) }
								</Button>
								<Button
									variant="tertiary"
									onClick={ () => onMoveStep( index, 1 ) }
									disabled={ index === totalSteps - 1 }
									size="small"
								>
									{ __( 'Down', 'baton' ) }
								</Button>
							</>
						) }
						<Button
							variant="link"
							isDestructive
							onClick={ () => onRemoveStep( index ) }
							size="small"
						>
							{ __( 'Remove', 'baton' ) }
						</Button>
					</div>
				</div>
			</CardHeader>
			<CardBody>
				<div className="baton-stack-loop__body">
					<div className="baton-stack-loop__entry">
						<code>loop.item</code>
						<span>
							{ __(
								'Each item flows into the indented steps below (with loop.iteration & loop.input_count).',
								'baton'
							) }
						</span>
					</div>

					{ innerSteps.length === 0 ? (
						<p className="baton-stack-loop__empty">
							{ __(
								'No steps inside this loop yet. Add a step below to run once per item.',
								'baton'
							) }
						</p>
					) : (
						<div className="baton-stack-loop__steps">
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
										: innerNodeIds[ innerIdx - 1 ] ||
											'loop';
								const edgeMappings = mappingsForEdge(
									innerStep?.input_mappings,
									edgeSource,
									innerIdx,
									innerNodeIds,
									incomingForInner,
									'loop'
								);

								return (
									<div
										key={ innerId || `inner-${ innerIdx }` }
										className="baton-stack-loop__step-wrap"
									>
										<div className="baton-stack-loop__filter-row">
											<Button
												variant="secondary"
												size="small"
												onClick={ () =>
													onSelectInnerEdge?.( {
														type: 'innerEdge',
														containerIndex: index,
														edgeId: `edge-${ edgeSource }-to-${ innerId }`,
														source: edgeSource,
														target: innerId,
														targetStepIndex:
															innerIdx,
													} )
												}
											>
												{ edgeMappings.length > 0
													? sprintf(
															/* translators: %d: number of mappings on inner wire */
															__(
																'Data filter (%d)',
																'baton'
															),
															edgeMappings.length
														)
													: __(
															'+ Data filter',
															'baton'
														) }
											</Button>
											{ edgeMappings.length > 0 && (
												<Button
													variant="link"
													isDestructive
													size="small"
													onClick={ () => {
														const merged =
															replaceMappingsForEdge(
																innerStep?.input_mappings,
																[],
																edgeSource,
																innerIdx,
																innerNodeIds,
																incomingForInner,
																'loop'
															);
														onUpdateInnerStep?.(
															index,
															innerIdx,
															{
																input_mappings:
																	merged,
															}
														);
													} }
												>
													{ __( 'Clear', 'baton' ) }
												</Button>
											) }
										</div>

										<Card className="baton-step-card baton-stack-loop__inner-card">
											<CardHeader>
												<div className="baton-step-card__header">
													<div className="baton-stack-loop__inner-title-group">
														<strong className="baton-step-card__title">
															{ sprintf(
																/* translators: 1: 1-based inner step number, 2: ability label */
																__(
																	'Loop Step %1$d%2$s',
																	'baton'
																),
																innerIdx + 1,
																innerAbility?.label
																	? ` · ${ innerAbility.label }`
																	: ''
															) }
														</strong>
														<AbilityAnnotationBadges
															ability={
																innerAbility
															}
															variant="mini"
														/>
													</div>
													<div className="baton-step-card__actions">
														<Button
															variant="secondary"
															size="small"
															onClick={ () =>
																onSelectInnerStep?.(
																	index,
																	innerIdx
																)
															}
														>
															{ __(
																'Edit',
																'baton'
															) }
														</Button>
														<Button
															variant="tertiary"
															size="small"
															disabled={
																innerIdx === 0
															}
															onClick={ () =>
																onMoveInnerStep?.(
																	index,
																	innerIdx,
																	-1
																)
															}
														>
															{ __(
																'Up',
																'baton'
															) }
														</Button>
														<Button
															variant="tertiary"
															size="small"
															disabled={
																innerIdx ===
																innerSteps.length -
																	1
															}
															onClick={ () =>
																onMoveInnerStep?.(
																	index,
																	innerIdx,
																	1
																)
															}
														>
															{ __(
																'Down',
																'baton'
															) }
														</Button>
														<Button
															variant="link"
															isDestructive
															size="small"
															onClick={ () =>
																onRemoveInnerStep?.(
																	index,
																	innerIdx
																)
															}
														>
															{ __(
																'Remove',
																'baton'
															) }
														</Button>
													</div>
												</div>
											</CardHeader>
											<CardBody>
												<AbilitySelect
													value={
														innerStep?.ability || ''
													}
													abilities={ abilities }
													abilityGroups={
														abilityGroups
													}
													deferred={
														deferAbilityOptions
													}
													onChange={ ( slug ) =>
														onUpdateInnerStep?.(
															index,
															innerIdx,
															applyAbilityChange(
																innerStep,
																slug,
																abilities
															)
														)
													}
												/>
											</CardBody>
										</Card>
									</div>
								);
							} ) }
						</div>
					) }

					<div className="baton-stack-loop__footer">
						<Button
							variant="secondary"
							size="small"
							onClick={ () => onAddInnerStep?.( index ) }
						>
							{ __( '+ Add step inside loop', 'baton' ) }
						</Button>
						<span className="baton-stack-loop__output-hint">
							{ __(
								'Outputs: results, input_count, iteration_count, results_count',
								'baton'
							) }
						</span>
					</div>
				</div>
			</CardBody>
		</Card>
	);
} );

function WorkflowEditor( {
	abilities,
	steps,
	setSteps,
	edges,
	setEdges,
	graphInfo,
	multiRootWarning = '',
	onSelectionChange,
	onSelectStep,
	onSelectInnerStep,
	onAddLoopContainer,
	onAddInnerStep,
	onUpdateInnerStep,
	onMoveInnerStep,
	onRemoveInnerStep,
	onChangeMappings,
	onRemoveStep,
	onOpenFilterModal,
	onOpenIoModal,
	onOpenInputModal,
} ) {
	const workflowIndex = useMemo(
		() => buildWorkflowGraphIndex( steps, edges, abilities ),
		[ steps, edges, abilities ]
	);
	const stepNodeIds = workflowIndex.stepNodeIds;
	const isLinear = graphInfo.isLinear;

	const abilityGroups = useMemo(
		() => groupAbilitiesByCategory( abilities, __( 'Other', 'baton' ) ),
		[ abilities ]
	);

	const stepValidations = useMemo( () => {
		const graphContext = { precomputed: workflowIndex };
		return steps.map( ( step, idx ) => {
			const ability = workflowIndex.abilitiesByStep[ idx ];
			return validateStepInputs( step, ability, idx, graphContext );
		} );
	}, [ steps, workflowIndex ] );

	const latestRef = useRef( {} );
	latestRef.current = {
		steps,
		edges,
		stepNodeIds,
		isLinear,
		abilities,
	};

	const changeAbility = useCallback(
		( index, slug ) => {
			setSteps( ( prev ) =>
				prev.map( ( step, i ) =>
					i === index
						? applyAbilityChange(
								step,
								slug,
								latestRef.current.abilities
							)
						: step
				)
			);
		},
		[ setSteps ]
	);

	const addStep = useCallback( () => {
		const {
			steps: curSteps,
			edges: curEdges,
			stepNodeIds: curIds,
			isLinear: curLinear,
		} = latestRef.current;
		const nextStep = defaultStep();
		const lastId = curIds[ curIds.length - 1 ] || 'input';
		const nextSteps = [ ...curSteps, nextStep ];
		const nextEdges = curLinear
			? defaultLinearEdges( resolveStepNodeIds( nextSteps ) )
			: [
					...curEdges,
					{
						id: `edge-${ lastId }-to-${ nextStep.id }`,
						source: lastId,
						target: nextStep.id,
					},
				];
		setSteps( nextSteps );
		setEdges( nextEdges );
	}, [ setSteps, setEdges ] );

	const moveStep = useCallback(
		( index, direction ) => {
			const { steps: curSteps, isLinear: curLinear } = latestRef.current;
			if ( ! curLinear ) {
				return;
			}
			const target = index + direction;
			if ( target < 0 || target >= curSteps.length ) {
				return;
			}
			const nextSteps = [ ...curSteps ];
			const tmp = nextSteps[ index ];
			nextSteps[ index ] = nextSteps[ target ];
			nextSteps[ target ] = tmp;
			const nextIds = resolveStepNodeIds( nextSteps );
			const nextEdges = defaultLinearEdges( nextIds );
			setSteps( pruneOrphanedMappings( nextSteps, nextIds, nextEdges ) );
			setEdges( nextEdges );
			onSelectionChange?.( null );
		},
		[ setSteps, setEdges, onSelectionChange ]
	);

	const fixTemplateLoopChoice = useCallback(
		( targetStepIndex, upstreamStepIndex, prefix = '*' ) => {
			setSteps(
				( prev ) =>
					rewriteDownstreamLoopReferences( {
						stepIndex: upstreamStepIndex,
						targetStepIndex,
						onlyKind: 'template',
						steps: prev,
						edges: latestRef.current.edges,
						abilities: latestRef.current.abilities,
						prefix,
					} ).steps
			);
		},
		[ setSteps ]
	);

	const upstreamSourcesByIndex = useMemo( () => {
		if ( isLinear ) {
			return null;
		}
		return steps.map( ( step, stepIdx ) => {
			const targetId = stepNodeIds[ stepIdx ];
			const incoming =
				workflowIndex.incomingByTarget.get( targetId ) || [];
			const sources = [];
			if ( graphInfo.hasInputEdge[ targetId ] ) {
				const count = mappingsForEdge(
					step?.input_mappings,
					'input',
					stepIdx,
					stepNodeIds,
					incoming
				).length;
				sources.push( {
					id: 'input',
					label: __( 'Input', 'baton' ),
					tooltip: __(
						'Workflow input — edit data filter for this connection',
						'baton'
					),
					mappingCount: count,
				} );
			}
			( graphInfo.parentsByStep[ targetId ] || [] ).forEach(
				( parentId ) => {
					const parentIdx = workflowIndex.stepIndexById.has(
						parentId
					)
						? workflowIndex.stepIndexById.get( parentId )
						: -1;
					const parentAbility =
						parentIdx >= 0
							? workflowIndex.abilitiesByStep[ parentIdx ]
							: null;
					const stepLabel =
						parentIdx >= 0
							? sprintf(
									/* translators: %d: 1-based step number */
									__( 'Step %d', 'baton' ),
									parentIdx + 1
								)
							: parentId;
					const tooltip = parentAbility
						? sprintf(
								/* translators: 1: step label, 2: ability label, 3: ability slug */
								__(
									'%1$s: %2$s (%3$s) — edit data filter for this connection',
									'baton'
								),
								stepLabel,
								parentAbility.label,
								parentAbility.slug
							)
						: sprintf(
								/* translators: %s: step label */
								__(
									'%s — edit data filter for this connection',
									'baton'
								),
								stepLabel
							);
					const count = mappingsForEdge(
						step?.input_mappings,
						parentId,
						stepIdx,
						stepNodeIds,
						incoming
					).length;
					sources.push( {
						id: parentId,
						label: stepLabel,
						tooltip,
						mappingCount: count,
					} );
				}
			);
			return sources;
		} );
	}, [ isLinear, steps, stepNodeIds, workflowIndex, graphInfo ] );

	if ( ! abilities.length ) {
		return (
			<Notice status="warning" isDismissible={ false }>
				{ __( 'No abilities registered.', 'baton' ) }
			</Notice>
		);
	}

	const displayIndices = isLinear
		? steps.map( ( _, idx ) => idx )
		: graphInfo.orderedIndices;

	const deferAbilityOptions = steps.length > 10;

	return (
		<div className="baton-editor">
			<Notice
				status="info"
				isDismissible={ false }
				className="baton-editor__intro"
			>
				{ isLinear ? (
					<>
						<p>
							<strong>{ __( 'Ability steps', 'baton' ) }</strong>
							{ ' — ' }
							{ __(
								'run abilities in order; input/output chips show each ability’s schema.',
								'baton'
							) }
						</p>
						<p>
							<strong>
								{ __( 'Data filter nodes', 'baton' ) }
							</strong>
							{ ' — ' }
							{ __(
								'define how values are passed at run time: step 1 reads from the workflow input, later steps from the previous step.',
								'baton'
							) }
						</p>
					</>
				) : (
					<p>
						<strong>
							{ __(
								'Branched workflow (execution order)',
								'baton'
							) }
						</strong>
						{ ' — ' }
						{ __(
							'steps are listed in topological execution order. Click any "From:" chip to edit its data filter, or switch to Node canvas to rewire connections.',
							'baton'
						) }
					</p>
				) }
			</Notice>

			{ multiRootWarning && (
				<Notice
					status="warning"
					isDismissible={ false }
					className="baton-editor__intro"
				>
					{ multiRootWarning }
				</Notice>
			) }

			<div className="baton-editor__toolbar">
				<Button variant="primary" onClick={ addStep }>
					{ __( 'Add step', 'baton' ) }
				</Button>
				<Button
					variant="secondary"
					onClick={ () => onAddLoopContainer?.() }
				>
					{ __( 'Add Loop Container', 'baton' ) }
				</Button>
			</div>

			<div className="baton-editor__chain">
				<div
					key="baton-input-segment"
					className="baton-editor__segment baton-editor__segment--input"
				>
					<Card className="baton-input-card">
						<CardBody>
							<div className="baton-input-card__row">
								<div>
									<span className="baton-input-card__type">
										{ __( 'Workflow input', 'baton' ) }
									</span>
									<code>{ 'initial_input' }</code>
								</div>
								<Button
									variant="secondary"
									onClick={ onOpenInputModal }
									size="small"
								>
									{ __( 'Edit initial input', 'baton' ) }
								</Button>
							</div>
						</CardBody>
					</Card>
					{ isLinear &&
						steps.length > 0 &&
						! isLoopContainer( steps[ 0 ] ) && (
							<DataFilterSlot
								downstreamIndex={ 0 }
								sourceNodeId="input"
								steps={ steps }
								stepNodeIds={ stepNodeIds }
								incomingEdges={
									workflowIndex.incomingByTarget.get(
										stepNodeIds[ 0 ]
									) || EMPTY_ARRAY
								}
								abilities={ abilities }
								onOpenFilterModal={ onOpenFilterModal }
								onChangeMappings={ onChangeMappings }
							/>
						) }
					{ isLinear &&
						steps.length > 0 &&
						isLoopContainer( steps[ 0 ] ) && <FlowLine /> }
				</div>
				{ displayIndices.map( ( index, orderPos ) => {
					const step = steps[ index ];
					const nodeId = stepNodeIds[ index ];
					const upstreamSources = isLinear
						? EMPTY_ARRAY
						: upstreamSourcesByIndex[ index ] || EMPTY_ARRAY;
					const nextStep = steps[ index + 1 ];
					const nextNodeId = stepNodeIds[ index + 1 ];

					return (
						<div
							key={ nodeId || `step-${ index }` }
							className="baton-editor__segment"
						>
							{ ! isLinear && <FlowLine /> }
							{ isLoopContainer( step ) ? (
								<LoopContainerCard
									step={ step }
									index={ index }
									totalSteps={ steps.length }
									isLinear={ isLinear }
									abilities={ abilities }
									abilityGroups={ abilityGroups }
									deferAbilityOptions={ deferAbilityOptions }
									onSelectContainer={ onSelectStep }
									onSelectInnerStep={ onSelectInnerStep }
									onSelectInnerEdge={ onSelectionChange }
									onAddInnerStep={ onAddInnerStep }
									onUpdateInnerStep={ onUpdateInnerStep }
									onMoveInnerStep={ onMoveInnerStep }
									onRemoveInnerStep={ onRemoveInnerStep }
									onMoveStep={ moveStep }
									onRemoveStep={ onRemoveStep }
								/>
							) : (
								<StepCard
									step={ step }
									index={ index }
									ability={
										workflowIndex.abilitiesByStep[ index ]
									}
									abilities={ abilities }
									abilityGroups={ abilityGroups }
									deferAbilityOptions={ deferAbilityOptions }
									validation={ stepValidations[ index ] }
									totalSteps={ steps.length }
									isLinear={ isLinear }
									upstreamSources={ upstreamSources }
									onConfigureEdgeFilter={ onOpenFilterModal }
									onAbilityChange={ changeAbility }
									onIoClick={ onOpenIoModal }
									onMoveStep={ moveStep }
									onRemoveStep={ onRemoveStep }
									onFixTemplateLoopChoice={
										fixTemplateLoopChoice
									}
								/>
							) }
							{ isLinear &&
								orderPos < steps.length - 1 &&
								! isLoopContainer( nextStep ) && (
									<DataFilterSlot
										downstreamIndex={ index + 1 }
										sourceNodeId={ nodeId }
										steps={ steps }
										stepNodeIds={ stepNodeIds }
										incomingEdges={
											workflowIndex.incomingByTarget.get(
												nextNodeId
											) || EMPTY_ARRAY
										}
										abilities={ abilities }
										onOpenFilterModal={ onOpenFilterModal }
										onChangeMappings={ onChangeMappings }
									/>
								) }
							{ isLinear &&
								orderPos < steps.length - 1 &&
								isLoopContainer( nextStep ) && <FlowLine /> }
						</div>
					);
				} ) }
			</div>
		</div>
	);
}

export default memo( WorkflowEditor );
