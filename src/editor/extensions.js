/**
 * WordPress-native extensibility primitives for the Baton Edit Workflow Studio.
 *
 * Exposes SlotFill extension seams (WorkflowInspector, StepInspector,
 * HeaderActions) alongside lightweight reactive registries for Channels and
 * Console Tabs. Core Free features register through the same seams so future
 * Pro or third-party add-ons can extend or own panels, channels, and console
 * tabs cleanly without editing the Studio shell.
 */

import { memo, useEffect, useRef, useState } from '@wordpress/element';
import { createSlotFill } from '@wordpress/components';

/**
 * Shallow-compare two plain objects so SlotFill never receives a fresh
 * fillProps reference when none of its values actually changed (guards against
 * WP 6.9 SlotFillProvider updateSlot re-render loops).
 *
 * @param {Object} a First object.
 * @param {Object} b Second object.
 * @return {boolean} True when shallowly equal.
 */
function shallowEqual( a, b ) {
	if ( a === b ) {
		return true;
	}
	if ( ! a || ! b ) {
		return false;
	}
	const keysA = Object.keys( a );
	const keysB = Object.keys( b );
	if ( keysA.length !== keysB.length ) {
		return false;
	}
	return keysA.every( ( key ) => Object.is( a[ key ], b[ key ] ) );
}

function wrapStableSlot( SlotComponent ) {
	return memo( function StableSlot( { fillProps } ) {
		const stableRef = useRef( fillProps );
		if ( ! shallowEqual( stableRef.current, fillProps ) ) {
			stableRef.current = fillProps;
		}
		return <SlotComponent fillProps={ stableRef.current } />;
	} );
}

const workflowInspector = createSlotFill( 'BatonWorkflowInspector' );
const stepInspector = createSlotFill( 'BatonStepInspector' );
const headerActions = createSlotFill( 'BatonHeaderActions' );

export const WorkflowInspectorSlot = wrapStableSlot( workflowInspector.Slot );
export const WorkflowInspectorFill = workflowInspector.Fill;

export const StepInspectorSlot = wrapStableSlot( stepInspector.Slot );
export const StepInspectorFill = stepInspector.Fill;

export const HeaderActionsSlot = wrapStableSlot( headerActions.Slot );
export const HeaderActionsFill = headerActions.Fill;

/**
 * Create a small ordered pub/sub registry keyed by `id` (or `slug`).
 *
 * @param {string} keyField Key property name ('slug' | 'id').
 * @return {Object} Registry API.
 */
function createRegistry( keyField ) {
	const items = new Map();
	const listeners = new Set();

	const notify = () => {
		const snapshot = getAll();
		listeners.forEach( ( listener ) => listener( snapshot ) );
	};

	const getAll = () =>
		Array.from( items.values() ).sort(
			( a, b ) => ( a.order ?? 50 ) - ( b.order ?? 50 )
		);

	const register = ( item ) => {
		const key = item?.[ keyField ];
		if ( ! key || typeof key !== 'string' ) {
			return false;
		}
		items.set( key, item );
		notify();
		return true;
	};

	const unregister = ( key ) => {
		if ( ! items.has( key ) ) {
			return false;
		}
		items.delete( key );
		notify();
		return true;
	};

	const subscribe = ( listener ) => {
		listeners.add( listener );
		return () => listeners.delete( listener );
	};

	return { getAll, register, unregister, subscribe };
}

const channelRegistry = createRegistry( 'slug' );
const consoleTabRegistry = createRegistry( 'id' );

export const registerChannel = channelRegistry.register;
export const unregisterChannel = channelRegistry.unregister;
export const getRegisteredChannels = channelRegistry.getAll;

export const registerConsoleTab = consoleTabRegistry.register;
export const unregisterConsoleTab = consoleTabRegistry.unregister;
export const getRegisteredConsoleTabs = consoleTabRegistry.getAll;

/**
 * Subscribe to the ordered list of registered external channels.
 *
 * @return {Array<Object>} Registered channel descriptors.
 */
export function useChannels() {
	const [ list, setList ] = useState( () => channelRegistry.getAll() );
	useEffect( () => {
		setList( channelRegistry.getAll() );
		return channelRegistry.subscribe( setList );
	}, [] );
	return list;
}

/**
 * Subscribe to the ordered list of registered Dev Console tabs.
 *
 * @return {Array<Object>} Registered console tab descriptors.
 */
export function useConsoleTabs() {
	const [ list, setList ] = useState( () => consoleTabRegistry.getAll() );
	useEffect( () => {
		setList( consoleTabRegistry.getAll() );
		return consoleTabRegistry.subscribe( setList );
	}, [] );
	return list;
}

/**
 * Expose the public extension API on window.BatonStudio so Pro or third-party
 * scripts enqueued alongside the editor can register panels, channels, and
 * console tabs cleanly.
 */
export function exposeStudioGlobals() {
	if ( typeof window === 'undefined' ) {
		return;
	}
	window.BatonStudio = {
		registerChannel,
		unregisterChannel,
		getRegisteredChannels,
		registerConsoleTab,
		unregisterConsoleTab,
		getRegisteredConsoleTabs,
		WorkflowInspectorFill,
		StepInspectorFill,
		HeaderActionsFill,
	};
}
