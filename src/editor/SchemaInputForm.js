/**
 * WordPress-native schema-driven input form for Baton step static inputs.
 *
 * Derives controls directly from an ability's JSON Schema (`input_schema`)
 * using standard `@wordpress/components` primitives (WP 6.9+ compatible, zero
 * external form-engine dependencies), while keeping Raw JSON as a lossless
 * escape hatch and surfacing wire-aware pre-run validation inline.
 */

import { useEffect, useMemo, useRef, useState } from '@wordpress/element';
import {
	Button,
	Dropdown,
	FormTokenField,
	Notice,
	SelectControl,
	TextareaControl,
	TextControl,
	ToggleControl,
	Tooltip,
} from '@wordpress/components';
import { __, _n, sprintf } from '@wordpress/i18n';
import { ChevronRightIcon } from './icons';
import { formatStepInput, parseStepInput, stringifyJson } from './utils';
import {
	canUseFormMode,
	classifyField,
	filterTokenTree,
	formatFieldLabel,
	getFieldDefault,
	getIncomingWires,
	getRequiredObjectPaths,
	getTemplateTokenCatalog,
	getVisibleProperties,
	hasDescendantWire,
	hasTemplateTokens,
	insertTemplateToken,
	isFieldOverriddenByWire,
	isFormCompatibleObjectValue,
	isPlainObject,
	isTemplatableStringField,
	normalizeSchemaTypes,
	removePathKey,
	setPathValue,
	validateStepInputs,
} from './schema-form-utils';

/**
 * Format an incoming wire descriptor into a quiet localized pill label.
 *
 * @param {Object} wire Wire descriptor from getIncomingWires().
 * @return {string}
 */
function formatWireLabel( wire ) {
	if ( ! wire ) {
		return '';
	}
	if ( wire.sourceKind === 'initial' ) {
		return __( 'Mapped from Input', 'baton' );
	}
	if ( wire.upstreamLabel ) {
		return sprintf(
			/* translators: %s: upstream step label */
			__( 'Mapped from %s', 'baton' ),
			wire.upstreamLabel
		);
	}
	return sprintf(
		/* translators: %d: 1-based upstream step number */
		__( 'Mapped from Step %d', 'baton' ),
		wire.upstreamStepNumber
	);
}

/**
 * Tooltip text explaining how an incoming wire supplies a field.
 *
 * @param {Object} wire Wire descriptor.
 * @return {string}
 */
function formatWireTitle( wire ) {
	if ( ! wire ) {
		return '';
	}
	if ( wire.isLegacyPrevious ) {
		return __(
			'Supplied from the previous step output (legacy pass-through).',
			'baton'
		);
	}
	if ( wire.viaAncestor ) {
		return sprintf(
			/* translators: 1: parent target path, 2: source path */
			__(
				'Supplied at run time via parent Data Filter "%1$s" ← %2$s',
				'baton'
			),
			wire.viaAncestor,
			wire.sourcePath
		);
	}
	if ( wire.sourcePath ) {
		return sprintf(
			/* translators: %s: dot path from upstream source */
			__( 'Supplied at run time via Data Filter (%s)', 'baton' ),
			wire.sourcePath
		);
	}
	return __( 'Supplied at run time via Data Filter.', 'baton' );
}

/**
 * Short type label for optional field adders.
 *
 * @param {Object} propSchema Property schema.
 * @return {string}
 */
function shortTypeHint( propSchema ) {
	if ( Array.isArray( propSchema?.enum ) && propSchema.enum.length > 0 ) {
		return __( 'enum', 'baton' );
	}
	const info = normalizeSchemaTypes( propSchema );
	if ( info.isMixed ) {
		return __( 'any', 'baton' );
	}
	return info.primaryType || __( 'json', 'baton' );
}

/**
 * Inline JSON fallback control for complex / unsupported sub-properties
 * (`oneOf`, `anyOf`, mixed unions, freeform objects, array of objects).
 *
 * Keeps a local text draft while typing so syntax errors stay isolated to
 * this field and never block the rest of the form.
 *
 * @param {Object}   props
 * @param {*}        props.value
 * @param {Function} props.onChange
 * @param {string}   props.fieldId
 * @param {string}   [props.placeholder]
 */
function InlineJsonField( { value, onChange, fieldId, placeholder } ) {
	const [ draft, setDraft ] = useState( () =>
		value === undefined ? '' : stringifyJson( value )
	);
	const [ error, setError ] = useState( false );
	const lastCommittedRef = useRef( value );

	useEffect( () => {
		if ( value === lastCommittedRef.current ) {
			return;
		}
		lastCommittedRef.current = value;
		setDraft( value === undefined ? '' : stringifyJson( value ) );
		setError( false );
	}, [ value ] );

	const handleChange = ( text ) => {
		setDraft( text );
		if ( ! text.trim() ) {
			lastCommittedRef.current = '';
			setError( false );
			onChange( '' );
			return;
		}
		try {
			const parsed = JSON.parse( text );
			lastCommittedRef.current = parsed;
			setError( false );
			onChange( parsed );
		} catch {
			setError( true );
		}
	};

	return (
		<div className="baton-schema-field__json-fallback">
			<TextareaControl
				id={ fieldId }
				value={ draft }
				onChange={ handleChange }
				rows={ 3 }
				placeholder={
					placeholder ||
					__( 'JSON value (e.g. "text", 42, {})', 'baton' )
				}
				className="baton-inspector__code-textarea"
			/>
			{ error && (
				<p className="baton-schema-field__error">
					{ __( 'Invalid JSON for this field.', 'baton' ) }
				</p>
			) }
		</div>
	);
}

/**
 * Repeatable numeric array control for `integer[]` and `number[]` properties.
 *
 * @param {Object}   props
 * @param {Array}    props.value
 * @param {Object}   props.fieldSpec
 * @param {Function} props.onChange
 */
function NumberArrayField( { value, fieldSpec, onChange } ) {
	const items = Array.isArray( value ) ? value : [];
	const isInt = fieldSpec.itemType === 'integer';

	const updateItem = ( idx, raw ) => {
		const next = [ ...items ];
		if ( raw === '' ) {
			next[ idx ] = '';
		} else {
			const parsed = isInt ? parseInt( raw, 10 ) : Number( raw );
			next[ idx ] = Number.isNaN( parsed ) ? raw : parsed;
		}
		onChange( next );
	};

	const removeItem = ( idx ) => {
		onChange( items.filter( ( _, i ) => i !== idx ) );
	};

	const addItem = () => {
		const fallback =
			typeof fieldSpec.minimum === 'number' ? fieldSpec.minimum : 0;
		onChange( [ ...items, fallback ] );
	};

	return (
		<div className="baton-schema-array">
			{ items.length > 0 && (
				<div className="baton-schema-array__items">
					{ items.map( ( item, idx ) => (
						<div key={ idx } className="baton-schema-array__row">
							<input
								type="number"
								className="baton-schema-field__number-input"
								value={
									item === null || item === undefined
										? ''
										: String( item )
								}
								min={ fieldSpec.minimum }
								max={ fieldSpec.maximum }
								step={ isInt ? '1' : 'any' }
								onChange={ ( e ) =>
									updateItem( idx, e.target.value )
								}
								aria-label={ sprintf(
									/* translators: %d: 1-based array item index */
									__( 'Item %d', 'baton' ),
									idx + 1
								) }
							/>
							<button
								type="button"
								className="baton-schema-field__remove-btn"
								onClick={ () => removeItem( idx ) }
								aria-label={ __( 'Remove item', 'baton' ) }
								title={ __( 'Remove item', 'baton' ) }
							>
								×
							</button>
						</div>
					) ) }
				</div>
			) }
			<Button variant="secondary" size="small" onClick={ addItem }>
				{ __( '+ Add item', 'baton' ) }
			</Button>
		</div>
	);
}

