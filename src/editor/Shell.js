/**
 * Baton Edit Workflow Studio Shell.
 *
 * WordPress-native authoring workspace following the Block/Site Editor spatial
 * grammar (sticky Top Bar, collapsible left Ability Inserter, center Freeform
 * Canvas or Stack View, collapsible contextual right Inspector, collapsed-by-
 * default bottom Dev Console drawer), wrapped in SlotFillProvider with named
 * extension points for future Free/Pro modularity.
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
	DropdownMenu,
	MenuGroup,
	MenuItem,
	MenuItemsChoice,
	SlotFillProvider,
	Snackbar,
	Tooltip,
} from '@wordpress/components';
import { __, sprintf } from '@wordpress/i18n';
import { matchesShortcut } from '@ui-sdk/core';
import WorkflowEditor from './App';
import NodeView from './NodeView';
import Inspector from './Inspector';
import ConsoleDrawer from './ConsoleDrawer';
import {
	BackIcon,
	CheckIcon,
	MoreVerticalIcon,
	PlayIcon,
	PlusIcon,
	RedoIcon,
	SidebarIcon,
	UndoIcon,
} from './icons';
import {
	DataFilterPanel,
	InitialInputPanel,
	IoDetailPanel,
} from './components';
import {
	HeaderActionsSlot,
	exposeStudioGlobals,
	useChannels,
} from './extensions';
import { registerBuiltInChannels } from './channels';
import { registerSavedValuesTab } from './modules/saved-values-tab';
import { rewriteDownstreamLoopReferences } from './schema-form-utils';
import {
	defaultLoopContainer,
	defaultLoopId,
	defaultStep,
	defaultStepId,
	definitionFromSteps,
	isLoopContainer,
	isSafeAdminUrl,
	normalizeStepsWithIds,
} from './utils';
import {
	defaultLinearEdges,
	normalizeEdges,
	pruneOrphanedMappings,
	replaceMappingsForEdge,
	resolveStepNodeIds,
	topologicalSortSteps,
} from './graph';
import './style.css';

// Register built-in modular Studio capabilities once at module load.
exposeStudioGlobals();
registerBuiltInChannels();
registerSavedValuesTab();

const VIEW_STORAGE_KEY = 'batonEditorView';
const INSERTER_STORAGE_KEY = 'batonInserterOpen';
const INSPECTOR_STORAGE_KEY = 'batonInspectorOpen';
const PALETTE_INTENT_KEY = 'baton_palette_run_intent';
const PALETTE_CACHE_PREFIX = 'baton_palette_workflows_cache:';
const SAVE_TIMEOUT_MS = 30000;
const RUN_TIMEOUT_MS = 120000;
const TELEMETRY_TIMEOUT_MS = 5000;
const HYDRATION_TIMEOUT_MS = 10000;
const HYDRATION_MAX_RETRIES = 2;
const HYDRATION_RETRY_BASE_MS = 1200;
const HYDRATION_BATCH_SIZE = 50;

function invalidatePaletteCache() {
	try {
		const keysToRemove = [];
		for ( let i = 0; i < window.sessionStorage.length; i += 1 ) {
			const key = window.sessionStorage.key( i );
			if ( key && key.startsWith( PALETTE_CACHE_PREFIX ) ) {
				keysToRemove.push( key );
			}
		}
		keysToRemove.forEach( ( key ) =>
			window.sessionStorage.removeItem( key )
		);
	} catch {
		// Ignore storage errors (private browsing, disabled storage).
	}
	try {
		window.dispatchEvent(
			new window.CustomEvent( 'baton:workflows-changed' )
		);
	} catch {
		// Ignore if CustomEvent is unavailable.
	}
}

async function parseJsonSafe( response ) {
	try {
		return await response.json();
	} catch {
		return null;
	}
}

function isNetworkFailureError( error ) {
	if ( ! window.navigator?.onLine ) {
		return true;
	}
	return (
		Boolean( error ) &&
		( error.name === 'TypeError' || error.name === 'AbortError' )
	);
}

function consumePaletteRunIntent( workflowId ) {
	if ( ! workflowId ) {
		return false;
	}
	try {
		const raw = window.sessionStorage.getItem( PALETTE_INTENT_KEY );
		window.sessionStorage.removeItem( PALETTE_INTENT_KEY );
		if ( ! raw ) {
			return false;
		}
		const parsed = JSON.parse( raw );
		return (
			Boolean( parsed ) &&
			Number( parsed.workflowId ) === Number( workflowId ) &&
			typeof parsed.expiresAt === 'number' &&
			parsed.expiresAt >= Date.now()
		);
	} catch {
		return false;
	}
}

function readStorage( key ) {
	try {
		return window.localStorage.getItem( key );
	} catch {
		return null;
	}
}

function writeStorage( key, value ) {
	try {
		window.localStorage.setItem( key, String( value ) );
	} catch {
		// Unwritable storage (private browsing): preference stays in memory.
	}
}

/**
 * Best-effort telemetry for a user-initiated Canvas/Stack view switch.
 *
 * POSTs the switched-to mode to Baton's editor-mode endpoint (nonce rides
 * the same header the save/run calls use). Failures are swallowed: view
 * switching must never depend on telemetry reaching the server. Initial
 * loads resolve the view from storage/query params without calling this.
 *
 * @param {string} telemetryUrl Editor-mode telemetry endpoint URL ('' = skip).
 * @param {string} nonce        REST nonce for the X-WP-Nonce header.
 * @param {string} mode         View the user switched to ('node' | 'stack').
 */
function reportEditorModeSwitch( telemetryUrl, nonce, mode ) {
	if ( ! telemetryUrl ) {
		return;
	}

	const controller =
		typeof window.AbortController === 'function'
			? new window.AbortController()
			: null;
	const timeoutId = controller
		? window.setTimeout( () => controller.abort(), TELEMETRY_TIMEOUT_MS )
		: null;

	window
		.fetch( telemetryUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-WP-Nonce': nonce || '',
			},
			body: JSON.stringify( { mode } ),
			credentials: 'same-origin',
			keepalive: true,
			signal: controller ? controller.signal : undefined,
		} )
		.catch( () => {
			// Best-effort only; network failures are ignored.
		} )
		.finally( () => {
			if ( timeoutId !== null ) {
				window.clearTimeout( timeoutId );
			}
		} );
}

function resolveInitialView( initialMode ) {
	const params = new URLSearchParams( window.location.search );
	const queryView = params.get( 'view' );
	if ( 'stack' === queryView || 'node' === queryView ) {
		return queryView;
	}
	const stored = readStorage( VIEW_STORAGE_KEY );
	if ( 'stack' === stored || 'node' === stored ) {
		return stored;
	}
	return 'stack' === initialMode ? 'stack' : 'node';
}

function buildSavedSnapshot( {
	title,
	excerpt,
	steps,
	edges,
	initialInput,
	surfaces,
	layout,
} ) {
	return {
		title: ( title || '' ).trim(),
		excerpt: excerpt || '',
		definition: JSON.stringify(
			definitionFromSteps( steps, initialInput, edges )
		),
		surfaces: JSON.stringify( [ ...( surfaces || [] ) ].sort() ),
		layout: JSON.stringify( layout || {} ),
	};
}

function buildMultiRootWarning( graphInfo ) {
	if ( ! graphInfo ) {
		return '';
	}
	const rootCount = graphInfo.roots.length;
	const disconnectedCount = graphInfo.disconnected.length;
	if ( rootCount > 1 && disconnectedCount > 0 ) {
		return sprintf(
			/* translators: 1: total root step count, 2: disconnected step count */
			__(
				'%1$d root steps (including %2$d disconnected) — all root and disconnected steps execute at the start of the workflow.',
				'baton'
			),
			rootCount,
			disconnectedCount
		);
	}
	if ( rootCount > 1 ) {
		return sprintf(
			/* translators: %d: root step count */
			__(
				'%d root steps — all root steps execute at the start of the workflow.',
				'baton'
			),
			rootCount
		);
	}
	if ( disconnectedCount > 0 ) {
		return __(
			'Disconnected step with no incoming wire — disconnected steps still execute at the start of the workflow.',
			'baton'
		);
	}
	return '';
}

