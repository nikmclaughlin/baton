/**
 * Freeform canvas engine powered by @ui-sdk/core headless primitives.
 *
 * Composes createViewport (pan/zoom/pinch/fit), createMove (freeform single &
 * multi-node dragging + alignment snap guides + keyboard nudging),
 * createConnect (port-to-port freeform wiring + keyboard connecting), and
 * createLasso (marquee multi-selection) inside a lightweight framework-agnostic
 * PrimitiveContext that mounts cleanly in WordPress 6.9 (@wordpress/element).
 */

import {
	createConnect,
	createLasso,
	createMove,
	createViewport,
} from '@ui-sdk/core';

export const DEFAULT_NODE_WIDTH = 228;
export const DEFAULT_NODE_HEIGHT = 78;
export const INPUT_NODE_WIDTH = 208;
export const INPUT_NODE_HEIGHT = 68;
export const GRID_STEP = 16;
const SNAP_THRESHOLD = 8;

/**
 * Parse a port key ("nodeId:in" | "nodeId:out") into its node id and side.
 *
 * @param {string} portKey Port key string.
 * @return {{ nodeId: string, side: 'in' | 'out' } | null}
 */
export function parsePortKey( portKey ) {
	if ( typeof portKey !== 'string' ) {
		return null;
	}
	const sep = portKey.lastIndexOf( ':' );
	if ( sep <= 0 ) {
		return null;
	}
	const side = portKey.slice( sep + 1 );
	if ( 'in' !== side && 'out' !== side ) {
		return null;
	}
	return {
		nodeId: portKey.slice( 0, sep ),
		side,
	};
}

/**
 * Normalize a port-to-port connection into directed { source, target } node ids.
 * Accepts dragging from either an output port to an input port or vice versa.
 *
 * @param {string} fromKey First port key.
 * @param {string} toKey   Second port key.
 * @return {{ source: string, target: string } | null}
 */
export function normalizeConnection( fromKey, toKey ) {
	const from = parsePortKey( fromKey );
	const to = parsePortKey( toKey );
	if ( ! from || ! to ) {
		return null;
	}
	if ( from.nodeId === to.nodeId || from.side === to.side ) {
		return null;
	}
	if ( 'out' === from.side ) {
		return { source: from.nodeId, target: to.nodeId };
	}
	return { source: to.nodeId, target: from.nodeId };
}

/**
 * Compute alignment snap guides and adjusted (dx, dy) offset for a dragged group.
 *
 * @param {Object}   positions Map of nodeId -> { x, y }.
 * @param {Object}   sizes     Map of nodeId -> { width, height }.
 * @param {string[]} keys      Node ids currently being dragged.
 * @param {Object}   offset    Raw drag offset { dx, dy }.
 * @param {boolean}  enabled   Whether snapping is active.
 * @return {{ dx: number, dy: number, guides: Array<{ x1: number, y1: number, x2: number, y2: number }> }}
 */