/**
 * Short display hint for a tree node's JSON Schema type.
 *
 * @param {string} type Schema type name.
 * @return {string}
 */
function formatTreeTypeHint( type ) {
	switch ( type ) {
		case 'integer':
			return 'int';
		case 'number':
			return 'num';
		case 'boolean':
			return 'bool';
		case 'string':
			return 'str';
		case 'array':
			return '[ ]';
		case 'object':
			return '{ }';
		default:
			return type || '';
	}
}

/**
 * Recursive IDE-style collapsible branch inside a token picker step section.
 *
 * Folders (objects / arrays) toggle open/closed on click and expose an inline
 * `{}` button to insert the whole container token; leaf fields insert directly
 * on click and preview their full `{{...}}` token on hover/focus.
 *
 * @param {Object}   props
 * @param {Array}    props.nodes
 * @param {number}   props.depth
 * @param {Object}   props.expandedNodes
 * @param {boolean}  props.forceExpand
 * @param {Function} props.onToggleNode
 * @param {Function} props.onSelectToken
 * @param {Function} props.onPreviewToken
 */
function TokenTreeBranch( {
	nodes,
	depth,
	expandedNodes,
	forceExpand,
	onToggleNode,
	onSelectToken,
	onPreviewToken,
} ) {
	if ( ! nodes.length ) {
		return null;
	}

	return (
		<ul
			className={ `baton-token-tree${
				depth > 0 ? ' baton-token-tree--nested' : ''
			}` }
		>
			{ nodes.map( ( node ) => {
				const hasChildren = node.children.length > 0;
				const isOpen =
					forceExpand || Boolean( expandedNodes[ node.id ] );
				const typeHint = formatTreeTypeHint( node.type );

				if ( hasChildren ) {
					return (
						<li
							key={ node.id }
							className="baton-token-tree__branch"
						>
							<div className="baton-token-tree__folder-row">
								<button
									type="button"
									className="baton-token-tree__folder-toggle"
									aria-expanded={ isOpen }
									onClick={ () => onToggleNode( node.id ) }
									onMouseEnter={ () =>
										onPreviewToken( node.token )
									}
									onFocus={ () =>
										onPreviewToken( node.token )
									}
								>
									<span
										className={ `baton-token-tree__chevron${
											isOpen ? ' is-open' : ''
										}` }
										aria-hidden="true"
									>
										{ ChevronRightIcon }
									</span>
									<span className="baton-token-tree__name baton-token-tree__name--folder">
										{ node.label }
									</span>
									{ typeHint && (
										<span className="baton-token-tree__type">
											{ typeHint }
										</span>
									) }
									{ node.leafCount > 0 && (
										<span className="baton-token-tree__count">
											{ node.leafCount }
										</span>
									) }
								</button>
								<button
									type="button"
									className="baton-token-tree__insert-container"
									onClick={ () =>
										onSelectToken( node.token )
									}
									onMouseEnter={ () =>
										onPreviewToken( node.token )
									}
									onFocus={ () =>
										onPreviewToken( node.token )
									}
									aria-label={ sprintf(
										/* translators: %s: template token */
										__( 'Insert %s', 'baton' ),
										node.token
									) }
									title={ sprintf(
										/* translators: %s: template token */
										__( 'Insert %s', 'baton' ),
										node.token
									) }
								>
									{ '{}' }
								</button>
							</div>
							{ isOpen && (
								<TokenTreeBranch
									nodes={ node.children }
									depth={ depth + 1 }
									expandedNodes={ expandedNodes }
									forceExpand={ forceExpand }
									onToggleNode={ onToggleNode }
									onSelectToken={ onSelectToken }
									onPreviewToken={ onPreviewToken }
								/>
							) }
						</li>
					);
				}

				return (
					<li key={ node.id } className="baton-token-tree__leaf-item">
						<button
							type="button"
							className="baton-token-tree__leaf"
							onClick={ () => onSelectToken( node.token ) }
							onMouseEnter={ () => onPreviewToken( node.token ) }
							onFocus={ () => onPreviewToken( node.token ) }
						>
							<span className="baton-token-tree__name">
								{ node.label }
							</span>
							{ typeHint && (
								<span className="baton-token-tree__type">
									{ typeHint }
								</span>
							) }
						</button>
					</li>
				);
			} ) }
		</ul>
	);
}

/**
 * Compact `+ Insert field` (`{}`) token picker popover for freeform string
 * controls. Organizes each upstream step and workflow input into collapsible
 * IDE-style sections with nested expandable objects/arrays, live token preview,
 * search filtering, and custom-path insertion.
 *
 * @param {Object}   props
 * @param {string}   props.fieldId
 * @param {Object}   props.tokenCatalog
 * @param {Function} props.onInsertToken
 */
