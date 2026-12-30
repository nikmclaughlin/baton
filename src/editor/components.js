/**
 * Editor components shared between Stack and Canvas views.
 */
import { useEffect, useMemo, useRef, useState } from '@wordpress/element';
import {
	Button,
	Modal,
	Notice,
	Panel,
	PanelBody,
	TextareaControl,
} from '@wordpress/components';
import { __, sprintf } from '@wordpress/i18n';
import FieldPathPicker from './FieldPathPicker';
import SchemaInputForm from './SchemaInputForm';
import {
	buildAbilityTargetTree,
	canAutoFixLoopMismatch,
	findLoopMismatchesForStep,
	getLoopPathMismatch,
	rewritePathForLoopMismatch,
} from './schema-form-utils';
import { applyMappingRowUpdate, useEdgeFilterContext } from './hooks';
import {
	getAbility,
	getAbilitySafetyBadgeKeys,
	sanitizeMappingsForSave,
	groupAbilitiesByCategory,
	stringifyJson,
} from './utils';
import { findMappingTargetCollisions, replaceMappingsForEdge } from './graph';

export function defaultMappingRow( stepIndex, explicitSource = null ) {
	return {
		source: explicitSource || ( stepIndex === 0 ? 'initial' : 'previous' ),
		path: '',
		target: '',
	};
}

export function AbilitySelect( {
	value,
	abilities,
	abilityGroups = null,
	deferred = false,
	onChange,
} ) {
	const [ expanded, setExpanded ] = useState( false );
	const shouldDefer = Boolean( deferred && value && ! expanded );

	const groups = useMemo( () => {
		if ( shouldDefer ) {
			return null;
		}
		return (
			abilityGroups ||
			groupAbilitiesByCategory( abilities, __( 'Other', 'baton' ) )
		);
	}, [ shouldDefer, abilityGroups, abilities ] );

	const selectedAbility = shouldDefer ? getAbility( abilities, value ) : null;
	const expandOptions = () => {
		if ( ! expanded ) {
			setExpanded( true );
		}
	};

	return (
		<div className="baton-ability-field">
			<span className="baton-ability-field__label">
				{ __( 'Ability', 'baton' ) }
			</span>
			<select
				className="baton-ability-select"
				value={ value }
				aria-label={ __( 'Ability', 'baton' ) }
				onFocus={ shouldDefer ? expandOptions : undefined }
				onPointerDown={ shouldDefer ? expandOptions : undefined }
				onMouseDown={ shouldDefer ? expandOptions : undefined }
				onKeyDown={ shouldDefer ? expandOptions : undefined }
				onChange={ ( event ) => onChange( event.target.value ) }
			>
				<option value="">
					{ __( 'Select an ability…', 'baton' ) }
				</option>
				{ shouldDefer ? (
					<option value={ value }>
						{ selectedAbility
							? `${ selectedAbility.label } (${ selectedAbility.slug })`
							: value }
					</option>
				) : (
					groups.map( ( group ) => (
						<optgroup key={ group.label } label={ group.label }>
							{ group.abilities.map( ( ability ) => (
								<option
									key={ ability.slug }
									value={ ability.slug }
								>
									{ ability.label } ({ ability.slug })
								</option>
							) ) }
						</optgroup>
					) )
				) }
			</select>
		</div>
	);
}

export function IoChip( { label, sublabel, summary, isSingleValue, onClick } ) {
	return (
		<button
			type="button"
			className={ `baton-io-chip${
				isSingleValue ? ' baton-io-chip--single' : ''
			}` }
			onClick={ onClick }
		>
			<span className="baton-io-chip__label">{ label }</span>
			{ sublabel && (
				<span className="baton-io-chip__sublabel">{ sublabel }</span>
			) }
			<span className="baton-io-chip__value">{ summary }</span>
		</button>
	);
}

/**
 * Compact safety-profile badges for declared ability annotations.
 *
 * @param {Object}      props                 Component props.
 * @param {Object|null} props.ability         Catalog ability entry.
 * @param {string}      [props.variant]       Visual style: `'badge'` (default), `'chip'` (canvas node meta), or `'mini'` (compact).
 * @param {boolean}     [props.showExtended]  Whether to include `Idempotent` and `Open-world` badges alongside `Read-only` / `Destructive`.
 * @param {boolean}     [props.showOpenWorld] Whether to include `Open-world` alongside `Read-only` / `Destructive` (without `Idempotent`).
 * @param {boolean}     [props.inline]        When true, returns bare badge spans without a wrapper element (for embedding in an existing chip row).
 */