export function computeSnapOffset( positions, sizes, keys, offset, enabled ) {
	if ( ! enabled || ! keys.length ) {
		return { dx: offset.dx, dy: offset.dy, guides: [] };
	}

	const dragged = new Set( keys );
	const primaryKey = keys[ 0 ];
	const base = positions[ primaryKey ];
	if ( ! base ) {
		return { dx: offset.dx, dy: offset.dy, guides: [] };
	}

	const getSize = ( id ) =>
		sizes[ id ] ||
		( 'input' === id
			? { width: INPUT_NODE_WIDTH, height: INPUT_NODE_HEIGHT }
			: { width: DEFAULT_NODE_WIDTH, height: DEFAULT_NODE_HEIGHT } );

	const size = getSize( primaryKey );
	const candX = base.x + offset.dx;
	const candY = base.y + offset.dy;
	const myXs = [ candX, candX + size.width / 2, candX + size.width ];
	const myYs = [ candY, candY + size.height / 2, candY + size.height ];

	let bestDx = offset.dx;
	let bestDistX = SNAP_THRESHOLD + 1;
	let guideX = null;

	let bestDy = offset.dy;
	let bestDistY = SNAP_THRESHOLD + 1;
	let guideY = null;

	Object.keys( positions ).forEach( ( otherId ) => {
		if ( dragged.has( otherId ) ) {
			return;
		}
		const otherPos = positions[ otherId ];
		if ( ! otherPos ) {
			return;
		}
		const otherSize = getSize( otherId );
		const otherXs = [
			otherPos.x,
			otherPos.x + otherSize.width / 2,
			otherPos.x + otherSize.width,
		];
		const otherYs = [
			otherPos.y,
			otherPos.y + otherSize.height / 2,
			otherPos.y + otherSize.height,
		];

		myXs.forEach( ( mx ) => {
			otherXs.forEach( ( ox ) => {
				const dist = Math.abs( mx - ox );
				if ( dist < bestDistX ) {
					bestDistX = dist;
					bestDx = offset.dx + ( ox - mx );
					const topY = Math.min( candY, otherPos.y ) - 24;
					const botY =
						Math.max(
							candY + size.height,
							otherPos.y + otherSize.height
						) + 24;
					guideX = { x1: ox, y1: topY, x2: ox, y2: botY };
				}
			} );
		} );

		myYs.forEach( ( my ) => {
			otherYs.forEach( ( oy ) => {
				const dist = Math.abs( my - oy );
				if ( dist < bestDistY ) {
					bestDistY = dist;
					bestDy = offset.dy + ( oy - my );
					const leftX = Math.min( candX, otherPos.x ) - 24;
					const rightX =
						Math.max(
							candX + size.width,
							otherPos.x + otherSize.width
						) + 24;
					guideY = { x1: leftX, y1: oy, x2: rightX, y2: oy };
				}
			} );
		} );
	} );

	const guides = [];
	if ( guideX ) {
		guides.push( guideX );
	}
	if ( guideY ) {
		guides.push( guideY );
	}

	return { dx: bestDx, dy: bestDy, guides };
}

/**
 * Compute a smooth cubic bezier SVG path and midpoint label coordinates
 * between a top/bottom port pair in canvas coordinates.
 *
 * @param {{ x: number, y: number }} start Source anchor.
 * @param {{ x: number, y: number }} end   Target anchor.
 * @param {'down' | 'up'}            [dir] Flow direction from start to end.
 * @return {{ path: string, labelX: number, labelY: number }}
 */
export function computeBezierEdge( start, end, dir = 'down' ) {
	const sign = 'up' === dir ? -1 : 1;
	const dy = ( end.y - start.y ) * sign;
	const dx = end.x - start.x;

	let c1x;
	let c1y;
	let c2x;
	let c2y;

	if ( dy >= 24 ) {
		const offset = Math.min( Math.max( dy * 0.45, 48 ), 180 );
		c1x = start.x;
		c1y = start.y + sign * offset;
		c2x = end.x;
		c2y = end.y - sign * offset;
	} else {
		// Backward or nearly horizontal wire: loop gracefully outward so it
		// doesn't fold harshly across the card body.
		const bowY = Math.max( 72, Math.abs( dy ) * 0.45 + 48 );
		let sidePush = dx * 0.25;
		if ( Math.abs( dx ) < 80 ) {
			sidePush = dx >= 0 ? 90 : -90;
		}
		c1x = start.x + sidePush;
		c1y = start.y + sign * bowY;
		c2x = end.x - sidePush;
		c2y = end.y - sign * bowY;
	}

	const path = `M ${ start.x } ${ start.y } C ${ c1x } ${ c1y }, ${ c2x } ${ c2y }, ${ end.x } ${ end.y }`;

	// Exact cubic Bezier midpoint at t = 0.5.
	const labelX = 0.125 * ( start.x + 3 * c1x + 3 * c2x + end.x );
	const labelY = 0.125 * ( start.y + 3 * c1y + 3 * c2y + end.y );

	return { path, labelX, labelY };
}

/**
 * Derive default linear edges from a list of node ids (input -> step0 -> step1...).
 *
 * @param {string[]} stepNodeIds Ordered step node ids.
 * @return {Array<{ id: string, source: string, target: string }>}
 */
export function defaultLinearEdges( stepNodeIds ) {
	const edges = [];
	let prev = 'input';
	stepNodeIds.forEach( ( nodeId ) => {
		edges.push( {
			id: `edge-${ prev }-to-${ nodeId }`,
			source: prev,
			target: nodeId,
		} );
		prev = nodeId;
	} );
	return edges;
}

