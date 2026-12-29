/**
 * Collapsible contextual right Inspector for the Baton Edit Workflow Studio.
 *
 * Follows Gutenberg's Post | Block inspector grammar:
 * - Workflow tab: Identity (Description, registered ability slug), declarative
 *   Channels (REST, WP-CLI, MCP), WorkflowInspector extension slot, Danger Zone.
 * - Contextual selection tab: auto-switches between Workflow Input, Step N
 *   (Ability, Static Input, Schema, Loop, StepInspector slot, Last Run Output),
 *   and Data Filter (inline mappings + Disconnect) when a canvas node or wire
 *   is selected, with optional Expand modal pop-outs for large payloads.
 */

import {
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import {
	Button,
	Notice,
	PanelBody,
	TextareaControl,
	TextControl,
	ToggleControl,
} from '@wordpress/components';
import { __, sprintf } from '@wordpress/i18n';
import {
	AbilityAnnotationBadges,
	AbilitySelect,
	LoopPanel,
	MappingLoopWarning,
	StepLoopWarning,
	defaultMappingRow,
} from './components';
import FieldPathPicker from './FieldPathPicker';
import SchemaInputForm from './SchemaInputForm';
import {
	buildWorkflowGraphIndex,
	extractRunLoopFailureDiagnostics,
	findLoopMismatchedDownstreamRefs,
	getLoopPathMismatch,
	validateStepInputs,
} from './schema-form-utils';
import {
	StepInspectorSlot,
	WorkflowInspectorSlot,
	useChannels,
} from './extensions';
import {
	applyMappingRowUpdate,
	useCopyFeedback,
	useEdgeFilterContext,
} from './hooks';
import {
	applyAbilityChange,
	getAbility,
	handleScopedSelectAllKeyDown,
	isSafeAdminUrl,
	safeJsonParse,
	sanitizeMappingsForSave,
	stringifyJson,
} from './utils';
import {
	findMappingTargetCollisions,
	replaceMappingsForEdge,
	runStepForNode,
} from './graph';

function CopyChip( { value, label } ) {
	const { copiedKey, copyWithFeedback } = useCopyFeedback();
	const copied = copiedKey === 'chip';

	return (
		<div className="baton-inspector__copy-chip">
			<code className="baton-inspector__copy-code" title={ value }>
				{ value }
			</code>
			<button
				type="button"
				className="baton-inspector__copy-btn"
				onClick={ () => copyWithFeedback( 'chip', value ) }
				aria-label={ label || __( 'Copy', 'baton' ) }
			>
				{ copied ? __( 'Copied', 'baton' ) : __( 'Copy', 'baton' ) }
			</button>
		</div>
	);
}

function WorkflowTab( {
	postId,
	excerpt,
	onExcerptChange,
	abilitySlug,
	surfaces,
	onToggleSurface,
	abilitiesRestBase,
	mcpAdapterActive,
	mcpToolName,
	mcpEndpointUrl,
	deleteUrl,
	channelsExpanded,
	onToggleChannels,
	multiRootWarning,
	workflowContext,
} ) {
	const channels = useChannels();
	const [ confirmDelete, setConfirmDelete ] = useState( false );
	const channelCtx = useMemo(
		() => ( {
			postId,
			abilitySlug,
			abilitiesRestBase,
			mcpAdapterActive,
			mcpToolName,
			mcpEndpointUrl,
		} ),
		[
			postId,
			abilitySlug,
			abilitiesRestBase,
			mcpAdapterActive,
			mcpToolName,
			mcpEndpointUrl,
		]
	);

	return (
		<div className="baton-inspector__panels">
			<PanelBody title={ __( 'Identity', 'baton' ) } initialOpen>
				{ multiRootWarning && (
					<Notice status="warning" isDismissible={ false }>
						{ multiRootWarning }
					</Notice>
				) }
				<TextareaControl
					label={ __( 'Description', 'baton' ) }
					value={ excerpt }
					onChange={ onExcerptChange }
					rows={ 3 }
					placeholder={ __(
						'Briefly describe what this workflow automates…',
						'baton'
					) }
				/>
				<div className="baton-inspector__field">
					<span className="baton-inspector__label">
						{ __( 'Registered ability', 'baton' ) }
					</span>
					{ postId > 0 && abilitySlug ? (
						<>
							<CopyChip
								value={ abilitySlug }
								label={ __( 'Copy ability slug', 'baton' ) }
							/>
							<p className="baton-inspector__help">
								{ __(
									'Nest this slug inside other workflows or discover it via the Abilities API.',
									'baton'
								) }
							</p>
						</>
					) : (
						<p className="baton-inspector__help">
							{ __(
								'Save this workflow to register its ability slug.',
								'baton'
							) }
						</p>
					) }
				</div>
			</PanelBody>

			<PanelBody
				title={ sprintf(
					/* translators: %d: number of enabled external channels */
					__( 'External Channels (%d)', 'baton' ),
					surfaces.length
				) }
				opened={ channelsExpanded }
				onToggle={ onToggleChannels }
			>
				<div className="baton-channel-list">
					{ channels.map( ( channel ) => {
						const enabled = surfaces.includes( channel.slug );
						const desc =
							typeof channel.description === 'function'
								? channel.description( channelCtx )
								: channel.description;
						const snippetList =
							typeof channel.snippets === 'function'
								? channel
										.snippets( channelCtx )
										.filter( ( item ) => item?.value )
								: [];
						const singleSnippet =
							! snippetList.length &&
							typeof channel.snippet === 'function'
								? channel.snippet( channelCtx )
								: '';
						let resolvedSnippets = snippetList;
						if ( ! resolvedSnippets.length && singleSnippet ) {
							resolvedSnippets = [
								{
									label:
										typeof channel.snippetLabel ===
										'function'
											? channel.snippetLabel( channelCtx )
											: __( 'Copy snippet', 'baton' ),
									value: singleSnippet,
								},
							];
						}
						const note =
							typeof channel.statusNote === 'function'
								? channel.statusNote( channelCtx )
								: null;
						const noteText =
							typeof note === 'string' ? note : note?.text;
						const noteTone =
							typeof note === 'object' ? note?.tone : 'muted';

						return (
							<div
								key={ channel.slug }
								className={ `baton-channel-card${
									enabled ? ' is-enabled' : ''
								}` }
							>
								<ToggleControl
									label={ channel.label }
									checked={ enabled }
									onChange={ ( checked ) =>
										onToggleSurface( channel.slug, checked )
									}
									__nextHasNoMarginBottom
								/>
								{ desc && (
									<p className="baton-channel-card__desc">
										{ desc }
									</p>
								) }
								{ resolvedSnippets.length > 0 && (
									<div className="baton-channel-card__snippets">
										{ resolvedSnippets.map(
											( item, sIdx ) => (
												<div
													key={ `snip-${ sIdx }` }
													className="baton-channel-card__snippet-row"
												>
													{ resolvedSnippets.length >
														1 &&
														item.label && (
															<span className="baton-channel-card__snippet-label">
																{ item.label }
															</span>
														) }
													<CopyChip
														value={ item.value }
														label={
															item.label ||
															__(
																'Copy snippet',
																'baton'
															)
														}
													/>
												</div>
											)
										) }
									</div>
								) }
								{ noteText && (
									<p
										className={ `baton-channel-card__note baton-channel-card__note--${ noteTone }` }
									>
										{ noteText }
									</p>
								) }
							</div>
						);
					} ) }
				</div>
			</PanelBody>

			<WorkflowInspectorSlot fillProps={ workflowContext } />

			{ postId > 0 && isSafeAdminUrl( deleteUrl ) && (
				<PanelBody
					title={ __( 'Danger Zone', 'baton' ) }
					initialOpen={ false }
				>
					<p className="baton-inspector__help">
						{ __(
							'Permanently delete this workflow and unregister its ability.',
							'baton'
						) }
					</p>
					{ confirmDelete ? (
						<div className="baton-inspector__row-actions">
							<Button
								variant="primary"
								isDestructive
								size="compact"
								href={ deleteUrl }
							>
								{ __( 'Confirm delete', 'baton' ) }
							</Button>
							<Button
								variant="secondary"
								size="compact"
								onClick={ () => setConfirmDelete( false ) }
							>
								{ __( 'Cancel', 'baton' ) }
							</Button>
						</div>
					) : (
						<Button
							variant="secondary"
							isDestructive
							onClick={ () => setConfirmDelete( true ) }
						>
							{ __( 'Delete workflow', 'baton' ) }
						</Button>
					) }
				</PanelBody>
			) }
		</div>
	);
}

function WorkflowInputTab( {
	initialInput,
	onInitialInputChange,
	onExpandModal,
} ) {
	const [ draft, setDraft ] = useState( () =>
		stringifyJson( initialInput || {} )
	);
	const [ parseError, setParseError ] = useState( false );
	const lastCommittedRef = useRef( initialInput );

	useEffect( () => {
		if ( initialInput === lastCommittedRef.current ) {
			return;
		}
		lastCommittedRef.current = initialInput;
		setDraft( stringifyJson( initialInput || {} ) );
		setParseError( false );
	}, [ initialInput ] );

	const handleChange = ( text ) => {
		setDraft( text );
		if ( ! text.trim() ) {
			const empty = {};
			lastCommittedRef.current = empty;
			setParseError( false );
			onInitialInputChange( empty );
			return;
		}
		try {
			const parsed = safeJsonParse( text );
			if (
				parsed &&
				typeof parsed === 'object' &&
				! Array.isArray( parsed )
			) {
				lastCommittedRef.current = parsed;
				setParseError( false );
				onInitialInputChange( parsed );
			} else {
				setParseError( true );
			}
		} catch {
			setParseError( true );
		}
	};

	return (
		<div className="baton-inspector__panels">
			<PanelBody title={ __( 'Workflow Input', 'baton' ) } initialOpen>
				<p className="baton-inspector__help">
					{ __(
						'Default JSON object supplied to the workflow at run time. Map fields into connected steps via their incoming Data Filter.',
						'baton'
					) }
				</p>
				<TextareaControl
					label={ __( 'Initial input (JSON)', 'baton' ) }
					value={ draft }
					onChange={ handleChange }
					rows={ 8 }
					className="baton-inspector__code-textarea"
				/>
				{ parseError && (
					<Notice status="error" isDismissible={ false }>
						{ __( 'Must be a valid JSON object.', 'baton' ) }
					</Notice>
				) }
				<div className="baton-inspector__row-actions">
					<Button
						variant="secondary"
						size="compact"
						onClick={ onExpandModal }
					>
						{ __( 'Expand editor…', 'baton' ) }
					</Button>
				</div>
			</PanelBody>
		</div>
	);
}

function StepTab( {
	stepIndex,
	step,
	steps,
	edges,
	abilities,
	initialInput,
	runReport,
	onUpdateStep,
	onNavigateLoopMismatch,
	onFixStepTemplateLoop,
	onDuplicateStep,
	onRemoveStep,
	onExpandIoModal,
} ) {
	const workflowIndex = useMemo(
		() => buildWorkflowGraphIndex( steps, edges, abilities ),
		[ steps, edges, abilities ]
	);
	const stepNodeIds = workflowIndex.stepNodeIds;
	const stepId = stepNodeIds[ stepIndex ] || '';
	const ability = getAbility( abilities, step?.ability );
	const runStep = runStepForNode( runReport, stepId, stepIndex );

	const handleStepPatch = useCallback(
		( patch ) => onUpdateStep( stepIndex, patch ),
		[ onUpdateStep, stepIndex ]
	);

	const stepFillProps = useMemo(
		() => ( {
			stepIndex,
			step,
			ability,
			runStep,
			onUpdateStep: handleStepPatch,
		} ),
		[ stepIndex, step, ability, runStep, handleStepPatch ]
	);

	const graphContext = useMemo(
		() => ( { precomputed: workflowIndex } ),
		[ workflowIndex ]
	);

	const stepValidation = useMemo(
		() => validateStepInputs( step, ability, stepIndex, graphContext ),
		[ step, ability, stepIndex, graphContext ]
	);

	const downstreamLoopMismatches = useMemo(
		() =>
			findLoopMismatchedDownstreamRefs( {
				stepIndex,
				steps,
				edges,
				abilities,
				precomputed: workflowIndex,
			} ),
		[ stepIndex, steps, edges, abilities, workflowIndex ]
	);

	const templateLoopMismatches = useMemo(
		() =>
			( stepValidation.loopMismatches || [] ).filter(
				( item ) => item.kind === 'template'
			),
		[ stepValidation.loopMismatches ]
	);

	const runStepLoopDiagnostics = useMemo( () => {
		if ( ! runStep || runStep.success ) {
			return [];
		}
		return extractRunLoopFailureDiagnostics( {
			runReport,
			steps,
			edges,
			abilities,
			precomputed: workflowIndex,
		} ).filter(
			( d ) =>
				d.targetStepIndex === stepIndex ||
				( stepId && d.targetNodeId === stepId )
		);
	}, [
		runStep,
		runReport,
		steps,
		edges,
		abilities,
		workflowIndex,
		stepIndex,
		stepId,
	] );

	const formattedRunOutput = useMemo(
		() =>
			runStep?.output !== undefined
				? stringifyJson( runStep.output )
				: '',
		[ runStep?.output ]
	);

	if ( ! step ) {
		return null;
	}

	let loopPanelTitle = __( 'Loop', 'baton' );
	if ( step.loop?.field && downstreamLoopMismatches.length > 0 ) {
		loopPanelTitle = __( 'Loop (Active) · Update later steps', 'baton' );
	} else if ( step.loop?.field ) {
		loopPanelTitle = __( 'Loop (Active)', 'baton' );
	} else if ( downstreamLoopMismatches.length > 0 ) {
		loopPanelTitle = __( 'Loop · Update later steps', 'baton' );
	}

	const inputSummary =
		ability?.input_summary?.summary || __( 'No input', 'baton' );
	const outputSummary =
		ability?.output_summary?.summary || __( 'Unknown', 'baton' );
	const staticInputTitle =
		stepValidation.missing.length > 0
			? sprintf(
					/* translators: %d: number of missing required input fields */
					__( 'Static Input · %d missing', 'baton' ),
					stepValidation.missing.length
				)
			: __( 'Static Input', 'baton' );

	return (
		<div className="baton-inspector__panels">
			<PanelBody
				title={ sprintf(
					/* translators: %d: 1-based step number */
					__( 'Step %d · Ability', 'baton' ),
					stepIndex + 1
				) }
				initialOpen
			>
				<AbilitySelect
					value={ step.ability }
					abilities={ abilities }
					onChange={ ( slug ) =>
						onUpdateStep(
							stepIndex,
							applyAbilityChange( step, slug, abilities )
						)
					}
				/>
				<AbilityAnnotationBadges
					ability={ ability }
					variant="badge"
					showExtended
				/>
				{ ability?.description && (
					<p className="baton-inspector__help">
						{ ability.description }
					</p>
				) }
				<div className="baton-inspector__row-actions">
					<Button
						variant="secondary"
						size="compact"
						onClick={ () => onDuplicateStep( stepIndex ) }
					>
						{ __( 'Duplicate', 'baton' ) }
					</Button>
					<Button
						variant="secondary"
						size="compact"
						isDestructive
						onClick={ () => onRemoveStep( stepIndex ) }
					>
						{ __( 'Remove step', 'baton' ) }
					</Button>
				</div>
			</PanelBody>

			<PanelBody title={ staticInputTitle } initialOpen>
				<p className="baton-inspector__help">
					{ __(
						'Base input merged before incoming Data Filter mappings.',
						'baton'
					) }
				</p>
				<StepLoopWarning
					mismatches={ templateLoopMismatches }
					onApplyChoice={
						onFixStepTemplateLoop
							? ( upstreamStepIndex, prefix ) =>
									onFixStepTemplateLoop(
										stepIndex,
										upstreamStepIndex,
										prefix
									)
							: null
					}
				/>
				<SchemaInputForm
					ability={ ability }
					value={ step.input }
					step={ step }
					stepIndex={ stepIndex }
					steps={ steps }
					edges={ edges }
					abilities={ abilities }
					precomputed={ workflowIndex }
					initialInput={ initialInput }
					onChange={ ( nextInput ) =>
						onUpdateStep( stepIndex, { input: nextInput } )
					}
					compact
				/>
				<div className="baton-inspector__row-actions">
					<Button
						variant="secondary"
						size="compact"
						onClick={ () => onExpandIoModal( stepIndex, 'input' ) }
					>
						{ __( 'Expand input & schema…', 'baton' ) }
					</Button>
				</div>
			</PanelBody>

			{ ability && (
				<PanelBody
					title={ __( 'Schema Contract', 'baton' ) }
					initialOpen={ false }
				>
					<div className="baton-inspector__schema-pair">
						<button
							type="button"
							className="baton-io-chip"
							onClick={ () =>
								onExpandIoModal( stepIndex, 'input' )
							}
						>
							<span className="baton-io-chip__label">
								{ __( 'Input schema', 'baton' ) }
							</span>
							<span className="baton-io-chip__value">
								{ inputSummary }
							</span>
						</button>
						<button
							type="button"
							className="baton-io-chip"
							onClick={ () =>
								onExpandIoModal( stepIndex, 'output' )
							}
						>
							<span className="baton-io-chip__label">
								{ __( 'Output schema', 'baton' ) }
							</span>
							<span className="baton-io-chip__value">
								{ outputSummary }
							</span>
						</button>
					</div>
				</PanelBody>
			) }

			{ ability && (
				<PanelBody
					title={ loopPanelTitle }
					initialOpen={
						Boolean( step.loop ) ||
						downstreamLoopMismatches.length > 0
					}
				>
					<LoopPanel
						step={ step }
						ability={ ability }
						mismatches={ downstreamLoopMismatches }
						onToggle={ ( enabled ) =>
							onUpdateStep( stepIndex, {
								loop: enabled ? { field: '' } : null,
							} )
						}
						onFieldChange={ ( field ) =>
							onUpdateStep( stepIndex, { loop: { field } } )
						}
						onNavigateMismatch={ onNavigateLoopMismatch }
					/>
				</PanelBody>
			) }

			<StepInspectorSlot fillProps={ stepFillProps } />

			{ runStep && (
				<PanelBody
					title={
						runStep.success
							? __( 'Last Run · Passed', 'baton' )
							: __( 'Last Run · Failed', 'baton' )
					}
					initialOpen
				>
					{ runStep.error && (
						<Notice status="error" isDismissible={ false }>
							{ runStep.error }
						</Notice>
					) }
					{ Array.isArray( runStep.warnings ) &&
						runStep.warnings.length > 0 && (
							<Notice status="warning" isDismissible={ false }>
								{ runStep.warnings.join( ' ' ) }
							</Notice>
						) }
					{ runStepLoopDiagnostics.length > 0 && (
						<>
							{ runStepLoopDiagnostics.every(
								( d ) => d.isResolved
							) ? (
								<p
									className="baton-console__inline-resolved"
									role="status"
								>
									{ __(
										'Loop setting updated — run the workflow again to verify.',
										'baton'
									) }
								</p>
							) : (
								typeof onNavigateLoopMismatch === 'function' &&
								runStepLoopDiagnostics.some(
									( d ) =>
										! d.isResolved && d.kind === 'mapping'
								) && (
									<div className="baton-console__step-loop-actions">
										{ runStepLoopDiagnostics
											.filter(
												( d ) =>
													! d.isResolved &&
													d.kind === 'mapping'
											)
											.map( ( diag ) => (
												<Button
													key={ diag.key }
													variant="secondary"
													size="small"
													onClick={ () =>
														onNavigateLoopMismatch(
															diag
														)
													}
												>
													{ __(
														'Update data filter →',
														'baton'
													) }
												</Button>
											) ) }
									</div>
								)
							) }
						</>
					) }
					{ runStep.output !== undefined && (
						/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Scrollable JSON block focused to scope Cmd/Ctrl+A selection */
						<pre
							className="baton-schema-pre"
							tabIndex={ 0 }
							aria-label={ sprintf(
								/* translators: %d: 1-based step number */
								__( 'Step %d last run output JSON', 'baton' ),
								stepIndex + 1
							) }
							onKeyDown={ handleScopedSelectAllKeyDown }
						>
							{ formattedRunOutput }
						</pre>
					) }
				</PanelBody>
			) }
		</div>
	);
}

function DataFilterTab( {
	edgeId,
	sourceNodeId,
	targetStepIndex,
	steps,
	edges,
	abilities,
	initialInput,
	onUpdateStep,
	onDisconnectEdge,
	onExpandFilterModal,
} ) {
	const {
		stepNodeIds,
		incomingEdges,
		resolvedSourceNodeId,
		isInitialSource,
		mappingSource,
		downstream,
		downstreamAbility,
		upstreamIndex,
		upstreamAbility,
		upstreamLoops,
		isReadonlyScalarSource,
		scopedSavedMappings,
		sourceTree,
		targetTree,
	} = useEdgeFilterContext( {
		stepIndex: targetStepIndex,
		sourceNodeId,
		steps,
		edges,
		abilities,
		initialInput,
	} );

	const upstreamLabel = useMemo( () => {
		if ( isInitialSource ) {
			return __( 'Workflow input', 'baton' );
		}
		if ( upstreamIndex >= 0 && upstreamAbility?.label ) {
			return sprintf(
				/* translators: 1: 1-based upstream step number, 2: ability label */
				__( 'Step %1$d (%2$s)', 'baton' ),
				upstreamIndex + 1,
				upstreamAbility.label
			);
		}
		if ( upstreamIndex >= 0 ) {
			return sprintf(
				/* translators: %d: 1-based upstream step number */
				__( 'Step %d', 'baton' ),
				upstreamIndex + 1
			);
		}
		return resolvedSourceNodeId;
	}, [
		isInitialSource,
		upstreamAbility,
		upstreamIndex,
		resolvedSourceNodeId,
	] );

	const downstreamLabel = useMemo( () => {
		if ( targetStepIndex < 0 ) {
			return '';
		}
		if ( downstreamAbility?.label ) {
			return sprintf(
				/* translators: 1: 1-based target step number, 2: ability label */
				__( 'Step %1$d (%2$s)', 'baton' ),
				targetStepIndex + 1,
				downstreamAbility.label
			);
		}
		return sprintf(
			/* translators: %d: 1-based target step number */
			__( 'Step %d', 'baton' ),
			targetStepIndex + 1
		);
	}, [ targetStepIndex, downstreamAbility ] );

	const collisions = useMemo(
		() =>
			findMappingTargetCollisions(
				downstream?.input_mappings,
				targetStepIndex,
				stepNodeIds,
				incomingEdges,
				Boolean( downstreamAbility?.input_is_scalar )
			),
		[
			downstream?.input_mappings,
			targetStepIndex,
			stepNodeIds,
			incomingEdges,
			downstreamAbility?.input_is_scalar,
		]
	);

	const blankRow = useCallback(
		() => defaultMappingRow( targetStepIndex, mappingSource ),
		[ targetStepIndex, mappingSource ]
	);

	const [ rows, setRows ] = useState( () =>
		scopedSavedMappings.length
			? scopedSavedMappings.map( ( row ) => ( {
					...row,
					source: mappingSource,
				} ) )
			: [ blankRow() ]
	);

	const lastEdgeKeyRef = useRef(
		`${ edgeId }::${ resolvedSourceNodeId }::${ targetStepIndex }`
	);
	const lastCommittedMappingsRef = useRef( downstream?.input_mappings );

	useEffect( () => {
		const edgeKey = `${ edgeId }::${ resolvedSourceNodeId }::${ targetStepIndex }`;
		if (
			edgeKey === lastEdgeKeyRef.current &&
			downstream?.input_mappings === lastCommittedMappingsRef.current
		) {
			return;
		}
		lastEdgeKeyRef.current = edgeKey;
		lastCommittedMappingsRef.current = downstream?.input_mappings;
		setRows(
			scopedSavedMappings.length
				? scopedSavedMappings.map( ( row ) => ( {
						...row,
						source: mappingSource,
					} ) )
				: [ blankRow() ]
		);
	}, [
		edgeId,
		resolvedSourceNodeId,
		targetStepIndex,
		downstream?.input_mappings,
		scopedSavedMappings,
		mappingSource,
		blankRow,
	] );

	const commitRows = ( nextRows ) => {
		setRows( nextRows );
		if ( targetStepIndex >= 0 ) {
			const sanitized = sanitizeMappingsForSave(
				nextRows,
				downstreamAbility
			);
			const merged = replaceMappingsForEdge(
				downstream?.input_mappings,
				sanitized,
				resolvedSourceNodeId,
				targetStepIndex,
				stepNodeIds,
				incomingEdges
			);
			lastCommittedMappingsRef.current = merged;
			onUpdateStep( targetStepIndex, {
				input_mappings: merged,
			} );
		}
	};

	const updateRow = ( rowIndex, field, value ) => {
		commitRows(
			applyMappingRowUpdate(
				rows,
				rowIndex,
				field,
				value,
				mappingSource,
				isReadonlyScalarSource
			)
		);
	};

	const addRow = () => {
		setRows( ( prev ) => [ ...prev, blankRow() ] );
	};

	const removeRow = ( rowIndex ) => {
		const remaining = rows.filter( ( _, i ) => i !== rowIndex );
		commitRows( remaining.length ? remaining : [ blankRow() ] );
	};

	return (
		<div className="baton-inspector__panels">
			<PanelBody
				title={ __( 'Connection & Data Filter', 'baton' ) }
				initialOpen
			>
				{ targetStepIndex >= 0 ? (
					<>
						<p className="baton-inspector__help">
							{ sprintf(
								/* translators: 1: upstream source label, 2: downstream step label */
								__(
									'Map values from %1$s into %2$s input fields.',
									'baton'
								),
								upstreamLabel,
								downstreamLabel
							) }
						</p>

						{ collisions.length > 0 && (
							<Notice status="warning" isDismissible={ false }>
								{ sprintf(
									/* translators: %s: comma-separated list of conflicting target fields */
									__(
										'Multiple incoming edges map to %s — the later upstream step in execution order takes precedence.',
										'baton'
									),
									collisions
										.map(
											( c ) =>
												c.target ||
												__( 'entire input', 'baton' )
										)
										.join( ', ' )
								) }
							</Notice>
						) }

						<div className="baton-inspector__mappings">
							{ rows.map( ( row, rowIndex ) => {
								const loopMismatch = ! isInitialSource
									? getLoopPathMismatch(
											row.path,
											upstreamLoops,
											upstreamAbility
										)
									: null;

								return (
									<div
										key={ `map-${ rowIndex }` }
										className={ `baton-inspector__mapping-card${
											loopMismatch
												? ' is-loop-mismatch'
												: ''
										}` }
									>
										{ isReadonlyScalarSource ? (
											<div className="baton-mapping-readonly">
												<span className="baton-field-picker__label">
													{ __(
														'Source path',
														'baton'
													) }
												</span>
												<div className="baton-mapping-readonly__value">
													{ upstreamAbility
														?.source_display
														?.label ||
														__(
															'Upstream step output',
															'baton'
														) }
												</div>
											</div>
										) : (
											<FieldPathPicker
												mode="select"
												label={ __(
													'Source path',
													'baton'
												) }
												value={ row.path }
												tree={ sourceTree.tree }
												totalItems={
													sourceTree.totalItems
												}
												leafCount={
													sourceTree.leafCount
												}
												sourceLabel={ upstreamLabel }
												placeholder={ __(
													'Select field…',
													'baton'
												) }
												customPlaceholder="e.g. id or 0.email"
												emptyMessage={
													isInitialSource
														? __(
																'No initial input fields defined yet — enter a custom path below or add JSON to Workflow Input.',
																'baton'
															)
														: undefined
												}
												popoverPlacement="bottom-end"
												onChange={ ( val ) =>
													updateRow(
														rowIndex,
														'path',
														val
													)
												}
											/>
										) }

										<MappingLoopWarning
											mismatch={ loopMismatch }
											upstreamLabel={ upstreamLabel }
											onApplyPath={ ( nextPath ) =>
												updateRow(
													rowIndex,
													'path',
													nextPath
												)
											}
										/>

										{ downstreamAbility?.target_selectable ? (
											<FieldPathPicker
												mode="select"
												label={ __(
													'Target input',
													'baton'
												) }
												value={ row.target }
												tree={ targetTree.tree }
												totalItems={
													targetTree.totalItems
												}
												leafCount={
													targetTree.leafCount
												}
												sourceLabel={ downstreamLabel }
												placeholder={ __(
													'Select field…',
													'baton'
												) }
												customPlaceholder="e.g. where.type"
												popoverPlacement="bottom-end"
												onChange={ ( val ) =>
													updateRow(
														rowIndex,
														'target',
														val
													)
												}
											/>
										) : (
											<TextControl
												label={ __(
													'Target input',
													'baton'
												) }
												value={ row.target }
												placeholder={ __(
													'Entire input (leave blank)',
													'baton'
												) }
												onChange={ ( val ) =>
													updateRow(
														rowIndex,
														'target',
														val
													)
												}
											/>
										) }

										<Button
											variant="link"
											isDestructive
											size="small"
											onClick={ () =>
												removeRow( rowIndex )
											}
										>
											{ __( 'Remove mapping', 'baton' ) }
										</Button>
									</div>
								);
							} ) }
						</div>

						<div className="baton-inspector__row-actions">
							<Button
								variant="secondary"
								size="compact"
								onClick={ addRow }
							>
								{ __( '+ Add mapping', 'baton' ) }
							</Button>
							<Button
								variant="secondary"
								size="compact"
								onClick={ () =>
									onExpandFilterModal(
										targetStepIndex,
										resolvedSourceNodeId
									)
								}
							>
								{ __( 'Expand…', 'baton' ) }
							</Button>
						</div>
					</>
				) : (
					<p className="baton-inspector__help">
						{ __(
							'Select a step connection to configure its data filter mappings.',
							'baton'
						) }
					</p>
				) }

				<div className="baton-inspector__disconnect-wrap">
					<Button
						variant="secondary"
						size="compact"
						isDestructive
						onClick={ () => onDisconnectEdge( edgeId ) }
					>
						{ __( 'Disconnect wire', 'baton' ) }
					</Button>
				</div>
			</PanelBody>
		</div>
	);
}

function Inspector( {
	activeTab,
	onTabChange,
	onClose,
	selection,
	postId,
	excerpt,
	onExcerptChange,
	abilitySlug,
	surfaces,
	onToggleSurface,
	abilitiesRestBase,
	mcpAdapterActive,
	mcpToolName,
	mcpEndpointUrl,
	deleteUrl,
	channelsExpanded,
	onToggleChannels,
	steps,
	edges,
	multiRootWarning,
	abilities,
	initialInput,
	runReport,
	onInitialInputChange,
	onUpdateStep,
	onNavigateLoopMismatch,
	onFixStepTemplateLoop,
	onDuplicateStep,
	onRemoveStep,
	onDisconnectEdge,
	onExpandInputModal,
	onExpandIoModal,
	onExpandFilterModal,
} ) {
	let selectionLabel = __( 'Step', 'baton' );
	if ( 'input' === selection?.type ) {
		selectionLabel = __( 'Input', 'baton' );
	} else if ( 'step' === selection?.type ) {
		selectionLabel = sprintf(
			/* translators: %d: 1-based step number */
			__( 'Step %d', 'baton' ),
			selection.stepIndex + 1
		);
	} else if ( 'edge' === selection?.type ) {
		selectionLabel = __( 'Data filter', 'baton' );
	}

	const hasSelection = Boolean( selection );
	const resolvedTab =
		'selection' === activeTab && hasSelection ? 'selection' : 'workflow';

	const workflowContext = useMemo(
		() => ( {
			postId,
			excerpt,
			abilitySlug,
			surfaces,
			steps,
			initialInput,
			runReport,
			onToggleSurface,
		} ),
		[
			postId,
			excerpt,
			abilitySlug,
			surfaces,
			steps,
			initialInput,
			runReport,
			onToggleSurface,
		]
	);

	return (
		<aside
			className="baton-studio-inspector"
			aria-label={ __( 'Workflow inspector', 'baton' ) }
		>
			<div className="baton-studio-inspector__header">
				<div
					className="baton-studio-inspector__tabs"
					role="tablist"
					aria-label={ __( 'Inspector sections', 'baton' ) }
				>
					<button
						type="button"
						role="tab"
						aria-selected={ 'workflow' === resolvedTab }
						className={ `baton-studio-inspector__tab${
							'workflow' === resolvedTab ? ' is-active' : ''
						}` }
						onClick={ () => onTabChange( 'workflow' ) }
					>
						{ __( 'Workflow', 'baton' ) }
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={ 'selection' === resolvedTab }
						disabled={ ! hasSelection }
						className={ `baton-studio-inspector__tab${
							'selection' === resolvedTab ? ' is-active' : ''
						}` }
						onClick={ () => onTabChange( 'selection' ) }
					>
						{ selectionLabel }
					</button>
				</div>
				<button
					type="button"
					className="baton-studio-inspector__close"
					aria-label={ __( 'Close inspector', 'baton' ) }
					title={ __( 'Close inspector', 'baton' ) }
					onClick={ onClose }
				>
					×
				</button>
			</div>

			<div className="baton-studio-inspector__body">
				{ 'workflow' === resolvedTab && (
					<WorkflowTab
						postId={ postId }
						excerpt={ excerpt }
						onExcerptChange={ onExcerptChange }
						abilitySlug={ abilitySlug }
						surfaces={ surfaces }
						onToggleSurface={ onToggleSurface }
						abilitiesRestBase={ abilitiesRestBase }
						mcpAdapterActive={ mcpAdapterActive }
						mcpToolName={ mcpToolName }
						mcpEndpointUrl={ mcpEndpointUrl }
						deleteUrl={ deleteUrl }
						channelsExpanded={ channelsExpanded }
						onToggleChannels={ onToggleChannels }
						multiRootWarning={ multiRootWarning }
						workflowContext={ workflowContext }
					/>
				) }

				{ 'selection' === resolvedTab &&
					'input' === selection?.type && (
						<WorkflowInputTab
							initialInput={ initialInput }
							onInitialInputChange={ onInitialInputChange }
							onExpandModal={ onExpandInputModal }
						/>
					) }

				{ 'selection' === resolvedTab && 'step' === selection?.type && (
					<StepTab
						key={
							steps[ selection.stepIndex ]?.id ||
							`step-${ selection.stepIndex }`
						}
						stepIndex={ selection.stepIndex }
						step={ steps[ selection.stepIndex ] }
						steps={ steps }
						edges={ edges }
						abilities={ abilities }
						initialInput={ initialInput }
						runReport={ runReport }
						onUpdateStep={ onUpdateStep }
						onNavigateLoopMismatch={ onNavigateLoopMismatch }
						onFixStepTemplateLoop={ onFixStepTemplateLoop }
						onDuplicateStep={ onDuplicateStep }
						onRemoveStep={ onRemoveStep }
						onExpandIoModal={ onExpandIoModal }
					/>
				) }

				{ 'selection' === resolvedTab && 'edge' === selection?.type && (
					<DataFilterTab
						key={
							selection.edgeId ||
							`${ selection.source }->${ selection.targetStepIndex }`
						}
						edgeId={ selection.edgeId }
						sourceNodeId={ selection.source }
						targetStepIndex={ selection.targetStepIndex }
						steps={ steps }
						edges={ edges }
						abilities={ abilities }
						initialInput={ initialInput }
						onUpdateStep={ onUpdateStep }
						onDisconnectEdge={ onDisconnectEdge }
						onExpandFilterModal={ onExpandFilterModal }
					/>
				) }
			</div>
		</aside>
	);
}

export default memo( Inspector );