function TemplateTokenPicker( { fieldId, tokenCatalog, onInsertToken } ) {
	const [ search, setSearch ] = useState( '' );
	const [ customPrefix, setCustomPrefix ] = useState(
		() => tokenCatalog?.sources?.[ 0 ]?.prefix || 'initial'
	);
	const [ customPath, setCustomPath ] = useState( '' );
	const [ customOpen, setCustomOpen ] = useState( false );
	const [ openSections, setOpenSections ] = useState( {} );
	const [ expandedNodes, setExpandedNodes ] = useState( {} );
	const [ previewToken, setPreviewToken ] = useState( '' );
	const selectionRef = useRef( { start: null, end: null } );

	const groups = useMemo(
		() => tokenCatalog?.groups || [],
		[ tokenCatalog?.groups ]
	);
	const sources = useMemo(
		() => tokenCatalog?.sources || [],
		[ tokenCatalog?.sources ]
	);

	useEffect( () => {
		if (
			sources.length > 0 &&
			! sources.some( ( s ) => s.prefix === customPrefix )
		) {
			setCustomPrefix( sources[ 0 ].prefix );
		}
	}, [ sources, customPrefix ] );

	const totalItems = useMemo(
		() => groups.reduce( ( sum, g ) => sum + g.items.length, 0 ),
		[ groups ]
	);

	const needle = search.trim().toLowerCase();

	const filteredGroups = useMemo( () => {
		if ( ! needle ) {
			return groups;
		}
		return groups
			.map( ( group ) => {
				const sectionMatches =
					group.label.toLowerCase().includes( needle ) ||
					( group.sublabel || '' ).toLowerCase().includes( needle );
				const tree = sectionMatches
					? group.tree
					: filterTokenTree( group.tree || [], needle );
				return {
					...group,
					tree,
				};
			} )
			.filter( ( group ) => ( group.tree || [] ).length > 0 );
	}, [ groups, needle ] );

	const isSectionOpen = ( group ) => {
		if ( needle ) {
			return true;
		}
		if ( Object.prototype.hasOwnProperty.call( openSections, group.id ) ) {
			return Boolean( openSections[ group.id ] );
		}
		return Boolean( group.defaultOpen );
	};

	const toggleSection = ( group ) => {
		const currentlyOpen = isSectionOpen( group );
		setOpenSections( ( prev ) => ( {
			...prev,
			[ group.id ]: ! currentlyOpen,
		} ) );
	};

	const toggleTreeNode = ( nodeId ) => {
		setExpandedNodes( ( prev ) => ( {
			...prev,
			[ nodeId ]: ! prev[ nodeId ],
		} ) );
	};

	const captureSelection = () => {
		const el = fieldId ? document.getElementById( fieldId ) : null;
		if (
			el &&
			( el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ) &&
			typeof el.selectionStart === 'number'
		) {
			selectionRef.current = {
				start: el.selectionStart,
				end: el.selectionEnd,
			};
		} else {
			selectionRef.current = { start: null, end: null };
		}
	};

	const isCustomExpanded = customOpen || groups.length === 0;

	const commitToken = ( token, onClose ) => {
		const { start, end } = selectionRef.current;
		const nextCursor = onInsertToken( token, start, end );
		setSearch( '' );
		setCustomPath( '' );
		setCustomOpen( false );
		setPreviewToken( '' );
		onClose();
		if ( fieldId && typeof nextCursor === 'number' ) {
			window.requestAnimationFrame( () => {
				const el = document.getElementById( fieldId );
				if (
					el &&
					( el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' )
				) {
					el.focus();
					try {
						el.setSelectionRange( nextCursor, nextCursor );
					} catch {
						// Input types like email/url may disallow setSelectionRange in some browsers.
					}
				}
			} );
		}
	};

	const cleanCustomPath = customPath
		.trim()
		.replace( /^\.+|\.+$/g, '' )
		.replace( /[^a-zA-Z0-9_.*-]/g, '' );
	const customPreviewToken =
		cleanCustomPath && customPrefix
			? `{{${ customPrefix }.${ cleanCustomPath }}}`
			: '';
	const activePreviewToken = previewToken || customPreviewToken;

	const handleCustomInsert = ( onClose ) => {
		if ( ! cleanCustomPath || ! customPrefix ) {
			return;
		}
		commitToken( `{{${ customPrefix }.${ cleanCustomPath }}}`, onClose );
	};

	return (
		<Dropdown
			className="baton-token-picker"
			popoverProps={ {
				placement: 'bottom-end',
				offset: 6,
				className: 'baton-token-picker__popover-wrap',
			} }
			renderToggle={ ( { isOpen, onToggle } ) => (
				<button
					type="button"
					className={ `baton-token-picker__trigger${
						isOpen ? ' is-open' : ''
					}` }
					aria-expanded={ isOpen }
					aria-haspopup="dialog"
					title={ __(
						'Insert a dynamic field token from upstream output or workflow input',
						'baton'
					) }
					onMouseDown={ captureSelection }
					onClick={ onToggle }
				>
					<span
						className="baton-token-picker__glyph"
						aria-hidden="true"
					>
						{ '{}' }
					</span>
					<span>{ __( 'Insert field', 'baton' ) }</span>
				</button>
			) }
			renderContent={ ( { onClose } ) => (
				<div
					className="baton-token-picker__popover"
					onMouseLeave={ () => setPreviewToken( '' ) }
				>
					{ totalItems > 4 && (
						<div className="baton-token-picker__search-wrap">
							<input
								type="search"
								className="baton-token-picker__search"
								value={ search }
								onChange={ ( e ) =>
									setSearch( e.target.value )
								}
								placeholder={ __( 'Filter fields…', 'baton' ) }
								aria-label={ __(
									'Filter template fields',
									'baton'
								) }
							/>
						</div>
					) }

					<div className="baton-token-picker__list">
						{ filteredGroups.length > 0 ? (
							filteredGroups.map( ( group ) => {
								const open = isSectionOpen( group );
								return (
									<div
										key={ group.id }
										className="baton-token-picker__section"
									>
										<button
											type="button"
											className="baton-token-picker__section-toggle"
											aria-expanded={ open }
											onClick={ () =>
												toggleSection( group )
											}
										>
											<span
												className={ `baton-token-tree__chevron${
													open ? ' is-open' : ''
												}` }
												aria-hidden="true"
											>
												{ ChevronRightIcon }
											</span>
											<span className="baton-token-picker__section-title">
												{ group.label }
											</span>
											<span className="baton-token-tree__count">
												{ group.leafCount }
											</span>
										</button>
										{ open && (
											<div className="baton-token-picker__section-body">
												<TokenTreeBranch
													nodes={ group.tree || [] }
													depth={ 0 }
													expandedNodes={
														expandedNodes
													}
													forceExpand={ Boolean(
														needle
													) }
													onToggleNode={
														toggleTreeNode
													}
													onSelectToken={ ( token ) =>
														commitToken(
															token,
															onClose
														)
													}
													onPreviewToken={
														setPreviewToken
													}
												/>
											</div>
										) }
									</div>
								);
							} )
						) : (
							<p className="baton-token-picker__empty">
								{ needle
									? __( 'No matching fields found.', 'baton' )
									: __(
											'No schema paths detected yet — enter a custom path below.',
											'baton'
									  ) }
							</p>
						) }
					</div>

					<div
						className="baton-token-picker__preview"
						aria-live="polite"
					>
						{ activePreviewToken ? (
							<code title={ activePreviewToken }>
								{ activePreviewToken }
							</code>
						) : (
							<span className="baton-token-picker__preview-hint">
								{ __(
									'Click a field to insert · expand objects to browse',
									'baton'
								) }
							</span>
						) }
					</div>

					{ sources.length > 0 && (
						<div className="baton-token-picker__custom">
							<button
								type="button"
								className="baton-token-picker__custom-toggle"
								aria-expanded={ isCustomExpanded }
								onClick={ () => setCustomOpen( ( v ) => ! v ) }
							>
								<span
									className={ `baton-token-tree__chevron${
										isCustomExpanded ? ' is-open' : ''
									}` }
									aria-hidden="true"
								>
									{ ChevronRightIcon }
								</span>
								<span>{ __( 'Custom path', 'baton' ) }</span>
							</button>
							{ isCustomExpanded && (
								<div className="baton-token-picker__custom-body">
									<select
										className="baton-token-picker__custom-select"
										value={ customPrefix }
										aria-label={ __(
											'Token source',
											'baton'
										) }
										onChange={ ( e ) =>
											setCustomPrefix( e.target.value )
										}
									>
										{ sources.map( ( src ) => (
											<option
												key={ src.prefix }
												value={ src.prefix }
											>
												{ src.label }
											</option>
										) ) }
									</select>
									<div className="baton-token-picker__custom-row">
										<input
											type="text"
											className="baton-token-picker__custom-input"
											value={ customPath }
											placeholder="order.id"
											aria-label={ __(
												'Custom dot path',
												'baton'
											) }
											onChange={ ( e ) =>
												setCustomPath( e.target.value )
											}
											onKeyDown={ ( e ) => {
												if ( e.key === 'Enter' ) {
													e.preventDefault();
													handleCustomInsert(
														onClose
													);
												}
											} }
										/>
										<Button
											variant="secondary"
											size="small"
											disabled={ ! cleanCustomPath }
											onClick={ () =>
												handleCustomInsert( onClose )
											}
										>
											{ __( 'Insert', 'baton' ) }
										</Button>
									</div>
								</div>
							) }
						</div>
					) }
				</div>
			) }
		/>
	);
}

/**
 * Single leaf field header with label, key hint, required/wired/missing badges,
 * optional template token picker, and optional Remove button.
 *
 * @param {Object}   props
 * @param {string}   props.label
 * @param {string}   props.propKey
 * @param {string}   props.fieldId
 * @param {string}   [props.description]
 * @param {boolean}  props.required
 * @param {boolean}  props.isMissing
 * @param {boolean}  [props.isTemplated]
 * @param {Object}   [props.wire]
 * @param {boolean}  [props.showTokenPicker]
 * @param {Object}   [props.tokenCatalog]
 * @param {Function} [props.onInsertToken]
 * @param {boolean}  props.canRemove
 * @param {Function} [props.onRemove]
 */
function FieldHeader( {
	label,
	propKey,
	fieldId,
	description,
	required,
	isMissing,
	isTemplated,
	wire,
	showTokenPicker,
	tokenCatalog,
	onInsertToken,
	canRemove,
	onRemove,
} ) {
	const showRawKey = propKey && label.toLowerCase() !== propKey.toLowerCase();
	const hasStatusOrPicker = Boolean(
		wire ||
			( isTemplated && ! wire ) ||
			( isMissing && ! wire ) ||
			( showTokenPicker && typeof onInsertToken === 'function' )
	);

	return (
		<div className="baton-schema-field__head">
			<div className="baton-schema-field__title-row">
				<label
					className="baton-schema-field__label"
					htmlFor={ fieldId }
				>
					<span>{ label }</span>
					{ required && ! wire && (
						<span
							className="baton-schema-field__req-mark"
							title={ __( 'Required', 'baton' ) }
							aria-label={ __( 'Required', 'baton' ) }
						>
							*
						</span>
					) }
					{ showRawKey && (
						<code className="baton-schema-field__key">
							{ propKey }
						</code>
					) }
				</label>
				{ canRemove && typeof onRemove === 'function' && (
					<button
						type="button"
						className="baton-schema-field__remove-btn"
						onClick={ onRemove }
						aria-label={ sprintf(
							/* translators: %s: field label */
							__( 'Remove %s', 'baton' ),
							label
						) }
						title={ __(
							'Remove optional field from static input',
							'baton'
						) }
					>
						×
					</button>
				) }
			</div>
			{ description && (
				<p className="baton-schema-field__help">{ description }</p>
			) }
			{ hasStatusOrPicker && (
				<div className="baton-schema-field__badges">
					{ wire && (
						<span
							className="baton-schema-badge baton-schema-badge--wired"
							title={ formatWireTitle( wire ) }
						>
							{ formatWireLabel( wire ) }
						</span>
					) }
					{ isTemplated && ! wire && (
						<span
							className="baton-schema-badge baton-schema-badge--templated"
							title={ __(
								'Contains dynamic template tokens resolved at run time.',
								'baton'
							) }
						>
							{ __( 'Templated', 'baton' ) }
						</span>
					) }
					{ isMissing && ! wire && (
						<span className="baton-schema-badge baton-schema-badge--missing">
							{ __( 'Required', 'baton' ) }
						</span>
					) }
					{ showTokenPicker &&
						typeof onInsertToken === 'function' && (
							<TemplateTokenPicker
								fieldId={ fieldId }
								tokenCatalog={ tokenCatalog }
								onInsertToken={ onInsertToken }
							/>
						) }
				</div>
			) }
		</div>
	);
}

/**
 * Render a single leaf control (enum, boolean, integer/number, string,
 * array-tokens, array-numbers, or inline JSON fallback).
 *
 * @param {Object}   props
 * @param {string}   props.fieldId
 * @param {string}   props.propKey
 * @param {string}   props.label
 * @param {Object}   props.propSchema
 * @param {Object}   props.fieldSpec
 * @param {*}        props.value
 * @param {boolean}  props.hasKey
 * @param {boolean}  props.required
 * @param {boolean}  props.isMissing
 * @param {Object}   [props.wire]
 * @param {boolean}  [props.isScalar]
 * @param {Object}   [props.constraintIssue]
 * @param {Object}   [props.tokenCatalog]
 * @param {boolean}  props.canRemove
 * @param {Function} props.onValueChange
 * @param {Function} [props.onRemove]
 */
function LeafField( {
	fieldId,
	propKey,
	label,
	propSchema,
	fieldSpec,
	value,
	hasKey,
	required,
	isMissing,
	wire,
	isScalar = false,
	constraintIssue,
	tokenCatalog,
	canRemove,
	onValueChange,
	onRemove,
} ) {
	const [ overrideInfoOpen, setOverrideInfoOpen ] = useState( false );

	const helpText =
		typeof propSchema?.description === 'string'
			? propSchema.description
			: '';
	const placeholderWhenWired = wire
		? __( 'Supplied by Data Filter (optional fallback)', 'baton' )
		: undefined;
	const showTokenPicker = isTemplatableStringField( propSchema, fieldSpec );
	const isTemplated =
		showTokenPicker &&
		typeof value === 'string' &&
		hasTemplateTokens( value );
	const isOverridden = isFieldOverriddenByWire( {
		value,
		hasKey,
		wire,
		isScalar,
	} );
	const overriddenMessage = isTemplated
		? __(
				'Overridden by Data Filter — this template is ignored at run time unless the mapped path is missing. Remove the Data Filter mapping to use this template.',
				'baton'
		  )
		: __(
				'Overridden by Data Filter — this value is ignored at run time unless the mapped path is missing.',
				'baton'
		  );

	const handleInsertToken = ( token, selectionStart, selectionEnd ) => {
		let currentStr = '';
		if ( typeof value === 'string' ) {
			currentStr = value;
		} else if ( value !== undefined && value !== null ) {
			currentStr = String( value );
		}
		const { value: nextVal, cursor } = insertTemplateToken(
			currentStr,
			token,
			selectionStart,
			selectionEnd
		);
		onValueChange( nextVal );
		return cursor;
	};

	const renderControl = () => {
		switch ( fieldSpec.kind ) {
			case 'enum': {
				const opts = fieldSpec.options || [];
				const currentIdx = hasKey
					? opts.findIndex( ( opt ) => opt === value )
					: -1;
				const selectOptions = [
					{
						value: '',
						label: wire
							? __( '— Use mapped value —', 'baton' )
							: __( 'Select…', 'baton' ),
					},
					...opts.map( ( opt, i ) => ( {
						value: String( i ),
						label: opt === null ? 'null' : String( opt ),
					} ) ),
				];

				return (
					<SelectControl
						id={ fieldId }
						value={ currentIdx >= 0 ? String( currentIdx ) : '' }
						options={ selectOptions }
						onChange={ ( rawIdx ) => {
							if ( rawIdx === '' ) {
								if ( onRemove ) {
									onRemove();
								} else {
									onValueChange( '' );
								}
								return;
							}
							const parsedIdx = parseInt( rawIdx, 10 );
							if ( parsedIdx >= 0 && parsedIdx < opts.length ) {
								onValueChange( opts[ parsedIdx ] );
							}
						} }
					/>
				);
			}

			case 'boolean':
				return (
					<ToggleControl
						id={ fieldId }
						label={
							value
								? __( 'Enabled (true)', 'baton' )
								: __( 'Disabled (false)', 'baton' )
						}
						checked={ Boolean( value ) }
						onChange={ ( checked ) => onValueChange( checked ) }
						__nextHasNoMarginBottom
					/>
				);

			case 'integer':
			case 'number': {
				const isInt = fieldSpec.kind === 'integer';
				const displayVal =
					value === undefined || value === null
						? ''
						: String( value );

				return (
					<input
						id={ fieldId }
						type="number"
						className="baton-schema-field__number-input"
						value={ displayVal }
						min={ fieldSpec.minimum }
						max={ fieldSpec.maximum }
						step={ isInt ? '1' : 'any' }
						placeholder={
							placeholderWhenWired ||
							( propSchema?.default !== undefined
								? String( propSchema.default )
								: undefined )
						}
						onChange={ ( event ) => {
							const raw = event.target.value;
							if ( raw === '' ) {
								if ( onRemove ) {
									onRemove();
								} else {
									onValueChange( '' );
								}
								return;
							}
							const num = isInt
								? parseInt( raw, 10 )
								: Number( raw );
							if ( ! Number.isNaN( num ) ) {
								onValueChange( num );
							}
						} }
					/>
				);
			}

			case 'string': {
				let strVal = '';
				if ( typeof value === 'string' ) {
					strVal = value;
				} else if ( value !== undefined && value !== null ) {
					strVal = String( value );
				}
				let formatPlaceholder;
				if ( fieldSpec.format === 'email' ) {
					formatPlaceholder = 'name@example.com';
				} else if ( fieldSpec.format === 'date-time' ) {
					formatPlaceholder = '2026-01-15T10:00:00Z';
				} else if ( fieldSpec.format === 'date' ) {
					formatPlaceholder = '2026-01-15';
				} else if ( fieldSpec.format === 'uri' ) {
					formatPlaceholder = 'https://example.com';
				}
				const placeholder =
					placeholderWhenWired ||
					( typeof propSchema?.default === 'string' &&
					propSchema.default
						? propSchema.default
						: formatPlaceholder );

				const stringExamples = Array.isArray( propSchema?.examples )
					? propSchema.examples
							.filter( ( ex ) => typeof ex === 'string' && ex )
							.map( String )
					: [];

				if ( fieldSpec.multiline ) {
					return (
						<TextareaControl
							id={ fieldId }
							value={ strVal }
							rows={ 3 }
							placeholder={ placeholder }
							onChange={ ( next ) => onValueChange( next ) }
						/>
					);
				}

				let inputType = 'text';
				if ( fieldSpec.format === 'email' ) {
					inputType = 'email';
				} else if ( fieldSpec.format === 'uri' ) {
					inputType = 'url';
				}

				if ( stringExamples.length > 0 ) {
					const listId = `${ fieldId }-suggestions`;
					return (
						<>
							<TextControl
								id={ fieldId }
								type={ inputType }
								list={ listId }
								value={ strVal }
								placeholder={
									placeholder ||
									__( 'Select or type value…', 'baton' )
								}
								onChange={ ( next ) => onValueChange( next ) }
							/>
							<datalist id={ listId }>
								{ stringExamples.map( ( ex ) => (
									<option key={ ex } value={ ex } />
								) ) }
							</datalist>
						</>
					);
				}

				return (
					<TextControl
						id={ fieldId }
						type={ inputType }
						value={ strVal }
						placeholder={ placeholder }
						onChange={ ( next ) => onValueChange( next ) }
					/>
				);
			}

			case 'array-tokens': {
				const tokens = Array.isArray( value )
					? value.map( ( v ) => String( v ) )
					: [];
				const rawEnum = fieldSpec.rawEnum || [];
				const isEnumArray =
					fieldSpec.itemType === 'enum' && rawEnum.length > 0;

				const mapTokensBack = ( nextTokens ) => {
					const strings = nextTokens.map( ( t ) =>
						typeof t === 'string' ? t : String( t?.value ?? '' )
					);
					if ( ! isEnumArray ) {
						return strings;
					}
					return strings
						.map( ( s ) => {
							const found = rawEnum.find(
								( opt ) => String( opt ) === s
							);
							return found !== undefined ? found : s;
						} )
						.filter( ( v ) => v !== '' );
				};

				const suggestions = fieldSpec.suggestions || [];
				const hasSuggestions = suggestions.length > 0;

				return (
					<div className="baton-schema-tokens">
						<FormTokenField
							label={ label }
							value={ tokens }
							suggestions={ suggestions }
							__experimentalExpandOnFocus={ hasSuggestions }
							onChange={ ( nextTokens ) =>
								onValueChange( mapTokensBack( nextTokens ) )
							}
							placeholder={
								hasSuggestions
									? __( 'Select or type value…', 'baton' )
									: __( 'Add value…', 'baton' )
							}
						/>
					</div>
				);
			}

			case 'array-numbers':
				return (
					<NumberArrayField
						value={ value }
						fieldSpec={ fieldSpec }
						onChange={ onValueChange }
					/>
				);

			case 'json':
			default:
				return (
					<InlineJsonField
						fieldId={ fieldId }
						value={ hasKey ? value : undefined }
						onChange={ onValueChange }
					/>
				);
		}
	};

	const showMinMaxHint =
		( fieldSpec.kind === 'integer' || fieldSpec.kind === 'number' ) &&
		( fieldSpec.minimum !== undefined || fieldSpec.maximum !== undefined );

	let minMaxHintText = '';
	if ( showMinMaxHint ) {
		if (
			fieldSpec.minimum !== undefined &&
			fieldSpec.maximum !== undefined
		) {
			minMaxHintText = sprintf(
				/* translators: 1: min, 2: max */
				__( 'Range: %1$s – %2$s', 'baton' ),
				String( fieldSpec.minimum ),
				String( fieldSpec.maximum )
			);
		} else if ( fieldSpec.minimum !== undefined ) {
			minMaxHintText = sprintf(
				/* translators: %s: min */
				__( 'Minimum: %s', 'baton' ),
				String( fieldSpec.minimum )
			);
		} else {
			minMaxHintText = sprintf(
				/* translators: %s: max */
				__( 'Maximum: %s', 'baton' ),
				String( fieldSpec.maximum )
			);
		}
	}

	let constraintMessage = '';
	if ( constraintIssue && ! wire ) {
		if ( constraintIssue.kind === 'minimum' ) {
			constraintMessage = sprintf(
				/* translators: %s: minimum numeric value */
				__( 'Must be at least %s.', 'baton' ),
				String( constraintIssue.limit )
			);
		} else if ( constraintIssue.kind === 'maximum' ) {
			constraintMessage = sprintf(
				/* translators: %s: maximum numeric value */
				__( 'Must be at most %s.', 'baton' ),
				String( constraintIssue.limit )
			);
		} else if ( constraintIssue.kind === 'empty_format' ) {
			constraintMessage = sprintf(
				/* translators: %s: JSON Schema format name such as email or date-time */
				__(
					'Empty value fails %s validation — enter a value or remove this field.',
					'baton'
				),
				constraintIssue.format
			);
		} else if ( constraintIssue.kind === 'minItems' ) {
			constraintMessage = sprintf(
				/* translators: %d: minimum required number of array items */
				_n(
					'Requires at least %d item — add an item or remove this field.',
					'Requires at least %d items — add items or remove this field.',
					constraintIssue.limit,
					'baton'
				),
				constraintIssue.limit
			);
		}
	}

	return (
		<div
			className={ `baton-schema-field${
				isMissing && ! wire ? ' is-missing' : ''
			}${ wire ? ' is-wired' : '' }${
				isOverridden ? ' is-overridden' : ''
			}` }
		>
			<FieldHeader
				label={ label }
				propKey={ propKey }
				fieldId={ fieldId }
				description={ helpText || minMaxHintText }
				required={ required }
				isMissing={ isMissing }
				isTemplated={ isTemplated }
				wire={ wire }
				showTokenPicker={ showTokenPicker }
				tokenCatalog={ tokenCatalog }
				onInsertToken={ handleInsertToken }
				canRemove={ canRemove }
				onRemove={ onRemove }
			/>
			<div className="baton-schema-field__control">
				{ renderControl() }
			</div>
			{ isOverridden && (
				<div className="baton-schema-field__override-row">
					<Tooltip text={ overriddenMessage }>
						<button
							type="button"
							className="baton-schema-badge baton-schema-badge--overridden"
							aria-expanded={ overrideInfoOpen }
							onClick={ () =>
								setOverrideInfoOpen( ( v ) => ! v )
							}
						>
							<span>
								{ __( 'Overridden by filter', 'baton' ) }
							</span>
							<span
								className="baton-schema-badge__hint"
								aria-hidden="true"
							>
								?
							</span>
						</button>
					</Tooltip>
					{ overrideInfoOpen && (
						<p
							className="baton-schema-field__warning"
							role="status"
						>
							{ overriddenMessage }
						</p>
					) }
				</div>
			) }
			{ isMissing && ! wire && (
				<p className="baton-schema-field__error">
					{ __(
						'Required — provide a value or map from an upstream step.',
						'baton'
					) }
				</p>
			) }
			{ constraintMessage && (
				<p className="baton-schema-field__error">
					{ constraintMessage }
				</p>
			) }
		</div>
	);
}

/**
 * Progressive disclosure picker for adding inactive optional properties at an
 * object level.
 *
 * @param {Object}   props
 * @param {Array}    props.optionalProps
 * @param {boolean}  props.defaultOpen
 * @param {Function} props.onAddField
 */
function OptionalFieldPicker( { optionalProps, defaultOpen, onAddField } ) {
	const [ open, setOpen ] = useState( defaultOpen );
	const [ selectedKey, setSelectedKey ] = useState( '' );

	if ( ! optionalProps.length ) {
		return null;
	}

	const useDropdown = optionalProps.length > 6;

	return (
		<div className="baton-schema-optional">
			<button
				type="button"
				className="baton-schema-optional__toggle"
				aria-expanded={ open }
				onClick={ () => setOpen( ( v ) => ! v ) }
			>
				<span
					className="baton-schema-optional__chevron"
					aria-hidden="true"
				>
					{ open ? '▾' : '▸' }
				</span>
				<span>
					{ sprintf(
						/* translators: %d: number of available optional fields */
						__( 'Optional fields (%d)', 'baton' ),
						optionalProps.length
					) }
				</span>
			</button>
			{ open && (
				<div className="baton-schema-optional__body">
					{ useDropdown ? (
						<div className="baton-schema-optional__picker">
							<select
								className="baton-schema-optional__select"
								value={ selectedKey }
								aria-label={ __(
									'Add optional field',
									'baton'
								) }
								onChange={ ( event ) => {
									const key = event.target.value;
									if ( ! key ) {
										return;
									}
									const found = optionalProps.find(
										( p ) => p.key === key
									);
									if ( found ) {
										onAddField( found );
									}
									setSelectedKey( '' );
								} }
							>
								<option value="">
									{ __( '+ Add optional field…', 'baton' ) }
								</option>
								{ optionalProps.map( ( prop ) => (
									<option key={ prop.key } value={ prop.key }>
										{ `${ formatFieldLabel(
											prop.key,
											prop.schema
										) } (${ prop.key } · ${ shortTypeHint(
											prop.schema
										) })` }
									</option>
								) ) }
							</select>
						</div>
					) : (
						<div className="baton-schema-optional__chips">
							{ optionalProps.map( ( prop ) => (
								<button
									key={ prop.key }
									type="button"
									className="baton-schema-optional__chip"
									title={
										prop.schema?.description ||
										`${ prop.key } (${ shortTypeHint(
											prop.schema
										) })`
									}
									onClick={ () => onAddField( prop ) }
								>
									<span aria-hidden="true">+</span>{ ' ' }
									<span>
										{ formatFieldLabel(
											prop.key,
											prop.schema
										) }
									</span>
								</button>
							) ) }
						</div>
					) }
				</div>
			) }
		</div>
	);
}

/**
 * Recursive object-property renderer: surfaces required fields first, renders
 * active optional fields with Remove controls, nests sub-objects in collapsible
 * fieldsets, and groups remaining optional fields behind OptionalFieldPicker.
 *
 * @param {Object}   props
 * @param {Object}   props.objectSchema
 * @param {Object}   props.objectValue
 * @param {string}   props.prefix
 * @param {number}   props.depth
 * @param {string}   props.idPrefix
 * @param {Object}   props.validation
 * @param {Array}    props.wires
 * @param {Object}   [props.tokenCatalog]
 * @param {Function} props.onSetPath
 * @param {Function} props.onRemovePath
 */
function ObjectFieldsGroup( {
	objectSchema,
	objectValue,
	prefix,
	depth,
	idPrefix,
	validation,
	wires,
	tokenCatalog,
	onSetPath,
	onRemovePath,
} ) {
	const visibleProps = useMemo(
		() => getVisibleProperties( objectSchema ),
		[ objectSchema ]
	);

	const missingPathSet = useMemo(
		() => new Set( validation.missing.map( ( m ) => m.path ) ),
		[ validation.missing ]
	);

	const safeObj = isPlainObject( objectValue ) ? objectValue : {};

	const requiredProps = [];
	const activeOptionalProps = [];
	const inactiveOptionalProps = [];

	visibleProps.forEach( ( prop ) => {
		const fullPath = prefix ? `${ prefix }.${ prop.key }` : prop.key;
		const hasOwn = Object.prototype.hasOwnProperty.call(
			safeObj,
			prop.key
		);
		const isWired =
			Boolean( validation.wired[ fullPath ] ) ||
			hasDescendantWire( fullPath, wires );

		if ( prop.required ) {
			requiredProps.push( prop );
		} else if ( hasOwn || isWired ) {
			activeOptionalProps.push( prop );
		} else {
			inactiveOptionalProps.push( prop );
		}
	} );

	const renderProperty = ( prop ) => {
		const fullPath = prefix ? `${ prefix }.${ prop.key }` : prop.key;
		const fieldId = `${ idPrefix }-${ fullPath.replace(
			/[^a-zA-Z0-9_-]/g,
			'_'
		) }`;
		const hasOwn = Object.prototype.hasOwnProperty.call(
			safeObj,
			prop.key
		);
		const currentVal = hasOwn ? safeObj[ prop.key ] : undefined;
		const fieldSpec = classifyField(
			prop.schema,
			prop.key,
			depth,
			currentVal
		);
		const label = formatFieldLabel( prop.key, prop.schema );
		const wire = validation.wired[ fullPath ] || null;
		const isMissing = missingPathSet.has( fullPath );
		const constraintIssue = validation.constraintIssues[ fullPath ] || null;

		if ( fieldSpec.kind === 'object' ) {
			return (
				<NestedObjectFieldset
					key={ fullPath }
					fullPath={ fullPath }
					propKey={ prop.key }
					label={ label }
					propSchema={ prop.schema }
					value={ currentVal }
					hasKey={ hasOwn }
					required={ prop.required }
					wire={ wire }
					depth={ depth + 1 }
					idPrefix={ idPrefix }
					validation={ validation }
					wires={ wires }
					tokenCatalog={ tokenCatalog }
					onSetPath={ onSetPath }
					onRemovePath={ onRemovePath }
				/>
			);
		}

		return (
			<LeafField
				key={ fullPath }
				fieldId={ fieldId }
				propKey={ prop.key }
				label={ label }
				propSchema={ prop.schema }
				fieldSpec={ fieldSpec }
				value={ currentVal }
				hasKey={ hasOwn }
				required={ prop.required }
				isMissing={ isMissing }
				wire={ wire }
				constraintIssue={ constraintIssue }
				tokenCatalog={ tokenCatalog }
				canRemove={ ! prop.required && hasOwn }
				onValueChange={ ( nextVal ) => onSetPath( fullPath, nextVal ) }
				onRemove={ () => onRemovePath( fullPath ) }
			/>
		);
	};

	const handleAddOptional = ( prop ) => {
		const fullPath = prefix ? `${ prefix }.${ prop.key }` : prop.key;
		const initialVal = getFieldDefault( prop.schema, depth );
		onSetPath( fullPath, initialVal );
	};

	const defaultOpenOptional =
		requiredProps.length === 0 && activeOptionalProps.length === 0;

	return (
		<div className="baton-schema-fields">
			{ requiredProps.map( renderProperty ) }
			{ activeOptionalProps.map( renderProperty ) }
			<OptionalFieldPicker
				optionalProps={ inactiveOptionalProps }
				defaultOpen={ defaultOpenOptional }
				onAddField={ handleAddOptional }
			/>
		</div>
	);
}

/**
 * Collapsible nested object fieldset (e.g. `where` containing `type`, `status`).
 *
 * @param {Object}   props
 * @param {string}   props.fullPath
 * @param {string}   props.propKey
 * @param {string}   props.label
 * @param {Object}   props.propSchema
 * @param {*}        props.value
 * @param {boolean}  props.hasKey
 * @param {boolean}  props.required
 * @param {Object}   [props.wire]
 * @param {number}   props.depth
 * @param {string}   props.idPrefix
 * @param {Object}   props.validation
 * @param {Array}    props.wires
 * @param {Object}   [props.tokenCatalog]
 * @param {Function} props.onSetPath
 * @param {Function} props.onRemovePath
 */
function NestedObjectFieldset( {
	fullPath,
	propKey,
	label,
	propSchema,
	value,
	hasKey,
	required,
	wire,
	depth,
	idPrefix,
	validation,
	wires,
	tokenCatalog,
	onSetPath,
	onRemovePath,
} ) {
	const missingChildCount = useMemo(
		() =>
			validation.missing.filter(
				( m ) =>
					m.path === fullPath || m.path.startsWith( `${ fullPath }.` )
			).length,
		[ validation.missing, fullPath ]
	);

	const [ open, setOpen ] = useState(
		() =>
			required ||
			missingChildCount > 0 ||
			hasKey ||
			hasDescendantWire( fullPath, wires )
	);

	useEffect( () => {
		if ( missingChildCount > 0 ) {
			setOpen( true );
		}
	}, [ missingChildCount ] );

	const showRawKey = label.toLowerCase() !== propKey.toLowerCase();

	return (
		<fieldset
			className={ `baton-schema-group${
				missingChildCount > 0 ? ' has-missing' : ''
			}${ wire ? ' is-wired' : '' }` }
		>
			<div className="baton-schema-group__header">
				<button
					type="button"
					className="baton-schema-group__toggle"
					aria-expanded={ open }
					onClick={ () => setOpen( ( v ) => ! v ) }
				>
					<span
						className="baton-schema-group__chevron"
						aria-hidden="true"
					>
						{ open ? '▾' : '▸' }
					</span>
					<span className="baton-schema-group__title">{ label }</span>
					{ required && ! wire && (
						<span
							className="baton-schema-field__req-mark"
							title={ __( 'Required', 'baton' ) }
						>
							*
						</span>
					) }
					{ showRawKey && (
						<code className="baton-schema-field__key">
							{ propKey }
						</code>
					) }
				</button>
				<div className="baton-schema-field__badges">
					{ wire && (
						<span
							className="baton-schema-badge baton-schema-badge--wired"
							title={ formatWireTitle( wire ) }
						>
							{ formatWireLabel( wire ) }
						</span>
					) }
					{ ! wire && missingChildCount > 0 && (
						<span className="baton-schema-badge baton-schema-badge--missing">
							{ sprintf(
								/* translators: %d: number of missing required fields */
								_n(
									'%d required',
									'%d required',
									missingChildCount,
									'baton'
								),
								missingChildCount
							) }
						</span>
					) }
					{ ! required && hasKey && (
						<button
							type="button"
							className="baton-schema-field__remove-btn"
							onClick={ () => onRemovePath( fullPath ) }
							aria-label={ sprintf(
								/* translators: %s: group label */
								__( 'Remove %s', 'baton' ),
								label
							) }
							title={ __(
								'Remove optional object from static input',
								'baton'
							) }
						>
							×
						</button>
					) }
				</div>
			</div>
			{ open && (
				<div className="baton-schema-group__body">
					{ typeof propSchema?.description === 'string' &&
						propSchema.description && (
							<p className="baton-schema-group__desc">
								{ propSchema.description }
							</p>
						) }
					<ObjectFieldsGroup
						objectSchema={ propSchema }
						objectValue={ isPlainObject( value ) ? value : {} }
						prefix={ fullPath }
						depth={ depth }
						idPrefix={ idPrefix }
						validation={ validation }
						wires={ wires }
						tokenCatalog={ tokenCatalog }
						onSetPath={ onSetPath }
						onRemovePath={ onRemovePath }
					/>
				</div>
			) }
		</fieldset>
	);
}

/**
 * Main schema-driven static input editor with Form | Raw JSON toggle.
 *
 * @param {Object}   props
 * @param {Object}   props.ability             Ability catalog entry.
 * @param {*}        props.value               Current step.input value.
 * @param {Object}   props.step                Current step definition.
 * @param {number}   props.stepIndex           0-based step index.
 * @param {Object[]} [props.steps]             Full workflow steps array (for DAG wire resolution).
 * @param {Object[]} [props.edges]             Full workflow edges array (for DAG wire resolution).
 * @param {Object[]} [props.abilities]         Full abilities catalog (for upstream step labels).
 * @param {Object}   [props.initialInput]      Workflow initial_input object (for `{{initial.*}}` tokens).
 * @param {Function} props.onChange            Called with the updated step.input value.
 * @param {Function} [props.onJsonErrorChange] Notifies parent when Raw JSON syntax is invalid.
 * @param {boolean}  [props.compact]           Compact layout for narrow Inspector sidebar.
 */
export default function SchemaInputForm( {
	ability,
	value,
	step,
	stepIndex,
	steps,
	edges,
	abilities,
	initialInput,
	onChange,
	onJsonErrorChange,
	compact = false,
} ) {
	const formSupported = canUseFormMode( ability );
	const isScalar = Boolean( ability?.input_is_scalar );
	const schema = useMemo(
		() => ability?.input_schema || {},
		[ ability?.input_schema ]
	);

	const valueCompatibleWithForm =
		formSupported && ( isScalar || isFormCompatibleObjectValue( value ) );

	const [ mode, setMode ] = useState( () =>
		valueCompatibleWithForm ? 'form' : 'json'
	);
	const [ jsonDraft, setJsonDraft ] = useState( () =>
		formatStepInput( value, ability )
	);
	const [ jsonError, setJsonError ] = useState( false );

	const contextKey = `${ stepIndex }::${ ability?.slug || '' }`;
	const lastContextRef = useRef( contextKey );
	const lastCommittedRef = useRef( value );

	// Reset mode & draft when switching steps or changing the selected ability.
	useEffect( () => {
		if ( contextKey !== lastContextRef.current ) {
			lastContextRef.current = contextKey;
			lastCommittedRef.current = value;
			const nextCanForm =
				canUseFormMode( ability ) &&
				( Boolean( ability?.input_is_scalar ) ||
					isFormCompatibleObjectValue( value ) );
			setMode( nextCanForm ? 'form' : 'json' );
			setJsonDraft( formatStepInput( value, ability ) );
			setJsonError( false );
			onJsonErrorChange?.( false );
			return;
		}

		// Sync draft when step.input changes externally (e.g. from modal ↔ inspector).
		if ( value !== lastCommittedRef.current ) {
			lastCommittedRef.current = value;
			setJsonDraft( formatStepInput( value, ability ) );
			setJsonError( false );
			onJsonErrorChange?.( false );
		}
	}, [ contextKey, value, ability, onJsonErrorChange ] );

	const graphContext = useMemo(
		() =>
			Array.isArray( steps ) && Array.isArray( edges )
				? { steps, edges, abilities }
				: null,
		[ steps, edges, abilities ]
	);

	const wires = useMemo(
		() => getIncomingWires( step, stepIndex, ability, graphContext ),
		[ step, stepIndex, ability, graphContext ]
	);

	const validation = useMemo(
		() => validateStepInputs( step, ability, stepIndex, graphContext ),
		[ step, ability, stepIndex, graphContext ]
	);

	const requiredObjectPaths = useMemo(
		() => getRequiredObjectPaths( schema ),
		[ schema ]
	);

	const tokenCatalog = useMemo(
		() =>
			getTemplateTokenCatalog( {
				stepIndex,
				steps,
				edges,
				abilities,
				initialInput,
			} ),
		[ stepIndex, steps, edges, abilities, initialInput ]
	);

	// Count any extra top-level keys not declared in schema.properties so users
	// know they are preserved losslessly in Form mode.
	const extraKeyCount = useMemo( () => {
		if ( isScalar || ! isPlainObject( value ) ) {
			return 0;
		}
		const declared = new Set(
			isPlainObject( schema?.properties )
				? Object.keys( schema.properties )
				: []
		);
		return Object.keys( value ).filter( ( k ) => ! declared.has( k ) )
			.length;
	}, [ isScalar, value, schema ] );

	const commitValue = ( nextVal ) => {
		lastCommittedRef.current = nextVal;
		setJsonDraft( formatStepInput( nextVal, ability ) );
		setJsonError( false );
		onJsonErrorChange?.( false );
		onChange( nextVal );
	};

	const handleSetPath = ( path, nextFieldVal ) => {
		const base = isPlainObject( value ) ? value : {};
		commitValue( setPathValue( base, path, nextFieldVal ) );
	};

	const handleRemovePath = ( path ) => {
		const base = isPlainObject( value ) ? value : {};
		commitValue( removePathKey( base, path, requiredObjectPaths ) );
	};

	const handleRawJsonChange = ( text ) => {
		setJsonDraft( text );

		if ( isScalar ) {
			const nextVal = parseStepInput( text, ability );
			lastCommittedRef.current = nextVal;
			setJsonError( false );
			onJsonErrorChange?.( false );
			onChange( nextVal );
			return;
		}

		if ( ! text.trim() ) {
			const empty = {};
			lastCommittedRef.current = empty;
			setJsonError( false );
			onJsonErrorChange?.( false );
			onChange( empty );
			return;
		}

		try {
			const parsed = JSON.parse( text );
			if ( parsed !== null && typeof parsed === 'object' ) {
				lastCommittedRef.current = parsed;
				setJsonError( false );
				onJsonErrorChange?.( false );
				onChange( parsed );
			} else {
				setJsonError( true );
				onJsonErrorChange?.( true );
			}
		} catch {
			setJsonError( true );
			onJsonErrorChange?.( true );
		}
	};

	const handleSwitchMode = ( nextMode ) => {
		if ( nextMode === mode ) {
			return;
		}
		if ( nextMode === 'form' ) {
			if ( jsonError || ! formSupported ) {
				return;
			}
			if ( ! isScalar && ! isFormCompatibleObjectValue( value ) ) {
				return;
			}
			setMode( 'form' );
			return;
		}
		setJsonDraft( formatStepInput( value, ability ) );
		setJsonError( false );
		onJsonErrorChange?.( false );
		setMode( 'json' );
	};

	const canSwitchToForm =
		formSupported &&
		! jsonError &&
		( isScalar || isFormCompatibleObjectValue( value ) );

	let formDisabledTitle;
	if ( jsonError ) {
		formDisabledTitle = __(
			'Fix JSON syntax errors before switching to Form view.',
			'baton'
		);
	} else if ( ! canSwitchToForm ) {
		formDisabledTitle = __( 'Form view requires a JSON object.', 'baton' );
	}

	const idPrefix = `baton-s${ stepIndex }-${ compact ? 'insp' : 'modal' }`;

	const renderScalarForm = () => {
		const fieldSpec = classifyField( schema, '', 0, value );
		const wire = validation.wired[ '' ] || null;
		const hasVal = value !== undefined && value !== '';
		const label = formatFieldLabel(
			schema?.title ||
				ability?.scalar_input_type ||
				__( 'Value', 'baton' ),
			schema
		);

		return (
			<div className="baton-schema-fields">
				<LeafField
					fieldId={ `${ idPrefix }-scalar` }
					propKey=""
					label={ label }
					propSchema={ schema }
					fieldSpec={ fieldSpec }
					value={ value }
					hasKey={ hasVal }
					required={ false }
					isMissing={ false }
					wire={ wire }
					isScalar
					tokenCatalog={ tokenCatalog }
					canRemove={ hasVal }
					onValueChange={ ( nextVal ) => commitValue( nextVal ) }
					onRemove={ () => commitValue( '' ) }
				/>
			</div>
		);
	};

	return (
		<div
			className={ `baton-schema-form${
				compact ? ' baton-schema-form--compact' : ''
			}` }
		>
			{ formSupported && (
				<div
					className="baton-schema-form__mode-bar"
					role="group"
					aria-label={ __( 'Static input editor mode', 'baton' ) }
				>
					<button
						type="button"
						className={ `baton-schema-form__mode-btn${
							mode === 'form' ? ' is-active' : ''
						}` }
						aria-pressed={ mode === 'form' }
						disabled={ ! canSwitchToForm }
						title={ formDisabledTitle }
						onClick={ () => handleSwitchMode( 'form' ) }
					>
						{ __( 'Form', 'baton' ) }
					</button>
					<button
						type="button"
						className={ `baton-schema-form__mode-btn${
							mode === 'json' ? ' is-active' : ''
						}` }
						aria-pressed={ mode === 'json' }
						onClick={ () => handleSwitchMode( 'json' ) }
					>
						{ __( 'Raw JSON', 'baton' ) }
					</button>
				</div>
			) }

			{ validation.missing.length > 0 && (
				<div
					className="baton-schema-form__validation-banner"
					role="status"
				>
					<strong>
						{ sprintf(
							/* translators: %d: number of missing required fields */
							_n(
								'%d required field missing:',
								'%d required fields missing:',
								validation.missing.length,
								'baton'
							),
							validation.missing.length
						) }
					</strong>{ ' ' }
					<span>
						{ validation.missing
							.map( ( m ) => m.path )
							.join( ', ' ) }
					</span>
				</div>
			) }

			{ validation.collisions?.length > 0 && (
				<div
					className="baton-schema-form__collision-banner"
					role="status"
				>
					{ sprintf(
						/* translators: %s: comma-separated list of target fields mapped by multiple parents */
						__(
							'Multiple incoming edges map to %s — the later upstream step in execution order takes precedence.',
							'baton'
						),
						validation.collisions
							.map(
								( c ) =>
									c.target || __( 'entire input', 'baton' )
							)
							.join( ', ' )
					) }
				</div>
			) }

			{ mode === 'form' && formSupported ? (
				<>
					{ isScalar ? (
						renderScalarForm()
					) : (
						<ObjectFieldsGroup
							objectSchema={ schema }
							objectValue={ isPlainObject( value ) ? value : {} }
							prefix=""
							depth={ 0 }
							idPrefix={ idPrefix }
							validation={ validation }
							wires={ wires }
							tokenCatalog={ tokenCatalog }
							onSetPath={ handleSetPath }
							onRemovePath={ handleRemovePath }
						/>
					) }

					{ extraKeyCount > 0 && (
						<p className="baton-schema-form__extra-note">
							{ sprintf(
								/* translators: %d: count of additional non-schema JSON keys */
								_n(
									'%d extra JSON key preserved — switch to Raw JSON to edit.',
									'%d extra JSON keys preserved — switch to Raw JSON to edit.',
									extraKeyCount,
									'baton'
								),
								extraKeyCount
							) }
						</p>
					) }
				</>
			) : (
				<div className="baton-schema-form__json">
					{ ! formSupported && ability && (
						<p className="baton-schema-form__fallback-note">
							{ __(
								'This ability accepts freeform JSON input.',
								'baton'
							) }
						</p>
					) }
					{ isScalar ? (
						<TextControl
							label={ __( 'Value', 'baton' ) }
							value={ jsonDraft }
							onChange={ handleRawJsonChange }
						/>
					) : (
						<TextareaControl
							label={ __( 'JSON input', 'baton' ) }
							value={ jsonDraft }
							onChange={ handleRawJsonChange }
							rows={ compact ? 6 : 8 }
							className="baton-inspector__code-textarea"
						/>
					) }
					{ jsonError && (
						<Notice status="error" isDismissible={ false }>
							{ __(
								'Invalid JSON — fix syntax to apply.',
								'baton'
							) }
						</Notice>
					) }
				</div>
			) }
		</div>
	);
}
