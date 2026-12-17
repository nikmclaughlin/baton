/**
 * Editor shell: owns the definition state (steps + initial_input) and the
 * node|stack view toggle. Both views render from the same state, so
 * switching is lossless. The chosen view is remembered per browser via
 * localStorage, overriding the server-provided default.
 *
 * Also owns workflow saving: modal "Save" buttons and the bottom form
 * submit both funnel into saveWorkflow(), which syncs the hidden fields,
 * POSTs to the REST endpoint, and shows feedback without a page reload.
 */
import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import {
	__experimentalToggleGroupControl as ToggleGroupControl,
	__experimentalToggleGroupControlOption as ToggleGroupControlOption,
	CheckboxControl,
	Snackbar,
} from '@wordpress/components';
import { __, sprintf } from '@wordpress/i18n';
import WorkflowEditor from './App';
import NodeView from './NodeView';
import { defaultStep, definitionFromSteps } from './utils';

// Per-surface external-exposure options rendered as checkboxes. REST is
// B2's core abilities run route; B3 adds the WP-CLI channel (`wp baton`);
// B4 adds the MCP channel via the WordPress MCP Adapter (the adapter owns
// the MCP endpoint, transport, and handshake — Baton only lists the tools).
const SURFACE_CONTROLS = [
	{
		slug: 'rest',
		className: 'baton-editor__expose-rest',
		label: __( 'Expose externally (REST)', 'baton' ),
		help: __(
			'Serve this workflow over the core Abilities REST API for external tooling. Running requires admin authentication (application passwords supported) and runs are logged below; while exposed, the workflow name and its schemas are visible to all logged-in users.',
			'baton'
		),
	},
	{
		slug: 'cli',
		className: 'baton-editor__expose-cli',
		label: __( 'Expose externally (WP-CLI)', 'baton' ),
		help: __(
			'Allow running this workflow with the wp baton WP-CLI commands. CLI runs execute in admin context and every run is logged below.',
			'baton'
		),
	},
	{
		slug: 'mcp',
		className: 'baton-editor__expose-mcp',
		label: __( 'Expose externally (MCP)', 'baton' ),
		help: __(
			'Expose this workflow as an MCP tool on the WordPress MCP Adapter default server. Both listing and execution require admin permissions, and every run is logged below.',
			'baton'
		),
	},
];

function getSurfaceHelp( surface, { mcpAdapterActive, mcpToolName } ) {
	if ( 'mcp' !== surface.slug ) {
		return surface.help;
	}

	if ( ! mcpAdapterActive ) {
		return __(
			"WordPress MCP Adapter is not currently active — this setting will take effect once the plugin is activated. When active, exposes this workflow as an MCP tool on the adapter's default server (admin-only listing and execution; runs are logged below).",
			'baton'
		);
	}

	if ( mcpToolName ) {
		return sprintf(
			/* translators: %s: MCP tool name (e.g. baton_run_workflow_42) */
			__(
				'Expose this workflow as the MCP tool %s on the WordPress MCP Adapter default server. Both listing and execution require admin permissions, and every run is logged below.',
				'baton'
			),
			mcpToolName
		);
	}

	return surface.help;
}

function readInputValue( id ) {
	const el = document.getElementById( id );
	return el && 'value' in el ? el.value : '';
}

// Per-browser editor-view preference. Falls back to the server-provided
// default (the baton_editor_mode filter) when nothing is stored yet or
// storage is unavailable (privacy modes may throw on access).
const VIEW_STORAGE_KEY = 'batonEditorView';

function readStoredView() {
	try {
		const stored = window.localStorage.getItem( VIEW_STORAGE_KEY );
		return 'node' === stored || 'stack' === stored ? stored : null;
	} catch {
		return null;
	}
}

function writeStoredView( value ) {
	try {
		window.localStorage.setItem( VIEW_STORAGE_KEY, value );
	} catch {
		// Unwritable storage: the preference just won't persist.
	}
}