export function AbilityAnnotationBadges( {
	ability,
	variant = 'badge',
	showExtended = false,
	showOpenWorld = false,
	inline = false,
} ) {
	const keys = getAbilitySafetyBadgeKeys( ability, {
		showExtended,
		showOpenWorld,
	} );
	if ( ! keys.length ) {
		return null;
	}

	const meta = {
		destructive: {
			label: __( 'Destructive', 'baton' ),
			title: __(
				'Destructive — may permanently modify or delete data',
				'baton'
			),
			modifier: 'destructive',
		},
		readonly: {
			label: __( 'Read-only', 'baton' ),
			title: __( 'Read-only — does not modify site data', 'baton' ),
			modifier: 'readonly',
		},
		idempotent: {
			label: __( 'Idempotent', 'baton' ),
			title: __(
				'Idempotent — repeating with the same input has no additional effect',
				'baton'
			),
			modifier: 'idempotent',
		},
		open_world: {
			label: __( 'Open-world', 'baton' ),
			title: __(
				'Open-world — interacts with external systems outside this site',
				'baton'
			),
			modifier: 'open-world',
		},
	};

	const badges = keys.map( ( key ) => {
		const item = meta[ key ];
		if ( ! item ) {
			return null;
		}
		const baseClass =
			variant === 'chip'
				? 'baton-compact-node__chip'
				: 'baton-annotation-badge';
		const sizeClass =
			variant === 'mini' ? ' baton-annotation-badge--mini' : '';
		return (
			<span
				key={ key }
				className={ `${ baseClass } baton-annotation-badge--${ item.modifier }${ sizeClass }` }
				title={ item.title }
			>
				{ item.label }
			</span>
		);
	} );

	if ( inline ) {
		return badges;
	}

	return (
		<span
			className={ `baton-annotation-badges baton-annotation-badges--${ variant }` }
		>
			{ badges }
		</span>
	);
}

export function MappingLoopWarning( {
	mismatch,
	upstreamLabel,
	isLoopContainer = false,
	onApplyPath,
} ) {
	if ( ! mismatch ) {
		return null;
	}

	const isMissing = mismatch.reason === 'missing_loop_prefix';
	const firstItemPath = isMissing
		? rewritePathForLoopMismatch(
				mismatch.path,
				mismatch.reason,
				'0',
				isLoopContainer
			)
		: null;
	const eachItemPath = isMissing
		? rewritePathForLoopMismatch(
				mismatch.path,
				mismatch.reason,
				'*',
				isLoopContainer
			)
		: null;
	const singleResultPath = ! isMissing
		? rewritePathForLoopMismatch( mismatch.path, mismatch.reason )
		: null;

	return (
		<div className="baton-mapping-warning" role="status">
			<p className="baton-mapping-warning__text">
				{ isMissing
					? sprintf(
							/* translators: %s: upstream step label */
							__(
								'%s has a loop that flows into this filter. Choose to act on the first item or each iteration of that loop.',
								'baton'
							),
							upstreamLabel
						)
					: sprintf(
							/* translators: %s: upstream step label */
							__(
								'%s no longer loops, so this filter should use its single result instead.',
								'baton'
							),
							upstreamLabel
						) }
			</p>
			{ typeof onApplyPath === 'function' && (
				<div className="baton-mapping-warning__actions">
					{ isMissing ? (
						<>
							<Button
								variant="secondary"
								size="small"
								onClick={ () => onApplyPath( firstItemPath ) }
							>
								{ __( 'First item', 'baton' ) }
							</Button>
							<Button
								variant="secondary"
								size="small"
								onClick={ () => onApplyPath( eachItemPath ) }
							>
								{ __( 'Each item', 'baton' ) }
							</Button>
						</>
					) : (
						<Button
							variant="secondary"
							size="small"
							onClick={ () => onApplyPath( singleResultPath ) }
						>
							{ __( 'Use single result', 'baton' ) }
						</Button>
					) }
				</div>
			) }
		</div>
	);
}

