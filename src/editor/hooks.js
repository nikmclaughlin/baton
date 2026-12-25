/**
 * Shared React hooks and helpers for the Baton Studio editor.
 */

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import {
	buildAbilityTargetTree,
	buildDataFilterSourceTree,
} from './schema-form-utils';
import { copyTextToClipboard, getAbility } from './utils';
import {
	mappingSourceForEdge,
	mappingsForEdge,
	resolveStepNodeIds,
} from './graph';

/**
 * Copy a string to the clipboard and surface a temporary `copiedKey` badge
 * that clears automatically after `timeoutMs` (and cleans up on unmount).
 *
 * @param {number} [timeoutMs=1800] Duration to keep the copied state active.
 * @return {{ copiedKey: string|null, copyWithFeedback: Function, resetCopied: Function }}
 */
export function useCopyFeedback( timeoutMs = 1800 ) {
	const [ copiedKey, setCopiedKey ] = useState( null );
	const timerRef = useRef( null );
	const mountedRef = useRef( true );

	useEffect( () => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if ( timerRef.current ) {
				window.clearTimeout( timerRef.current );
			}
		};
	}, [] );

	const resetCopied = useCallback( () => {
		setCopiedKey( null );
		if ( timerRef.current ) {
			window.clearTimeout( timerRef.current );
			timerRef.current = null;
		}
	}, [] );

	const copyWithFeedback = useCallback(
		( key, payload ) => {
			if ( ! payload ) {
				return;
			}
			copyTextToClipboard( payload ).then( ( ok ) => {
				if ( ! ok || ! mountedRef.current ) {
					return;
				}
				setCopiedKey( key );
				if ( timerRef.current ) {
					window.clearTimeout( timerRef.current );
				}
				timerRef.current = window.setTimeout( () => {
					if ( mountedRef.current ) {
						setCopiedKey( null );
					}
					timerRef.current = null;
				}, timeoutMs );
			} );
		},
		[ timeoutMs ]
	);

	return { copiedKey, copyWithFeedback, resetCopied };
}

/**
 * Shared edge-scoped Data Filter context used by both the inline Inspector tab
 * (`DataFilterTab`) and the expanded modal (`DataFilterPanel`).
 *
 * @param {Object}      params
 * @param {number}      params.stepIndex      Target step index.
 * @param {string|null} [params.sourceNodeId] Source node id ('input' or step id).
 * @param {Array}       params.steps          Workflow steps array.
 * @param {Array|null}  [params.edges]        Workflow DAG edges array.
 * @param {Array}       params.abilities      Abilities catalog.
 * @param {Object}      [params.initialInput] Workflow initial input object.
 * @return {Object} Resolved upstream/downstream context, scoped mappings, and trees.
 */
export function useEdgeFilterContext( {
	stepIndex,
	sourceNodeId = null,
	steps,
	edges = null,
	abilities,
	initialInput = {},
} ) {
	const stepNodeIds = useMemo( () => resolveStepNodeIds( steps ), [ steps ] );
	const targetNodeId = stepIndex >= 0 ? stepNodeIds[ stepIndex ] || '' : '';
	const incomingEdges = useMemo(
		() =>
			Array.isArray( edges )
				? edges.filter( ( e ) => e.target === targetNodeId )
				: [],
		[ edges, targetNodeId ]
	);
	const resolvedSourceNodeId =
		sourceNodeId ||
		( stepIndex === 0 ? 'input' : stepNodeIds[ stepIndex - 1 ] || 'input' );
	const isInitialSource = 'input' === resolvedSourceNodeId;
	const mappingSource = mappingSourceForEdge( resolvedSourceNodeId );

	const downstream = stepIndex >= 0 ? steps[ stepIndex ] || null : null;
	const downstreamAbility = getAbility( abilities, downstream?.ability );
	const upstreamIndex = useMemo(
		() =>
			isInitialSource ? -1 : stepNodeIds.indexOf( resolvedSourceNodeId ),
		[ isInitialSource, stepNodeIds, resolvedSourceNodeId ]
	);
	const upstream = upstreamIndex >= 0 ? steps[ upstreamIndex ] : null;
	const upstreamAbility = upstream
		? getAbility( abilities, upstream.ability )
		: null;
	// A looped upstream step wraps its run-time output in an array with one
	// entry per iteration, so its item-level paths need an array prefix to
	// resolve: "0" targets the first entry, "*" collects from every entry.
	const upstreamLoops = Boolean( upstream?.loop?.field );
	const isReadonlyScalarSource =
		! isInitialSource &&
		! upstreamLoops &&
		( ! upstreamAbility || Boolean( upstreamAbility.source_display ) );

	const scopedSavedMappings = useMemo(
		() =>
			mappingsForEdge(
				downstream?.input_mappings,
				resolvedSourceNodeId,
				stepIndex,
				stepNodeIds,
				incomingEdges
			),
		[
			downstream?.input_mappings,
			resolvedSourceNodeId,
			stepIndex,
			stepNodeIds,
			incomingEdges,
		]
	);

	const sourceTree = useMemo(
		() =>
			buildDataFilterSourceTree( {
				isInitialSource,
				upstreamAbility,
				upstreamLoops,
				initialInput,
			} ),
		[ isInitialSource, upstreamAbility, upstreamLoops, initialInput ]
	);

	const targetTree = useMemo(
		() =>
			downstreamAbility?.target_selectable
				? buildAbilityTargetTree( downstreamAbility )
				: { items: [], tree: [], leafCount: 0, totalItems: 0 },
		[ downstreamAbility ]
	);

	return {
		stepNodeIds,
		targetNodeId,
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
		isReadonlyScalarSource,
		scopedSavedMappings,
		sourceTree,
		targetTree,
	};
}

/**
 * Produce an updated draft mapping array after editing a single row field.
 *
 * @param {Array}   rows                   Current draft mapping rows.
 * @param {number}  rowIndex               Edited row index.
 * @param {string}  field                  Edited property ('path' | 'target').
 * @param {string}  value                  New field value.
 * @param {string}  mappingSource          Canonical source tag for this edge.
 * @param {boolean} isReadonlyScalarSource Whether source is a whole-value scalar.
 * @return {Array} Updated mapping rows.
 */
export function applyMappingRowUpdate(
	rows,
	rowIndex,
	field,
	value,
	mappingSource,
	isReadonlyScalarSource
) {
	return rows.map( ( row, i ) => {
		if ( i !== rowIndex ) {
			return { ...row, source: mappingSource };
		}
		const updated = {
			...row,
			[ field ]: value,
			source: mappingSource,
		};
		if ( isReadonlyScalarSource && ! updated.path ) {
			updated.path = '$';
		}
		return updated;
	} );
}
