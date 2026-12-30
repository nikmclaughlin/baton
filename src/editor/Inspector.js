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
	MappingLoopWarning,
	StepLoopWarning,
	defaultMappingRow,
} from './components';
import FieldPathPicker from './FieldPathPicker';
import SchemaInputForm from './SchemaInputForm';
import {
	buildDataFilterSourceTree,
	buildWorkflowGraphIndex,
	extractRunLoopFailureDiagnostics,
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
	isLoopContainer,
	isSafeAdminUrl,
	safeJsonParse,
	sanitizeMappingsForSave,
	stringifyJson,
} from './utils';
import {
	findMappingTargetCollisions,
	normalizeEdges,
	replaceMappingsForEdge,
	resolveStepNodeIds,
	runStepForNode,
	topologicalSortSteps,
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

function LoopContainerTab( {
	stepIndex,
	container,
	steps,
	edges,
	abilities,
	initialInput,
	runReport,
	onUpdateStep,
	onAddInnerStep,
	onSelectInnerStep,
	onDuplicateStep,
	onRemoveStep,
} ) {
	const stepNodeIds = useMemo( () => resolveStepNodeIds( steps ), [ steps ] );
	const containerId = stepNodeIds[ stepIndex ] || container?.id || '';
	const runStep = runStepForNode( runReport, containerId, stepIndex );
	const loopCfg = container?.loop || { source: 'previous', path: '$' };
	const loopSource = loopCfg.source || 'previous';
	const loopPath = loopSource === 'static' ? '' : loopCfg.path || '$';

	const [ staticDraft, setStaticDraft ] = useState( () =>
		stringifyJson( Array.isArray( loopCfg.static ) ? loopCfg.static : [] )
	);
	const [ staticError, setStaticError ] = useState( false );

	const outerGraph = useMemo(
		() =>
			topologicalSortSteps(
				stepNodeIds,
				normalizeEdges( edges, stepNodeIds )
			),
		[ stepNodeIds, edges ]
	);

	// Candidate upstream outer steps (all outer steps except self).
	const upstreamStepOptions = useMemo( () => {
		const opts = [];
		steps.forEach( ( s, idx ) => {
			if ( idx === stepIndex ) {
				return;
			}
			const id = stepNodeIds[ idx ];
			if ( ! id ) {
				return;
			}
			let label;
			if ( isLoopContainer( s ) ) {
				label = s.label
					? sprintf(
							/* translators: 1: 1-based step number, 2: loop label */
							__( 'Step %1$d · Loop (%2$s)', 'baton' ),
							idx + 1,
							s.label
						)
					: sprintf(
							/* translators: %d: 1-based step number */
							__( 'Step %d · Loop', 'baton' ),
							idx + 1
						);
			} else {
				const ab = getAbility( abilities, s?.ability );
				label = ab?.label
					? sprintf(
							/* translators: 1: 1-based step number, 2: ability label */
							__( 'Step %1$d · %2$s', 'baton' ),
							idx + 1,
							ab.label
						)
					: sprintf(
							/* translators: %d: 1-based step number */
							__( 'Step %d', 'baton' ),
							idx + 1
						);
			}
			opts.push( { id, idx, step: s, label } );
		} );
		return opts;
	}, [ steps, stepIndex, stepNodeIds, abilities ] );

	// Resolve source tree for the currently selected array source.
	const resolvedSourceTree = useMemo( () => {
		if ( loopSource === 'static' ) {
			return { items: [], tree: [], leafCount: 0, totalItems: 0 };
		}
		if ( loopSource === 'initial' ) {
			return buildDataFilterSourceTree( {
				isInitialSource: true,
				initialInput,
			} );
		}

		let srcIdx = -1;
		if ( loopSource === 'previous' ) {
			const parents = outerGraph.parentsByStep[ containerId ] || [];
			if ( parents.length > 0 ) {
				srcIdx = stepNodeIds.indexOf( parents[ parents.length - 1 ] );
			} else if ( stepIndex > 0 ) {
				srcIdx = stepIndex - 1;
			}
		} else {
			srcIdx = stepNodeIds.indexOf( loopSource );
		}

		if ( srcIdx < 0 ) {
			return { items: [], tree: [], leafCount: 0, totalItems: 0 };
		}
		const srcStep = steps[ srcIdx ];
		const srcIsLoop = isLoopContainer( srcStep );
		const srcAbility = srcIsLoop
			? null
			: getAbility( abilities, srcStep?.ability );
		return buildDataFilterSourceTree( {
			isInitialSource: false,
			upstreamStep: srcStep,
			upstreamAbility: srcAbility,
			abilities,
			initialInput,
		} );
	}, [
		loopSource,
		initialInput,
		outerGraph,
		containerId,
		stepNodeIds,
		stepIndex,
		steps,
		abilities,
	] );

	const innerSteps = useMemo(
		() => ( Array.isArray( container?.steps ) ? container.steps : [] ),
		[ container?.steps ]
	);
	const innerNodeIds = useMemo(
		() => resolveStepNodeIds( innerSteps ),
		[ innerSteps ]
	);
	const innerEdges = useMemo(
		() => normalizeEdges( container?.edges, innerNodeIds, 'loop' ),
		[ container?.edges, innerNodeIds ]
	);
	const explicitOutputIds = useMemo(
		() =>
			new Set(
				innerEdges
					.filter( ( e ) => e.target === 'loop_output' )
					.map( ( e ) => e.source )
			),
		[ innerEdges ]
	);

	const toggleInnerOutput = ( innerId ) => {
		if ( ! innerId ) {
			return;
		}
		const isExplicit = explicitOutputIds.has( innerId );
		const nextEdges = isExplicit
			? innerEdges.filter(
					( e ) =>
						! ( e.source === innerId && e.target === 'loop_output' )
				)
			: [
					...innerEdges,
					{
						id: `edge-${ innerId }-to-loop_output`,
						source: innerId,
						target: 'loop_output',
					},
				];
		onUpdateStep( stepIndex, { edges: nextEdges } );
	};

	const updateLoop = ( patch ) => {
		const next = {
			...loopCfg,
			...patch,
		};
		if ( next.source === 'static' ) {
			onUpdateStep( stepIndex, {
				loop: {
					source: 'static',
					path: '',
					static: Array.isArray( next.static ) ? next.static : [],
				},
			} );
		} else {
			onUpdateStep( stepIndex, {
				loop: {
					source: next.source || 'previous',
					path: next.path || '$',
				},
			} );
		}
	};

	const handleSourceChange = ( nextSource ) => {
		if ( nextSource === 'static' ) {
			const currentStatic = Array.isArray( loopCfg.static )
				? loopCfg.static
				: [];
			setStaticDraft( stringifyJson( currentStatic ) );
			setStaticError( false );
			updateLoop( { source: 'static', static: currentStatic } );
		} else {
			updateLoop( { source: nextSource, path: '$' } );
		}
	};

	const handleStaticChange = ( nextText ) => {
		setStaticDraft( nextText );
		try {
			const parsed = safeJsonParse( nextText );
			if ( ! Array.isArray( parsed ) ) {
				setStaticError( true );
				return;
			}
			setStaticError( false );
			updateLoop( { source: 'static', static: parsed } );
		} catch {
			setStaticError( true );
		}
	};

	const formattedRunOutput = useMemo(
		() =>
			runStep?.output !== undefined
				? stringifyJson( runStep.output )
				: '',
		[ runStep?.output ]
	);

	if ( ! container ) {
		return null;
	}

	return (
		<div className="baton-inspector__panels">
			<PanelBody
				title={ sprintf(
					/* translators: %d: 1-based step number */
					__( 'Step %d · Loop Container', 'baton' ),
					stepIndex + 1
				) }
				initialOpen
			>
				<TextControl
					label={ __( 'Label', 'baton' ) }
					value={ container.label || '' }
					placeholder={ __( 'e.g. For each order', 'baton' ) }
					onChange={ ( val ) =>
						onUpdateStep( stepIndex, { label: val } )
					}
					__nextHasNoMarginBottom
				/>
				<p className="baton-inspector__help">
					{ __(
						'Runs every step inside this container once per item in the input array. Inside steps access the current item via loop.item, loop.iteration, and loop.input_count.',
						'baton'
					) }
				</p>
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
						{ __( 'Remove loop', 'baton' ) }
					</Button>
				</div>
			</PanelBody>

			<PanelBody title={ __( 'Array Source', 'baton' ) } initialOpen>
				<div className="baton-inspector__field">
					<label
						className="baton-inspector__label"
						htmlFor={ `baton-loop-source-${ containerId }` }
					>
						{ __( 'Iterate over source', 'baton' ) }
					</label>
					<select
						id={ `baton-loop-source-${ containerId }` }
						className="baton-ability-select"
						value={ loopSource }
						onChange={ ( e ) =>
							handleSourceChange( e.target.value )
						}
					>
						<option value="previous">
							{ __( 'Previous step output', 'baton' ) }
						</option>
						<option value="initial">
							{ __( 'Workflow input (initial)', 'baton' ) }
						</option>
						{ upstreamStepOptions.map( ( opt ) => (
							<option key={ opt.id } value={ opt.id }>
								{ opt.label }
							</option>
						) ) }
						<option value="static">
							{ __( 'Static JSON array', 'baton' ) }
						</option>
					</select>
				</div>

				{ loopSource === 'static' ? (
					<div className="baton-inspector__field">
						<TextareaControl
							label={ __( 'Static array JSON', 'baton' ) }
							value={ staticDraft }
							onChange={ handleStaticChange }
							rows={ 5 }
							className="baton-json-textarea"
							help={
								staticError
									? __(
											'Must be a valid JSON array, e.g. ["post", "page"] or [{"id": 1}].',
											'baton'
										)
									: __(
											'Each array element runs the inner steps once.',
											'baton'
										)
							}
						/>
						{ staticError && (
							<Notice status="error" isDismissible={ false }>
								{ __(
									'Enter a valid JSON array (starting with [).',
									'baton'
								) }
							</Notice>
						) }
					</div>
				) : (
					<div className="baton-inspector__field">
						<FieldPathPicker
							mode="select"
							label={ __( 'Array path', 'baton' ) }
							value={ loopPath }
							tree={ resolvedSourceTree.tree }
							totalItems={ resolvedSourceTree.totalItems }
							leafCount={ resolvedSourceTree.leafCount }
							placeholder={ __(
								'Whole output ($) or select field…',
								'baton'
							) }
							customPlaceholder="e.g. orders or $"
							popoverPlacement="bottom-end"
							onChange={ ( val ) =>
								updateLoop( { path: val || '$' } )
							}
						/>
						<p className="baton-inspector__help">
							{ __(
								'Use "$" when the upstream source itself returns a list, or pick an array property like "orders".',
								'baton'
							) }
						</p>
					</div>
				) }
			</PanelBody>

			<PanelBody
				title={ sprintf(
					/* translators: %d: number of inner steps */
					__( 'Inner Steps (%d)', 'baton' ),
					innerSteps.length
				) }
				initialOpen
			>
				{ innerSteps.length === 0 ? (
					<p className="baton-inspector__help">
						{ __(
							'No steps inside this loop yet. Add one or more steps to run per item.',
							'baton'
						) }
					</p>
				) : (
					<ul className="baton-loop-inspector__inner-list">
						{ innerSteps.map( ( inner, iIdx ) => {
							const innerId = innerNodeIds[ iIdx ];
							const ab = getAbility( abilities, inner?.ability );
							const isOutput = explicitOutputIds.has( innerId );
							return (
								<li
									key={ innerId || `inner-${ iIdx }` }
									className="baton-loop-inspector__inner-row"
								>
									<button
										type="button"
										className="baton-loop-inspector__inner-btn"
										onClick={ () =>
											onSelectInnerStep?.(
												stepIndex,
												iIdx
											)
										}
									>
										<span className="baton-loop-inspector__inner-label">
											<span>
												{ sprintf(
													/* translators: 1: inner index, 2: ability label */
													__( '%1$d. %2$s', 'baton' ),
													iIdx + 1,
													ab?.label ||
														inner?.ability ||
														__(
															'Choose an ability',
															'baton'
														)
												) }
											</span>
											<AbilityAnnotationBadges
												ability={ ab }
												variant="mini"
											/>
										</span>
										<span aria-hidden="true">→</span>
									</button>
									<button
										type="button"
										className={ `baton-loop-inspector__output-toggle${
											isOutput ? ' is-active' : ''
										}` }
										title={
											isOutput
												? __(
														'Wired to Loop output — click to unwire',
														'baton'
													)
												: __(
														'Wire this step directly to Loop output',
														'baton'
													)
										}
										onClick={ () =>
											toggleInnerOutput( innerId )
										}
									>
										{ isOutput
											? __( 'Output ✓', 'baton' )
											: __( 'Output', 'baton' ) }
									</button>
								</li>
							);
						} ) }
					</ul>
				) }
				<p className="baton-inspector__help">
					{ explicitOutputIds.size > 0
						? __(
								'Only steps marked Output (or wired to the Loop output port) are collected in results.',
								'baton'
							)
						: __(
								'No explicit output wired — terminal inner step(s) are collected automatically.',
								'baton'
							) }
				</p>
				<div className="baton-inspector__row-actions">
					<Button
						variant="secondary"
						size="compact"
						onClick={ () => onAddInnerStep?.( stepIndex ) }
					>
						{ __( '+ Add step inside loop', 'baton' ) }
					</Button>
				</div>
			</PanelBody>

			<PanelBody
				title={ __( 'Container Output Shape', 'baton' ) }
				initialOpen={ false }
			>
				<p className="baton-inspector__help">
					{ __(
						'Downstream steps receive an object with these properties:',
						'baton'
					) }
				</p>
				<ul className="baton-loop-inspector__schema-list">
					<li>
						<code>results</code> —{ ' ' }
						{ __( 'array of per-iteration outputs', 'baton' ) }
					</li>
					<li>
						<code>input_count</code> —{ ' ' }
						{ __( 'input array length', 'baton' ) }
					</li>
					<li>
						<code>iteration_count</code> —{ ' ' }
						{ __( 'iterations executed', 'baton' ) }
					</li>
					<li>
						<code>results_count</code> —{ ' ' }
						{ __( 'entries collected in results', 'baton' ) }
					</li>
				</ul>
			</PanelBody>

			{ runStep && (
				<PanelBody
					title={
						runStep.success
							? __( 'Last Run · Passed', 'baton' )
							: __( 'Last Run · Failed', 'baton' )
					}
					initialOpen
				>
					{ runStep.loop && (
						<p className="baton-inspector__help">
							{ sprintf(
								/* translators: 1: iteration count, 2: input count, 3: results count */
								__(
									'Ran %1$d of %2$d items (%3$d results).',
									'baton'
								),
								Number( runStep.loop.iteration_count ?? 0 ),
								Number( runStep.loop.input_count ?? 0 ),
								Number( runStep.loop.results_count ?? 0 )
							) }
						</p>
					) }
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
					{ formattedRunOutput && (
						/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Scrollable JSON block focused to scope Cmd/Ctrl+A selection */
						<pre
							className="baton-inspector__run-output"
							tabIndex={ 0 }
							aria-label={ __(
								'Loop container last run output JSON',
								'baton'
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

function StepTab( {
	stepIndex,
	step,
	steps,
	edges,
	abilities,
	initialInput,
	runReport,
	loopContext = null,
	onSelectParentLoop = null,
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
	const runStep = loopContext
		? null
		: runStepForNode( runReport, stepId, stepIndex );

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
			{ loopContext && (
				<div className="baton-inspector__loop-breadcrumb">
					<span>
						{ sprintf(
							/* translators: %s: parent loop label */
							__( 'Inside loop: %s', 'baton' ),
							loopContext.container?.label ||
								__( 'Loop', 'baton' )
						) }
					</span>
					{ typeof onSelectParentLoop === 'function' && (
						<Button
							variant="link"
							size="small"
							onClick={ onSelectParentLoop }
						>
							{ __( 'Configure loop ↑', 'baton' ) }
						</Button>
					) }
				</div>
			) }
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
					loopContext={ loopContext }
					initialInput={ initialInput }
					onChange={ ( nextInput ) =>
						onUpdateStep( stepIndex, { input: nextInput } )
					}
					compact
				/>
				{ ! loopContext && (
					<div className="baton-inspector__row-actions">
						<Button
							variant="secondary"
							size="compact"
							onClick={ () =>
								onExpandIoModal( stepIndex, 'input' )
							}
						>
							{ __( 'Expand input & schema…', 'baton' ) }
						</Button>
					</div>
				) }
			</PanelBody>

			{ ability && ! loopContext && (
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
	targetNodeId = '',
	targetStepIndex,
	steps,
	edges,
	abilities,
	initialInput,
	entryNodeId = 'input',
	loopContext = null,
	onUpdateStep,
	onDisconnectEdge,
	onExpandFilterModal,
	onSelectStep = null,
} ) {
	const {
		stepNodeIds,
		incomingEdges,
		resolvedSourceNodeId,
		isInitialSource,
		isLoopContext,
		mappingSource,
		downstream,
		downstreamAbility,
		upstreamIndex,
		upstream,
		upstreamAbility,
		upstreamLoops,
		upstreamIsLoopContainer,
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
		entryNodeId,
		loopContext,
	} );

	const upstreamLabel = useMemo( () => {
		if ( isLoopContext ) {
			return __( 'Loop item (loop)', 'baton' );
		}
		if ( isInitialSource ) {
			return __( 'Workflow input', 'baton' );
		}
		if ( upstreamIsLoopContainer ) {
			return upstream?.label
				? sprintf(
						/* translators: %s: loop label */
						__( 'Loop (%s)', 'baton' ),
						upstream.label
					)
				: sprintf(
						/* translators: %d: 1-based upstream step number */
						__( 'Step %d (Loop)', 'baton' ),
						upstreamIndex + 1
					);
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
		isLoopContext,
		isInitialSource,
		upstreamIsLoopContainer,
		upstream,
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
				incomingEdges,
				entryNodeId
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

	if ( targetNodeId === 'loop_output' ) {
		return (
			<div className="baton-inspector__panels">
				<PanelBody
					title={ __( 'Loop Result Connection', 'baton' ) }
					initialOpen
				>
					<p className="baton-inspector__help">
						{ sprintf(
							/* translators: %s: inner step label */
							__(
								'This wire collects %s into the Loop Container’s results array on each iteration (ignoring other side-effect branches).',
								'baton'
							),
							upstreamLabel
						) }
					</p>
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

	if ( isLoopContainer( downstream ) ) {
		return (
			<div className="baton-inspector__panels">
				<PanelBody
					title={ __( 'Loop Container Connection', 'baton' ) }
					initialOpen
				>
					<p className="baton-inspector__help">
						{ sprintf(
							/* translators: %s: upstream source label */
							__(
								'This wire feeds %s into a Loop Container. Configure which array path to iterate over on the Loop Container itself.',
								'baton'
							),
							upstreamLabel
						) }
					</p>
					<div className="baton-inspector__row-actions">
						{ typeof onSelectStep === 'function' && (
							<Button
								variant="secondary"
								size="compact"
								onClick={ () =>
									onSelectStep( targetStepIndex )
								}
							>
								{ __( 'Configure Loop Container →', 'baton' ) }
							</Button>
						) }
					</div>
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
											upstreamAbility,
											upstreamIsLoopContainer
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
											isLoopContainer={
												upstreamIsLoopContainer
											}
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
	onSelectStep,
	onSelectInnerStep,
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
	onAddInnerStep,
	onUpdateInnerStep,
	onDuplicateInnerStep,
	onRemoveInnerStep,
	onDisconnectInnerEdge,
	onNavigateLoopMismatch,
	onFixStepTemplateLoop,
	onDuplicateStep,
	onRemoveStep,
	onDisconnectEdge,
	onExpandInputModal,
	onExpandIoModal,
	onExpandFilterModal,
} ) {
	const selectedOuterStep =
		'step' === selection?.type ? steps[ selection.stepIndex ] : null;
	const selectedIsLoopContainer = isLoopContainer( selectedOuterStep );

	let selectionLabel = __( 'Step', 'baton' );
	if ( 'input' === selection?.type ) {
		selectionLabel = __( 'Input', 'baton' );
	} else if ( 'step' === selection?.type ) {
		selectionLabel = selectedIsLoopContainer
			? __( 'Loop', 'baton' )
			: sprintf(
					/* translators: %d: 1-based step number */
					__( 'Step %d', 'baton' ),
					selection.stepIndex + 1
				);
	} else if ( 'innerStep' === selection?.type ) {
		selectionLabel = sprintf(
			/* translators: %d: 1-based inner step number */
			__( 'Loop Step %d', 'baton' ),
			selection.innerIndex + 1
		);
	} else if (
		'edge' === selection?.type ||
		'innerEdge' === selection?.type
	) {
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

				{ 'selection' === resolvedTab &&
					'step' === selection?.type &&
					selectedIsLoopContainer && (
						<LoopContainerTab
							key={
								selectedOuterStep?.id ||
								`loop-${ selection.stepIndex }`
							}
							stepIndex={ selection.stepIndex }
							container={ selectedOuterStep }
							steps={ steps }
							edges={ edges }
							abilities={ abilities }
							initialInput={ initialInput }
							runReport={ runReport }
							onUpdateStep={ onUpdateStep }
							onAddInnerStep={ onAddInnerStep }
							onSelectInnerStep={ onSelectInnerStep }
							onDuplicateStep={ onDuplicateStep }
							onRemoveStep={ onRemoveStep }
						/>
					) }

				{ 'selection' === resolvedTab &&
					'step' === selection?.type &&
					! selectedIsLoopContainer && (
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

				{ 'selection' === resolvedTab &&
					'innerStep' === selection?.type &&
					isLoopContainer( steps[ selection.containerIndex ] ) && (
						<StepTab
							key={
								steps[ selection.containerIndex ]?.steps?.[
									selection.innerIndex
								]?.id ||
								`inner-${ selection.containerIndex }-${ selection.innerIndex }`
							}
							stepIndex={ selection.innerIndex }
							step={
								steps[ selection.containerIndex ]?.steps?.[
									selection.innerIndex
								]
							}
							steps={
								steps[ selection.containerIndex ]?.steps || []
							}
							edges={ normalizeEdges(
								steps[ selection.containerIndex ]?.edges,
								resolveStepNodeIds(
									steps[ selection.containerIndex ]?.steps ||
										[]
								),
								'loop'
							) }
							abilities={ abilities }
							initialInput={ initialInput }
							runReport={ null }
							loopContext={ {
								container: steps[ selection.containerIndex ],
								containerId:
									steps[ selection.containerIndex ]?.id || '',
								containerIndex: selection.containerIndex,
								outerSteps: steps,
								outerEdges: edges,
							} }
							onSelectParentLoop={ () =>
								onSelectStep?.( selection.containerIndex )
							}
							onUpdateStep={ ( iIdx, patch ) =>
								onUpdateInnerStep?.(
									selection.containerIndex,
									iIdx,
									patch
								)
							}
							onDuplicateStep={ ( iIdx ) =>
								onDuplicateInnerStep?.(
									selection.containerIndex,
									iIdx
								)
							}
							onRemoveStep={ ( iIdx ) =>
								onRemoveInnerStep?.(
									selection.containerIndex,
									iIdx
								)
							}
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
						onSelectStep={ onSelectStep }
					/>
				) }

				{ 'selection' === resolvedTab &&
					'innerEdge' === selection?.type &&
					isLoopContainer( steps[ selection.containerIndex ] ) && (
						<DataFilterTab
							key={
								selection.edgeId ||
								`inner-${ selection.containerIndex }-${ selection.source }->${ selection.target || selection.targetStepIndex }`
							}
							edgeId={ selection.edgeId }
							sourceNodeId={ selection.source }
							targetNodeId={ selection.target || '' }
							targetStepIndex={ selection.targetStepIndex }
							steps={
								steps[ selection.containerIndex ]?.steps || []
							}
							edges={ normalizeEdges(
								steps[ selection.containerIndex ]?.edges,
								resolveStepNodeIds(
									steps[ selection.containerIndex ]?.steps ||
										[]
								),
								'loop'
							) }
							abilities={ abilities }
							initialInput={ initialInput }
							entryNodeId="loop"
							loopContext={ {
								container: steps[ selection.containerIndex ],
								containerId:
									steps[ selection.containerIndex ]?.id || '',
								containerIndex: selection.containerIndex,
								outerSteps: steps,
								outerEdges: edges,
							} }
							onUpdateStep={ ( iIdx, patch ) =>
								onUpdateInnerStep?.(
									selection.containerIndex,
									iIdx,
									patch
								)
							}
							onDisconnectEdge={ ( eId ) =>
								onDisconnectInnerEdge?.(
									selection.containerIndex,
									eId
								)
							}
							onExpandFilterModal={ () => {} }
						/>
					) }
			</div>
		</aside>
	);
}

export default memo( Inspector );