export function StepLoopWarning( { mismatches = [], onApplyChoice = null } ) {
	const groups = useMemo( () => {
		const map = new Map();
		mismatches.forEach( ( item ) => {
			if ( item.kind !== 'template' ) {
				return;
			}
			const key = `${ item.upstreamStepIndex }:${ item.reason }`;
			if ( ! map.has( key ) ) {
				map.set( key, {
					key,
					upstreamStepIndex: item.upstreamStepIndex,
					upstreamStepNumber: item.upstreamStepNumber,
					upstreamAbilityLabel: item.upstreamAbilityLabel,
					reason: item.reason,
					canFix: false,
				} );
			}
			if ( canAutoFixLoopMismatch( item ) ) {
				map.get( key ).canFix = true;
			}
		} );
		return Array.from( map.values() );
	}, [ mismatches ] );

	if ( groups.length === 0 ) {
		return null;
	}

	return (
		<>
			{ groups.map( ( group ) => {
				const isMissing = group.reason === 'missing_loop_prefix';
				const upstreamLabel = group.upstreamAbilityLabel
					? sprintf(
							/* translators: 1: 1-based step number, 2: ability label */
							__( 'Step %1$d (%2$s)', 'baton' ),
							group.upstreamStepNumber,
							group.upstreamAbilityLabel
						)
					: sprintf(
							/* translators: %d: 1-based step number */
							__( 'Step %d', 'baton' ),
							group.upstreamStepNumber
						);

				return (
					<div
						key={ group.key }
						className="baton-mapping-warning baton-step-loop-warning"
						role="status"
					>
						<p className="baton-mapping-warning__text">
							{ isMissing
								? sprintf(
										/* translators: %s: upstream step label */
										__(
											'%s has a loop that flows into this step. Choose to act on the first item or each iteration of that loop.',
											'baton'
										),
										upstreamLabel
									)
								: sprintf(
										/* translators: %s: upstream step label */
										__(
											'%s no longer loops, so this step should use its single result instead.',
											'baton'
										),
										upstreamLabel
									) }
						</p>
						{ group.canFix &&
							typeof onApplyChoice === 'function' && (
								<div className="baton-mapping-warning__actions">
									{ isMissing ? (
										<>
											<Button
												variant="secondary"
												size="small"
												onClick={ () =>
													onApplyChoice(
														group.upstreamStepIndex,
														'0'
													)
												}
											>
												{ __( 'First item', 'baton' ) }
											</Button>
											<Button
												variant="secondary"
												size="small"
												onClick={ () =>
													onApplyChoice(
														group.upstreamStepIndex,
														'*'
													)
												}
											>
												{ __( 'Each item', 'baton' ) }
											</Button>
										</>
									) : (
										<Button
											variant="secondary"
											size="small"
											onClick={ () =>
												onApplyChoice(
													group.upstreamStepIndex
												)
											}
										>
											{ __(
												'Use single result',
												'baton'
											) }
										</Button>
									) }
								</div>
							) }
					</div>
				);
			} ) }
		</>
	);
}

