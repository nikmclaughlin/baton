/**
 * Shared collapsible nested field tree picker used across the Baton editor.
 *
 * Supports two modes sharing the same IDE-style collapsible tree, search
 * filter with auto-expand, fixed-height scrollable list, live preview strip,
 * and collapsed-by-default Custom path escape hatch:
 *
 * - `mode="insert"` (SchemaInputForm string templating): compact `{}` button
 *   trigger, multi-step collapsible sections (`Previous`, earlier upstream
 *   steps, `Workflow input`), inserts `{{prefix.path}}` at the input cursor.
 * - `mode="select"` (Data Filters and Loop): combobox-style trigger displaying
 *   the selected dot path (with clear action), single-source collapsible tree,
 *   selects raw dot paths (`orders.*.id`, `where.type`).
 */

import {
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { Button, Dropdown } from '@wordpress/components';
import { __, _n, sprintf } from '@wordpress/i18n';
import { ChevronRightIcon } from './icons';
import {
	filterTokenTree,
	getAncestorNodeIdsForPath,
	hasTreePath,
	sanitizeCustomFieldPath,
} from './schema-form-utils';

const SEARCH_SECTION_INITIAL_CAP = 5;
const SEARCH_SECTION_PAGE_SIZE = 15;

/**
 * Short display hint for a tree node's JSON Schema type.
 *
 * @param {string} type Schema type name.
 * @return {string}
 */
export function formatTreeTypeHint( type ) {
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
 * Recursive IDE-style collapsible branch inside a field path picker.
 *
 * Intentionally avoids `role="treeitem"` to prevent CSS collisions with
 * `wp-admin/css/common.css`. Folders toggle open/closed on click and expose a
 * compact inline action button to select/insert the container itself; leaf
 * fields commit directly on click and preview their path/token on hover/focus.
 *
 * @param {Object}   props
 * @param {Array}    props.nodes
 * @param {number}   props.depth
 * @param {string}   props.mode
 * @param {string}   [props.selectedPath]
 * @param {Object}   props.expandedNodes
 * @param {boolean}  props.forceExpand
 * @param {Function} props.onToggleNode
 * @param {Function} props.onSelectItem
 * @param {Function} props.onPreviewItem
 */
const FieldTreeBranch = memo( function FieldTreeBranchInner( {
	nodes,
	depth,
	mode,
	selectedPath = '',
	expandedNodes,
	forceExpand,
	onToggleNode,
	onSelectItem,
	onPreviewItem,
} ) {
	if ( ! nodes.length ) {
		return null;
	}

	const isInsert = mode === 'insert';

	return (
		<ul
			className={ `baton-token-tree${
				depth > 0 ? ' baton-token-tree--nested' : ''
			}` }
		>
			{ nodes.map( ( node ) => {
				const hasChildren = node.children.length > 0;
				const isOpen =
					forceExpand ||
					Boolean(
						Object.prototype.hasOwnProperty.call(
							expandedNodes,
							node.id
						) && expandedNodes[ node.id ]
					);
				const typeHint = formatTreeTypeHint( node.type );
				const itemValue = isInsert ? node.token : node.path;
				const isSelected =
					! isInsert &&
					Boolean( selectedPath ) &&
					selectedPath === node.path;

				if ( hasChildren ) {
					const containerActionLabel = isInsert
						? sprintf(
								/* translators: %s: template token */
								__( 'Insert %s', 'baton' ),
								itemValue
							)
						: sprintf(
								/* translators: %s: field dot path */
								__( 'Select %s', 'baton' ),
								itemValue
							);

					return (
						<li
							key={ node.id }
							className="baton-token-tree__branch"
						>
							<div
								className={ `baton-token-tree__folder-row${
									isSelected ? ' is-selected' : ''
								}` }
							>
								<button
									type="button"
									className="baton-token-tree__folder-toggle"
									aria-expanded={ isOpen }
									onClick={ () => onToggleNode( node.id ) }
									onMouseEnter={ () =>
										onPreviewItem( itemValue )
									}
									onFocus={ () => onPreviewItem( itemValue ) }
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
									className={ `baton-token-tree__insert-container${
										isSelected ? ' is-selected' : ''
									}` }
									onClick={ () => onSelectItem( itemValue ) }
									onMouseEnter={ () =>
										onPreviewItem( itemValue )
									}
									onFocus={ () => onPreviewItem( itemValue ) }
									aria-label={ containerActionLabel }
									title={ containerActionLabel }
								>
									{ isInsert && '{}' }
									{ ! isInsert && isSelected && '✓' }
									{ ! isInsert &&
										! isSelected &&
										__( 'Use', 'baton' ) }
								</button>
							</div>
							{ isOpen && (
								<FieldTreeBranch
									nodes={ node.children }
									depth={ depth + 1 }
									mode={ mode }
									selectedPath={ selectedPath }
									expandedNodes={ expandedNodes }
									forceExpand={ forceExpand }
									onToggleNode={ onToggleNode }
									onSelectItem={ onSelectItem }
									onPreviewItem={ onPreviewItem }
								/>
							) }
						</li>
					);
				}

				return (
					<li key={ node.id } className="baton-token-tree__leaf-item">
						<button
							type="button"
							className={ `baton-token-tree__leaf${
								isSelected ? ' is-selected' : ''
							}` }
							aria-current={ isSelected ? 'true' : undefined }
							onClick={ () => onSelectItem( itemValue ) }
							onMouseEnter={ () => onPreviewItem( itemValue ) }
							onFocus={ () => onPreviewItem( itemValue ) }
						>
							{ isSelected && (
								<span
									className="baton-token-tree__check"
									aria-hidden="true"
								>
									✓
								</span>
							) }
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
} );

/**
 * Memoized tree list body so hovering rows to update the preview strip
 * triggers zero re-renders of the tree list.
 */
const FieldPickerTreeList = memo( function FieldPickerTreeListInner( {
	isInsert,
	needle,
	filteredGroups,
	filteredSelectTree,
	openSections,
	expandedNodes,
	value,
	sourceLabel,
	leafCount,
	resolvedEmptyMessage,
	searchSectionLimit,
	onShowMoreSections,
	onToggleSection,
	onToggleNode,
	onSelectItem,
	onPreviewItem,
} ) {
	const visibleGroups =
		isInsert && needle && filteredGroups.length > searchSectionLimit
			? filteredGroups.slice( 0, searchSectionLimit )
			: filteredGroups;
	const hiddenGroupCount = isInsert
		? Math.max( 0, filteredGroups.length - visibleGroups.length )
		: 0;

	const isSectionOpen = ( group ) => {
		if ( needle ) {
			return true;
		}
		if ( Object.prototype.hasOwnProperty.call( openSections, group.id ) ) {
			return Boolean( openSections[ group.id ] );
		}
		return Boolean( group.defaultOpen );
	};

	return (
		<div className="baton-token-picker__list">
			{ isInsert &&
				visibleGroups.length > 0 &&
				visibleGroups.map( ( group ) => {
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
								onClick={ () => onToggleSection( group ) }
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
									<FieldTreeBranch
										nodes={ group.tree || [] }
										depth={ 0 }
										mode="insert"
										expandedNodes={ expandedNodes }
										forceExpand={ Boolean( needle ) }
										onToggleNode={ onToggleNode }
										onSelectItem={ onSelectItem }
										onPreviewItem={ onPreviewItem }
									/>
								</div>
							) }
						</div>
					);
				} ) }

			{ isInsert && hiddenGroupCount > 0 && (
				<div className="baton-token-picker__more-wrap">
					<button
						type="button"
						className="baton-token-picker__show-more"
						onClick={ onShowMoreSections }
					>
						{ sprintf(
							/* translators: %d: number of additional matching upstream steps */
							_n(
								'Show %d more matching step…',
								'Show %d more matching steps…',
								hiddenGroupCount,
								'baton'
							),
							hiddenGroupCount
						) }
					</button>
				</div>
			) }

			{ ! isInsert && filteredSelectTree.length > 0 && (
				<div className="baton-field-picker__single-source">
					{ sourceLabel && (
						<div className="baton-field-picker__source-header">
							<span
								className="baton-field-picker__source-title"
								title={ sourceLabel }
							>
								{ sourceLabel }
							</span>
							{ leafCount > 0 && (
								<span className="baton-token-tree__count">
									{ leafCount }
								</span>
							) }
						</div>
					) }
					<FieldTreeBranch
						nodes={ filteredSelectTree }
						depth={ 0 }
						mode="select"
						selectedPath={ value }
						expandedNodes={ expandedNodes }
						forceExpand={ Boolean( needle ) }
						onToggleNode={ onToggleNode }
						onSelectItem={ onSelectItem }
						onPreviewItem={ onPreviewItem }
					/>
				</div>
			) }

			{ ( isInsert
				? filteredGroups.length === 0
				: filteredSelectTree.length === 0 ) && (
				<p className="baton-token-picker__empty">
					{ needle
						? __( 'No matching fields found.', 'baton' )
						: resolvedEmptyMessage }
				</p>
			) }
		</div>
	);
} );

/**
 * Shared collapsible nested field tree picker (`insert` and `select` modes).
 *
 * @param {Object}   props
 * @param {string}   [props.mode='select']        Picker mode: `'insert'` or `'select'`.
 * @param {string}   [props.fieldId]              Insert mode: input/textarea DOM id for cursor capture.
 * @param {Object}   [props.tokenCatalog]         Insert mode: `{ groups, sources }` catalog.
 * @param {Function} [props.onInsertToken]        Insert mode: `( token, start, end ) => nextCursor`.
 * @param {string}   [props.label]                Select mode: accessible / visible field label.
 * @param {boolean}  [props.hideLabelFromVision]  Select mode: hide visible label while keeping `aria-label`.
 * @param {string}   [props.value='']             Select mode: currently selected dot path.
 * @param {Function} [props.onChange]             Select mode: `( nextPath ) => void`.
 * @param {Array}    [props.tree]                 Select mode: tree nodes from `buildTokenTree()`.
 * @param {number}   [props.totalItems=0]         Select mode: total flat items count (for search threshold).
 * @param {number}   [props.leafCount=0]          Select mode: total leaf count for source header badge.
 * @param {string}   [props.sourceLabel='']       Select mode: human-readable source heading inside popover.
 * @param {string}   [props.placeholder]          Select mode: trigger placeholder when `value` is empty.
 * @param {boolean}  [props.allowCustomPath=true] Select mode: show collapsed-by-default Custom path input.
 * @param {string}   [props.customPlaceholder]    Custom path input placeholder.
 * @param {boolean}  [props.clearable=true]       Select mode: show clear (`×`) button when `value` is set.
 * @param {boolean}  [props.disabled=false]       Select mode: disable trigger.
 * @param {string}   [props.popoverPlacement]     Override WP Popover placement.
 * @param {string}   [props.emptyMessage]         Override empty-state copy when no schema paths exist.
 * @param {string}   [props.searchPlaceholder]    Search box placeholder.
 * @param {string}   [props.searchAriaLabel]      Search box accessible label.
 * @param {string}   [props.className]            Additional class on outer wrapper.
 */
export default function FieldPathPicker( {
	mode = 'select',
	fieldId,
	tokenCatalog,
	onInsertToken,
	label = '',
	hideLabelFromVision = false,
	value = '',
	onChange,
	tree = [],
	totalItems = 0,
	leafCount = 0,
	sourceLabel = '',
	placeholder = __( 'Select field…', 'baton' ),
	allowCustomPath = true,
	customPlaceholder = 'order.id',
	clearable = true,
	disabled = false,
	popoverPlacement,
	emptyMessage,
	searchPlaceholder = __( 'Filter fields…', 'baton' ),
	searchAriaLabel,
	className = '',
} ) {
	const isInsert = mode === 'insert';

	const groups = useMemo(
		() => ( isInsert ? tokenCatalog?.groups || [] : [] ),
		[ isInsert, tokenCatalog?.groups ]
	);
	const sources = useMemo(
		() => ( isInsert ? tokenCatalog?.sources || [] : [] ),
		[ isInsert, tokenCatalog?.sources ]
	);
	const selectTree = useMemo(
		() => ( ! isInsert && Array.isArray( tree ) ? tree : [] ),
		[ isInsert, tree ]
	);

	const [ search, setSearch ] = useState( '' );
	const [ customPrefix, setCustomPrefix ] = useState(
		() => sources[ 0 ]?.prefix || 'initial'
	);
	const [ customPath, setCustomPath ] = useState( '' );
	const [ customOpen, setCustomOpen ] = useState( false );
	const [ openSections, setOpenSections ] = useState( {} );
	const [ expandedNodes, setExpandedNodes ] = useState( {} );
	const [ previewItem, setPreviewItem ] = useState( '' );
	const [ searchSectionLimit, setSearchSectionLimit ] = useState(
		SEARCH_SECTION_INITIAL_CAP
	);
	const selectionRef = useRef( { start: null, end: null } );
	const closePopoverRef = useRef( null );

	useEffect( () => {
		if (
			isInsert &&
			sources.length > 0 &&
			! sources.some( ( s ) => s.prefix === customPrefix )
		) {
			setCustomPrefix( sources[ 0 ].prefix );
		}
	}, [ isInsert, sources, customPrefix ] );

	const effectiveTotalItems = useMemo( () => {
		if ( isInsert ) {
			return groups.reduce( ( sum, g ) => sum + g.items.length, 0 );
		}
		return totalItems || selectTree.length;
	}, [ isInsert, groups, totalItems, selectTree.length ] );

	const needle = search.trim().toLowerCase();

	const filteredGroups = useMemo( () => {
		if ( ! isInsert ) {
			return [];
		}
		if ( ! needle ) {
			return groups;
		}
		return groups
			.map( ( group ) => {
				const sectionMatches =
					group.label.toLowerCase().includes( needle ) ||
					( group.sublabel || '' ).toLowerCase().includes( needle );
				const groupTree = sectionMatches
					? group.tree
					: filterTokenTree( group.tree || [], needle );
				return {
					...group,
					tree: groupTree,
				};
			} )
			.filter( ( group ) => ( group.tree || [] ).length > 0 );
	}, [ isInsert, groups, needle ] );

	const filteredSelectTree = useMemo( () => {
		if ( isInsert ) {
			return [];
		}
		if ( ! needle ) {
			return selectTree;
		}
		return filterTokenTree( selectTree, needle );
	}, [ isInsert, selectTree, needle ] );

	const toggleSection = useCallback( ( group ) => {
		setOpenSections( ( prev ) => {
			const currentlyOpen = Object.prototype.hasOwnProperty.call(
				prev,
				group.id
			)
				? Boolean( prev[ group.id ] )
				: Boolean( group.defaultOpen );
			return {
				...prev,
				[ group.id ]: ! currentlyOpen,
			};
		} );
	}, [] );

	const toggleTreeNode = useCallback( ( nodeId ) => {
		setExpandedNodes( ( prev ) => ( {
			...prev,
			[ nodeId ]: ! prev[ nodeId ],
		} ) );
	}, [] );

	const handleShowMoreSections = useCallback( () => {
		setSearchSectionLimit( ( prev ) => prev + SEARCH_SECTION_PAGE_SIZE );
	}, [] );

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

	const handleDropdownToggle = ( willOpen ) => {
		setSearch( '' );
		setSearchSectionLimit( SEARCH_SECTION_INITIAL_CAP );
		setPreviewItem( '' );
		setCustomOpen( false );
		if ( willOpen && ! isInsert ) {
			const ancestors = getAncestorNodeIdsForPath( selectTree, value );
			const nextExpanded = {};
			ancestors.forEach( ( id ) => {
				nextExpanded[ id ] = true;
			} );
			setExpandedNodes( nextExpanded );
			if ( value && ! hasTreePath( selectTree, value ) ) {
				setCustomPath( value );
			} else {
				setCustomPath( '' );
			}
		} else if ( ! willOpen ) {
			setCustomPath( '' );
		}
	};

	const commitSelection = useCallback(
		( pickedValue, onClose ) => {
			const closeFn = onClose || closePopoverRef.current;
			if ( isInsert ) {
				const { start, end } = selectionRef.current;
				const nextCursor = onInsertToken?.( pickedValue, start, end );
				setSearch( '' );
				setSearchSectionLimit( SEARCH_SECTION_INITIAL_CAP );
				setCustomPath( '' );
				setCustomOpen( false );
				setPreviewItem( '' );
				closeFn?.();
				if ( fieldId && typeof nextCursor === 'number' ) {
					window.requestAnimationFrame( () => {
						const el = document.getElementById( fieldId );
						if (
							el &&
							( el.tagName === 'INPUT' ||
								el.tagName === 'TEXTAREA' )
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
				return;
			}

			onChange?.( pickedValue );
			setSearch( '' );
			setSearchSectionLimit( SEARCH_SECTION_INITIAL_CAP );
			setCustomPath( '' );
			setCustomOpen( false );
			setPreviewItem( '' );
			closeFn?.();
		},
		[ isInsert, onInsertToken, fieldId, onChange ]
	);

	const handleSelectTreeItem = useCallback(
		( pickedValue ) => {
			commitSelection( pickedValue );
		},
		[ commitSelection ]
	);

	const hasTreeContent = isInsert ? groups.length > 0 : selectTree.length > 0;
	const showCustomSection = isInsert ? sources.length > 0 : allowCustomPath;
	const isCustomExpanded = customOpen || ! hasTreeContent;

	const cleanCustomPath = sanitizeCustomFieldPath( customPath );
	let customPreview = '';
	if ( cleanCustomPath ) {
		if ( isInsert && customPrefix ) {
			customPreview = `{{${ customPrefix }.${ cleanCustomPath }}}`;
		} else if ( ! isInsert ) {
			customPreview = cleanCustomPath;
		}
	}

	const activePreview =
		previewItem || customPreview || ( ! isInsert && value ? value : '' );

	const handleCustomCommit = ( onClose ) => {
		if ( ! cleanCustomPath ) {
			return;
		}
		if ( isInsert ) {
			if ( ! customPrefix ) {
				return;
			}
			commitSelection(
				`{{${ customPrefix }.${ cleanCustomPath }}}`,
				onClose
			);
			return;
		}
		commitSelection( cleanCustomPath, onClose );
	};

	const resolvedPlacement =
		popoverPlacement || ( isInsert ? 'bottom-end' : 'bottom-start' );

	const resolvedEmptyMessage =
		emptyMessage ||
		( showCustomSection
			? __(
					'No schema paths detected yet — enter a custom path below.',
					'baton'
				)
			: __( 'No fields available.', 'baton' ) );

	const resolvedSearchAriaLabel =
		searchAriaLabel ||
		( isInsert
			? __( 'Filter template fields', 'baton' )
			: __( 'Filter fields', 'baton' ) );

	const previewHint = isInsert
		? __( 'Click a field to insert · expand objects to browse', 'baton' )
		: __( 'Click a field to select · expand objects to browse', 'baton' );

	const popoverContent = ( { onClose } ) => {
		closePopoverRef.current = onClose;
		return (
			<div
				className="baton-token-picker__popover"
				onMouseLeave={ () => setPreviewItem( '' ) }
			>
				{ effectiveTotalItems > 4 && (
					<div className="baton-token-picker__search-wrap">
						<input
							type="search"
							className="baton-token-picker__search"
							value={ search }
							onChange={ ( e ) => {
								setSearch( e.target.value );
								setSearchSectionLimit(
									SEARCH_SECTION_INITIAL_CAP
								);
							} }
							placeholder={ searchPlaceholder }
							aria-label={ resolvedSearchAriaLabel }
						/>
					</div>
				) }

				<FieldPickerTreeList
					isInsert={ isInsert }
					needle={ needle }
					filteredGroups={ filteredGroups }
					filteredSelectTree={ filteredSelectTree }
					openSections={ openSections }
					expandedNodes={ expandedNodes }
					value={ value }
					sourceLabel={ sourceLabel }
					leafCount={ leafCount }
					resolvedEmptyMessage={ resolvedEmptyMessage }
					searchSectionLimit={ searchSectionLimit }
					onShowMoreSections={ handleShowMoreSections }
					onToggleSection={ toggleSection }
					onToggleNode={ toggleTreeNode }
					onSelectItem={ handleSelectTreeItem }
					onPreviewItem={ setPreviewItem }
				/>

				<div className="baton-token-picker__preview" aria-live="polite">
					{ activePreview ? (
						<code title={ activePreview }>{ activePreview }</code>
					) : (
						<span className="baton-token-picker__preview-hint">
							{ previewHint }
						</span>
					) }
				</div>

				{ showCustomSection && (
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
								{ isInsert && (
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
								) }
								<div className="baton-token-picker__custom-row">
									<input
										type="text"
										className="baton-token-picker__custom-input"
										value={ customPath }
										placeholder={ customPlaceholder }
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
												handleCustomCommit( onClose );
											}
										} }
									/>
									<Button
										variant="secondary"
										size="small"
										disabled={ ! cleanCustomPath }
										onClick={ () =>
											handleCustomCommit( onClose )
										}
									>
										{ isInsert
											? __( 'Insert', 'baton' )
											: __( 'Use', 'baton' ) }
									</Button>
								</div>
							</div>
						) }
					</div>
				) }
			</div>
		);
	};

	if ( isInsert ) {
		return (
			<Dropdown
				className={ `baton-token-picker${
					className ? ` ${ className }` : ''
				}` }
				onToggle={ handleDropdownToggle }
				popoverProps={ {
					placement: resolvedPlacement,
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
				renderContent={ popoverContent }
			/>
		);
	}

	const triggerAriaLabel = label
		? sprintf(
				/* translators: 1: field label, 2: selected path or placeholder */
				__( '%1$s: %2$s', 'baton' ),
				label,
				value || placeholder
			)
		: value || placeholder;

	return (
		<div
			className={ `baton-field-picker${
				className ? ` ${ className }` : ''
			}` }
		>
			{ label && ! hideLabelFromVision && (
				<span className="baton-field-picker__label">{ label }</span>
			) }
			<div
				className={ `baton-field-picker__control${
					clearable && value && ! disabled ? ' has-clear' : ''
				}` }
			>
				<Dropdown
					className="baton-field-picker__dropdown"
					onToggle={ handleDropdownToggle }
					popoverProps={ {
						placement: resolvedPlacement,
						offset: 6,
						className: 'baton-token-picker__popover-wrap',
					} }
					renderToggle={ ( { isOpen, onToggle } ) => (
						<button
							type="button"
							className={ `baton-field-picker__trigger${
								isOpen ? ' is-open' : ''
							}${ value ? ' has-value' : '' }` }
							aria-expanded={ isOpen }
							aria-haspopup="dialog"
							aria-label={ triggerAriaLabel }
							disabled={ disabled }
							onClick={ onToggle }
						>
							{ value ? (
								<code
									className="baton-field-picker__value"
									title={ value }
								>
									{ value }
								</code>
							) : (
								<span className="baton-field-picker__placeholder">
									{ placeholder }
								</span>
							) }
							<span
								className={ `baton-field-picker__caret${
									isOpen ? ' is-open' : ''
								}` }
								aria-hidden="true"
							>
								{ ChevronRightIcon }
							</span>
						</button>
					) }
					renderContent={ popoverContent }
				/>
				{ clearable && value && ! disabled && (
					<button
						type="button"
						className="baton-field-picker__clear"
						aria-label={
							label
								? sprintf(
										/* translators: %s: field label */
										__( 'Clear %s', 'baton' ),
										label
									)
								: __( 'Clear selected field', 'baton' )
						}
						title={ __( 'Clear', 'baton' ) }
						onClick={ () => onChange?.( '' ) }
					>
						×
					</button>
				) }
			</div>
		</div>
	);
}