export default function EditorShell( {
	abilities,
	initialDefinition,
	initialLayout,
	initialSurfaces,
	initialMode = 'node',
} ) {
	const editorConfig = window.BatonEditor || {};
	const [ postId, setPostId ] = useState(
		() => parseInt( editorConfig.postId, 10 ) || 0
	);
	const mcpAdapterActive = Boolean( editorConfig.mcpAdapterActive );
	const mcpToolPrefix =
		typeof editorConfig.mcpToolPrefix === 'string' &&
		editorConfig.mcpToolPrefix
			? editorConfig.mcpToolPrefix
			: 'baton_run_workflow_';
	const mcpToolName = postId > 0 ? `${ mcpToolPrefix }${ postId }` : '';
	const [ view, setView ] = useState( () => {
		const stored = readStoredView();
		if ( stored ) {
			return stored;
		}
		return 'stack' === initialMode ? 'stack' : 'node';
	} );
	const [ steps, setSteps ] = useState( () => {
		const s = initialDefinition?.steps;
		return s?.length
			? s.map( ( step ) => ( { ...step } ) )
			: [ defaultStep() ];
	} );
	const [ initialInput, setInitialInput ] = useState(
		initialDefinition?.initial_input &&
			typeof initialDefinition.initial_input === 'object'
			? initialDefinition.initial_input
			: {}
	);
	// Per-workflow opt-in external-execution surface map (B2/B3/B4): slugs
	// of the surfaces this workflow is exposed on (rest, cli, mcp).
	const [ surfaces, setSurfaces ] = useState( () =>
		Array.isArray( initialSurfaces )
			? initialSurfaces.filter( ( slug ) => typeof slug === 'string' )
			: []
	);
	const [ saving, setSaving ] = useState( false );
	const [ snackbar, setSnackbar ] = useState( null );
	const savedLayout =
		initialLayout && typeof initialLayout === 'object' ? initialLayout : {};

	// Last run report, delivered by the run panel (assets/admin-run.js
	// re-dispatches results as a window event so the bundled editor can
	// react without a shared build system). Held in the shell — not the
	// canvas — so badges survive view toggles.
	const [ runReport, setRunReport ] = useState( null );

	useEffect( () => {
		const handleRunReport = ( event ) =>
			setRunReport( event.detail || null );
		window.addEventListener( 'baton:run-report', handleRunReport );
		return () =>
			window.removeEventListener( 'baton:run-report', handleRunReport );
	}, [] );

	// The run endpoint executes the saved definition, so any step edit
	// after a run invalidates the badge positions.
	useEffect( () => {
		setRunReport( null );
	}, [ steps ] );

	const savingRef = useRef( false );
	const pendingSaveRef = useRef( null );

	const syncHiddenField = useCallback( () => {
		const hidden = document.getElementById( 'workflow_definition' );
		if ( ! hidden ) {
			return;
		}
		hidden.value = JSON.stringify(
			definitionFromSteps( steps, initialInput )
		);
	}, [ steps, initialInput ] );

	// B2: the surface map rides the save contract as its own hidden field,
	// seeded server-side and kept in sync so both save paths see it.
	const syncSurfacesField = useCallback( () => {
		const hidden = document.getElementById( 'baton_external_surfaces' );
		if ( ! hidden ) {
			return;
		}
		hidden.value = JSON.stringify( surfaces );
	}, [ surfaces ] );

	useEffect( () => {
		syncHiddenField();
		window.BatonEditorSync = syncHiddenField;
		return () => {
			delete window.BatonEditorSync;
		};
	}, [ syncHiddenField ] );

	useEffect( () => {
		syncSurfacesField();
	}, [ syncSurfacesField ] );

	const toggleSurface = useCallback( ( slug, checked ) => {
		setSurfaces( ( prev ) => {
			const base = Array.isArray( prev ) ? prev : [];
			if ( checked && ! base.includes( slug ) ) {
				return [ ...base, slug ];
			}
			return base.filter( ( value ) => value !== slug );
		} );
	}, [] );

	/**
	 * Save the workflow via the REST endpoint. When a modal is committing
	 * changes, pass closeModal; it runs after the modal's state update has
	 * flushed, so the serialized definition includes it.
	 *
	 * @param {{closeModal?: Function}} [options]
	 * @return {Promise<boolean>} Resolves true when saved.
	 */
	const saveWorkflow = useCallback(
		( { closeModal } = {} ) => {
			return new Promise( ( resolve ) => {
				if ( closeModal ) {
					pendingSaveRef.current = closeModal;
				}
				if ( savingRef.current ) {
					resolve( false );
					return;
				}

				const restRoot = editorConfig.restRoot;
				const restNonce = editorConfig.restNonce;
				if ( ! restRoot || ! restNonce ) {
					setSnackbar( {
						kind: 'error',
						text: __(
							'Save is unavailable in this editor session.',
							'baton'
						),
					} );
					resolve( false );
					return;
				}

				savingRef.current = true;
				setSaving( true );
				setSnackbar( null );

				// Modal commits are React state updates; yield a tick so they
				// (and the hidden-field sync effects) land before serializing.
				window.setTimeout( () => {
					const submitButton = document.getElementById( 'submit' );
					if ( submitButton ) {
						submitButton.classList.add( 'is-busy' );
						submitButton.disabled = true;
					}

					const title = readInputValue( 'workflow_title' ).trim();

					const finish = () => {
						savingRef.current = false;
						setSaving( false );
						if ( submitButton ) {
							submitButton.classList.remove( 'is-busy' );
							submitButton.disabled = false;
						}
					};

					if ( ! title ) {
						finish();
						setSnackbar( {
							kind: 'error',
							text: __(
								'Title is required — add one at the top, then save.',
								'baton'
							),
						} );
						resolve( false );
						return;
					}

					const definition = readInputValue( 'workflow_definition' );
					const layout = readInputValue( 'baton_editor_layout' );
					const surfacesJson = readInputValue(
						'baton_external_surfaces'
					);
					const excerpt = readInputValue( 'workflow_excerpt' );
					const workflowIdInput =
						document.getElementById( 'workflow_id' );
					const workflowId = workflowIdInput
						? parseInt( workflowIdInput.value, 10 ) || 0
						: parseInt( editorConfig.postId, 10 ) || 0;

					const payload = {
						workflow_title: title,
						workflow_excerpt: excerpt,
						// The hidden fields hold serialized JSON; the endpoint
						// accepts both the string and a decoded object.
						workflow_definition: definition,
						baton_editor_layout: layout,
						// B2: the (JSON) surface map; absence would keep the
						// stored map, and the field is always synced here.
						external_surfaces: surfacesJson,
						workflow_id: workflowId,
					};

					window
						.fetch( restRoot, {
							method: 'POST',
							headers: {
								'Content-Type': 'application/json',
								'X-WP-Nonce': restNonce,
							},
							body: JSON.stringify( payload ),
							credentials: 'same-origin',
						} )
						.then( ( response ) =>
							response.json().then( ( result ) => ( {
								ok: response.ok,
								result,
							} ) )
						)
						.then( ( { ok, result } ) => {
							finish();
							if ( ok ) {
								const newId = parseInt( result?.post_id, 10 );
								if ( newId > 0 ) {
									setPostId( newId );
									if ( workflowIdInput ) {
										workflowIdInput.value = String( newId );
									}
								}
								setSnackbar( {
									kind: 'success',
									text:
										result?.message ||
										__( 'Workflow saved.', 'baton' ),
								} );
								resolve( true );
							} else {
								setSnackbar( {
									kind: 'error',
									text:
										result?.message ||
										result?.data?.message ||
										__( 'Save failed.', 'baton' ),
								} );
								resolve( false );
							}
						} )
						.catch( () => {
							finish();
							setSnackbar( {
								kind: 'error',
								text: __( 'Save failed.', 'baton' ),
							} );
							resolve( false );
						} );
				}, 0 );
			} );
		},
		[ editorConfig.restRoot, editorConfig.restNonce, editorConfig.postId ]
	);

	const finishModalSave = useCallback( ( saved ) => {
		if ( ! saved ) {
			return;
		}
		const closeModal = pendingSaveRef.current;
		pendingSaveRef.current = null;
		if ( closeModal ) {
			window.requestAnimationFrame( () => closeModal() );
		}
	}, [] );

	const handleModalSave = useCallback(
		( closeModal ) => {
			saveWorkflow( { closeModal } ).then( finishModalSave );
		},
		[ saveWorkflow, finishModalSave ]
	);

	useEffect( () => {
		window.BatonEditorSave = saveWorkflow;
		return () => {
			delete window.BatonEditorSave;
		};
	}, [ saveWorkflow ] );

	// Intercept the classic form POST so saving happens over AJAX with no
	// page reload; the form POST remains the non-JS fallback.
	useEffect( () => {
		const form = document.getElementById( 'baton-form' );
		if ( ! form ) {
			return undefined;
		}
		const handleSubmit = ( event ) => {
			event.preventDefault();
			saveWorkflow();
		};
		form.addEventListener( 'submit', handleSubmit );
		return () => form.removeEventListener( 'submit', handleSubmit );
	}, [ saveWorkflow ] );

	useEffect( () => {
		if ( ! snackbar ) {
			return undefined;
		}
		const timeout = window.setTimeout( () => setSnackbar( null ), 6000 );
		return () => window.clearTimeout( timeout );
	}, [ snackbar ] );

	return (
		<div className="baton-editor baton-editor--shell">
			<div className="baton-editor__toolbar baton-editor__toolbar--view">
				{ SURFACE_CONTROLS.map( ( surface ) => (
					<CheckboxControl
						key={ surface.slug }
						className={ surface.className }
						label={ surface.label }
						help={ getSurfaceHelp( surface, {
							mcpAdapterActive,
							mcpToolName,
						} ) }
						checked={ surfaces.includes( surface.slug ) }
						onChange={ ( checked ) =>
							toggleSurface( surface.slug, checked )
						}
					/>
				) ) }
				<ToggleGroupControl
					label={ __( 'Editor view', 'baton' ) }
					hideLabelFromVision
					value={ view }
					onChange={ ( next ) => {
						setView( next );
						writeStoredView( next );
					} }
					className="baton-editor__view-toggle"
				>
					<ToggleGroupControlOption
						value="node"
						label={ __( 'Node canvas', 'baton' ) }
					/>
					<ToggleGroupControlOption
						value="stack"
						label={ __( 'Stack', 'baton' ) }
					/>
				</ToggleGroupControl>
			</div>

			{ 'node' === view ? (
				<NodeView
					abilities={ abilities }
					steps={ steps }
					savedLayout={ savedLayout }
					initialInput={ initialInput }
					saving={ saving }
					runReport={ runReport }
					onSave={ handleModalSave }
					onUpdateStep={ ( index, step ) =>
						setSteps( ( prev ) =>
							prev.map( ( s, i ) =>
								i === index ? { ...s, ...step } : s
							)
						)
					}
					onAddStep={ () =>
						setSteps( ( prev ) => [ ...prev, defaultStep() ] )
					}
					onInsertStep={ ( index ) =>
						setSteps( ( prev ) => [
							...prev.slice( 0, index ),
							defaultStep(),
							...prev.slice( index ),
						] )
					}
					onRemoveStep={ ( index ) =>
						setSteps( ( prev ) => {
							if ( prev.length <= 1 ) {
								return [ defaultStep() ];
							}
							return prev.filter( ( _, i ) => i !== index );
						} )
					}
					onInitialInputChange={ setInitialInput }
				/>
			) : (
				<WorkflowEditor
					abilities={ abilities }
					steps={ steps }
					setSteps={ setSteps }
					initialInput={ initialInput }
					saving={ saving }
					onSave={ handleModalSave }
					onInitialInputChange={ setInitialInput }
				/>
			) }

			{ snackbar && (
				<div className="baton-snackbar-zone">
					<Snackbar
						explicitDismiss={ 'error' === snackbar.kind }
						onDismiss={ () => setSnackbar( null ) }
						className={
							'error' === snackbar.kind
								? 'baton-snackbar--error'
								: 'baton-snackbar--success'
						}
					>
						{ snackbar.text }
					</Snackbar>
				</div>
			) }
		</div>
	);
}