/**
 * Determine whether the current edge set differs from the sequential chain
 * (e.g., branching, fan-in, reordered connections, or disconnected nodes).
 *
 * @param {string[]} stepNodeIds Ordered step node ids.
 * @param {Array}    edges       Current freeform edges.
 * @return {boolean}
 */
export function isNonLinearGraph( stepNodeIds, edges ) {
	const linear = defaultLinearEdges( stepNodeIds );
	if ( edges.length !== linear.length ) {
		return true;
	}
	const expected = new Set(
		linear.map( ( e ) => `${ e.source }->${ e.target }` )
	);
	return edges.some(
		( e ) => ! expected.has( `${ e.source }->${ e.target }` )
	);
}

/**
 * Compute a layered auto-arrangement that neatly places both linear chains
 * and branched / disconnected freeform graphs.
 *
 * @param {string[]} nodeIds All node ids ('input' + step node ids).
 * @param {Array}    edges   Current freeform edges.
 * @param {Object}   sizes   Measured node sizes map.
 * @return {Object} Map of nodeId -> { x, y }.
 */
export function autoArrangeGraph( nodeIds, edges, sizes ) {
	const idSet = new Set( nodeIds );
	const outgoing = new Map();
	const inDegree = new Map();

	nodeIds.forEach( ( id ) => {
		outgoing.set( id, [] );
		inDegree.set( id, 0 );
	} );

	edges.forEach( ( edge ) => {
		if ( idSet.has( edge.source ) && idSet.has( edge.target ) ) {
			outgoing.get( edge.source ).push( edge.target );
			inDegree.set(
				edge.target,
				( inDegree.get( edge.target ) || 0 ) + 1
			);
		}
	} );

	// Assign BFS/DAG layers starting from 'input' and any zero-in-degree roots.
	const layerOf = new Map();
	const queue = [];

	if ( idSet.has( 'input' ) ) {
		layerOf.set( 'input', 0 );
		queue.push( 'input' );
	}
	nodeIds.forEach( ( id ) => {
		if ( 'input' !== id && ( inDegree.get( id ) || 0 ) === 0 ) {
			layerOf.set( id, 1 );
			queue.push( id );
		}
	} );

	const maxSteps = nodeIds.length * nodeIds.length + 10;
	let guard = 0;
	while ( queue.length && guard < maxSteps ) {
		guard += 1;
		const current = queue.shift();
		const nextLayer = ( layerOf.get( current ) || 0 ) + 1;
		( outgoing.get( current ) || [] ).forEach( ( target ) => {
			const existing = layerOf.get( target );
			if ( existing === undefined || nextLayer > existing ) {
				if ( nextLayer <= nodeIds.length ) {
					layerOf.set( target, nextLayer );
					queue.push( target );
				}
			}
		} );
	}

	// Any nodes caught purely in a cycle get placed after the last layer.
	let maxLayer = 0;
	layerOf.forEach( ( lvl ) => {
		if ( lvl > maxLayer ) {
			maxLayer = lvl;
		}
	} );
	nodeIds.forEach( ( id ) => {
		if ( ! layerOf.has( id ) ) {
			maxLayer += 1;
			layerOf.set( id, maxLayer );
		}
	} );

	// Group nodes by layer.
	const layers = new Map();
	nodeIds.forEach( ( id ) => {
		const lvl = layerOf.get( id ) || 0;
		if ( ! layers.has( lvl ) ) {
			layers.set( lvl, [] );
		}
		layers.get( lvl ).push( id );
	} );

	const getSize = ( id ) =>
		sizes[ id ] ||
		( 'input' === id
			? { width: INPUT_NODE_WIDTH, height: INPUT_NODE_HEIGHT }
			: { width: DEFAULT_NODE_WIDTH, height: DEFAULT_NODE_HEIGHT } );

	const sortedLevels = Array.from( layers.keys() ).sort( ( a, b ) => a - b );
	const gapX = 56;
	const gapY = 88;
	const centerAxis = 440;
	const nextPositions = {};
	let cursorY = 48;

	sortedLevels.forEach( ( lvl ) => {
		const row = layers.get( lvl );
		const totalWidth =
			row.reduce( ( sum, id ) => sum + getSize( id ).width, 0 ) +
			gapX * Math.max( 0, row.length - 1 );
		let cursorX = Math.round( centerAxis - totalWidth / 2 );
		let rowHeight = 0;

		row.forEach( ( id ) => {
			const sz = getSize( id );
			nextPositions[ id ] = {
				x: Math.round( cursorX / GRID_STEP ) * GRID_STEP,
				y: Math.round( cursorY / GRID_STEP ) * GRID_STEP,
			};
			cursorX += sz.width + gapX;
			rowHeight = Math.max( rowHeight, sz.height );
		} );

		cursorY += rowHeight + gapY;
	} );

	return nextPositions;
}

