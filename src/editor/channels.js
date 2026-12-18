/**
 * Declarative built-in external-execution channel registrations (REST, WP-CLI, MCP).
 *
 * Each channel registers through the Studio channel registry so the Workflow
 * Inspector renders uniform toggle cards with actionable copy snippets, and
 * future Pro channels (Webhooks, Cron Schedules, Hook Triggers) use the exact
 * same descriptor contract.
 */

import { __, sprintf } from '@wordpress/i18n';
import { registerChannel } from './extensions';

let registered = false;

/**
 * Register Baton's built-in REST, WP-CLI, and MCP channel descriptors.
 * Safe to call multiple times (idempotent).
 */
export function registerBuiltInChannels() {
	if ( registered ) {
		return;
	}
	registered = true;

	registerChannel( {
		slug: 'rest',
		order: 10,
		label: __( 'REST API', 'baton' ),
		badgeLabel: 'REST',
		description: () =>
			__(
				'Serve over the core Abilities REST route. Execution requires admin authentication (application passwords supported); while exposed, schemas are visible to logged-in users.',
				'baton'
			),
		snippetLabel: () => __( 'Run endpoint', 'baton' ),
		snippet: ( { postId, abilitySlug, abilitiesRestBase } ) => {
			if ( ! postId || ! abilitySlug ) {
				return '';
			}
			const base =
				abilitiesRestBase || '/wp-json/wp-abilities/v1/abilities/';
			return `POST ${ base }${ abilitySlug }/run`;
		},
		statusNote: ( { postId } ) =>
			! postId
				? __(
						'Save the workflow to generate its REST endpoint.',
						'baton'
				  )
				: null,
	} );

	registerChannel( {
		slug: 'cli',
		order: 20,
		label: __( 'WP-CLI', 'baton' ),
		badgeLabel: 'CLI',
		description: () =>
			__(
				'List and execute via wp baton commands in admin context. Every CLI run is logged.',
				'baton'
			),
		snippetLabel: () => __( 'CLI command', 'baton' ),
		snippet: ( { postId } ) => ( postId ? `wp baton run ${ postId }` : '' ),
		statusNote: ( { postId } ) =>
			! postId
				? __(
						'Save the workflow to get its WP-CLI workflow ID.',
						'baton'
				  )
				: null,
	} );

	registerChannel( {
		slug: 'mcp',
		order: 30,
		label: __( 'MCP Tool', 'baton' ),
		badgeLabel: 'MCP',
		description: ( { mcpAdapterActive, mcpToolName } ) => {
			if ( ! mcpAdapterActive ) {
				return __(
					'Expose as a dedicated MCP tool on the WordPress MCP Adapter default server once the adapter plugin is activated (admin-only listing & execution).',
					'baton'
				);
			}
			if ( mcpToolName ) {
				return sprintf(
					/* translators: %s: MCP tool name (e.g. baton_run_workflow_42) */
					__(
						'Expose as the MCP tool %s on the WordPress MCP Adapter default server (admin Application Password required for listing & execution).',
						'baton'
					),
					mcpToolName
				);
			}
			return __(
				'Expose as an MCP tool on the WordPress MCP Adapter default server (admin Application Password required for listing & execution).',
				'baton'
			);
		},
		snippetLabel: () => __( 'MCP tool name', 'baton' ),
		snippet: ( { mcpToolName } ) => mcpToolName || '',
		snippets: ( { mcpAdapterActive, mcpEndpointUrl, mcpToolName } ) => {
			const items = [];
			if ( mcpAdapterActive && mcpEndpointUrl ) {
				items.push( {
					label: __( 'MCP server URL', 'baton' ),
					value: mcpEndpointUrl,
				} );
			}
			if ( mcpToolName ) {
				items.push( {
					label: __( 'MCP tool name', 'baton' ),
					value: mcpToolName,
				} );
			}
			return items;
		},
		statusNote: ( { mcpAdapterActive, postId } ) => {
			if ( ! mcpAdapterActive ) {
				return {
					tone: 'warning',
					text: __(
						'WordPress MCP Adapter is inactive — setting will take effect when activated.',
						'baton'
					),
				};
			}
			if ( ! postId ) {
				return __(
					'Save the workflow to assign its MCP tool name.',
					'baton'
				);
			}
			return null;
		},
	} );
}