export function DataFilterPanel( {
	stepIndex,
	sourceNodeId = null,
	steps,
	edges = null,
	abilities,
	initialInput = {},
	onClose,
	onChangeMappings,
	onSave,
	saving,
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
		upstream,
		upstreamAbility,
		upstreamLoops,
		upstreamIsLoopContainer,
		isReadonlyScalarSource,
		scopedSavedMappings: scopedSaved,
		sourceTree,
		targetTree,
	} = useEdgeFilterContext( {
		stepIndex,
		sourceNodeId,
		steps,
		edges,
		abilities,
		initialInput,
	} );

	const [ draftMappings, setDraftMappings ] = useState( () =>
		scopedSaved.length
			? scopedSaved.map( ( row ) => ( {
					...row,
					source: mappingSource,
				} ) )
			: [ defaultMappingRow( stepIndex, mappingSource ) ]
	);

	const savedMappings = useMemo(
		() => sanitizeMappingsForSave( scopedSaved, downstreamAbility ),
		[ scopedSaved, downstreamAbility ]
	);

	const sanitizedDraft = useMemo(
		() => sanitizeMappingsForSave( draftMappings, downstreamAbility ),
		[ draftMappings, downstreamAbility ]
	);

	const previewMerged = useMemo( () => {
		return replaceMappingsForEdge(
			downstream?.input_mappings,
			sanitizedDraft,
			resolvedSourceNodeId,
			stepIndex,
			stepNodeIds,
			incomingEdges
		);
	}, [
		sanitizedDraft,
		downstream?.input_mappings,
		resolvedSourceNodeId,
		stepIndex,
		stepNodeIds,
		incomingEdges,
	] );

	const collisions = useMemo(
		() =>
			findMappingTargetCollisions(
				previewMerged,
				stepIndex,
				stepNodeIds,
				incomingEdges,
				Boolean( downstreamAbility?.input_is_scalar )
			),
		[
			previewMerged,
			stepIndex,
			stepNodeIds,
			incomingEdges,
			downstreamAbility?.input_is_scalar,
		]
	);

	const isDirty = useMemo( () => {
		if ( sanitizedDraft.length !== savedMappings.length ) {
			return true;
		}
		return sanitizedDraft.some(
			( row, i ) =>
				row.path !== savedMappings[ i ]?.path ||
				row.target !== savedMappings[ i ]?.target
		);
	}, [ sanitizedDraft, savedMappings ] );

	const updateMapping = ( rowIndex, field, value ) => {
		setDraftMappings( ( prev ) =>
			applyMappingRowUpdate(
				prev,
				rowIndex,
				field,
				value,
				mappingSource,
				isReadonlyScalarSource
			)
		);
	};

	const addMapping = () => {
		setDraftMappings( ( prev ) => [
			...prev,
			defaultMappingRow( stepIndex, mappingSource ),
		] );
	};

	const removeMapping = ( rowIndex ) => {
		setDraftMappings( ( prev ) => {
			const next = prev.filter( ( _, i ) => i !== rowIndex );
			return next.length
				? next
				: [ defaultMappingRow( stepIndex, mappingSource ) ];
		} );
	};

	const handleDone = () => {
		onChangeMappings(
			stepIndex,
			sanitizeMappingsForSave( draftMappings, downstreamAbility ),
			resolvedSourceNodeId
		);
		onClose();
	};

	const handleModalSave = () => {
		onChangeMappings(
			stepIndex,
			sanitizeMappingsForSave( draftMappings, downstreamAbility ),
			resolvedSourceNodeId
		);
		if ( typeof onSave === 'function' ) {
			onSave( onClose );
		}
	};

	let sourceTitleLabel = resolvedSourceNodeId;
	if ( isInitialSource ) {
		sourceTitleLabel = __( 'Workflow input', 'baton' );
	} else if ( upstreamIndex >= 0 ) {
		sourceTitleLabel = sprintf(
			/* translators: %d: 1-based upstream step number */
			__( 'Step %d', 'baton' ),
			upstreamIndex + 1
		);
	}

	const targetTitleLabel = sprintf(
		/* translators: %d: 1-based target step number */
		__( 'Step %d', 'baton' ),
		stepIndex + 1
	);

	const sourceAbilitySlug = upstreamAbility?.slug || upstream?.ability || '';
	const targetAbilitySlug =
		downstreamAbility?.slug || downstream?.ability || '';

	const sourceHeading =
		! isInitialSource && upstreamAbility?.label
			? `${ sourceTitleLabel }: ${ upstreamAbility.label }`
			: sourceTitleLabel;

	const targetHeading = downstreamAbility?.label
		? `${ targetTitleLabel }: ${ downstreamAbility.label }`
		: targetTitleLabel;

	return (
		<Modal
			title={ sprintf(
				/* translators: 1: upstream source (e.g. "Workflow input" or "Step 1"), 2: downstream step (e.g. "Step 2") */
				__( 'Configure data filter — %1$s → %2$s', 'baton' ),
				sourceTitleLabel,
				targetTitleLabel
			) }
			onRequestClose={ onClose }
			className="baton-data-filter-modal"
		>
			<Notice status="info" isDismissible={ false }>
				{ __(
					'Data filters define how values move between steps at run time. Ability schemas (on step cards) describe what each ability accepts and returns in general.',
					'baton'
				) }
			</Notice>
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
									c.target || __( 'entire input', 'baton' )
							)
							.join( ', ' )
					) }
				</Notice>
			) }
			{ ! isInitialSource && ! upstreamAbility && (
				<Notice status="warning" isDismissible={ false }>
					{ __(
						'Select an ability on the upstream step first.',
						'baton'
					) }
				</Notice>
			) }
			<div className="baton-data-filter-columns">
				<div className="baton-data-filter-columns__col">
					<span className="baton-data-filter-columns__eyebrow">
						{ __( 'Source path', 'baton' ) }
					</span>
					<div className="baton-data-filter-columns__identity">
						<strong>{ sourceHeading }</strong>
						{ ! isInitialSource && sourceAbilitySlug && (
							<code className="baton-data-filter-columns__slug">
								{ sourceAbilitySlug }
							</code>
						) }
					</div>
				</div>
				<span aria-hidden="true" />
				<div className="baton-data-filter-columns__col">
					<span className="baton-data-filter-columns__eyebrow">
						{ downstreamAbility?.target_selectable
							? __( 'Target field', 'baton' )
							: __( 'Target', 'baton' ) }
					</span>
					<div className="baton-data-filter-columns__identity">
						<strong>{ targetHeading }</strong>
						{ targetAbilitySlug && (
							<code className="baton-data-filter-columns__slug">
								{ targetAbilitySlug }
							</code>
						) }
					</div>
				</div>
			</div>
			{ draftMappings.map( ( mapping, rowIndex ) => {
				const sourceControl = isReadonlyScalarSource ? (
					<div className="baton-mapping-readonly">
						<div className="baton-mapping-readonly__value">
							{ upstreamAbility?.source_display?.label ||
								__( 'Upstream step output', 'baton' ) }
						</div>
					</div>
				) : (
					<FieldPathPicker
						mode="select"
						label={ __( 'Source path', 'baton' ) }
						hideLabelFromVision
						value={ mapping.path || '' }
						tree={ sourceTree.tree }
						totalItems={ sourceTree.totalItems }
						leafCount={ sourceTree.leafCount }
						sourceLabel={ sourceHeading }
						placeholder={ __( 'Select path…', 'baton' ) }
						customPlaceholder="e.g. id or 0.email"
						emptyMessage={
							isInitialSource
								? __(
										'No initial input fields defined yet — enter a custom path below or add JSON to Workflow Input.',
										'baton'
									)
								: undefined
						}
						popoverPlacement="bottom-start"
						onChange={ ( path ) =>
							updateMapping( rowIndex, 'path', path )
						}
					/>
				);

				const loopMismatch = ! isInitialSource
					? getLoopPathMismatch(
							mapping.path,
							upstreamLoops,
							upstreamAbility,
							upstreamIsLoopContainer
						)
					: null;

				return (
					<div
						key={ rowIndex }
						className={ `baton-mapping-row${
							loopMismatch ? ' is-loop-mismatch' : ''
						}` }
					>
						<div className="baton-mapping-row__fields">
							{ sourceControl }
							<span className="baton-mapping-arrow">→</span>
							{ ! downstreamAbility?.target_selectable ? (
								<div className="baton-mapping-readonly">
									<div className="baton-mapping-readonly__value">
										{ downstreamAbility?.target_display
											?.label ||
											__( 'Entire input', 'baton' ) }
									</div>
								</div>
							) : (
								<FieldPathPicker
									mode="select"
									label={ __( 'Target field', 'baton' ) }
									hideLabelFromVision
									value={ mapping.target || '' }
									tree={ targetTree.tree }
									totalItems={ targetTree.totalItems }
									leafCount={ targetTree.leafCount }
									sourceLabel={ targetHeading }
									placeholder={ __(
										'Select field…',
										'baton'
									) }
									customPlaceholder="e.g. where.type"
									popoverPlacement="bottom-end"
									onChange={ ( target ) =>
										updateMapping(
											rowIndex,
											'target',
											target
										)
									}
								/>
							) }
						</div>
						<MappingLoopWarning
							mismatch={ loopMismatch }
							upstreamLabel={ sourceTitleLabel }
							isLoopContainer={ upstreamIsLoopContainer }
							onApplyPath={ ( nextPath ) =>
								updateMapping( rowIndex, 'path', nextPath )
							}
						/>
						{ draftMappings.length > 1 && (
							<Button
								variant="link"
								isDestructive
								onClick={ () => removeMapping( rowIndex ) }
							>
								{ __( 'Remove row', 'baton' ) }
							</Button>
						) }
					</div>
				);
			} ) }
			<div className="baton-data-filter-schemas">
				<div className="baton-data-filter-schemas__col">
					{ isInitialSource ? (
						<span className="baton-schema-hint">
							{ __(
								'Dot path from workflow initial input (e.g. api_key or order.id).',
								'baton'
							) }
						</span>
					) : (
						upstreamAbility && (
							<>
								{ upstreamAbility.output_summary?.summary }
								<span className="baton-schema-hint">
									{ ' ' }
									({ __( 'ability output schema', 'baton' ) })
								</span>
								{ upstreamLoops && (
									<span className="baton-schema-hint">
										{ ' ' }
										{ __(
											'Looped step: run-time output is an array with one entry per iteration.',
											'baton'
										) }
									</span>
								) }
							</>
						)
					) }
				</div>
				<span aria-hidden="true" />
				<div className="baton-data-filter-schemas__col">
					{ downstreamAbility && (
						<>
							{ downstreamAbility.input_summary?.summary }
							<span className="baton-schema-hint">
								{ ' ' }
								({ __( 'ability input schema', 'baton' ) })
							</span>
						</>
					) }
				</div>
			</div>
			{ downstreamAbility?.target_selectable && (
				<Button variant="secondary" onClick={ addMapping }>
					{ __( 'Add mapping row', 'baton' ) }
				</Button>
			) }
			<div className="baton-modal-actions">
				{ isDirty ? (
					<Button
						variant="primary"
						isBusy={ !! saving }
						onClick={ handleModalSave }
					>
						{ __( 'Save', 'baton' ) }
					</Button>
				) : (
					<Button variant="primary" onClick={ handleDone }>
						{ __( 'Done', 'baton' ) }
					</Button>
				) }
			</div>
		</Modal>
	);
}

