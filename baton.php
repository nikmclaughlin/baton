<?php
/**
 * Plugin Name:       Baton
 * Description:       Create and run admin workflows from registered WordPress Abilities API abilities.
 * Version:           0.10.0-alpha
 * Requires at least: 6.9
 * Requires PHP:      7.4
 * Author:            Nik McLaughlin
 * Plugin URI:        https://github.com/nikmclaughlin/baton
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       baton
 * Domain Path:       /languages
 *
 * @package Baton
 */

declare( strict_types=1 );

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'BATON_VERSION', '0.10.0-alpha' );
define( 'BATON_FILE', __FILE__ );
define( 'BATON_DIR', plugin_dir_path( __FILE__ ) );
define( 'BATON_URL', plugin_dir_url( __FILE__ ) );

spl_autoload_register(
	static function ( string $class_name ): void {
		static $classmap = array(
			'Baton_Input_Sanitizer'     => 'includes/class-input-sanitizer.php',
			'Baton_Schema_Paths'        => 'includes/class-schema-paths.php',
			'Baton_Ability_Catalog'     => 'includes/class-ability-catalog.php',
			'Baton_Input_Mapper'        => 'includes/class-input-mapper.php',
			'Baton_Workflow_Graph'      => 'includes/class-workflow-graph.php',
			'Baton_Workflow_CPT'        => 'includes/class-workflow-cpt.php',
			'Baton_Workflow_Runner'     => 'includes/class-workflow-runner.php',
			'Baton_Workflow_Abilities'  => 'includes/class-workflow-abilities.php',
			'Baton_External_Execution'  => 'includes/class-external-execution.php',
			'Baton_Saved_Values'        => 'includes/class-saved-values.php',
			'Baton_Utility_Abilities'   => 'includes/class-utility-abilities.php',
			'Baton_Save_Output_Ability' => 'includes/class-save-output-ability.php',
			'Baton_Save_State_Ability'  => 'includes/class-save-state-ability.php',
			'Baton_Load_Output_Ability' => 'includes/class-load-output-ability.php',
			'Baton_Log_Ability'         => 'includes/class-log-ability.php',
			'Baton_Telemetry'           => 'includes/class-telemetry.php',
			'Baton_Workflow_List_Table' => 'includes/admin/class-workflow-list-table.php',
			'Baton_Admin'               => 'includes/admin/class-admin.php',
			'Baton_Run_Viewer'          => 'includes/admin/class-run-viewer.php',
			'Baton_Migration_Notice'    => 'includes/admin/class-migration-notice.php',
			'Baton_Telemetry_Notice'    => 'includes/admin/class-telemetry-notice.php',
			'Baton_Rest_Controller'     => 'includes/class-rest-controller.php',
			'Baton_Mcp_Integration'     => 'includes/class-mcp-integration.php',
			'Baton_CLI'                 => 'includes/class-cli.php',
			'Baton_Plugin'              => 'includes/class-plugin.php',
		);

		if ( isset( $classmap[ $class_name ] ) ) {
			require_once BATON_DIR . $classmap[ $class_name ];
		}
	}
);

register_activation_hook( BATON_FILE, array( 'Baton_Plugin', 'activate' ) );
register_deactivation_hook( BATON_FILE, array( 'Baton_Plugin', 'deactivate' ) );

Baton_Plugin::instance();
