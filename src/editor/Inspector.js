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
	SelectControl,
	TextareaControl,
	TextControl,
	ToggleControl,
} from '@wordpress/components';
import { __, sprintf } from '@wordpress/i18n';
import { AbilitySelect, LoopPanel, defaultMappingRow } from './components';
import {
	StepInspectorSlot,
	WorkflowInspectorSlot,
	useChannels,
} from './extensions';
import {
	applyAbilityChange,
	formatStepInput,
	getAbility,
	indentNestedLabel,
	parseStepInput,
	sanitizeMappingsForSave,
	stringifyJson,
} from './utils';
import { runStepForIndex, sanitizeStepId } from './graph';

function CopyChip( { value, label } ) {
	const [ copied, setCopied ] = useState( false );

	const handleCopy = () => {
		if ( ! value ) {
			return;
		}
		if ( navigator.clipboard?.writeText ) {
			navigator.clipboard.writeText( value ).then( () => {
				setCopied( true );
				window.setTimeout( () => setCopied( false ), 1800 );
			} );
		}
	};

	return (
		<div className="baton-inspector__copy-chip">
			<code className="baton-inspector__copy-code" title={ value }>
				{ value }
			</code>
			<button
				type="button"
				className="baton-inspector__copy-btn"
				onClick={ handleCopy }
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

			{ postId > 0 && deleteUrl && (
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
			const parsed = JSON.parse( text );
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
						'Default JSON object supplied to the workflow at run time. Map fields into Step 1 via its incoming Data Filter.',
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
	abilities,
	runReport,
	onUpdateStep,
	onDuplicateStep,
	onRemoveStep,
	onExpandIoModal,
} ) {
	const ability = getAbility( abilities, step?.ability );
	const runStep = runStepForIndex( runReport, stepIndex );
	const [ inputDraft, setInputDraft ] = useState( () =>
		formatStepInput( step?.input, ability )
	);
	const [ inputError, setInputError ] = useState( false );
	const lastInputContextRef = useRef( `${ stepIndex }::${ step?.ability }` );
	const lastCommittedInputRef = useRef( step?.input );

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

	useEffect( () => {
		const ctxKey = `${ stepIndex }::${ step?.ability }`;
		if (
			ctxKey === lastInputContextRef.current &&
			step?.input === lastCommittedInputRef.current
		) {
			return;
		}
		lastInputContextRef.current = ctxKey;
		lastCommittedInputRef.current = step?.input;
		setInputDraft( formatStepInput( step?.input, ability ) );
		setInputError( false );
	}, [ stepIndex, step?.ability, step?.input, ability ] );

	if ( ! step ) {
		return null;
	}

	const handleInputChange = ( text ) => {
		setInputDraft( text );
		if ( ability?.input_is_scalar ) {
			const nextVal = parseStepInput( text, ability );
			lastCommittedInputRef.current = nextVal;
			setInputError( false );
			onUpdateStep( stepIndex, { input: nextVal } );
			return;
		}
		if ( ! text.trim() ) {
			const empty = {};
			lastCommittedInputRef.current = empty;
			setInputError( false );
			onUpdateStep( stepIndex, { input: empty } );
			return;
		}
		try {
			const parsed = JSON.parse( text ) || {};
			lastCommittedInputRef.current = parsed;
			setInputError( false );
			onUpdateStep( stepIndex, { input: parsed } );
		} catch {
			setInputError( true );
		}
	};

	const inputSummary =
		ability?.input_summary?.summary || __( 'No input', 'baton' );
	const outputSummary =
		ability?.output_summary?.summary || __( 'Unknown', 'baton' );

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

			<PanelBody title={ __( 'Static Input', 'baton' ) } initialOpen>
				<p className="baton-inspector__help">
					{ __(
						'Base input merged before incoming Data Filter mappings.',
						'baton'
					) }
				</p>
				{ ability?.input_is_scalar ? (
					<TextControl
						label={ __( 'Value', 'baton' ) }
						value={ inputDraft }
						onChange={ handleInputChange }
					/>
				) : (
					<TextareaControl
						label={ __( 'JSON input', 'baton' ) }
						value={ inputDraft }
						onChange={ handleInputChange }
						rows={ 5 }
						className="baton-inspector__code-textarea"
					/>
				) }
				{ inputError && (
					<Notice status="error" isDismissible={ false }>
						{ __( 'Invalid JSON — fix syntax to apply.', 'baton' ) }
					</Notice>
				) }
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
					title={
						step.loop?.field
							? __( 'Loop (Active)', 'baton' )
							: __( 'Loop', 'baton' )
					}
					initialOpen={ Boolean( step.loop ) }
				>
					<LoopPanel
						step={ step }
						ability={ ability }
						onToggle={ ( enabled ) =>
							onUpdateStep( stepIndex, {
								loop: enabled ? { field: '' } : null,
							} )
						}
						onFieldChange={ ( field ) =>
							onUpdateStep( stepIndex, { loop: { field } } )
						}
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
					{ runStep.output !== undefined && (
						<pre className="baton-schema-pre">
							{ stringifyJson( runStep.output ) }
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
	abilities,
	onUpdateStep,
	onDisconnectEdge,
	onExpandFilterModal,
} ) {
	const downstream = targetStepIndex >= 0 ? steps[ targetStepIndex ] : null;
	const downstreamAbility = getAbility( abilities, downstream?.ability );
	const isInitialSource =
		'input' === sourceNodeId || ( ! sourceNodeId && targetStepIndex === 0 );

	const upstream = useMemo( () => {
		if ( isInitialSource ) {
			return null;
		}
		if ( sourceNodeId ) {
			const used = new Set( [ 'input' ] );
			for ( let i = 0; i < steps.length; i++ ) {
				const stable = sanitizeStepId( steps[ i ]?.id );
				const id =
					stable && ! used.has( stable ) ? stable : `step-${ i }`;
				used.add( id );
				if ( id === sourceNodeId ) {
					return steps[ i ];
				}
			}
		}
		return targetStepIndex > 0 ? steps[ targetStepIndex - 1 ] : null;
	}, [ isInitialSource, sourceNodeId, steps, targetStepIndex ] );

	const upstreamAbility = upstream
		? getAbility( abilities, upstream.ability )
		: null;
	const upstreamLoops = Boolean( upstream?.loop?.field );
	const sourceSelectable =
		Boolean( upstreamAbility?.source_selectable ) || upstreamLoops;

	const [ rows, setRows ] = useState( () => {
		const saved = downstream?.input_mappings;
		return saved?.length
			? saved.map( ( row ) => ( { ...row } ) )
			: [
					defaultMappingRow(
						isInitialSource ? 0 : Math.max( 1, targetStepIndex )
					),
			  ];
	} );

	const lastEdgeKeyRef = useRef( `${ edgeId }::${ targetStepIndex }` );
	const lastCommittedMappingsRef = useRef( downstream?.input_mappings );

	useEffect( () => {
		const edgeKey = `${ edgeId }::${ targetStepIndex }`;
		if (
			edgeKey === lastEdgeKeyRef.current &&
			downstream?.input_mappings === lastCommittedMappingsRef.current
		) {
			return;
		}
		lastEdgeKeyRef.current = edgeKey;
		lastCommittedMappingsRef.current = downstream?.input_mappings;
		const saved = downstream?.input_mappings;
		setRows(
			saved?.length
				? saved.map( ( row ) => ( { ...row } ) )
				: [
						defaultMappingRow(
							isInitialSource ? 0 : Math.max( 1, targetStepIndex )
						),
				  ]
		);
	}, [
		edgeId,
		targetStepIndex,
		isInitialSource,
		downstream?.input_mappings,
	] );

	const sourceOptions = useMemo( () => {
		if ( isInitialSource || ! upstreamAbility || ! sourceSelectable ) {
			return [];
		}
		if ( upstreamLoops ) {
			const itemPaths = upstreamAbility.output_paths || [];
			const opts = [
				{
					value: '*',
					label: __( 'All items (whole array)', 'baton' ),
				},
				{
					value: '0',
					label: __( 'First item', 'baton' ),
				},
			];
			itemPaths.forEach( ( p ) => {
				opts.push( {
					value: `0.${ p.value }`,
					label: `${ __( 'First item', 'baton' ) } · ${ p.label }`,
				} );
			} );
			itemPaths.forEach( ( p ) => {
				opts.push( {
					value: `*.${ p.value }`,
					label: `${ __( 'Each item', 'baton' ) } · ${ p.label }`,
				} );
			} );
			return opts;
		}
		return ( upstreamAbility.output_paths || [] ).map( ( p ) => ( {
			value: p.value,
			label: indentNestedLabel( p.label ),
		} ) );
	}, [ isInitialSource, upstreamAbility, upstreamLoops, sourceSelectable ] );

	const targetOptions = useMemo( () => {
		if ( ! downstreamAbility?.target_selectable ) {
			return [];
		}
		return ( downstreamAbility.input_targets || [] ).map( ( t ) => ( {
			value: t.value,
			label: indentNestedLabel( t.label ),
		} ) );
	}, [ downstreamAbility ] );

	const commitRows = ( nextRows ) => {
		setRows( nextRows );
		if ( targetStepIndex >= 0 ) {
			const sanitized = sanitizeMappingsForSave(
				nextRows,
				downstreamAbility
			);
			lastCommittedMappingsRef.current = sanitized;
			onUpdateStep( targetStepIndex, {
				input_mappings: sanitized,
			} );
		}
	};

	const updateRow = ( rowIndex, field, value ) => {
		const source = isInitialSource ? 'initial' : 'previous';
		const next = rows.map( ( row, i ) =>
			i === rowIndex
				? { ...row, [ field ]: value, source }
				: { ...row, source: row.source || source }
		);
		commitRows( next );
	};

	const addRow = () => {
		setRows( ( prev ) => [
			...prev,
			defaultMappingRow(
				isInitialSource ? 0 : Math.max( 1, targetStepIndex )
			),
		] );
	};

	const removeRow = ( rowIndex ) => {
		const remaining = rows.filter( ( _, i ) => i !== rowIndex );
		commitRows(
			remaining.length
				? remaining
				: [
						defaultMappingRow(
							isInitialSource ? 0 : Math.max( 1, targetStepIndex )
						),
				  ]
		);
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
								/* translators: %d: 1-based target step number */
								__(
									'Map values from the upstream output into Step %d input fields.',
									'baton'
								),
								targetStepIndex + 1
							) }
						</p>

						<div className="baton-inspector__mappings">
							{ rows.map( ( row, rowIndex ) => (
								<div
									key={ `map-${ rowIndex }` }
									className="baton-inspector__mapping-card"
								>
									{ sourceOptions.length > 0 ? (
										<SelectControl
											label={ __(
												'Source path',
												'baton'
											) }
											value={ row.path }
											options={ [
												{
													value: '',
													label: __(
														'Select field…',
														'baton'
													),
												},
												...sourceOptions,
											] }
											onChange={ ( val ) =>
												updateRow(
													rowIndex,
													'path',
													val
												)
											}
										/>
									) : (
										<TextControl
											label={ __(
												'Source path',
												'baton'
											) }
											value={ row.path }
											placeholder="e.g. id or 0.email"
											onChange={ ( val ) =>
												updateRow(
													rowIndex,
													'path',
													val
												)
											}
										/>
									) }

									{ downstreamAbility?.target_selectable ? (
										<SelectControl
											label={ __(
												'Target input',
												'baton'
											) }
											value={ row.target }
											options={ [
												{
													value: '',
													label: __(
														'Select field…',
														'baton'
													),
												},
												...targetOptions,
											] }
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
										onClick={ () => removeRow( rowIndex ) }
									>
										{ __( 'Remove mapping', 'baton' ) }
									</Button>
								</div>
							) ) }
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
									onExpandFilterModal( targetStepIndex )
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

export default function Inspector( {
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
	abilities,
	initialInput,
	runReport,
	onInitialInputChange,
	onUpdateStep,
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
						stepIndex={ selection.stepIndex }
						step={ steps[ selection.stepIndex ] }
						abilities={ abilities }
						runReport={ runReport }
						onUpdateStep={ onUpdateStep }
						onDuplicateStep={ onDuplicateStep }
						onRemoveStep={ onRemoveStep }
						onExpandIoModal={ onExpandIoModal }
					/>
				) }

				{ 'selection' === resolvedTab && 'edge' === selection?.type && (
					<DataFilterTab
						edgeId={ selection.edgeId }
						sourceNodeId={ selection.source }
						targetStepIndex={ selection.targetStepIndex }
						steps={ steps }
						abilities={ abilities }
						onUpdateStep={ onUpdateStep }
						onDisconnectEdge={ onDisconnectEdge }
						onExpandFilterModal={ onExpandFilterModal }
					/>
				) }
			</div>
		</aside>
	);
}