export function LoopPanel( {
	step,
	ability,
	mismatches = [],
	onToggle,
	onFieldChange,
	onNavigateMismatch = null,
} ) {
	const fieldTree = useMemo(
		() => buildAbilityTargetTree( ability ),
		[ ability ]
	);

	const hasLoop = !! step.loop;
	const loopField = step.loop?.field || '';
	const hasActiveLoop = Boolean( loopField );

	const destinations = useMemo( () => {
		const seen = new Map();
		mismatches.forEach( ( item ) => {
			const key = `${ item.kind }:${ item.targetNodeId }`;
			if ( ! seen.has( key ) ) {
				seen.set( key, {
					key,
					kind: item.kind,
					upstreamNodeId: item.upstreamNodeId,
					targetStepIndex: item.targetStepIndex,
					targetNodeId: item.targetNodeId,
					targetStepNumber: item.targetStepNumber,
					targetAbilityLabel: item.targetAbilityLabel,
				} );
			}
		} );
		return Array.from( seen.values() );
	}, [ mismatches ] );

	return (
		<div className="baton-loop-panel">
			<div className="baton-loop-panel__header">
				<div className="baton-loop-panel__toggle">
					<input
						type="checkbox"
						checked={ hasLoop }
						onChange={ ( e ) => {
							const checked = e.target.checked;
							onToggle( checked );
						} }
					/>
					<span className="baton-loop-panel__icon">↻</span>
					<span className="baton-loop-panel__label">
						{ __( 'Loop over array', 'baton' ) }
					</span>
				</div>
				{ hasLoop && (
					<Button
						variant="link"
						isDestructive
						onClick={ () => {
							onToggle( false );
						} }
						size="small"
					>
						{ __( 'Remove loop', 'baton' ) }
					</Button>
				) }
			</div>
			{ hasLoop && (
				<div className="baton-loop-panel__body">
					<p className="description baton-loop-panel__help">
						{ __(
							'Runs this step once per element in the selected input field. Use a data filter to map an array (e.g. via wildcard) into the field, then select it here to loop over each element.',
							'baton'
						) }
					</p>
					{ fieldTree.totalItems > 0 ? (
						<FieldPathPicker
							mode="select"
							label={ __( 'Iterate over', 'baton' ) }
							value={ loopField }
							tree={ fieldTree.tree }
							totalItems={ fieldTree.totalItems }
							leafCount={ fieldTree.leafCount }
							sourceLabel={ ability?.label || '' }
							placeholder={ __( 'Select field…', 'baton' ) }
							customPlaceholder="e.g. ids or where.ids"
							popoverPlacement="bottom-end"
							onChange={ onFieldChange }
						/>
					) : (
						<p className="description baton-loop-panel__empty">
							{ __(
								'This ability has no input fields. Add a data filter to map an array into an input field first.',
								'baton'
							) }
						</p>
					) }
				</div>
			) }
			{ destinations.length > 0 && (
				<Notice
					status="warning"
					isDismissible={ false }
					className="baton-loop-panel__warning"
				>
					<p className="baton-loop-panel__warning-title">
						{ hasActiveLoop
							? __(
									'For looped output, later steps and filters must choose between acting on the first item or each iteration.',
									'baton'
								)
							: __(
									'This step no longer loops, so later steps and filters set up for a loop need to be updated.',
									'baton'
								) }
					</p>
					<ul className="baton-loop-panel__warning-list">
						{ destinations.map( ( dest ) => {
							const stepLabel = dest.targetAbilityLabel
								? sprintf(
										/* translators: 1: 1-based step number, 2: ability label */
										__( 'Step %1$d (%2$s)', 'baton' ),
										dest.targetStepNumber,
										dest.targetAbilityLabel
									)
								: sprintf(
										/* translators: %d: 1-based step number */
										__( 'Step %d', 'baton' ),
										dest.targetStepNumber
									);
							const linkText =
								dest.kind === 'mapping'
									? sprintf(
											/* translators: %s: downstream step label */
											__(
												'Update data filter for %s →',
												'baton'
											),
											stepLabel
										)
									: sprintf(
											/* translators: %s: downstream step label */
											__( 'Update %s →', 'baton' ),
											stepLabel
										);

							return (
								<li key={ dest.key }>
									{ typeof onNavigateMismatch ===
									'function' ? (
										<Button
											variant="link"
											className="baton-loop-panel__warning-link"
											onClick={ () =>
												onNavigateMismatch( dest )
											}
										>
											{ linkText }
										</Button>
									) : (
										<span>{ linkText }</span>
									) }
								</li>
							);
						} ) }
					</ul>
				</Notice>
			) }
		</div>
	);
}