export default function EditorShell( {
	abilities: initialAbilities,
	initialDefinition,
	initialLayout,
	initialSurfaces,
	initialMode = 'node',
} ) {
	const editorConfig = window.BatonEditor || {};

	const [ abilities, setAbilities ] = useState( () =>
		Array.isArray( initialAbilities ) ? initialAbilities : []
	);

	const [ postId, setPostId ] = useState(
		() => parseInt( editorConfig.postId, 10 ) || 0
	);
	const [ title, setTitle ] = useState( () =>
		typeof editorConfig.title === 'string' ? editorConfig.title : ''
	);
	const [ excerpt, setExcerpt ] = useState( () =>
		typeof editorConfig.excerpt === 'string' ? editorConfig.excerpt : ''
	);
	const [ abilitySlug, setAbilitySlug ] = useState( () =>
		typeof editorConfig.abilitySlug === 'string'
			? editorConfig.abilitySlug
			: ''
	);
	const [ deleteUrl, setDeleteUrl ] = useState( () =>
		typeof editorConfig.deleteUrl === 'string' ? editorConfig.deleteUrl : ''
	);
	const [ runUrl, setRunUrl ] = useState( () =>
		typeof editorConfig.runUrl === 'string' ? editorConfig.runUrl : ''
	);
	const [ viewerUrl, setViewerUrl ] = useState( () =>
		typeof editorConfig.viewerUrl === 'string' ? editorConfig.viewerUrl : ''
	);

	const mcpAdapterActive = Boolean( editorConfig.mcpAdapterActive );
	const mcpToolPrefix =
		typeof editorConfig.mcpToolPrefix === 'string' &&
		editorConfig.mcpToolPrefix
			? editorConfig.mcpToolPrefix
			: 'baton_run_workflow_';
	const mcpToolName = postId > 0 ? `${ mcpToolPrefix }${ postId }` : '';
	const mcpEndpointUrl =
		typeof editorConfig.mcpEndpointUrl === 'string'
			? editorConfig.mcpEndpointUrl
			: '';
	const listUrl = editorConfig.listUrl || '';
	const abilitiesRestBase = editorConfig.abilitiesRestBase || '';
	const abilityDetailUrl =
		typeof editorConfig.abilityDetailUrl === 'string'
			? editorConfig.abilityDetailUrl
			: '';
	const restRoot = editorConfig.restRoot || '';
	const restNonce = editorConfig.restNonce || '';
	const telemetryEditorModeUrl =
		typeof editorConfig.telemetryEditorModeUrl === 'string'
			? editorConfig.telemetryEditorModeUrl
			: '';

	const initialBootstrap = useMemo( () => {
		const bootSteps = normalizeStepsWithIds( initialDefinition?.steps );
		const bootStepIds = resolveStepNodeIds( bootSteps );
		const bootEdges = normalizeEdges(
			initialDefinition?.edges,
			bootStepIds
		);
		const bootInitialInput =
			initialDefinition?.initial_input &&
			typeof initialDefinition.initial_input === 'object' &&
			! Array.isArray( initialDefinition.initial_input )
				? initialDefinition.initial_input
				: {};
		const bootSurfaces = Array.isArray( initialSurfaces )
			? initialSurfaces.filter( ( slug ) => typeof slug === 'string' )
			: [];
		const bootLayout =
			initialLayout &&
			typeof initialLayout === 'object' &&
			! Array.isArray( initialLayout )
				? initialLayout
				: {};
		return {
			steps: bootSteps,
			edges: bootEdges,
			initialInput: bootInitialInput,
			surfaces: bootSurfaces,
			layout: bootLayout,
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- bootstrap once on mount.
	}, [] );

	const [ view, setView ] = useState( () =>
		resolveInitialView( initialMode )
	);
	const [ steps, setSteps ] = useState( () => initialBootstrap.steps );
	const [ edges, setEdges ] = useState( () => initialBootstrap.edges );
	const [ initialInput, setInitialInput ] = useState(
		() => initialBootstrap.initialInput
	);
	const [ surfaces, setSurfaces ] = useState(
		() => initialBootstrap.surfaces
	);
	const [ layout, setLayout ] = useState( () => initialBootstrap.layout );

	const stepNodeIds = useMemo( () => resolveStepNodeIds( steps ), [ steps ] );
	const graphInfo = useMemo(
		() => topologicalSortSteps( stepNodeIds, edges ),
		[ stepNodeIds, edges ]
	);
	const multiRootWarning = useMemo(
		() => buildMultiRootWarning( graphInfo ),
		[ graphInfo ]
	);

	// Collapsible studio chrome states.
	const [ inserterOpen, setInserterOpen ] = useState( () => {
		const stored = readStorage( INSERTER_STORAGE_KEY );
		if ( stored === 'true' || stored === 'false' ) {
			return stored === 'true';
		}
		const hasPopulatedSteps =
			Array.isArray( initialDefinition?.steps ) &&
			initialDefinition.steps.some( ( s ) =>
				isLoopContainer( s )
					? Array.isArray( s.steps ) &&
						s.steps.some( ( inner ) => Boolean( inner?.ability ) )
					: Boolean( s?.ability )
			);
		return Boolean( editorConfig.isNew ) || ! hasPopulatedSteps;
	} );
	const [ inspectorOpen, setInspectorOpen ] = useState( () => {
		const stored = readStorage( INSPECTOR_STORAGE_KEY );
		if ( stored === 'true' || stored === 'false' ) {
			return stored === 'true';
		}
		return window.innerWidth >= 1024;
	} );
	const [ inspectorTab, setInspectorTab ] = useState( 'workflow' );
	const [ channelsExpanded, setChannelsExpanded ] = useState( false );
	const [ toolMode, setToolMode ] = useState( 'pan' );
	const [ snapEnabled, setSnapEnabled ] = useState( true );
	const [ selection, setSelection ] = useState( null );

	// Console drawer + execution state.
	const [ consoleOpen, setConsoleOpen ] = useState( () => {
		const params = new URLSearchParams( window.location.search );
		return (
			Boolean( editorConfig.autoRunPalette ) ||
			params.has( 'value_deleted' ) ||
			params.has( 'run_deleted' ) ||
			window.location.hash === '#aw-run-panel'
		);
	} );
	const [ consoleTab, setConsoleTab ] = useState( () => {
		const params = new URLSearchParams( window.location.search );
		if ( params.has( 'value_deleted' ) || params.has( 'run_deleted' ) ) {
			return 'saved-values';
		}
		return 'run';
	} );
	const [ running, setRunning ] = useState( false );
	const [ runReport, setRunReport ] = useState( null );
	const [ runError, setRunError ] = useState( '' );
	const [ runVersion, setRunVersion ] = useState( 0 );

	// Optional "Expand" modal escape hatches for complex JSON or filter tables.
	const [ expandFilter, setExpandFilter ] = useState( null );
	const [ expandIoPanel, setExpandIoPanel ] = useState( null );
	const [ expandInputOpen, setExpandInputOpen ] = useState( false );

	const [ saving, setSaving ] = useState( false );
	const [ snackbar, setSnackbar ] = useState( null );
	const [ canvasMeta, setCanvasMeta ] = useState( {
		edgeCount: 0,
		selectedCount: 0,
		zoomPercent: 100,
		canUndo: false,
		canRedo: false,
	} );

	const canvasActionsRef = useRef( null );
	const titleInputRef = useRef( null );
	const isMountedRef = useRef( true );
	const savingRef = useRef( false );
	const runningRef = useRef( false );
	const saveAbortControllerRef = useRef( null );
	const runAbortControllerRef = useRef( null );
	const runRequestIdRef = useRef( 0 );
	const paletteAutoRunFiredRef = useRef( false );
	const hydratingSlugsRef = useRef( new Set() );
	const missingSlugsRef = useRef( new Set() );
	const hydrationControllersRef = useRef( new Set() );
	const hydrationRetryTimersRef = useRef( new Set() );
	const unmountedRef = useRef( false );

	// Abort any in-flight Save/Run requests when the Studio unmounts.
	useEffect( () => {
		isMountedRef.current = true;
		return () => {
			isMountedRef.current = false;
			saveAbortControllerRef.current?.abort();
			runAbortControllerRef.current?.abort();
		};
	}, [] );

	// Dirty state compares current state against the last-saved part-wise
	// snapshot so typing in title/excerpt never re-serializes steps or layout.
	const [ savedSnapshot, setSavedSnapshot ] = useState( () =>
		buildSavedSnapshot( {
			title:
				typeof editorConfig.title === 'string'
					? editorConfig.title
					: '',
			excerpt:
				typeof editorConfig.excerpt === 'string'
					? editorConfig.excerpt
					: '',
			steps: initialBootstrap.steps,
			edges: initialBootstrap.edges,
			initialInput: initialBootstrap.initialInput,
			surfaces: initialBootstrap.surfaces,
			layout: initialBootstrap.layout,
		} )
	);

	const definitionFingerprint = useMemo(
		() =>
			JSON.stringify( definitionFromSteps( steps, initialInput, edges ) ),
		[ steps, initialInput, edges ]
	);
	const surfacesFingerprint = useMemo(
		() => JSON.stringify( [ ...( surfaces || [] ) ].sort() ),
		[ surfaces ]
	);
	const layoutFingerprint = useMemo(
		() => JSON.stringify( layout || {} ),
		[ layout ]
	);
	const currentTrimmedTitle = ( title || '' ).trim();
	const normalizedExcerpt = excerpt || '';

	const isDirty =
		postId <= 0 ||
		currentTrimmedTitle !== savedSnapshot.title ||
		normalizedExcerpt !== savedSnapshot.excerpt ||
		definitionFingerprint !== savedSnapshot.definition ||
		surfacesFingerprint !== savedSnapshot.surfaces ||
		layoutFingerprint !== savedSnapshot.layout;

	const registeredChannels = useChannels();

	// Keep the latest state in a ref for async save/run actions.
	const latestRef = useRef( {} );
	latestRef.current = {
		postId,
		title,
		excerpt,
		steps,
		edges,
		stepNodeIds,
		initialInput,
		surfaces,
		layout,
		isDirty,
		runUrl,
		currentSnapshot: {
			title: currentTrimmedTitle,
			excerpt: normalizedExcerpt,
			definition: definitionFingerprint,
			surfaces: surfacesFingerprint,
			layout: layoutFingerprint,
		},
		multiRootWarning,
	};

	// Auto-switch Inspector tab when canvas selection changes.
	const handleSelectionChange = useCallback( ( next ) => {
		setSelection( next );
		if ( next ) {
			setInspectorTab( 'selection' );
		} else {
			setInspectorTab( 'workflow' );
		}
	}, [] );

	// Abort any in-flight ability hydration requests and retry timers on unmount.
	useEffect( () => {
		unmountedRef.current = false;
		const controllers = hydrationControllersRef.current;
		const timers = hydrationRetryTimersRef.current;
		return () => {
			unmountedRef.current = true;
			controllers.forEach( ( ctrl ) => ctrl.abort() );
			controllers.clear();
			timers.forEach( ( timerId ) => window.clearTimeout( timerId ) );
			timers.clear();
		};
	}, [] );

	// Lazily hydrate thin abilities (hydrated === false) whenever any step
	// references them. Deduplicates per slug, enforces a 10s AbortController
	// timeout, retries transient failures/dropped connections, and merges the
	// hydrated schema detail into `abilities` state.
	useEffect( () => {
		if ( ! abilityDetailUrl || ! Array.isArray( steps ) ) {
			return;
		}

		const thinBySlug = new Map();
		abilities.forEach( ( item ) => {
			if ( item && item.slug && item.hydrated === false ) {
				thinBySlug.set( item.slug, item );
			}
		} );

		if ( thinBySlug.size === 0 ) {
			return;
		}

		const slugsToFetch = [];
		const queued = new Set();
		const queueSlug = ( slug ) => {
			if (
				typeof slug === 'string' &&
				slug &&
				thinBySlug.has( slug ) &&
				! hydratingSlugsRef.current.has( slug ) &&
				! missingSlugsRef.current.has( slug ) &&
				! queued.has( slug )
			) {
				queued.add( slug );
				slugsToFetch.push( slug );
			}
		};
		steps.forEach( ( step ) => {
			if ( isLoopContainer( step ) && Array.isArray( step.steps ) ) {
				step.steps.forEach( ( inner ) => queueSlug( inner?.ability ) );
				return;
			}
			queueSlug( step?.ability );
		} );

		if ( slugsToFetch.length === 0 ) {
			return;
		}

		const fetchBatch = async ( batch, attempt = 0 ) => {
			if ( unmountedRef.current || ! batch.length ) {
				return;
			}

			const controller = new window.AbortController();
			hydrationControllersRef.current.add( controller );
			let timeoutId;

			try {
				timeoutId = window.setTimeout(
					() => controller.abort(),
					HYDRATION_TIMEOUT_MS
				);
				const url = new URL( abilityDetailUrl, window.location.origin );
				if ( batch.length === 1 ) {
					url.searchParams.set( 'name', batch[ 0 ] );
				} else {
					url.searchParams.set( 'names', batch.join( ',' ) );
				}

				const response = await window.fetch( url.toString(), {
					method: 'GET',
					headers: {
						'X-WP-Nonce': restNonce || '',
					},
					credentials: 'same-origin',
					signal: controller.signal,
				} );

				if ( response.status === 404 ) {
					batch.forEach( ( slug ) => {
						missingSlugsRef.current.add( slug );
						hydratingSlugsRef.current.delete( slug );
					} );
					return;
				}

				if ( ! response.ok ) {
					throw new Error( `HTTP ${ response.status }` );
				}

				const payload = await response.json();
				if ( unmountedRef.current ) {
					return;
				}

				let hydratedList = [];
				if ( batch.length === 1 ) {
					if ( payload && payload.slug ) {
						hydratedList = [ payload ];
					}
				} else if ( Array.isArray( payload?.abilities ) ) {
					hydratedList = payload.abilities;
				}

				if ( Array.isArray( payload?.missing ) ) {
					payload.missing.forEach( ( slug ) => {
						if ( typeof slug === 'string' && slug ) {
							missingSlugsRef.current.add( slug );
						}
					} );
				}

				if ( hydratedList.length > 0 ) {
					const bySlug = new Map();
					hydratedList.forEach( ( item ) => {
						if (
							item &&
							typeof item.slug === 'string' &&
							item.slug
						) {
							bySlug.set( item.slug, {
								...item,
								hydrated: true,
							} );
						}
					} );
					if ( bySlug.size > 0 ) {
						setAbilities( ( prev ) =>
							prev.map( ( existing ) =>
								bySlug.has( existing.slug )
									? bySlug.get( existing.slug )
									: existing
							)
						);
					}
				}

				batch.forEach( ( slug ) =>
					hydratingSlugsRef.current.delete( slug )
				);
			} catch {
				if ( unmountedRef.current ) {
					return;
				}
				if ( attempt < HYDRATION_MAX_RETRIES ) {
					const delay =
						HYDRATION_RETRY_BASE_MS * Math.pow( 2, attempt );
					const retryTimer = window.setTimeout( () => {
						hydrationRetryTimersRef.current.delete( retryTimer );
						fetchBatch( batch, attempt + 1 );
					}, delay );
					hydrationRetryTimersRef.current.add( retryTimer );
					return;
				}
				batch.forEach( ( slug ) =>
					hydratingSlugsRef.current.delete( slug )
				);
				setSnackbar( {
					kind: 'warning',
					text: __(
						'Could not load full schema details for the selected ability. Check your connection and try again.',
						'baton'
					),
				} );
			} finally {
				window.clearTimeout( timeoutId );
				hydrationControllersRef.current.delete( controller );
			}
		};

		for ( let i = 0; i < slugsToFetch.length; i += HYDRATION_BATCH_SIZE ) {
			const batch = slugsToFetch.slice( i, i + HYDRATION_BATCH_SIZE );
			batch.forEach( ( slug ) => hydratingSlugsRef.current.add( slug ) );
			fetchBatch( batch );
		}
	}, [ steps, abilities, abilityDetailUrl, restNonce ] );

	// Clear stale run badges and invalidate any in-flight run response when
	// step or edge structure changes.
	useEffect( () => {
		runRequestIdRef.current += 1;
		setRunReport( null );
	}, [ steps, edges ] );

	// Lock outer wp-admin body scroll while the full-viewport Studio is mounted.
	useEffect( () => {
		const prev = document.body.style.overflow;
		document.body.style.overflow = 'hidden';
		return () => {
			document.body.style.overflow = prev;
		};
	}, [] );

	// Auto-dismiss success and warning snackbars.
	useEffect( () => {
		if ( ! snackbar || 'error' === snackbar.kind ) {
			return undefined;
		}
		const delay = 'warning' === snackbar.kind ? 7500 : 4500;
		const timeout = window.setTimeout( () => setSnackbar( null ), delay );
		return () => window.clearTimeout( timeout );
	}, [ snackbar ] );

	const toggleSurface = useCallback( ( slug, checked ) => {
		setSurfaces( ( prev ) => {
			const base = Array.isArray( prev ) ? prev : [];
			if ( checked && ! base.includes( slug ) ) {
				return [ ...base, slug ];
			}
			return base.filter( ( value ) => value !== slug );
		} );
	}, [] );

	const toggleInserter = useCallback( () => {
		setInserterOpen( ( prev ) => {
			const next = ! prev;
			writeStorage( INSERTER_STORAGE_KEY, next );
			return next;
		} );
	}, [] );

	const toggleInspector = useCallback( () => {
		setInspectorOpen( ( prev ) => {
			const next = ! prev;
			writeStorage( INSPECTOR_STORAGE_KEY, next );
			return next;
		} );
	}, [] );

	const openInspectorToWorkflow = useCallback( () => {
		setInspectorOpen( true );
		writeStorage( INSPECTOR_STORAGE_KEY, true );
		setInspectorTab( 'workflow' );
	}, [] );

	const handleRequestInspector = useCallback( () => {
		setInspectorOpen( true );
		writeStorage( INSPECTOR_STORAGE_KEY, true );
	}, [] );

	/**
	 * Persist the workflow via POST /baton/v1/workflows.
	 *
	 * @return {Promise<Object|null>} Resolved save response payload, or null on failure.
	 */
	const saveWorkflow = useCallback( async () => {
		if ( savingRef.current ) {
			return null;
		}
		if ( ! restRoot || ! restNonce ) {
			setSnackbar( {
				kind: 'error',
				text: __(
					'Save is unavailable in this editor session.',
					'baton'
				),
			} );
			return null;
		}

		const snap = latestRef.current;
		const trimmedTitle = ( snap.title || '' ).trim();
		if ( ! trimmedTitle ) {
			setSnackbar( {
				kind: 'error',
				text: __(
					'Title is required — enter a workflow name at the top, then save.',
					'baton'
				),
			} );
			titleInputRef.current?.focus();
			return null;
		}

		savingRef.current = true;
		setSaving( true );
		setSnackbar( null );

		const payload = {
			workflow_title: trimmedTitle,
			workflow_excerpt: snap.excerpt || '',
			workflow_definition: definitionFromSteps(
				snap.steps,
				snap.initialInput,
				snap.edges
			),
			baton_editor_layout: JSON.stringify( snap.layout || {} ),
			external_surfaces: snap.surfaces || [],
			workflow_id: snap.postId,
		};

		const controller =
			typeof window.AbortController === 'function'
				? new window.AbortController()
				: null;
		let timedOut = false;
		const timeoutId = controller
			? window.setTimeout( () => {
					timedOut = true;
					controller.abort();
				}, SAVE_TIMEOUT_MS )
			: null;
		saveAbortControllerRef.current = controller;

		try {
			const response = await window.fetch( restRoot, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-WP-Nonce': restNonce,
				},
				body: JSON.stringify( payload ),
				credentials: 'same-origin',
				signal: controller ? controller.signal : undefined,
			} );
			const result = await parseJsonSafe( response );

			if ( ! isMountedRef.current ) {
				return null;
			}

			if ( ! response.ok ) {
				setSnackbar( {
					kind: 'error',
					text:
						result?.message ||
						result?.data?.message ||
						sprintf(
							/* translators: %d: HTTP status code */
							__( 'Save failed (HTTP %d).', 'baton' ),
							response.status
						),
				} );
				return null;
			}

			const savedId = parseInt( result?.post_id, 10 ) || snap.postId;
			if ( savedId > 0 ) {
				setPostId( savedId );
			}
			if ( typeof result?.run_url === 'string' && result.run_url ) {
				setRunUrl( result.run_url );
			}
			if ( typeof result?.viewer_url === 'string' && result.viewer_url ) {
				setViewerUrl( result.viewer_url );
			}
			if ( typeof result?.delete_url === 'string' && result.delete_url ) {
				setDeleteUrl( result.delete_url );
			}
			if (
				typeof result?.ability_slug === 'string' &&
				result.ability_slug
			) {
				setAbilitySlug( result.ability_slug );
			}
			if (
				snap.postId <= 0 &&
				typeof result?.edit_url === 'string' &&
				result.edit_url &&
				window.history?.replaceState
			) {
				window.history.replaceState( null, '', result.edit_url );
			}

			setSavedSnapshot( snap.currentSnapshot );
			invalidatePaletteCache();
			const serverWarnings = Array.isArray( result?.warnings )
				? result.warnings.filter(
						( w ) => typeof w === 'string' && w.trim()
					)
				: [];
			const saveNoticeWarning =
				serverWarnings[ 0 ] || snap.multiRootWarning || '';
			const baseMessage =
				result?.message || __( 'Workflow saved.', 'baton' );

			if ( saveNoticeWarning ) {
				setSnackbar( {
					kind: 'warning',
					text: `${ baseMessage } ${ saveNoticeWarning }`,
				} );
			} else {
				setSnackbar( {
					kind: 'success',
					text: baseMessage,
				} );
			}
			return result;
		} catch ( error ) {
			if ( ! isMountedRef.current ) {
				return null;
			}
			let errorText = __(
				'Save failed. Your changes are still in the editor.',
				'baton'
			);
			if ( timedOut ) {
				errorText = __(
					'Save timed out — your changes are still in the editor. Check your connection and try again.',
					'baton'
				);
			} else if ( isNetworkFailureError( error ) ) {
				errorText = __(
					'Connection lost while saving — your changes are still in the editor. Check your connection and try again.',
					'baton'
				);
			}
			setSnackbar( {
				kind: 'error',
				text: errorText,
			} );
			return null;
		} finally {
			if ( timeoutId !== null ) {
				window.clearTimeout( timeoutId );
			}
			if ( saveAbortControllerRef.current === controller ) {
				saveAbortControllerRef.current = null;
			}
			savingRef.current = false;
			if ( isMountedRef.current ) {
				setSaving( false );
			}
		}
	}, [ restRoot, restNonce ] );

	const handleModalSave = useCallback(
		( closeModal ) => {
			// Yield a tick so modal state commits before serializing.
			window.setTimeout( () => {
				saveWorkflow().then( ( saved ) => {
					if ( saved && typeof closeModal === 'function' ) {
						window.requestAnimationFrame( () => closeModal() );
					}
				} );
			}, 0 );
		},
		[ saveWorkflow ]
	);

	/**
	 * Execute the workflow via POST /baton/v1/workflows/{id}/run.
	 * Saves first when dirty (unless skipAutoSave is set, e.g. Command Palette).
	 *
	 * @param {Object} [options] Run options.
	 */
	const runWorkflow = useCallback(
		async ( {
			initialInputOverride,
			trigger,
			skipAutoSave = false,
		} = {} ) => {
			if ( runningRef.current || savingRef.current ) {
				return;
			}
			runningRef.current = true;
			const runRequestId = ++runRequestIdRef.current;

			setConsoleOpen( true );
			setConsoleTab( 'run' );
			setRunError( '' );

			let targetRunUrl = latestRef.current.runUrl;
			let controller = null;
			let timeoutId = null;
			let timedOut = false;

			try {
				if (
					! skipAutoSave &&
					( latestRef.current.isDirty || ! targetRunUrl )
				) {
					const saved = await saveWorkflow();
					if ( ! saved ) {
						return;
					}
					targetRunUrl = saved.run_url || latestRef.current.runUrl;
				}

				if ( ! targetRunUrl || ! restNonce ) {
					setRunError(
						__(
							'Save this workflow first before running it.',
							'baton'
						)
					);
					return;
				}

				const validSteps = latestRef.current.steps.filter( ( s ) =>
					isLoopContainer( s )
						? Array.isArray( s.steps ) &&
							s.steps.some( ( inner ) =>
								Boolean( inner?.ability )
							)
						: Boolean( s?.ability )
				);
				if ( ! validSteps.length && ! trigger ) {
					setRunError(
						__(
							'Select an ability for at least one step before running.',
							'baton'
						)
					);
					return;
				}

				setRunning( true );
				setRunReport( null );

				const body = {};
				if ( initialInputOverride !== undefined ) {
					body.initial_input = initialInputOverride;
				}
				if ( trigger ) {
					body.trigger = trigger;
				}

				controller =
					typeof window.AbortController === 'function'
						? new window.AbortController()
						: null;
				timeoutId = controller
					? window.setTimeout( () => {
							timedOut = true;
							controller.abort();
						}, RUN_TIMEOUT_MS )
					: null;
				runAbortControllerRef.current = controller;

				const response = await window.fetch( targetRunUrl, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-WP-Nonce': restNonce,
					},
					body: JSON.stringify( body ),
					credentials: 'same-origin',
					signal: controller ? controller.signal : undefined,
				} );
				const data = await parseJsonSafe( response );

				if (
					! isMountedRef.current ||
					runRequestId !== runRequestIdRef.current
				) {
					return;
				}

				if ( ! response.ok ) {
					setRunError(
						data?.message ||
							data?.data?.message ||
							sprintf(
								/* translators: %d: HTTP status code */
								__( 'Workflow run failed (HTTP %d).', 'baton' ),
								response.status
							)
					);
					return;
				}

				setRunReport( data );
				setRunVersion( ( v ) => v + 1 );
			} catch ( error ) {
				if (
					! isMountedRef.current ||
					runRequestId !== runRequestIdRef.current
				) {
					return;
				}
				if ( timedOut ) {
					setRunError(
						__(
							'Workflow run timed out after 2 minutes. Check Saved Values & Logs to see if it finished on the server.',
							'baton'
						)
					);
				} else if ( isNetworkFailureError( error ) ) {
					setRunError(
						__(
							'Connection lost while running workflow. Check your connection and try again.',
							'baton'
						)
					);
				} else {
					setRunError(
						__( 'Network error while running workflow.', 'baton' )
					);
				}
			} finally {
				if ( timeoutId !== null ) {
					window.clearTimeout( timeoutId );
				}
				if ( runAbortControllerRef.current === controller ) {
					runAbortControllerRef.current = null;
				}
				runningRef.current = false;
				if ( isMountedRef.current ) {
					setRunning( false );
				}
			}
		},
		[ saveWorkflow, restNonce ]
	);

	// Preserve Command Palette ?baton_run=palette auto-run contract with a
	// two-layer CSRF guard: server-verified nonce (editorConfig.autoRunPalette)
	// plus same-origin sessionStorage intent token written by baton-palette.js.
	useEffect( () => {
		if ( paletteAutoRunFiredRef.current ) {
			return;
		}
		const url = new URL( window.location.href );
		const hasPaletteFlag =
			url.searchParams.get( 'baton_run' ) === 'palette';
		const hasPaletteNonce = url.searchParams.has( '_baton_palette_nonce' );
		if ( ! hasPaletteFlag && ! hasPaletteNonce ) {
			return;
		}
		paletteAutoRunFiredRef.current = true;
		url.searchParams.delete( 'baton_run' );
		url.searchParams.delete( '_baton_palette_nonce' );
		if ( window.history?.replaceState ) {
			window.history.replaceState( null, '', url.toString() );
		}
		if (
			! hasPaletteFlag ||
			! editorConfig.autoRunPalette ||
			! consumePaletteRunIntent( editorConfig.postId )
		) {
			return;
		}
		runWorkflow( { trigger: 'palette', skipAutoSave: true } );
	}, [ editorConfig.autoRunPalette, editorConfig.postId, runWorkflow ] );

	// Global Studio shortcuts: Cmd/Ctrl+S to save, Ctrl+` to toggle Console.
	useEffect( () => {
		const handleKeyDown = ( event ) => {
			if ( matchesShortcut( event, 'mod+s' ) ) {
				event.preventDefault();
				saveWorkflow();
				return;
			}
			if ( event.ctrlKey && '`' === event.key ) {
				event.preventDefault();
				setConsoleOpen( ( open ) => ! open );
			}
		};
		window.addEventListener( 'keydown', handleKeyDown );
		return () => window.removeEventListener( 'keydown', handleKeyDown );
	}, [ saveWorkflow ] );

	const handleUpdateStep = useCallback( ( index, patch ) => {
		setSteps( ( prev ) =>
			prev.map( ( s, i ) => ( i === index ? { ...s, ...patch } : s ) )
		);
	}, [] );

	const handleFixStepTemplateLoop = useCallback(
		( targetStepIndex, upstreamStepIndex, prefix = '*' ) => {
			setSteps(
				( prev ) =>
					rewriteDownstreamLoopReferences( {
						stepIndex: upstreamStepIndex,
						targetStepIndex,
						onlyKind: 'template',
						steps: prev,
						edges: latestRef.current.edges,
						abilities,
						prefix,
					} ).steps
			);
		},
		[ abilities ]
	);

	const handleNavigateLoopMismatch = useCallback(
		( target ) => {
			if ( ! target ) {
				return;
			}
			if ( target.kind === 'mapping' ) {
				if ( 'node' === view ) {
					const selected = canvasActionsRef.current?.selectEdge?.(
						target.upstreamNodeId,
						target.targetNodeId
					);
					if ( selected ) {
						setInspectorOpen( true );
						setInspectorTab( 'selection' );
						return;
					}
				}
				setExpandFilter( {
					stepIndex: target.targetStepIndex,
					sourceNodeId: target.upstreamNodeId,
				} );
				return;
			}
			if ( 'node' === view ) {
				canvasActionsRef.current?.selectStepIndex?.(
					target.targetStepIndex
				);
				setInspectorOpen( true );
				setInspectorTab( 'selection' );
			} else {
				setExpandIoPanel( {
					stepIndex: target.targetStepIndex,
					kind: 'input',
				} );
			}
		},
		[ view ]
	);

	const handleChangeMappings = useCallback(
		( stepIndex, edgeMappings, edgeSource = null ) => {
			if ( edgeSource ) {
				const curSteps = latestRef.current.steps;
				const curIds = latestRef.current.stepNodeIds;
				const targetId = curIds[ stepIndex ] || '';
				const incomingEdges = latestRef.current.edges.filter(
					( e ) => e.target === targetId
				);
				const merged = replaceMappingsForEdge(
					curSteps[ stepIndex ]?.input_mappings,
					edgeMappings,
					edgeSource,
					stepIndex,
					curIds,
					incomingEdges
				);
				handleUpdateStep( stepIndex, { input_mappings: merged } );
				return;
			}
			handleUpdateStep( stepIndex, { input_mappings: edgeMappings } );
		},
		[ handleUpdateStep ]
	);

	const handleRemoveStep = useCallback(
		( index ) => {
			setExpandFilter( null );
			if (
				'node' === view &&
				canvasActionsRef.current?.removeStepIndex
			) {
				canvasActionsRef.current.removeStepIndex( index );
				return;
			}
			setSelection( null );
			const curSteps = latestRef.current.steps;
			const curIds = latestRef.current.stepNodeIds;
			const curEdges = latestRef.current.edges;
			const removedId = curIds[ index ];
			if ( curSteps.length <= 1 ) {
				const fresh = defaultStep();
				setSteps( [ fresh ] );
				setEdges( defaultLinearEdges( [ fresh.id ] ) );
				return;
			}
			const nextSteps = curSteps.filter( ( _, i ) => i !== index );
			const nextIds = resolveStepNodeIds( nextSteps );
			const nextEdges = graphInfo.isLinear
				? defaultLinearEdges( nextIds )
				: curEdges.filter(
						( edge ) =>
							edge.source !== removedId &&
							edge.target !== removedId
					);
			setSteps( pruneOrphanedMappings( nextSteps, nextIds, nextEdges ) );
			setEdges( nextEdges );
		},
		[ view, graphInfo.isLinear ]
	);

	const handleDuplicateStep = useCallback(
		( index ) => {
			if ( 'node' === view && canvasActionsRef.current?.duplicateStep ) {
				canvasActionsRef.current.duplicateStep( index );
				return;
			}
			const sourceStep = latestRef.current.steps[ index ];
			if ( ! sourceStep ) {
				return;
			}
			if ( isLoopContainer( sourceStep ) ) {
				const oldToNew = new Map();
				const clonedInner = ( sourceStep.steps || [] ).map(
					( inner ) => {
						const newId = defaultStepId();
						if ( inner?.id ) {
							oldToNew.set( inner.id, newId );
						}
						return {
							...inner,
							id: newId,
						};
					}
				);
				const clonedInnerEdges = Array.isArray( sourceStep.edges )
					? sourceStep.edges.map( ( e ) => ( {
							source: oldToNew.get( e.source ) || e.source,
							target: oldToNew.get( e.target ) || e.target,
						} ) )
					: defaultLinearEdges(
							resolveStepNodeIds( clonedInner ),
							'loop'
						);
				const clone = {
					...sourceStep,
					id: defaultLoopId(),
					loop: sourceStep.loop
						? { ...sourceStep.loop }
						: { source: 'previous', path: '$' },
					steps: clonedInner,
					edges: clonedInnerEdges,
				};
				setSteps( ( prev ) => [ ...prev, clone ] );
				return;
			}
			const clone = {
				...sourceStep,
				id: defaultStepId(),
				input_mappings: [],
			};
			setSteps( ( prev ) => [ ...prev, clone ] );
		},
		[ view ]
	);

	const handleAddLoopContainer = useCallback( () => {
		const curSteps = latestRef.current.steps;
		const curEdges = latestRef.current.edges;
		const curIds = latestRef.current.stepNodeIds;
		const lastId = curIds[ curIds.length - 1 ] || 'input';
		const initialSrc = lastId === 'input' ? 'initial' : 'previous';
		const container = defaultLoopContainer( initialSrc, '$' );
		const nextSteps = [ ...curSteps, container ];
		const nextIds = resolveStepNodeIds( nextSteps );
		const nextEdges = graphInfo.isLinear
			? defaultLinearEdges( nextIds )
			: [
					...curEdges,
					{
						id: `edge-${ lastId }-to-${ container.id }`,
						source: lastId,
						target: container.id,
					},
				];
		setSteps( nextSteps );
		setEdges( nextEdges );
		setSelection( { type: 'step', stepIndex: nextSteps.length - 1 } );
		setInspectorOpen( true );
		setInspectorTab( 'selection' );
	}, [ graphInfo.isLinear ] );

	const handleAddInnerStep = useCallback(
		( containerIndex, abilitySlugToAdd = '' ) => {
			setSteps( ( prev ) =>
				prev.map( ( item, idx ) => {
					if ( idx !== containerIndex || ! isLoopContainer( item ) ) {
						return item;
					}
					const curInner = Array.isArray( item.steps )
						? item.steps
						: [];
					const curInnerIds = resolveStepNodeIds( curInner );
					const curInnerEdges = normalizeEdges(
						item.edges,
						curInnerIds,
						'loop'
					);
					const newInner = defaultStep();
					if ( abilitySlugToAdd ) {
						newInner.ability = abilitySlugToAdd;
					}
					const lastInnerId =
						curInnerIds[ curInnerIds.length - 1 ] || 'loop';
					const nextInner = [ ...curInner, newInner ];
					const nextInnerEdges = [
						...curInnerEdges,
						{
							id: `edge-${ lastInnerId }-to-${ newInner.id }`,
							source: lastInnerId,
							target: newInner.id,
						},
					];
					return {
						...item,
						steps: nextInner,
						edges: nextInnerEdges,
					};
				} )
			);
			const curContainer = latestRef.current.steps[ containerIndex ];
			const nextInnerIdx = Array.isArray( curContainer?.steps )
				? curContainer.steps.length
				: 0;
			setSelection( {
				type: 'innerStep',
				containerIndex,
				innerIndex: nextInnerIdx,
			} );
			setInspectorOpen( true );
			setInspectorTab( 'selection' );
		},
		[]
	);

	const handleUpdateInnerStep = useCallback(
		( containerIndex, innerIndex, patch ) => {
			setSteps( ( prev ) =>
				prev.map( ( item, idx ) => {
					if ( idx !== containerIndex || ! isLoopContainer( item ) ) {
						return item;
					}
					const nextInner = ( item.steps || [] ).map( ( s, j ) =>
						j === innerIndex ? { ...s, ...patch } : s
					);
					return { ...item, steps: nextInner };
				} )
			);
		},
		[]
	);

	const handleDuplicateInnerStep = useCallback(
		( containerIndex, innerIndex ) => {
			setSteps( ( prev ) =>
				prev.map( ( item, idx ) => {
					if ( idx !== containerIndex || ! isLoopContainer( item ) ) {
						return item;
					}
					const src = item.steps?.[ innerIndex ];
					if ( ! src ) {
						return item;
					}
					const clone = {
						...src,
						id: defaultStepId(),
						input_mappings: [],
					};
					const curInner = item.steps || [];
					const curIds = resolveStepNodeIds( curInner );
					const curEdges = normalizeEdges(
						item.edges,
						curIds,
						'loop'
					);
					const lastId = curIds[ curIds.length - 1 ] || 'loop';
					return {
						...item,
						steps: [ ...curInner, clone ],
						edges: [
							...curEdges,
							{
								id: `edge-${ lastId }-to-${ clone.id }`,
								source: lastId,
								target: clone.id,
							},
						],
					};
				} )
			);
		},
		[]
	);

	const handleRemoveInnerStep = useCallback(
		( containerIndex, innerIndex ) => {
			setSteps( ( prev ) =>
				prev.map( ( item, idx ) => {
					if ( idx !== containerIndex || ! isLoopContainer( item ) ) {
						return item;
					}
					const curInner = Array.isArray( item.steps )
						? item.steps
						: [];
					const curIds = resolveStepNodeIds( curInner );
					const removedId = curIds[ innerIndex ];
					const nextInner = curInner.filter(
						( _, j ) => j !== innerIndex
					);
					const nextIds = resolveStepNodeIds( nextInner );
					const curEdges = normalizeEdges(
						item.edges,
						curIds,
						'loop'
					);
					const nextEdges = curEdges.filter(
						( e ) =>
							e.source !== removedId && e.target !== removedId
					);
					const allowedOuter = new Set( [
						'input',
						'loop',
						...resolveStepNodeIds( prev ),
					] );
					return {
						...item,
						steps: pruneOrphanedMappings(
							nextInner,
							nextIds,
							nextEdges,
							'loop',
							allowedOuter
						),
						edges: nextEdges,
					};
				} )
			);
			setSelection( { type: 'step', stepIndex: containerIndex } );
		},
		[]
	);

	const handleMoveInnerStep = useCallback(
		( containerIndex, innerIndex, direction ) => {
			setSteps( ( prev ) =>
				prev.map( ( item, idx ) => {
					if ( idx !== containerIndex || ! isLoopContainer( item ) ) {
						return item;
					}
					const curInner = Array.isArray( item.steps )
						? item.steps
						: [];
					const target = innerIndex + direction;
					if ( target < 0 || target >= curInner.length ) {
						return item;
					}
					const nextInner = [ ...curInner ];
					const tmp = nextInner[ innerIndex ];
					nextInner[ innerIndex ] = nextInner[ target ];
					nextInner[ target ] = tmp;
					const nextIds = resolveStepNodeIds( nextInner );
					const nextEdges = defaultLinearEdges( nextIds, 'loop' );
					const allowedOuter = new Set( [
						'input',
						'loop',
						...resolveStepNodeIds( prev ),
					] );
					return {
						...item,
						steps: pruneOrphanedMappings(
							nextInner,
							nextIds,
							nextEdges,
							'loop',
							allowedOuter
						),
						edges: nextEdges,
					};
				} )
			);
		},
		[]
	);

	const handleDisconnectInnerEdge = useCallback(
		( containerIndex, edgeId ) => {
			setSteps( ( prev ) =>
				prev.map( ( item, idx ) => {
					if ( idx !== containerIndex || ! isLoopContainer( item ) ) {
						return item;
					}
					const curInner = Array.isArray( item.steps )
						? item.steps
						: [];
					const curIds = resolveStepNodeIds( curInner );
					const curEdges = normalizeEdges(
						item.edges,
						curIds,
						'loop'
					);
					const nextEdges = curEdges.filter(
						( e ) => e.id !== edgeId
					);
					const allowedOuter = new Set( [
						'input',
						'loop',
						...resolveStepNodeIds( prev ),
					] );
					return {
						...item,
						steps: pruneOrphanedMappings(
							curInner,
							curIds,
							nextEdges,
							'loop',
							allowedOuter
						),
						edges: nextEdges,
					};
				} )
			);
			setSelection( { type: 'step', stepIndex: containerIndex } );
		},
		[]
	);

	const handleSelectStepByIndex = useCallback(
		( stepIdx ) => {
			if (
				'node' === view &&
				canvasActionsRef.current?.selectStepIndex
			) {
				canvasActionsRef.current.selectStepIndex( stepIdx );
				setInspectorOpen( true );
				setInspectorTab( 'selection' );
				return;
			}
			setSelection( { type: 'step', stepIndex: stepIdx } );
			setInspectorOpen( true );
			setInspectorTab( 'selection' );
		},
		[ view ]
	);

	const handleSelectInnerStep = useCallback(
		( containerIndex, innerIndex ) => {
			setSelection( { type: 'innerStep', containerIndex, innerIndex } );
			setInspectorOpen( true );
			setInspectorTab( 'selection' );
		},
		[]
	);

	const handleDisconnectEdge = useCallback(
		( edgeId ) => {
			if ( 'node' === view && canvasActionsRef.current?.disconnectEdge ) {
				canvasActionsRef.current.disconnectEdge( edgeId );
				setSelection( null );
				return;
			}
			const curSteps = latestRef.current.steps;
			const curIds = latestRef.current.stepNodeIds;
			const nextEdges = latestRef.current.edges.filter(
				( edge ) => edge.id !== edgeId
			);
			setEdges( nextEdges );
			setSteps( pruneOrphanedMappings( curSteps, curIds, nextEdges ) );
			setSelection( null );
		},
		[ view ]
	);

	const handleCycleBlocked = useCallback( () => {
		setSnackbar( {
			kind: 'warning',
			text: __(
				'Cannot create a cycle — workflow connections must flow forward without loops.',
				'baton'
			),
		} );
	}, [] );

	const handleSelectStepFromConsole = useCallback(
		( stepIdx ) => {
			if ( 'node' === view ) {
				canvasActionsRef.current?.selectStepIndex( stepIdx );
			} else {
				setSelection( { type: 'step', stepIndex: stepIdx } );
				setInspectorOpen( true );
				setInspectorTab( 'selection' );
			}
		},
		[ view ]
	);

	const activeChannelBadges = useMemo(
		() =>
			registeredChannels.filter( ( ch ) => surfaces.includes( ch.slug ) ),
		[ registeredChannels, surfaces ]
	);

	const headerFillProps = useMemo(
		() => ( {
			postId,
			title,
			isDirty,
			saveWorkflow,
		} ),
		[ postId, title, isDirty, saveWorkflow ]
	);

	const handleCloseInserter = useCallback( () => {
		setInserterOpen( false );
		writeStorage( INSERTER_STORAGE_KEY, false );
	}, [] );

	const handleCloseInspector = useCallback( () => {
		setInspectorOpen( false );
		writeStorage( INSPECTOR_STORAGE_KEY, false );
	}, [] );

	const handleToggleChannels = useCallback( () => {
		setChannelsExpanded( ( open ) => ! open );
	}, [] );

	const handleOpenFilterModal = useCallback(
		( stepIndex, sourceNodeId = null ) => {
			setExpandFilter( { stepIndex, sourceNodeId } );
		},
		[]
	);

	const handleOpenIoModal = useCallback( ( stepIndex, kind ) => {
		setExpandIoPanel( { stepIndex, kind } );
	}, [] );

	const handleOpenInputModal = useCallback( () => {
		setExpandInputOpen( true );
	}, [] );

	const handleToggleConsole = useCallback( () => {
		setConsoleOpen( ( o ) => ! o );
	}, [] );

	const handleClearRun = useCallback( () => {
		setRunReport( null );
		setRunError( '' );
	}, [] );

	const consoleStatusLeft = useMemo(
		() => (
			<span className="baton-console__stats">
				{ 'node' === view
					? sprintf(
							/* translators: 1: number of steps, 2: number of connections */
							__( '%1$d steps · %2$d connections', 'baton' ),
							steps.length,
							canvasMeta.edgeCount
						)
					: sprintf(
							/* translators: %d: number of steps */
							__( '%d steps', 'baton' ),
							steps.length
						) }
				{ 'node' === view &&
					canvasMeta.selectedCount > 0 &&
					` · ${ sprintf(
						/* translators: %d: selected node count */
						__( '%d selected', 'baton' ),
						canvasMeta.selectedCount
					) }` }
			</span>
		),
		[ view, steps.length, canvasMeta.edgeCount, canvasMeta.selectedCount ]
	);

	const consoleStatusRight = useMemo(
		() =>
			'node' === view ? (
				<div className="baton-console__zoom-group">
					<div
						className="baton-freeform__zoom"
						role="group"
						aria-label={ __( 'Canvas zoom', 'baton' ) }
					>
						<button
							type="button"
							className="baton-freeform__zoom-btn"
							aria-label={ __( 'Zoom out', 'baton' ) }
							onClick={ () =>
								canvasActionsRef.current?.zoomOut()
							}
						>
							−
						</button>
						<button
							type="button"
							className="baton-freeform__zoom-readout"
							onClick={ () =>
								canvasActionsRef.current?.zoomReset()
							}
							title={ __( 'Reset zoom to 100%', 'baton' ) }
						>
							{ `${ canvasMeta.zoomPercent }%` }
						</button>
						<button
							type="button"
							className="baton-freeform__zoom-btn"
							aria-label={ __( 'Zoom in', 'baton' ) }
							onClick={ () => canvasActionsRef.current?.zoomIn() }
						>
							+
						</button>
					</div>
					<Button
						variant="secondary"
						size="compact"
						onClick={ () =>
							canvasActionsRef.current?.autoArrange()
						}
						title={ __( 'Auto-arrange nodes and loops', 'baton' ) }
					>
						{ __( 'Arrange', 'baton' ) }
					</Button>
					<Button
						variant="secondary"
						size="compact"
						onClick={ () => canvasActionsRef.current?.fit() }
					>
						{ __( 'Fit', 'baton' ) }
					</Button>
				</div>
			) : null,
		[ view, canvasMeta.zoomPercent ]
	);

	return (
		<SlotFillProvider>
			<div className={ `baton-studio baton-studio--${ view }` }>
				{ /* Sticky Top Studio Header — single Gutenberg-style bar */ }
				<header className="baton-studio__header">
					<div className="baton-studio__header-left">
						{ isSafeAdminUrl( listUrl ) && (
							<Tooltip
								text={ __( 'Back to workflows', 'baton' ) }
							>
								<a
									href={ listUrl }
									className="baton-studio__back"
									aria-label={ __(
										'Back to workflows',
										'baton'
									) }
								>
									{ BackIcon }
								</a>
							</Tooltip>
						) }

						{ 'node' === view && (
							<>
								<Button
									className="baton-studio__inserter-btn"
									variant={
										inserterOpen ? 'primary' : 'secondary'
									}
									icon={ PlusIcon }
									label={
										inserterOpen
											? __(
													'Close abilities inserter',
													'baton'
												)
											: __(
													'Toggle abilities inserter',
													'baton'
												)
									}
									showTooltip
									isPressed={ inserterOpen }
									onClick={ toggleInserter }
								/>
								<Button
									className="baton-studio__icon-btn"
									icon={ UndoIcon }
									label={ __(
										'Undo (⌘Z / Ctrl+Z)',
										'baton'
									) }
									showTooltip
									disabled={ ! canvasMeta.canUndo }
									onClick={ () =>
										canvasActionsRef.current?.undo()
									}
								/>
								<Button
									className="baton-studio__icon-btn"
									icon={ RedoIcon }
									label={ __(
										'Redo (⇧⌘Z / Ctrl+Y)',
										'baton'
									) }
									showTooltip
									disabled={ ! canvasMeta.canRedo }
									onClick={ () =>
										canvasActionsRef.current?.redo()
									}
								/>
							</>
						) }

						<span
							className="baton-studio__divider"
							aria-hidden="true"
						/>

						<input
							ref={ titleInputRef }
							type="text"
							id="workflow_title"
							className="baton-studio__title-input"
							value={ title }
							onChange={ ( event ) =>
								setTitle( event.target.value )
							}
							placeholder={ __( 'Untitled workflow…', 'baton' ) }
							aria-label={ __( 'Workflow title', 'baton' ) }
						/>

						{ activeChannelBadges.length > 0 && (
							<div className="baton-studio__channel-pills">
								{ activeChannelBadges.map( ( ch ) => (
									<Tooltip
										key={ ch.slug }
										text={ sprintf(
											/* translators: %s: channel name */
											__(
												'%s channel enabled — click to configure',
												'baton'
											),
											ch.label
										) }
									>
										<button
											type="button"
											className="baton-studio__channel-pill"
											onClick={ () =>
												openInspectorToWorkflow( true )
											}
										>
											{ ch.badgeLabel || ch.label }
										</button>
									</Tooltip>
								) ) }
							</div>
						) }
					</div>

					<div className="baton-studio__header-right">
						<HeaderActionsSlot fillProps={ headerFillProps } />

						{ isDirty && (
							<Tooltip text={ __( 'Unsaved changes', 'baton' ) }>
								<span
									className="baton-studio__dirty-indicator"
									aria-label={ __(
										'Unsaved changes',
										'baton'
									) }
								/>
							</Tooltip>
						) }

						<Button
							className="baton-studio__run-btn"
							variant="secondary"
							size="compact"
							icon={ PlayIcon }
							disabled={ running || saving }
							onClick={ () => runWorkflow() }
						>
							{ ( () => {
								if ( running ) {
									return __( 'Running…', 'baton' );
								}
								return isDirty
									? __( 'Save & Run', 'baton' )
									: __( 'Run', 'baton' );
							} )() }
						</Button>

						<Button
							variant="primary"
							size="compact"
							isBusy={ saving }
							disabled={ saving }
							onClick={ () => saveWorkflow() }
						>
							{ saving
								? __( 'Saving…', 'baton' )
								: __( 'Save', 'baton' ) }
						</Button>

						<span
							className="baton-studio__divider"
							aria-hidden="true"
						/>

						<Button
							className="baton-studio__icon-btn"
							icon={ SidebarIcon }
							label={
								inspectorOpen
									? __( 'Close Inspector', 'baton' )
									: __( 'Open Inspector', 'baton' )
							}
							showTooltip
							isPressed={ inspectorOpen }
							onClick={ toggleInspector }
						/>

						<DropdownMenu
							className="baton-studio__options-menu"
							icon={ MoreVerticalIcon }
							label={ __( 'View & canvas options', 'baton' ) }
							toggleProps={ {
								className: 'baton-studio__icon-btn',
								showTooltip: true,
							} }
						>
							{ ( { onClose } ) => (
								<>
									<MenuGroup label={ __( 'View', 'baton' ) }>
										<MenuItemsChoice
											choices={ [
												{
													value: 'node',
													label: __(
														'Node canvas',
														'baton'
													),
												},
												{
													value: 'stack',
													label: __(
														'Stack view',
														'baton'
													),
												},
											] }
											value={ view }
											onSelect={ ( next ) => {
												setView( next );
												writeStorage(
													VIEW_STORAGE_KEY,
													next
												);
												reportEditorModeSwitch(
													telemetryEditorModeUrl,
													restNonce,
													next
												);
												onClose();
											} }
										/>
									</MenuGroup>

									{ 'node' === view && (
										<>
											<MenuGroup
												label={ __(
													'Pointer tool',
													'baton'
												) }
											>
												<MenuItemsChoice
													choices={ [
														{
															value: 'pan',
															label: __(
																'Pan canvas',
																'baton'
															),
															info: __(
																'Hold Shift to select',
																'baton'
															),
														},
														{
															value: 'select',
															label: __(
																'Marquee select',
																'baton'
															),
															info: __(
																'Hold Space to pan',
																'baton'
															),
														},
													] }
													value={ toolMode }
													onSelect={ ( next ) => {
														setToolMode( next );
														onClose();
													} }
												/>
											</MenuGroup>

											<MenuGroup
												label={ __(
													'Canvas',
													'baton'
												) }
											>
												<MenuItem
													icon={
														snapEnabled
															? CheckIcon
															: undefined
													}
													isSelected={ snapEnabled }
													role="menuitemcheckbox"
													info={ __(
														'Hold Alt while dragging to place freely',
														'baton'
													) }
													onClick={ () =>
														setSnapEnabled(
															( on ) => ! on
														)
													}
												>
													{ __(
														'Snap to grid & guides',
														'baton'
													) }
												</MenuItem>
												<MenuItem
													onClick={ () => {
														canvasActionsRef.current?.autoArrange();
														onClose();
													} }
												>
													{ __(
														'Auto-arrange nodes',
														'baton'
													) }
												</MenuItem>
												<MenuItem
													onClick={ () => {
														canvasActionsRef.current?.addBlankStep();
														onClose();
													} }
												>
													{ __(
														'Add blank step',
														'baton'
													) }
												</MenuItem>
												<MenuItem
													onClick={ () => {
														if (
															canvasActionsRef
																.current
																?.addLoopContainer
														) {
															canvasActionsRef.current.addLoopContainer();
														} else {
															handleAddLoopContainer();
														}
														onClose();
													} }
												>
													{ __(
														'Add Loop Container',
														'baton'
													) }
												</MenuItem>
											</MenuGroup>
										</>
									) }
								</>
							) }
						</DropdownMenu>
					</div>
				</header>

				{ /* Main Workspace: Center Canvas/Stack + Right Contextual Inspector */ }
				<div className="baton-studio__body">
					<main className="baton-studio__center">
						{ 'node' === view ? (
							<NodeView
								abilities={ abilities }
								steps={ steps }
								setSteps={ setSteps }
								edges={ edges }
								setEdges={ setEdges }
								savedLayout={ layout }
								initialInput={ initialInput }
								runReport={ runReport }
								multiRootWarning={ multiRootWarning }
								inserterOpen={ inserterOpen }
								toolMode={ toolMode }
								snapEnabled={ snapEnabled }
								onCloseInserter={ handleCloseInserter }
								onSelectionChange={ handleSelectionChange }
								onRequestInspector={ handleRequestInspector }
								onAddInnerStep={ handleAddInnerStep }
								onRemoveInnerStep={ handleRemoveInnerStep }
								onLayoutChange={ setLayout }
								onMetaChange={ setCanvasMeta }
								onCycleBlocked={ handleCycleBlocked }
								canvasActionsRef={ canvasActionsRef }
							/>
						) : (
							<div className="baton-studio__stack-scroll">
								<WorkflowEditor
									abilities={ abilities }
									steps={ steps }
									setSteps={ setSteps }
									edges={ edges }
									setEdges={ setEdges }
									graphInfo={ graphInfo }
									multiRootWarning={ multiRootWarning }
									onSelectionChange={ handleSelectionChange }
									onSelectStep={ handleSelectStepByIndex }
									onSelectInnerStep={ handleSelectInnerStep }
									onAddLoopContainer={
										handleAddLoopContainer
									}
									onAddInnerStep={ handleAddInnerStep }
									onUpdateInnerStep={ handleUpdateInnerStep }
									onMoveInnerStep={ handleMoveInnerStep }
									onRemoveInnerStep={ handleRemoveInnerStep }
									onChangeMappings={ handleChangeMappings }
									onRemoveStep={ handleRemoveStep }
									onOpenFilterModal={ handleOpenFilterModal }
									onOpenIoModal={ handleOpenIoModal }
									onOpenInputModal={ handleOpenInputModal }
								/>
							</div>
						) }
					</main>

					{ inspectorOpen && (
						<Inspector
							activeTab={ inspectorTab }
							onTabChange={ setInspectorTab }
							onClose={ handleCloseInspector }
							selection={ selection }
							onSelectStep={ handleSelectStepByIndex }
							onSelectInnerStep={ handleSelectInnerStep }
							postId={ postId }
							excerpt={ excerpt }
							onExcerptChange={ setExcerpt }
							abilitySlug={ abilitySlug }
							surfaces={ surfaces }
							onToggleSurface={ toggleSurface }
							abilitiesRestBase={ abilitiesRestBase }
							mcpAdapterActive={ mcpAdapterActive }
							mcpToolName={ mcpToolName }
							mcpEndpointUrl={ mcpEndpointUrl }
							deleteUrl={ deleteUrl }
							channelsExpanded={ channelsExpanded }
							onToggleChannels={ handleToggleChannels }
							steps={ steps }
							edges={ edges }
							multiRootWarning={ multiRootWarning }
							abilities={ abilities }
							initialInput={ initialInput }
							runReport={ runReport }
							onInitialInputChange={ setInitialInput }
							onUpdateStep={ handleUpdateStep }
							onAddInnerStep={ handleAddInnerStep }
							onUpdateInnerStep={ handleUpdateInnerStep }
							onDuplicateInnerStep={ handleDuplicateInnerStep }
							onRemoveInnerStep={ handleRemoveInnerStep }
							onDisconnectInnerEdge={ handleDisconnectInnerEdge }
							onNavigateLoopMismatch={
								handleNavigateLoopMismatch
							}
							onFixStepTemplateLoop={ handleFixStepTemplateLoop }
							onDuplicateStep={ handleDuplicateStep }
							onRemoveStep={ handleRemoveStep }
							onDisconnectEdge={ handleDisconnectEdge }
							onExpandInputModal={ handleOpenInputModal }
							onExpandIoModal={ handleOpenIoModal }
							onExpandFilterModal={ handleOpenFilterModal }
						/>
					) }
				</div>

				{ /* Bottom Dev Console Drawer */ }
				<ConsoleDrawer
					open={ consoleOpen }
					onToggleOpen={ handleToggleConsole }
					activeTab={ consoleTab }
					onTabChange={ setConsoleTab }
					postId={ postId }
					isDirty={ isDirty }
					initialInput={ initialInput }
					steps={ steps }
					edges={ edges }
					abilities={ abilities }
					viewerUrl={ viewerUrl }
					restNonce={ restNonce }
					running={ running }
					runReport={ runReport }
					runError={ runError }
					runVersion={ runVersion }
					onRun={ runWorkflow }
					onClearRun={ handleClearRun }
					onSelectStepIndex={ handleSelectStepFromConsole }
					onNavigateLoopMismatch={ handleNavigateLoopMismatch }
					statusLeft={ consoleStatusLeft }
					statusRight={ consoleStatusRight }
				/>

				{ /* Optional Expand Modal Escape Hatches */ }
				{ expandFilter !== null && (
					<DataFilterPanel
						key={ `expand-filter-${ expandFilter.stepIndex }-${
							expandFilter.sourceNodeId || 'default'
						}` }
						stepIndex={ expandFilter.stepIndex }
						sourceNodeId={ expandFilter.sourceNodeId }
						steps={ steps }
						edges={ edges }
						abilities={ abilities }
						initialInput={ initialInput }
						onClose={ () => setExpandFilter( null ) }
						onChangeMappings={ handleChangeMappings }
						onSave={ handleModalSave }
						saving={ saving }
					/>
				) }

				<IoDetailPanel
					panel={ expandIoPanel }
					abilities={ abilities }
					steps={ steps }
					edges={ edges }
					initialInput={ initialInput }
					onClose={ () => setExpandIoPanel( null ) }
					onInputChange={ ( stepIndex, input ) =>
						handleUpdateStep( stepIndex, { input } )
					}
					onFixTemplateLoopChoice={ handleFixStepTemplateLoop }
					onSave={ handleModalSave }
					saving={ saving }
				/>

				<InitialInputPanel
					open={ expandInputOpen }
					initialInput={ initialInput }
					onClose={ () => setExpandInputOpen( false ) }
					onChange={ setInitialInput }
					onSave={ handleModalSave }
					saving={ saving }
				/>

				{ snackbar && (
					<div className="baton-snackbar-zone">
						<Snackbar
							explicitDismiss={ 'error' === snackbar.kind }
							onDismiss={ () => setSnackbar( null ) }
							className={ `baton-snackbar--${ snackbar.kind }` }
						>
							{ snackbar.text }
						</Snackbar>
					</div>
				) }
			</div>
		</SlotFillProvider>
	);
}
