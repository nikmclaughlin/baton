import { useMemo, useState } from '@wordpress/element';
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
	mappingRowLabel,
} from './utils';
import {
	defaultLinearEdges,
	mappingsForEdge,
	normalizeEdges,
	pruneOrphanedMappings,
	replaceMappingsForEdge,
	resolveStepNodeIds,
	topologicalSortSteps,
} from './graph';
import { validateStepInputs } from './schema-form-utils';
import {
	AbilitySelect,
	InitialInputPanel,
	IoChip,
	LoopPanel,
	DataFilterPanel,
	IoDetailPanel,
} from './components';

function FlowLine() {
	return <div className="baton-flow-line" aria-hidden="true" />;
}

function formatSourceLabel( sourceNodeId, stepNodeIds, steps, abilities ) {
	if ( 'input' === sourceNodeId ) {
		return __( 'Input', 'baton' );
	}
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

function DataFilterSlot( {
	downstreamIndex,
	sourceNodeId,
	steps,
	stepNodeIds,
	edges,
	abilities,
	onConfigure,
	onRemove,
} ) {
	const downstream = steps[ downstreamIndex ];
	const targetId = stepNodeIds[ downstreamIndex ] || '';
	const incomingEdges = edges.filter( ( e ) => e.target === targetId );
	const mappings = mappingsForEdge(
		downstream?.input_mappings,
		sourceNodeId,
		downstreamIndex,
		stepNodeIds,
		incomingEdges
	);
	const hasMappings = mappings.length > 0;

	if ( ! hasMappings ) {
		return (
			<div className="baton-filter-slot baton-filter-slot--empty">
				<FlowLine />
				<div className="baton-filter-slot__compact">
					<Button
						variant="secondary"
						className="baton-filter-slot__btn"
						onClick={ onConfigure }
						size="compact"
					>
						+
					</Button>
					<button
						type="button"
						className="baton-filter-slot__label-btn"
						onClick={ onConfigure }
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
				onConfigure={ onConfigure }
				onRemove={ onRemove }
			/>
			<FlowLine />
		</div>
	);
}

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
			</CardBody>
		</Card>
	);
}

function StepCard( {
	step,
	index,
	steps,
	stepNodeIds,
	edges,
	abilities,
	totalSteps,
	isLinear,
	upstreamSources,
	onConfigureEdgeFilter,
	onAbilityChange,
	onIoClick,
	onMoveUp,
	onMoveDown,
	onRemove,
	onLoopToggle,
	onLoopFieldChange,
} ) {
	const ability = getAbility( abilities, step.ability );
	const inputSummary =
		ability?.input_summary?.summary || __( 'No input', 'baton' );
	const outputSummary =
		ability?.output_summary?.summary || __( 'Unknown', 'baton' );
	const isSingleInput = ability?.input_summary?.kind === 'single_value';
	const validation = validateStepInputs( step, ability, index, {
		steps,
		stepNodeIds,
		edges,
		abilities,
	} );
	const missingFields = validation.missing;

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
									onClick={ onMoveUp }
									disabled={ index === 0 }
									size="small"
								/>
								<Button
									icon="arrow-down-alt2"
									label={ __( 'Move down', 'baton' ) }
									onClick={ onMoveDown }
									disabled={ index >= totalSteps - 1 }
									size="small"
								/>
							</>
						) }
						<Button
							variant="link"
							isDestructive
							onClick={ onRemove }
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
					onChange={ onAbilityChange }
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
				{ ability && (
					<LoopPanel
						step={ step }
						ability={ ability }
						onToggle={ ( checked ) =>
							onLoopToggle( index, checked )
						}
						onFieldChange={ ( field ) =>
							onLoopFieldChange( index, field )
						}
					/>
				) }
			</CardBody>
		</Card>
	);
}