export function IoDetailPanel( {
	panel,
	abilities,
	steps,
	edges,
	initialInput,
	onClose,
	onInputChange,
	onFixTemplateLoopChoice = null,
	onSave,
	saving,
} ) {
	const step = panel ? steps[ panel.stepIndex ] : null;
	const ability = step ? getAbility( abilities, step.ability ) : null;
	const isInput = panel?.kind === 'input';

	const stepLoopMismatches = useMemo( () => {
		if ( ! panel || ! isInput || ! step ) {
			return [];
		}
		return findLoopMismatchesForStep( step, panel.stepIndex, {
			steps,
			edges,
			abilities,
		} );
	}, [ panel, isInput, step, steps, edges, abilities ] );

	const [ initialSnapshot, setInitialSnapshot ] = useState( () =>
		JSON.stringify( step?.input ?? null )
	);
	const [ hasJsonError, setHasJsonError ] = useState( false );

	// Snapshot the initial input only when opening a different step/ability panel.
	useEffect( () => {
		if ( ! panel || ! isInput ) {
			return;
		}
		setInitialSnapshot(
			JSON.stringify( steps[ panel.stepIndex ]?.input ?? null )
		);
		setHasJsonError( false );
	}, [ panel?.stepIndex, panel?.kind, ability?.slug, isInput ] ); // eslint-disable-line react-hooks/exhaustive-deps -- snapshot only on panel open/switch.

	if ( ! panel ) {
		return null;
	}

	if ( ! ability ) {
		return null;
	}

	const schema =
		panel.kind === 'input' ? ability.input_schema : ability.output_schema;

	const handleClose = () => {
		setHasJsonError( false );
		onClose();
	};

	const isDirty =
		isInput && JSON.stringify( step?.input ?? null ) !== initialSnapshot;

	return (
		<Modal
			title={
				isInput
					? `${ __( 'Step input & schema', 'baton' ) } — ${ __(
							'Step',
							'baton'
						) } ${ panel.stepIndex + 1 }`
					: `${ __( 'Ability output schema', 'baton' ) } — ${ __(
							'Step',
							'baton'
						) } ${ panel.stepIndex + 1 }`
			}
			className="baton-io-modal"
			onRequestClose={ handleClose }
		>
			<p className="description">
				<strong>{ ability.label }</strong>
				<br />
				<code>{ ability.slug }</code>
			</p>
			{ ability.description && (
				<p className="description">{ ability.description }</p>
			) }
			{ isInput && (
				<div className="baton-static-input">
					<p className="description">
						{ __(
							'Static input merged at run time before incoming Data Filter mappings.',
							'baton'
						) }
					</p>
					<StepLoopWarning
						mismatches={ stepLoopMismatches }
						onApplyChoice={
							onFixTemplateLoopChoice
								? ( upstreamStepIndex, prefix ) =>
										onFixTemplateLoopChoice(
											panel.stepIndex,
											upstreamStepIndex,
											prefix
										)
								: null
						}
					/>
					<SchemaInputForm
						ability={ ability }
						value={ step?.input }
						step={ step }
						stepIndex={ panel.stepIndex }
						steps={ steps }
						edges={ edges }
						abilities={ abilities }
						initialInput={ initialInput }
						onChange={ ( nextInput ) =>
							onInputChange( panel.stepIndex, nextInput )
						}
						onJsonErrorChange={ setHasJsonError }
					/>
				</div>
			) }
			<div className="baton-io-modal__schema">
				<Panel>
					<PanelBody
						title={ __( 'JSON Schema', 'baton' ) }
						initialOpen={ ! isInput }
					>
						<pre className="baton-schema-pre">
							{ JSON.stringify( schema || {}, null, 2 ) }
						</pre>
					</PanelBody>
				</Panel>
			</div>
			<div className="baton-modal-actions">
				{ isDirty ? (
					<Button
						variant="primary"
						disabled={ hasJsonError }
						isBusy={ !! saving }
						onClick={ () => {
							setHasJsonError( false );
							if ( typeof onSave === 'function' ) {
								onSave( handleClose );
							}
						} }
					>
						{ __( 'Save', 'baton' ) }
					</Button>
				) : (
					<Button variant="primary" onClick={ handleClose }>
						{ __( 'Close', 'baton' ) }
					</Button>
				) }
			</div>
		</Modal>
	);
}