/**
 * Create the @ui-sdk/core freeform canvas engine instance.
 *
 * Bridges @ui-sdk/core's store + parts contract directly to React state via
 * subscription, exposing viewport, move, connect, and lasso behaviors.
 *
 * @param {Object} options Engine callbacks and initial state.
 * @return {Object} Engine controller.
 */
export function createCanvasEngine( options ) {
	let state = {
		viewport: options.initialViewport || { x: 40, y: 24, zoom: 1 },
		positions: options.initialPositions || {},
		moveDraft: null,
		connectDraft: null,
		lassoDraft: null,
	};

	const listeners = new Set();
	const cleanups = [];
	const partsMap = new Map();

	const store = {
		get: () => state,
		set: ( patch ) => {
			state = { ...state, ...patch };
			listeners.forEach( ( listener ) => listener( state ) );
		},
		subscribe: ( listener ) => {
			listeners.add( listener );
			return () => listeners.delete( listener );
		},
	};

	const context = {
		store,
		onDestroy: ( fn ) => {
			if ( typeof fn === 'function' ) {
				cleanups.push( fn );
			}
		},
		parts: () => partsMap.values(),
	};

	const viewport = createViewport( context, {
		key: 'viewport',
		surface: () => options.getSurface(),
		minZoom: () => 0.35,
		maxZoom: () => 2,
	} );

	const move = createMove( context, {
		key: 'positions',
		draft: 'moveDraft',
		set: ( nextPositions, details ) => {
			store.set( { positions: nextPositions } );
			options.onPositionsCommit( nextPositions, details );
			return true;
		},
		group: ( key ) => options.getMoveGroup( key ),
		step: () => ( options.getSnapEnabled() ? GRID_STEP : 1 ),
		largeStep: () => ( options.getSnapEnabled() ? GRID_STEP * 4 : 16 ),
		scale: () => viewport.get().zoom,
		snap: ( offset, details ) => {
			const snapActive =
				options.getSnapEnabled() && ! details.event?.altKey;
			return computeSnapOffset(
				store.get().positions,
				options.getSizes(),
				details.keys,
				offset,
				snapActive
			);
		},
		label: ( key ) => options.getNodeLabel( key ),
	} );

	const connect = createConnect( context, {
		slot: 'port',
		draft: 'connectDraft',
		canConnect: ( from, to ) => options.canConnectPorts( from, to ),
		connect: ( from, to, details ) =>
			options.onConnectPorts( from, to, details ),
		point: ( clientX, clientY ) => viewport.toCanvas( clientX, clientY ),
		radius: () => 30,
		label: ( key ) => options.getPortLabel( key ),
	} );

	const lasso = createLasso( context, {
		slot: 'node',
		draft: 'lassoDraft',
		selected: () => options.getSelectedIds(),
		set: ( keys, details ) => {
			options.onSelectionChange( keys, details );
			return true;
		},
	} );

	const registerPart = ( slot, key, el ) => {
		const mapKey = `${ slot }::${ key }`;
		if ( el ) {
			partsMap.set( mapKey, { slot, key, el, props: { id: key } } );
		} else {
			partsMap.delete( mapKey );
		}
	};

	const destroy = () => {
		cleanups.forEach( ( fn ) => fn() );
		cleanups.length = 0;
		listeners.clear();
		partsMap.clear();
	};

	return {
		store,
		viewport,
		move,
		connect,
		lasso,
		registerPart,
		syncPositions: ( positions ) => store.set( { positions } ),
		destroy,
	};
}