export default function WorkflowEditor( {
	abilities,
	initialDefinition,
	steps: controlledSteps,
	setSteps: setControlledSteps,
	edges: controlledEdges,
	setEdges: setControlledEdges,
	graphInfo: controlledGraphInfo,
	multiRootWarning = '',
	initialInput,
	onInitialInputChange,
	onSelectionChange,
	saving,
	onSave,
} ) {
	const [ internalSteps, setInternalSteps ] = useState( () => {
		const s = initialDefinition?.steps;
		return s?.length
			? s.map( ( step ) => ( { ...step } ) )
			: [ defaultStep() ];
	} );
	const steps = controlledSteps ?? internalSteps;
	const setSteps = setControlledSteps ?? setInternalSteps;

	const stepNodeIds = useMemo( () => resolveStepNodeIds( steps ), [ steps ] );

	const [ internalEdges, setInternalEdges ] = useState( () =>
		normalizeEdges( initialDefinition?.edges, resolveStepNodeIds( steps ) )
	);
	const edges = controlledEdges ?? internalEdges;
	const setEdges = setControlledEdges ?? setInternalEdges;

	const graphInfo = useMemo(
		() => controlledGraphInfo ?? topologicalSortSteps( stepNodeIds, edges ),
		[ controlledGraphInfo, stepNodeIds, edges ]
	);
	const isLinear = graphInfo.isLinear;

	const [ activeFilter, setActiveFilter ] = useState( null );
	const [ ioPanel, setIoPanel ] = useState( null );
	const [ inputPanelOpen, setInputPanelOpen ] = useState( false );

	const updateStep = ( index, patch ) => {
		setSteps( ( prev ) =>
			prev.map( ( step, i ) =>
				i === index ? { ...step, ...patch } : step
			)
		);
	};

	const changeAbility = ( index, slug ) => {
		updateStep(
			index,
			applyAbilityChange( steps[ index ], slug, abilities )
		);
	};

	const addStep = () => {
		const nextStep = defaultStep();
		const lastId = stepNodeIds[ stepNodeIds.length - 1 ] || 'input';
		const nextSteps = [ ...steps, nextStep ];
		const nextEdges = isLinear
			? defaultLinearEdges( resolveStepNodeIds( nextSteps ) )
			: [
					...edges,
					{
						id: `edge-${ lastId }-to-${ nextStep.id }`,
						source: lastId,
						target: nextStep.id,
					},
			  ];
		setSteps( nextSteps );
		setEdges( nextEdges );
	};

	const moveStep = ( index, direction ) => {
		if ( ! isLinear ) {
			return;
		}
		const target = index + direction;
		if ( target < 0 || target >= steps.length ) {
			return;
		}
		const nextSteps = [ ...steps ];
		const tmp = nextSteps[ index ];
		nextSteps[ index ] = nextSteps[ target ];
		nextSteps[ target ] = tmp;
		const nextIds = resolveStepNodeIds( nextSteps );
		const nextEdges = defaultLinearEdges( nextIds );
		setSteps( pruneOrphanedMappings( nextSteps, nextIds, nextEdges ) );
		setEdges( nextEdges );
		setActiveFilter( null );
		onSelectionChange?.( null );
	};

	const removeStep = ( index ) => {
		if ( steps.length <= 1 ) {
			const fresh = defaultStep();
			setSteps( [ fresh ] );
			setEdges( defaultLinearEdges( [ fresh.id ] ) );
			setActiveFilter( null );
			onSelectionChange?.( null );
			return;
		}
		const removedId = stepNodeIds[ index ];
		const nextSteps = steps.filter( ( _, i ) => i !== index );
		const nextIds = resolveStepNodeIds( nextSteps );
		const nextEdges = isLinear
			? defaultLinearEdges( nextIds )
			: edges.filter(
					( e ) => e.source !== removedId && e.target !== removedId
			  );
		setSteps( pruneOrphanedMappings( nextSteps, nextIds, nextEdges ) );
		setEdges( nextEdges );
		setActiveFilter( null );
		onSelectionChange?.( null );
	};

	const changeMappings = ( stepIndex, edgeMappings, sourceNodeId = null ) => {
		if ( sourceNodeId ) {
			const targetId = stepNodeIds[ stepIndex ] || '';
			const incomingEdges = edges.filter(
				( e ) => e.target === targetId
			);
			const merged = replaceMappingsForEdge(
				steps[ stepIndex ]?.input_mappings,
				edgeMappings,
				sourceNodeId,
				stepIndex,
				stepNodeIds,
				incomingEdges
			);
			updateStep( stepIndex, { input_mappings: merged } );
			return;
		}
		updateStep( stepIndex, { input_mappings: edgeMappings } );
	};

	const toggleLoop = ( stepIndex, enabled ) => {
		updateStep( stepIndex, {
			loop: enabled ? { field: '' } : null,
		} );
	};

	const changeLoopField = ( stepIndex, field ) => {
		updateStep( stepIndex, {
			loop: { field },
		} );
	};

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

	const getUpstreamSourcesForStep = ( stepIdx ) => {
		const targetId = stepNodeIds[ stepIdx ];
		const incoming = edges.filter( ( e ) => e.target === targetId );
		const sources = [];
		if ( graphInfo.hasInputEdge[ targetId ] ) {
			const count = mappingsForEdge(
				steps[ stepIdx ]?.input_mappings,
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
		( graphInfo.parentsByStep[ targetId ] || [] ).forEach( ( parentId ) => {
			const parentIdx = stepNodeIds.indexOf( parentId );
			const parentStep = parentIdx >= 0 ? steps[ parentIdx ] : null;
			const parentAbility = parentStep
				? getAbility( abilities, parentStep.ability )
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
				steps[ stepIdx ]?.input_mappings,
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
		} );
		return sources;
	};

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
									onClick={ () => setInputPanelOpen( true ) }
									size="small"
								>
									{ __( 'Edit initial input', 'baton' ) }
								</Button>
							</div>
						</CardBody>
					</Card>
					{ isLinear && steps.length > 0 && (
						<DataFilterSlot
							downstreamIndex={ 0 }
							sourceNodeId="input"
							steps={ steps }
							stepNodeIds={ stepNodeIds }
							edges={ edges }
							abilities={ abilities }
							onConfigure={ () =>
								setActiveFilter( {
									stepIndex: 0,
									sourceNodeId: 'input',
								} )
							}
							onRemove={ () => changeMappings( 0, [], 'input' ) }
						/>
					) }
				</div>
				{ displayIndices.map( ( index, orderPos ) => {
					const step = steps[ index ];
					const nodeId = stepNodeIds[ index ];
					const upstreamSources = isLinear
						? []
						: getUpstreamSourcesForStep( index );

					return (
						<div
							key={ nodeId || `step-${ index }` }
							className="baton-editor__segment"
						>
							{ ! isLinear && <FlowLine /> }
							<StepCard
								step={ step }
								index={ index }
								steps={ steps }
								stepNodeIds={ stepNodeIds }
								edges={ edges }
								abilities={ abilities }
								totalSteps={ steps.length }
								isLinear={ isLinear }
								upstreamSources={ upstreamSources }
								onConfigureEdgeFilter={ ( stepIdx, sourceId ) =>
									setActiveFilter( {
										stepIndex: stepIdx,
										sourceNodeId: sourceId,
									} )
								}
								onAbilityChange={ ( slug ) =>
									changeAbility( index, slug )
								}
								onIoClick={ ( stepIndex, kind ) =>
									setIoPanel( { stepIndex, kind } )
								}
								onMoveUp={ () => moveStep( index, -1 ) }
								onMoveDown={ () => moveStep( index, 1 ) }
								onRemove={ () => removeStep( index ) }
								onLoopToggle={ ( stepIndex, enabled ) =>
									toggleLoop( stepIndex, enabled )
								}
								onLoopFieldChange={ ( stepIndex, field ) =>
									changeLoopField( stepIndex, field )
								}
							/>
							{ isLinear && orderPos < steps.length - 1 && (
								<DataFilterSlot
									downstreamIndex={ index + 1 }
									sourceNodeId={ nodeId }
									steps={ steps }
									stepNodeIds={ stepNodeIds }
									edges={ edges }
									abilities={ abilities }
									onConfigure={ () =>
										setActiveFilter( {
											stepIndex: index + 1,
											sourceNodeId: nodeId,
										} )
									}
									onRemove={ () =>
										changeMappings( index + 1, [], nodeId )
									}
								/>
							) }
						</div>
					);
				} ) }
			</div>

			{ activeFilter !== null && (
				<DataFilterPanel
					key={ `filter-panel-${ activeFilter.stepIndex }-${ activeFilter.sourceNodeId }` }
					stepIndex={ activeFilter.stepIndex }
					sourceNodeId={ activeFilter.sourceNodeId }
					steps={ steps }
					edges={ edges }
					abilities={ abilities }
					initialInput={ initialInput }
					onClose={ () => setActiveFilter( null ) }
					onChangeMappings={ changeMappings }
					onSave={ onSave }
					saving={ saving }
				/>
			) }

			<IoDetailPanel
				panel={ ioPanel }
				abilities={ abilities }
				steps={ steps }
				edges={ edges }
				initialInput={ initialInput }
				onClose={ () => setIoPanel( null ) }
				onInputChange={ ( stepIndex, input ) =>
					updateStep( stepIndex, { input } )
				}
				onSave={ onSave }
				saving={ saving }
			/>

			<InitialInputPanel
				open={ inputPanelOpen }
				initialInput={ initialInput }
				onClose={ () => setInputPanelOpen( false ) }
				onChange={ onInitialInputChange }
				onSave={ onSave }
				saving={ saving }
			/>
		</div>
	);
}