/**
 * Initial input (workflow-level) JSON modal, shared by both views. On the
 * canvas it is opened from the input node; on the stack from the workflow
 * input anchor card. Live-parses JSON while typing; "Save" persists via
 * the workflow's save endpoint when the draft differs from the saved
 * value, otherwise it is a plain "Done" close.
 *
 * @param {Object}   root0              Component props.
 * @param {boolean}  root0.open         Whether the modal is open.
 * @param {Object}   root0.initialInput Saved workflow initial input.
 * @param {Function} root0.onClose      Called to close the modal.
 * @param {Function} root0.onChange     Called with the parsed draft while typing.
 * @param {Function} root0.onSave       Called with the close callback to persist.
 * @param {boolean}  root0.saving       Whether a workflow save is in flight.
 */
export function InitialInputPanel( {
	open,
	initialInput,
	onClose,
	onChange,
	onSave,
	saving,
} ) {
	const initialValue =
		initialInput &&
		typeof initialInput === 'object' &&
		! Array.isArray( initialInput )
			? initialInput
			: {};
	const [ draft, setDraft ] = useState( () => stringifyJson( initialValue ) );
	const [ jsonError, setJsonError ] = useState( null );
	const initialSnapshotRef = useRef( stringifyJson( initialValue ) );

	useEffect( () => {
		if ( open ) {
			const snap = stringifyJson( initialValue );
			initialSnapshotRef.current = snap;
			setDraft( snap );
			setJsonError( null );
		}
	}, [ open ] ); // eslint-disable-line react-hooks/exhaustive-deps -- reset only when opening.

	if ( ! open ) {
		return null;
	}

	const parseDraftObject = ( text ) => {
		if ( ! text || ! String( text ).trim() ) {
			return { ok: true, value: {} };
		}
		try {
			const parsed = JSON.parse( text );
			if (
				! parsed ||
				typeof parsed !== 'object' ||
				Array.isArray( parsed )
			) {
				return {
					ok: false,
					error: __(
						'Initial input must be a JSON object (e.g. {"key": "value"}).',
						'baton'
					),
				};
			}
			return { ok: true, value: parsed };
		} catch {
			return {
				ok: false,
				error: __(
					'Invalid JSON — keep editing or fix before saving the workflow.',
					'baton'
				),
			};
		}
	};

	const handleChange = ( text ) => {
		setDraft( text );
		const result = parseDraftObject( text );
		setJsonError( result.ok ? null : result.error );
	};

	const parsedCurrent = parseDraftObject( draft );
	const isDirty =
		! parsedCurrent.ok ||
		stringifyJson( parsedCurrent.value ) !== initialSnapshotRef.current;

	const handleDone = () => {
		if ( ! parsedCurrent.ok ) {
			setJsonError( parsedCurrent.error );
			return;
		}
		setJsonError( null );
		onChange( parsedCurrent.value );
		if ( typeof onSave === 'function' ) {
			onSave( onClose );
		}
	};

	return (
		<Modal
			title={ __( 'Workflow initial input', 'baton' ) }
			onRequestClose={ onClose }
		>
			<Notice status="info" isDismissible={ false }>
				{ __(
					'Fixed values available to step 1 via its data filter (source: workflow input).',
					'baton'
				) }
			</Notice>
			<TextareaControl
				label={ __( 'Initial input (JSON)', 'baton' ) }
				value={ draft }
				onChange={ handleChange }
				rows={ 8 }
			/>
			{ jsonError && (
				<Notice status="warning" isDismissible={ false }>
					{ jsonError }
				</Notice>
			) }
			<div className="baton-modal-actions">
				{ isDirty ? (
					<Button
						variant="primary"
						disabled={ !! jsonError }
						isBusy={ !! saving }
						onClick={ handleDone }
					>
						{ __( 'Save', 'baton' ) }
					</Button>
				) : (
					<Button variant="primary" onClick={ onClose }>
						{ __( 'Done', 'baton' ) }
					</Button>
				) }
			</div>
		</Modal>
	);
}
