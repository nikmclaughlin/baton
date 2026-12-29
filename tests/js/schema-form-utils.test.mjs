import test from 'node:test';
import assert from 'node:assert/strict';

import {
	buildAbilityTargetTree,
	buildDataFilterSourceTree,
	buildTokenTree,
	canAutoFixLoopMismatch,
	canUseFormMode,
	classifyField,
	extractObjectPaths,
	extractRunLoopFailureDiagnostics,
	filterTokenTree,
	findLoopMismatchedDownstreamRefs,
	findLoopMismatchesForStep,
	findWireForPath,
	formatFieldLabel,
	getAncestorNodeIdsForPath,
	getFieldDefault,
	getLoopPathMismatch,
	getRequiredObjectPaths,
	getTemplateTokenCatalog,
	getVisibleProperties,
	hasDescendantWire,
	hasTemplateTokens,
	hasTreePath,
	insertTemplateToken,
	isFieldOverriddenByWire,
	isFormCompatibleObjectValue,
	isMultilineStringHint,
	isTemplatableStringField,
	removePathKey,
	rewriteDownstreamLoopReferences,
	rewritePathForLoopMismatch,
	sanitizeCustomFieldPath,
	setPathValue,
	validateStepInputs,
} from '../../src/editor/schema-form-utils.js';

const contentQueryAbility = {
	slug: 'core/content-query',
	input_is_scalar: false,
	input_schema: {
		type: 'object',
		required: [ 'where' ],
		properties: {
			where: {
				type: 'object',
				required: [ 'type' ],
				properties: {
					type: {
						type: 'string',
						enum: [ 'post', 'page' ],
						description: 'Post type slug.',
					},
					status: {
						type: 'string',
						enum: [ 'publish', 'draft' ],
					},
					search: { type: 'string' },
				},
			},
			per_page: {
				type: 'integer',
				minimum: 1,
				maximum: 100,
				default: 10,
			},
			include_meta: { type: 'boolean' },
			tags: {
				type: 'array',
				items: { type: 'string' },
			},
			statuses: {
				type: 'array',
				items: {
					type: 'string',
					enum: [ 'publish', 'draft', 'pending' ],
				},
			},
			ids: {
				type: 'array',
				items: { type: 'integer', minimum: 1 },
			},
			advanced: {
				oneOf: [ { type: 'string' }, { type: 'object' } ],
			},
		},
	},
};

test( 'excludes x-baton context properties from visible fields and validation', () => {
	const utilityAbility = {
		slug: 'baton/save-output',
		input_is_scalar: false,
		input_schema: {
			type: 'object',
			required: [ 'label', 'run_id' ],
			properties: {
				label: { type: 'string' },
				value: {
					type: [
						'string',
						'integer',
						'number',
						'boolean',
						'array',
						'object',
						'null',
					],
				},
				run_id: { type: 'string', 'x-baton': 'context' },
				workflow_id: { type: 'integer', 'x-baton': 'context' },
				step_id: { type: 'string', 'x-baton': 'context' },
			},
		},
	};

	const visible = getVisibleProperties( utilityAbility.input_schema );
	assert.deepEqual(
		visible.map( ( p ) => p.key ),
		[ 'label', 'value' ]
	);

	// Even if run_id were in `required`, it is excluded from validation.
	const validation = validateStepInputs(
		{ input: { label: 'summary' }, input_mappings: [] },
		utilityAbility,
		0
	);
	assert.equal( validation.isValid, true );
	assert.deepEqual( validation.missing, [] );

	// Mixed-type `value` classifies to per-field JSON fallback.
	assert.equal(
		classifyField( utilityAbility.input_schema.properties.value ).kind,
		'json'
	);
} );

test( 'canUseFormMode detects structured object, scalar, and freeform schemas', () => {
	assert.equal( canUseFormMode( contentQueryAbility ), true );
	assert.equal(
		canUseFormMode( {
			slug: 'test/scalar',
			input_is_scalar: true,
			input_schema: { type: 'string' },
		} ),
		true
	);
	assert.equal(
		canUseFormMode( {
			slug: 'baton-test/echo',
			input_is_scalar: false,
			input_schema: { type: 'object', additionalProperties: true },
		} ),
		false
	);
} );

test( 'classifyField maps JSON Schema types to WP-native controls', () => {
	const props = contentQueryAbility.input_schema.properties;
	assert.equal( classifyField( props.where ).kind, 'object' );
	assert.equal( classifyField( props.where.properties.type ).kind, 'enum' );
	assert.equal( classifyField( props.include_meta ).kind, 'boolean' );

	const perPage = classifyField( props.per_page );
	assert.equal( perPage.kind, 'integer' );
	assert.equal( perPage.minimum, 1 );
	assert.equal( perPage.maximum, 100 );

	const tags = classifyField( props.tags );
	assert.equal( tags.kind, 'array-tokens' );
	assert.equal( tags.itemType, 'string' );

	const statuses = classifyField( props.statuses );
	assert.equal( statuses.kind, 'array-tokens' );
	assert.equal( statuses.itemType, 'enum' );
	assert.deepEqual( statuses.suggestions, [ 'publish', 'draft', 'pending' ] );

	const ids = classifyField( props.ids );
	assert.equal( ids.kind, 'array-numbers' );
	assert.equal( ids.itemType, 'integer' );

	assert.equal( classifyField( props.advanced ).kind, 'json' );
	assert.equal(
		classifyField( { type: 'object', additionalProperties: true } ).kind,
		'json'
	);
	assert.equal(
		classifyField( { type: 'string' }, 'message' ).multiline,
		true
	);
	assert.equal(
		classifyField( { type: 'string' }, 'slug' ).multiline,
		false
	);
} );

test( 'setPathValue and removePathKey preserve sibling and extra keys losslessly', () => {
	const initial = {
		customExtra: 42,
		where: { type: 'post', status: 'draft' },
	};
	const updated = setPathValue( initial, 'where.status', 'publish' );
	assert.deepEqual( updated, {
		customExtra: 42,
		where: { type: 'post', status: 'publish' },
	} );
	// Original object untouched.
	assert.equal( initial.where.status, 'draft' );

	// Removing optional sibling preserves parent & extra keys.
	const requiredContainers = getRequiredObjectPaths(
		contentQueryAbility.input_schema
	);
	const afterRemove = removePathKey(
		updated,
		'where.status',
		requiredContainers
	);
	assert.deepEqual( afterRemove, {
		customExtra: 42,
		where: { type: 'post' },
	} );

	// Removing last field in an optional nested object prunes the empty parent.
	const withOptionalObj = {
		customExtra: 1,
		pagination: { page: 2 },
	};
	const afterOptionalPrune = removePathKey(
		withOptionalObj,
		'pagination.page',
		new Set()
	);
	assert.deepEqual( afterOptionalPrune, { customExtra: 1 } );
} );

test( 'validateStepInputs flags missing nested required fields (where.type)', () => {
	const emptyStep = { input: {}, input_mappings: [] };
	const res = validateStepInputs( emptyStep, contentQueryAbility, 0 );
	assert.equal( res.isValid, false );
	assert.deepEqual(
		res.missing.map( ( m ) => m.path ),
		[ 'where.type' ]
	);

	// Satisfied statically.
	const filledStep = {
		input: { where: { type: 'post' }, per_page: 25 },
		input_mappings: [],
	};
	const filledRes = validateStepInputs( filledStep, contentQueryAbility, 0 );
	assert.equal( filledRes.isValid, true );
	assert.deepEqual( filledRes.missing, [] );

	// Constraint violation on numeric minimum.
	const badMinStep = {
		input: { where: { type: 'post' }, per_page: 0 },
		input_mappings: [],
	};
	const badMinRes = validateStepInputs( badMinStep, contentQueryAbility, 0 );
	assert.equal( badMinRes.isValid, true );
	assert.deepEqual( badMinRes.constraintIssues.per_page, {
		kind: 'minimum',
		limit: 1,
	} );
} );

test( 'validateStepInputs honors incoming Data Filter wires (exact and ancestor)', () => {
	// Exact wire from Step 1 into Step 2's where.type.
	const wiredLeafStep = {
		input: {},
		input_mappings: [
			{ source: 'previous', path: 'post_type', target: 'where.type' },
		],
	};
	const resLeaf = validateStepInputs( wiredLeafStep, contentQueryAbility, 1 );
	assert.equal( resLeaf.isValid, true );
	assert.deepEqual( resLeaf.missing, [] );
	assert.equal( resLeaf.wired[ 'where.type' ].sourceKind, 'previous' );
	assert.equal( resLeaf.wired[ 'where.type' ].upstreamStepNumber, 1 );

	// Ancestor wire from Workflow Input into Step 1's `where` object.
	const wiredParentStep = {
		input: {},
		input_mappings: [
			{ source: 'initial', path: 'query_where', target: 'where' },
		],
	};
	const resParent = validateStepInputs(
		wiredParentStep,
		contentQueryAbility,
		0
	);
	assert.equal( resParent.isValid, true );
	assert.equal( resParent.wired.where.sourceKind, 'initial' );
	assert.equal( resParent.wired[ 'where.type' ].viaAncestor, 'where' );
} );

test( 'validateStepInputs validates nested required fields inside optional objects when active', () => {
	const optionalWhereAbility = {
		slug: 'test/optional-where',
		input_is_scalar: false,
		input_schema: {
			type: 'object',
			properties: {
				where: {
					type: 'object',
					required: [ 'type' ],
					properties: {
						type: { type: 'string' },
						status: { type: 'string' },
					},
				},
			},
		},
	};

	// Omitted entirely -> valid.
	const omitted = validateStepInputs(
		{ input: {}, input_mappings: [] },
		optionalWhereAbility,
		0
	);
	assert.equal( omitted.isValid, true );

	// Present with only sibling `status` -> `where.type` is required!
	const partialStatic = validateStepInputs(
		{ input: { where: { status: 'publish' } }, input_mappings: [] },
		optionalWhereAbility,
		0
	);
	assert.equal( partialStatic.isValid, false );
	assert.deepEqual(
		partialStatic.missing.map( ( m ) => m.path ),
		[ 'where.type' ]
	);

	// Sibling `where.status` wired -> `where` will exist at runtime, so `where.type` is missing!
	const partialWired = validateStepInputs(
		{
			input: {},
			input_mappings: [
				{ source: 'initial', path: 'st', target: 'where.status' },
			],
		},
		optionalWhereAbility,
		0
	);
	assert.equal( partialWired.isValid, false );
	assert.deepEqual(
		partialWired.missing.map( ( m ) => m.path ),
		[ 'where.type' ]
	);
} );

test( 'getFieldDefault honors default, enum, minimum, and nested required objects', () => {
	const props = contentQueryAbility.input_schema.properties;
	assert.equal( getFieldDefault( props.per_page ), 10 );
	assert.equal( getFieldDefault( props.include_meta ), false );
	assert.deepEqual( getFieldDefault( props.where ), { type: 'post' } );
} );

test( 'validateStepInputs flags empty format-constrained strings and empty minItems arrays', () => {
	const ordersQueryAbility = {
		slug: 'woocommerce/orders-query',
		input_is_scalar: false,
		input_schema: {
			type: 'object',
			properties: {
				billing_email: { type: 'string', format: 'email' },
				date_after: { type: 'string', format: 'date-time' },
				include: {
					type: 'array',
					minItems: 1,
					items: { type: 'integer', minimum: 1 },
				},
			},
		},
	};

	const emptyObjectRes = validateStepInputs(
		{ input: {}, input_mappings: [] },
		ordersQueryAbility,
		1
	);
	assert.equal( emptyObjectRes.isValid, true );
	assert.deepEqual( emptyObjectRes.constraintIssues, {} );

	const stalePlaceholdersRes = validateStepInputs(
		{
			input: { billing_email: '', date_after: '', include: [] },
			input_mappings: [],
		},
		ordersQueryAbility,
		1
	);
	assert.deepEqual( stalePlaceholdersRes.constraintIssues.billing_email, {
		kind: 'empty_format',
		format: 'email',
	} );
	assert.deepEqual( stalePlaceholdersRes.constraintIssues.date_after, {
		kind: 'empty_format',
		format: 'date-time',
	} );
	assert.deepEqual( stalePlaceholdersRes.constraintIssues.include, {
		kind: 'minItems',
		limit: 1,
	} );
} );

test( 'isFormCompatibleObjectValue treats PHP empty-array serialization ([]) as empty object', () => {
	assert.equal( isFormCompatibleObjectValue( undefined ), true );
	assert.equal( isFormCompatibleObjectValue( null ), true );
	assert.equal( isFormCompatibleObjectValue( {} ), true );
	assert.equal( isFormCompatibleObjectValue( { customer_id: 1 } ), true );
	assert.equal( isFormCompatibleObjectValue( [] ), true );
	assert.equal( isFormCompatibleObjectValue( [ 1, 2 ] ), false );
	assert.equal( isFormCompatibleObjectValue( 'scalar' ), false );
} );

test( 'hasTemplateTokens detects unescaped Baton tokens and ignores non-Baton or escaped braces', () => {
	assert.equal( hasTemplateTokens( 'Order #{{previous.order.id}}' ), true );
	assert.equal( hasTemplateTokens( '{{initial.customer_email}}' ), true );
	assert.equal( hasTemplateTokens( '{{steps.fetch_order.id}}' ), true );
	assert.equal( hasTemplateTokens( '{{ previous.order_number }}' ), true );
	assert.equal( hasTemplateTokens( '{{customer_name}}' ), false );
	assert.equal( hasTemplateTokens( '\\{{previous.order.id}}' ), false );
	assert.equal(
		hasTemplateTokens( '\\{{previous.foo}} and {{initial.bar}}' ),
		true
	);
	assert.equal( hasTemplateTokens( '' ), false );
	assert.equal( hasTemplateTokens( 42 ), false );
} );

test( 'isTemplatableStringField includes freeform strings and excludes enum, const, context, and non-strings', () => {
	const freeform = { type: 'string' };
	assert.equal(
		isTemplatableStringField( freeform, classifyField( freeform ) ),
		true
	);

	const formatted = { type: 'string', format: 'email' };
	assert.equal(
		isTemplatableStringField( formatted, classifyField( formatted ) ),
		true
	);

	const enumProp = { type: 'string', enum: [ 'publish', 'draft' ] };
	assert.equal(
		isTemplatableStringField( enumProp, classifyField( enumProp ) ),
		false
	);

	const constProp = { type: 'string', const: 'fixed' };
	assert.equal(
		isTemplatableStringField( constProp, classifyField( constProp ) ),
		false
	);

	const ctxProp = { type: 'string', 'x-baton': 'context' };
	assert.equal(
		isTemplatableStringField( ctxProp, classifyField( ctxProp ) ),
		false
	);

	const intProp = { type: 'integer' };
	assert.equal(
		isTemplatableStringField( intProp, classifyField( intProp ) ),
		false
	);
} );

test( 'extractObjectPaths extracts flat, nested, and array-of-object paths from initialInput', () => {
	const paths = extractObjectPaths( {
		order_id: 123,
		customer: { name: 'Ada', email: 'ada@example.com' },
		items: [ { sku: 'A1' } ],
	} );

	assert.deepEqual(
		paths.map( ( p ) => p.path ),
		[
			'order_id',
			'customer',
			'customer.name',
			'customer.email',
			'items',
			'items.0.sku',
			'items.*.sku',
		]
	);
} );

test( 'getTemplateTokenCatalog builds previous, steps.<id> fan-in, and initial token groups', () => {
	const abilities = [
		{
			slug: 'shop/get-order',
			label: 'Get Order',
			output_paths: [
				{ value: 'order.id', label: 'order.id', type: 'integer' },
				{
					value: 'order.customer.name',
					label: 'order.customer.name',
					type: 'string',
				},
			],
		},
		{
			slug: 'shop/get-shipping',
			label: 'Get Shipping',
			output_paths: [
				{ value: 'carrier', label: 'carrier', type: 'string' },
			],
		},
		{
			slug: 'baton/log',
			label: 'Log entry',
			output_paths: [],
		},
	];

	// Linear single-parent workflow -> {{previous.*}} + {{initial.*}}.
	const linearCatalog = getTemplateTokenCatalog( {
		stepIndex: 1,
		steps: [
			{ id: 's1', ability: 'shop/get-order' },
			{ id: 's2', ability: 'baton/log' },
		],
		edges: [
			{ source: 'input', target: 's1' },
			{ source: 's1', target: 's2' },
		],
		abilities,
		initialInput: { actor: 'admin' },
	} );

	assert.equal( linearCatalog.groups.length, 2 );
	assert.equal( linearCatalog.groups[ 0 ].sourcePrefix, 'previous' );
	assert.deepEqual(
		linearCatalog.groups[ 0 ].items.map( ( i ) => i.token ),
		[ '{{previous.order.id}}', '{{previous.order.customer.name}}' ]
	);
	assert.equal( linearCatalog.groups[ 1 ].sourcePrefix, 'initial' );
	assert.deepEqual(
		linearCatalog.groups[ 1 ].items.map( ( i ) => i.token ),
		[ '{{initial.actor}}' ]
	);

	// Multi-parent DAG fan-in -> {{steps.<id>.*}} per parent + {{initial.*}}.
	const fanInCatalog = getTemplateTokenCatalog( {
		stepIndex: 2,
		steps: [
			{ id: 'ord', ability: 'shop/get-order' },
			{ id: 'ship', ability: 'shop/get-shipping' },
			{ id: 'log', ability: 'baton/log' },
		],
		edges: [
			{ source: 'input', target: 'ord' },
			{ source: 'input', target: 'ship' },
			{ source: 'ord', target: 'log' },
			{ source: 'ship', target: 'log' },
		],
		abilities,
		initialInput: {},
	} );

	assert.equal( fanInCatalog.groups.length, 2 );
	assert.equal( fanInCatalog.groups[ 0 ].sourcePrefix, 'steps.ord' );
	assert.equal(
		fanInCatalog.groups[ 0 ].items[ 0 ].token,
		'{{steps.ord.order.id}}'
	);
	assert.equal( fanInCatalog.groups[ 1 ].sourcePrefix, 'steps.ship' );
	assert.equal(
		fanInCatalog.groups[ 1 ].items[ 0 ].token,
		'{{steps.ship.carrier}}'
	);
} );

test( 'insertTemplateToken inserts at cursor, replaces selection, and appends by default', () => {
	assert.deepEqual(
		insertTemplateToken( 'Order # placed', '{{previous.id}}', 7, 7 ),
		{ value: 'Order #{{previous.id}} placed', cursor: 22 }
	);

	assert.deepEqual(
		insertTemplateToken( 'Order #XXX placed', '{{previous.id}}', 7, 10 ),
		{ value: 'Order #{{previous.id}} placed', cursor: 22 }
	);

	assert.deepEqual( insertTemplateToken( 'Hi ', '{{initial.name}}' ), {
		value: 'Hi {{initial.name}}',
		cursor: 19,
	} );
} );

test( 'validateStepInputs treats strings containing valid template tokens as populated', () => {
	const logAbility = {
		slug: 'baton/log',
		input_is_scalar: false,
		input_schema: {
			type: 'object',
			required: [ 'message' ],
			properties: {
				message: { type: 'string' },
				recipient: { type: 'string', format: 'email' },
			},
		},
	};

	const templatedStep = {
		input: {
			message: '{{previous.order.id}}',
			recipient: '{{previous.order.customer.email}}',
		},
		input_mappings: [],
	};

	const res = validateStepInputs( templatedStep, logAbility, 1 );
	assert.equal( res.isValid, true );
	assert.deepEqual( res.missing, [] );
	assert.deepEqual( res.constraintIssues, {} );
	assert.equal( res.templated.message, true );
	assert.equal( res.templated.recipient, true );
} );

test( 'buildTokenTree nests objects, hoists sole wildcard array wrappers, and filters recursively', () => {
	const items = [
		{
			path: 'orders',
			token: '{{previous.orders}}',
			label: 'orders',
			type: 'array',
		},
		{
			path: 'orders.*',
			token: '{{previous.orders.*}}',
			label: 'orders.*',
			type: 'array',
		},
		{
			path: 'orders.*.id',
			token: '{{previous.orders.*.id}}',
			label: 'orders.*.id',
			type: 'integer',
		},
		{
			path: 'orders.*.billing',
			token: '{{previous.orders.*.billing}}',
			label: 'orders.*.billing',
			type: 'object',
		},
		{
			path: 'orders.*.billing.email',
			token: '{{previous.orders.*.billing.email}}',
			label: 'orders.*.billing.email',
			type: 'string',
		},
		{
			path: 'orders.*.billing.first_name',
			token: '{{previous.orders.*.billing.first_name}}',
			label: 'orders.*.billing.first_name',
			type: 'string',
		},
		{
			path: 'total',
			token: '{{previous.total}}',
			label: 'total',
			type: 'integer',
		},
	];

	const tree = buildTokenTree( items, 'previous' );
	assert.deepEqual(
		tree.map( ( n ) => n.key ),
		[ 'orders', 'total' ]
	);

	// Sole `*` wrapper is hoisted so `orders` expands directly into `id` & `billing`.
	const ordersNode = tree[ 0 ];
	assert.equal( ordersNode.type, 'array' );
	assert.equal( ordersNode.token, '{{previous.orders}}' );
	assert.equal( ordersNode.leafCount, 3 );
	assert.deepEqual(
		ordersNode.children.map( ( c ) => c.key ),
		[ 'id', 'billing' ]
	);
	assert.equal( ordersNode.children[ 0 ].token, '{{previous.orders.*.id}}' );

	const billingNode = ordersNode.children[ 1 ];
	assert.equal( billingNode.leafCount, 2 );
	assert.deepEqual(
		billingNode.children.map( ( c ) => c.token ),
		[
			'{{previous.orders.*.billing.email}}',
			'{{previous.orders.*.billing.first_name}}',
		]
	);

	// Filtering for `email` keeps only the orders -> billing -> email path.
	const filtered = filterTokenTree( tree, 'email' );
	assert.deepEqual(
		filtered.map( ( n ) => n.key ),
		[ 'orders' ]
	);
	assert.deepEqual(
		filtered[ 0 ].children.map( ( n ) => n.key ),
		[ 'billing' ]
	);
	assert.deepEqual(
		filtered[ 0 ].children[ 0 ].children.map( ( n ) => n.key ),
		[ 'email' ]
	);
} );

test( 'getTemplateTokenCatalog includes earlier upstream ancestors as collapsed steps.<id> sections', () => {
	const abilities = [
		{
			slug: 'core/get-user-info',
			label: 'Get User Information',
			output_paths: [
				{ value: 'id', label: 'id', type: 'integer' },
				{ value: 'name', label: 'name', type: 'string' },
			],
		},
		{
			slug: 'woocommerce/orders-query',
			label: 'Query orders',
			output_paths: [
				{ value: 'total', label: 'total', type: 'integer' },
			],
		},
		{
			slug: 'baton/log',
			label: 'Log entry',
			output_paths: [],
		},
	];

	const catalog = getTemplateTokenCatalog( {
		stepIndex: 2,
		steps: [
			{ id: 'user_step', ability: 'core/get-user-info' },
			{ id: 'orders_step', ability: 'woocommerce/orders-query' },
			{ id: 'log_step', ability: 'baton/log' },
		],
		edges: [
			{ source: 'input', target: 'user_step' },
			{ source: 'user_step', target: 'orders_step' },
			{ source: 'orders_step', target: 'log_step' },
		],
		abilities,
		initialInput: {},
	} );

	assert.equal( catalog.groups.length, 2 );
	// Direct parent is open by default with `previous` prefix.
	assert.equal( catalog.groups[ 0 ].sourcePrefix, 'previous' );
	assert.equal( catalog.groups[ 0 ].defaultOpen, true );
	assert.equal( catalog.groups[ 0 ].tree[ 0 ].token, '{{previous.total}}' );

	// Earlier ancestor (Step 1) is collapsed by default with `steps.user_step` prefix.
	assert.equal( catalog.groups[ 1 ].sourcePrefix, 'steps.user_step' );
	assert.equal( catalog.groups[ 1 ].defaultOpen, false );
	assert.deepEqual(
		catalog.groups[ 1 ].tree.map( ( n ) => n.token ),
		[ '{{steps.user_step.id}}', '{{steps.user_step.name}}' ]
	);

	// Custom-path source options pair readable step labels with internal prefixes.
	assert.deepEqual( catalog.sources, [
		{ prefix: 'previous', label: 'Previous · Step 2 · Query orders' },
		{
			prefix: 'steps.user_step',
			label: 'Step 1 · Get User Information',
		},
		{ prefix: 'initial', label: 'Workflow input' },
	] );
} );

test( 'isFieldOverriddenByWire flags non-empty static/templated object fields wired by a Data Filter', () => {
	const wire = {
		target: 'message',
		sourceKind: 'step',
		upstreamStepNumber: 2,
		sourcePath: 'total',
	};

	// Templated string + Data Filter wire -> overridden.
	assert.equal(
		isFieldOverriddenByWire( {
			value: 'Total: {{previous.total}}',
			hasKey: true,
			wire,
		} ),
		true
	);

	// Plain static string + Data Filter wire -> overridden.
	assert.equal(
		isFieldOverriddenByWire( {
			value: 'Static fallback',
			hasKey: true,
			wire,
		} ),
		true
	);

	// Empty placeholder string on a wired field -> NOT overridden.
	assert.equal(
		isFieldOverriddenByWire( {
			value: '',
			hasKey: true,
			wire,
		} ),
		false
	);

	// Unwired field -> NOT overridden.
	assert.equal(
		isFieldOverriddenByWire( {
			value: 'Total: {{previous.total}}',
			hasKey: true,
			wire: null,
		} ),
		false
	);

	// Legacy use_previous_output (static wins) -> NOT overridden.
	assert.equal(
		isFieldOverriddenByWire( {
			value: 'Total: {{previous.total}}',
			hasKey: true,
			wire: { ...wire, isLegacyPrevious: true },
		} ),
		false
	);

	// Scalar ability (static scalar wins over mapping) -> NOT overridden.
	assert.equal(
		isFieldOverriddenByWire( {
			value: 'Total: {{previous.total}}',
			hasKey: true,
			wire,
			isScalar: true,
		} ),
		false
	);
} );

test( 'buildDataFilterSourceTree surfaces live initialInput paths, structured outputs, and looped 0.*/ *.* prefixes', () => {
	// 1. Workflow input (initialInput) -> live collapsible tree.
	const initialResult = buildDataFilterSourceTree( {
		isInitialSource: true,
		initialInput: {
			order_id: 42,
			customer: { email: 'ada@example.com', name: 'Ada' },
			items: [ { sku: 'ABC' } ],
		},
	} );
	assert.deepEqual(
		initialResult.tree.map( ( n ) => n.key ),
		[ 'order_id', 'customer', 'items' ]
	);
	assert.equal( initialResult.tree[ 0 ].path, 'order_id' );
	assert.equal( initialResult.tree[ 0 ].token, 'order_id' );
	assert.equal( initialResult.tree[ 1 ].leafCount, 2 );
	assert.deepEqual(
		initialResult.tree[ 1 ].children.map( ( c ) => c.path ),
		[ 'customer.email', 'customer.name' ]
	);
	// Array of objects exposes both First item (0) and Each item (*).
	assert.deepEqual(
		initialResult.tree[ 2 ].children.map( ( c ) => c.key ),
		[ '0', '*' ]
	);

	// Empty initialInput -> empty tree (triggers auto-expanded Custom path).
	const emptyInitial = buildDataFilterSourceTree( {
		isInitialSource: true,
		initialInput: {},
	} );
	assert.deepEqual( emptyInitial.tree, [] );
	assert.equal( emptyInitial.totalItems, 0 );

	// 2. Structured upstream ability with wildcard array hoisting.
	const ordersAbility = {
		slug: 'woocommerce/orders-query',
		source_selectable: true,
		output_paths: [
			{ value: 'orders', label: 'orders', type: 'array' },
			{ value: 'orders.*', label: 'orders.*', type: 'array' },
			{ value: 'orders.*.id', label: 'orders.*.id', type: 'integer' },
			{
				value: 'orders.*.billing',
				label: 'orders.*.billing',
				type: 'object',
			},
			{
				value: 'orders.*.billing.email',
				label: 'orders.*.billing.email',
				type: 'string',
			},
		],
	};
	const structuredResult = buildDataFilterSourceTree( {
		isInitialSource: false,
		upstreamAbility: ordersAbility,
		upstreamLoops: false,
	} );
	assert.equal( structuredResult.tree.length, 1 );
	assert.equal( structuredResult.tree[ 0 ].key, 'orders' );
	assert.equal( structuredResult.tree[ 0 ].path, 'orders' );
	assert.deepEqual(
		structuredResult.tree[ 0 ].children.map( ( c ) => c.path ),
		[ 'orders.*.id', 'orders.*.billing' ]
	);
	assert.equal(
		structuredResult.tree[ 0 ].children[ 1 ].children[ 0 ].path,
		'orders.*.billing.email'
	);

	// 3. Looped upstream step adds Each item (*) and First item (0) branches.
	const loopedResult = buildDataFilterSourceTree( {
		isInitialSource: false,
		upstreamAbility: ordersAbility,
		upstreamLoops: true,
	} );
	assert.deepEqual(
		loopedResult.tree.map( ( n ) => n.key ),
		[ '*', '0' ]
	);
	assert.equal( loopedResult.tree[ 0 ].path, '*' );
	assert.equal( loopedResult.tree[ 1 ].path, '0' );
	// Sole wildcard inside `0.orders.*` still hoists cleanly.
	assert.equal(
		loopedResult.tree[ 1 ].children[ 0 ].children[ 0 ].path,
		'0.orders.*.id'
	);
	assert.equal(
		loopedResult.tree[ 0 ].children[ 0 ].children[ 0 ].path,
		'*.orders.*.id'
	);

	// 4. Looped scalar upstream ability still offers * (array) and 0 (scalar type).
	const loopedScalar = buildDataFilterSourceTree( {
		isInitialSource: false,
		upstreamAbility: {
			slug: 'test/double',
			source_selectable: false,
			output_paths: [],
			output_schema: { type: 'integer' },
		},
		upstreamLoops: true,
	} );
	assert.deepEqual(
		loopedScalar.tree.map( ( n ) => ( { path: n.path, type: n.type } ) ),
		[
			{ path: '*', type: 'array' },
			{ path: '0', type: 'integer' },
		]
	);
} );

test( 'buildAbilityTargetTree builds collapsible target trees for Data Filter targets and Loop', () => {
	const ability = {
		slug: 'woocommerce/create-order',
		input_targets: [
			{ value: 'where', label: 'where', type: 'object' },
			{ value: 'where.type', label: 'where.type', type: 'string' },
			{ value: 'where.status', label: 'where.status', type: 'string' },
			{ value: 'line_items', label: 'line_items', type: 'array' },
			{ value: 'line_items.*', label: 'line_items.*', type: 'array' },
			{
				value: 'line_items.*.product_id',
				label: 'line_items.*.product_id',
				type: 'integer',
			},
		],
	};

	const res = buildAbilityTargetTree( ability );
	assert.deepEqual(
		res.tree.map( ( n ) => n.key ),
		[ 'where', 'line_items' ]
	);
	assert.equal( res.tree[ 0 ].leafCount, 2 );
	assert.deepEqual(
		res.tree[ 0 ].children.map( ( c ) => c.path ),
		[ 'where.type', 'where.status' ]
	);
	// Sole wildcard array wrapper hoisted on input targets too.
	assert.equal( res.tree[ 1 ].type, 'array' );
	assert.equal( res.tree[ 1 ].children[ 0 ].path, 'line_items.*.product_id' );

	// Empty/missing ability returns empty tree.
	assert.deepEqual( buildAbilityTargetTree( null ).tree, [] );
	assert.deepEqual(
		buildAbilityTargetTree( { input_targets: [] } ).tree,
		[]
	);
} );

test( 'getAncestorNodeIdsForPath and hasTreePath locate nested paths for auto-expand and selection', () => {
	const tree = buildTokenTree(
		[
			{ path: 'orders', type: 'array' },
			{ path: 'orders.*', type: 'array' },
			{ path: 'orders.*.billing', type: 'object' },
			{ path: 'orders.*.billing.email', type: 'string' },
			{ path: 'total', type: 'integer' },
		],
		''
	);

	assert.deepEqual(
		getAncestorNodeIdsForPath( tree, 'orders.*.billing.email' ),
		[ 'orders', 'orders.*.billing' ]
	);
	assert.deepEqual( getAncestorNodeIdsForPath( tree, 'orders' ), [] );
	assert.deepEqual( getAncestorNodeIdsForPath( tree, 'total' ), [] );
	assert.deepEqual( getAncestorNodeIdsForPath( tree, 'custom.path' ), [] );

	assert.equal( hasTreePath( tree, 'orders' ), true );
	assert.equal( hasTreePath( tree, 'orders.*.billing.email' ), true );
	assert.equal( hasTreePath( tree, 'custom.path' ), false );
} );

test( 'sanitizeCustomFieldPath trims dots, strips unsafe characters, and honors allowWildcard', () => {
	assert.equal(
		sanitizeCustomFieldPath( '  ..orders.*.billing.email..  ' ),
		'orders.*.billing.email'
	);
	assert.equal(
		sanitizeCustomFieldPath( 'items.*.id', { allowWildcard: false } ),
		'items.id'
	);
	assert.equal(
		sanitizeCustomFieldPath( '0.customer-id!' ),
		'0.customer-id'
	);
	assert.equal( sanitizeCustomFieldPath( '   ' ), '' );
} );

test( 'validateStepInputs records wired status recursively for grandchildren under a wired object', () => {
	const ability = {
		slug: 'test/query',
		input_is_scalar: false,
		input_schema: {
			type: 'object',
			properties: {
				where: {
					type: 'object',
					properties: {
						meta: {
							type: 'object',
							properties: {
								key: { type: 'string' },
							},
						},
					},
				},
			},
		},
	};
	const step = {
		id: 's-2',
		ability: 'test/query',
		input: { where: { meta: { key: 'static-val' } } },
		input_mappings: [ { source: 's-1', path: 'filter', target: 'where' } ],
	};
	const steps = [ { id: 's-1', ability: 'test/src', input: {} }, step ];
	const edges = [
		{ source: 'input', target: 's-1' },
		{ source: 's-1', target: 's-2' },
	];

	const validation = validateStepInputs( step, ability, 1, {
		steps,
		edges,
		abilities: [ { slug: 'test/src', label: 'Source' }, ability ],
	} );

	assert.ok( validation.wired.where );
	assert.ok( validation.wired[ 'where.meta' ] );
	assert.ok( validation.wired[ 'where.meta.key' ] );
} );

test( 'getLoopPathMismatch detects missing and stale loop prefixes without false positives', () => {
	const objectAbility = {
		slug: 'core/content-query',
		output_schema: {
			type: 'object',
			properties: {
				items: { type: 'array' },
				24: { type: 'string' },
			},
		},
	};
	const arrayAbility = {
		slug: 'shop/orders',
		output_schema: {
			type: 'array',
			items: {
				type: 'object',
				properties: { id: { type: 'integer' } },
			},
		},
	};
	const scalarAbility = {
		slug: 'core/site-name',
		output_schema: { type: 'string' },
		output_summary: { kind: 'single_value' },
	};

	// When upstream loops: unprefixed paths fail; *, 0, $, and empty pass.
	assert.deepEqual(
		getLoopPathMismatch( 'items.*.title.rendered', true, objectAbility ),
		{ reason: 'missing_loop_prefix', path: 'items.*.title.rendered' }
	);
	assert.equal(
		getLoopPathMismatch( '*.items.*.title.rendered', true, objectAbility ),
		null
	);
	assert.equal(
		getLoopPathMismatch( '0.items.*.title.rendered', true, objectAbility ),
		null
	);
	assert.equal( getLoopPathMismatch( '*', true, objectAbility ), null );
	assert.equal( getLoopPathMismatch( '0', true, objectAbility ), null );
	assert.equal( getLoopPathMismatch( '$', true, objectAbility ), null );
	assert.equal( getLoopPathMismatch( '', true, objectAbility ), null );

	// When upstream stops looping on an object ability: leading * / 0 fail,
	// normal keys and explicit numeric schema properties pass.
	assert.deepEqual(
		getLoopPathMismatch( '*.items.*.title.rendered', false, objectAbility ),
		{ reason: 'stale_loop_prefix', path: '*.items.*.title.rendered' }
	);
	assert.deepEqual( getLoopPathMismatch( '0.items', false, objectAbility ), {
		reason: 'stale_loop_prefix',
		path: '0.items',
	} );
	assert.equal(
		getLoopPathMismatch( 'items.*.title.rendered', false, objectAbility ),
		null
	);
	assert.equal( getLoopPathMismatch( '24', false, objectAbility ), null );
	assert.equal( getLoopPathMismatch( '$', false, objectAbility ), null );

	// Scalar ability unlooped: bare * / 0 are stale loop prefixes.
	assert.deepEqual( getLoopPathMismatch( '*', false, scalarAbility ), {
		reason: 'stale_loop_prefix',
		path: '*',
	} );

	// 1D array ability unlooped: 0.id / *.id are valid; *.0.id / *.*.id are stale.
	assert.equal( getLoopPathMismatch( '0.id', false, arrayAbility ), null );
	assert.equal( getLoopPathMismatch( '*.id', false, arrayAbility ), null );
	assert.deepEqual( getLoopPathMismatch( '*.0.id', false, arrayAbility ), {
		reason: 'stale_loop_prefix',
		path: '*.0.id',
	} );
	assert.deepEqual( getLoopPathMismatch( '*.*.id', false, arrayAbility ), {
		reason: 'stale_loop_prefix',
		path: '*.*.id',
	} );

	// Unknown output schema unlooped: avoid false positives.
	assert.equal( getLoopPathMismatch( '0.id', false, null ), null );
	assert.equal( getLoopPathMismatch( '*.id', false, { slug: 'x/y' } ), null );
} );

test( 'findLoopMismatchedDownstreamRefs and validateStepInputs flag stale mappings and templates on loop toggle', () => {
	const usersAbility = {
		slug: 'core/users-query',
		label: 'Users query',
		output_schema: {
			type: 'object',
			properties: { items: { type: 'array' } },
		},
	};
	const postsAbility = {
		slug: 'core/content-query',
		label: 'Content query',
		output_schema: {
			type: 'object',
			properties: { items: { type: 'array' } },
		},
	};
	const logAbility = {
		slug: 'baton/log',
		label: 'Log entry',
		input_is_scalar: false,
		input_schema: {
			type: 'object',
			required: [ 'message' ],
			properties: {
				message: { type: 'string' },
				context: { type: 'string' },
			},
		},
	};
	const abilities = [ usersAbility, postsAbility, logAbility ];

	const stepsLooped = [
		{
			id: 's-users',
			ability: 'core/users-query',
			input: {},
			input_mappings: [],
		},
		{
			id: 's-posts',
			ability: 'core/content-query',
			input: { where: { type: 'post' } },
			input_mappings: [
				{
					source: 's-users',
					path: 'items.*.id',
					target: 'where.author.id',
				},
			],
			loop: { field: 'where.author.id' },
		},
		{
			id: 's-log',
			ability: 'baton/log',
			input: {
				message: '',
				context:
					'Titles: {{previous.items.*.title.rendered}} \\{{previous.items.*.id}} {{initial.tag}}',
			},
			input_mappings: [
				{
					source: 's-posts',
					path: 'items.*.title.rendered',
					target: 'message',
				},
			],
		},
	];
	const edges = [
		{ source: 'input', target: 's-users' },
		{ source: 's-users', target: 's-posts' },
		{ source: 's-posts', target: 's-log' },
	];

	const downstream = findLoopMismatchedDownstreamRefs( {
		stepIndex: 1,
		steps: stepsLooped,
		edges,
		abilities,
	} );
	assert.equal( downstream.length, 2 );
	assert.equal( downstream[ 0 ].kind, 'mapping' );
	assert.equal( downstream[ 0 ].reason, 'missing_loop_prefix' );
	assert.equal( downstream[ 0 ].path, 'items.*.title.rendered' );
	assert.equal( downstream[ 0 ].field, 'message' );
	assert.equal( downstream[ 0 ].targetStepNumber, 3 );

	assert.equal( downstream[ 1 ].kind, 'template' );
	assert.equal( downstream[ 1 ].reason, 'missing_loop_prefix' );
	assert.equal(
		downstream[ 1 ].token,
		'{{previous.items.*.title.rendered}}'
	);
	assert.equal( downstream[ 1 ].field, 'context' );

	// Target-side helper and validateStepInputs agree.
	const targetMismatches = findLoopMismatchesForStep( stepsLooped[ 2 ], 2, {
		steps: stepsLooped,
		edges,
		abilities,
	} );
	assert.equal( targetMismatches.length, 2 );

	const validation = validateStepInputs( stepsLooped[ 2 ], logAbility, 2, {
		steps: stepsLooped,
		edges,
		abilities,
	} );
	assert.equal( validation.loopMismatches.length, 2 );

	// One-click fix with `*` prefix updates both mapping and template token,
	// preserves escaped token and {{initial.tag}}, and clears all warnings.
	const fixed = rewriteDownstreamLoopReferences( {
		stepIndex: 1,
		steps: stepsLooped,
		edges,
		abilities,
		prefix: '*',
	} );
	assert.equal( fixed.updatedCount, 2 );
	assert.equal(
		fixed.steps[ 2 ].input_mappings[ 0 ].path,
		'*.items.*.title.rendered'
	);
	assert.equal(
		fixed.steps[ 2 ].input.context,
		'Titles: {{previous.*.items.*.title.rendered}} \\{{previous.items.*.id}} {{initial.tag}}'
	);
	assert.equal(
		findLoopMismatchedDownstreamRefs( {
			stepIndex: 1,
			steps: fixed.steps,
			edges,
			abilities,
		} ).length,
		0
	);

	// Now disable the loop on Step 2 (index 1): the prefixed paths become stale.
	const stepsUnlooped = fixed.steps.map( ( s, i ) =>
		i === 1 ? { ...s, loop: null } : s
	);
	const stale = findLoopMismatchedDownstreamRefs( {
		stepIndex: 1,
		steps: stepsUnlooped,
		edges,
		abilities,
	} );
	assert.equal( stale.length, 2 );
	assert.equal( stale[ 0 ].reason, 'stale_loop_prefix' );
	assert.equal( stale[ 1 ].reason, 'stale_loop_prefix' );

	// Removing loop prefixes restores original paths and clears warnings.
	const restored = rewriteDownstreamLoopReferences( {
		stepIndex: 1,
		steps: stepsUnlooped,
		edges,
		abilities,
	} );
	assert.equal( restored.updatedCount, 2 );
	assert.equal(
		restored.steps[ 2 ].input_mappings[ 0 ].path,
		'items.*.title.rendered'
	);
	assert.equal(
		restored.steps[ 2 ].input.context,
		'Titles: {{previous.items.*.title.rendered}} \\{{previous.items.*.id}} {{initial.tag}}'
	);
	assert.equal(
		findLoopMismatchedDownstreamRefs( {
			stepIndex: 1,
			steps: restored.steps,
			edges,
			abilities,
		} ).length,
		0
	);
} );

test( 'rewriteDownstreamLoopReferences handles steps.<id> tokens, fan-in isolation, and bare previous.* guard', () => {
	const objAbility = {
		slug: 'test/obj',
		label: 'Obj',
		output_schema: {
			type: 'object',
			properties: { id: { type: 'integer' } },
		},
	};
	const steps = [
		{
			id: 's-looped',
			ability: 'test/obj',
			input: {},
			loop: { field: 'ids' },
		},
		{
			id: 's-plain',
			ability: 'test/obj',
			input: {},
			loop: null,
		},
		{
			id: 's-merge',
			ability: 'test/obj',
			input: {
				summary:
					'Looped={{steps.s-looped.id}}, Whole={{steps.s-looped}}, Plain={{steps.s-plain.id}}',
			},
			input_mappings: [
				{ source: 's-looped', path: 'id', target: 'a' },
				{ source: 's-plain', path: 'id', target: 'b' },
			],
		},
	];
	const edges = [
		{ source: 'input', target: 's-looped' },
		{ source: 'input', target: 's-plain' },
		{ source: 's-looped', target: 's-merge' },
		{ source: 's-plain', target: 's-merge' },
	];

	const mismatches = findLoopMismatchedDownstreamRefs( {
		stepIndex: 0,
		steps,
		edges,
		abilities: [ objAbility ],
	} );
	assert.equal( mismatches.length, 2 );
	assert.deepEqual(
		mismatches.map( ( m ) => m.kind ),
		[ 'mapping', 'template' ]
	);

	// Prefix with '0' only rewrites references to s-looped, leaving s-plain intact.
	const fixedZero = rewriteDownstreamLoopReferences( {
		stepIndex: 0,
		steps,
		edges,
		abilities: [ objAbility ],
		prefix: '0',
	} );
	assert.equal( fixedZero.steps[ 2 ].input_mappings[ 0 ].path, '0.id' );
	assert.equal( fixedZero.steps[ 2 ].input_mappings[ 1 ].path, 'id' );
	assert.equal(
		fixedZero.steps[ 2 ].input.summary,
		'Looped={{steps.s-looped.0.id}}, Whole={{steps.s-looped}}, Plain={{steps.s-plain.id}}'
	);

	// Scoping with targetStepIndex + onlyKind: 'template' leaves data filter
	// mappings untouched while updating only the targeted step's templates.
	const scopedTemplateFix = rewriteDownstreamLoopReferences( {
		stepIndex: 0,
		targetStepIndex: 2,
		onlyKind: 'template',
		steps,
		edges,
		abilities: [ objAbility ],
		prefix: '0',
	} );
	assert.equal( scopedTemplateFix.updatedCount, 1 );
	assert.equal( scopedTemplateFix.steps[ 2 ].input_mappings[ 0 ].path, 'id' );
	assert.equal(
		scopedTemplateFix.steps[ 2 ].input.summary,
		'Looped={{steps.s-looped.0.id}}, Whole={{steps.s-looped}}, Plain={{steps.s-plain.id}}'
	);

	// Helper unit assertions for bare path rewrites & canAutoFixLoopMismatch.
	assert.equal( rewritePathForLoopMismatch( '*', 'stale_loop_prefix' ), '$' );
	assert.equal(
		rewritePathForLoopMismatch( 'items.0.id', 'missing_loop_prefix', '0' ),
		'0.items.0.id'
	);
	assert.equal(
		canAutoFixLoopMismatch( {
			kind: 'template',
			reason: 'stale_loop_prefix',
			root: 'previous',
			path: '*',
		} ),
		false
	);
	assert.equal(
		canAutoFixLoopMismatch( {
			kind: 'template',
			reason: 'stale_loop_prefix',
			root: 'steps',
			path: '*',
		} ),
		true
	);
} );

test( 'extractRunLoopFailureDiagnostics diagnoses failed runs and tracks when resolved in editor state', () => {
	const postsAbility = {
		slug: 'core/content-query',
		label: 'Content query',
		output_schema: {
			type: 'object',
			properties: { items: { type: 'array' } },
		},
	};
	const logAbility = {
		slug: 'baton/log',
		label: 'Log entry',
		input_is_scalar: false,
		input_schema: {
			type: 'object',
			required: [ 'message' ],
			properties: { message: { type: 'string' } },
		},
	};
	const abilities = [ postsAbility, logAbility ];
	const edges = [
		{ source: 'input', target: 's-posts' },
		{ source: 's-posts', target: 's-log' },
	];
	const brokenSteps = [
		{
			id: 's-posts',
			ability: 'core/content-query',
			input: { where: { type: 'post' } },
			loop: { field: 'where.author.id' },
		},
		{
			id: 's-log',
			ability: 'baton/log',
			input: { message: '' },
			input_mappings: [
				{
					source: 's-posts',
					path: 'items.*.title.rendered',
					target: 'message',
				},
			],
		},
	];
	const failedReport = {
		success: false,
		error: 'Logging requires a non-empty message.',
		steps: [
			{
				index: 0,
				step_id: 's-posts',
				ability: 'core/content-query',
				success: true,
				loop: { field: 'where.author.id', iterations: 1 },
			},
			{
				index: 1,
				step_id: 's-log',
				ability: 'baton/log',
				success: false,
				error: 'Logging requires a non-empty message.',
				loop_mismatches: [
					{
						kind: 'mapping',
						reason: 'missing_loop_prefix',
						upstream_step_id: 's-posts',
						upstream_step_index: 0,
						path: 'items.*.title.rendered',
						field: 'message',
					},
				],
			},
		],
	};

	const diagsBeforeFix = extractRunLoopFailureDiagnostics( {
		runReport: failedReport,
		steps: brokenSteps,
		edges,
		abilities,
	} );
	assert.equal( diagsBeforeFix.length, 1 );
	assert.equal( diagsBeforeFix[ 0 ].kind, 'mapping' );
	assert.equal( diagsBeforeFix[ 0 ].reason, 'missing_loop_prefix' );
	assert.equal( diagsBeforeFix[ 0 ].upstreamStepNumber, 1 );
	assert.equal( diagsBeforeFix[ 0 ].targetStepNumber, 2 );
	assert.equal( diagsBeforeFix[ 0 ].isResolved, false );

	// Once the user updates the mapping to `*.items.*.title.rendered`,
	// diagnostics stay visible for the run trace but mark isResolved: true.
	const fixedSteps = [
		brokenSteps[ 0 ],
		{
			...brokenSteps[ 1 ],
			input_mappings: [
				{
					source: 's-posts',
					path: '*.items.*.title.rendered',
					target: 'message',
				},
			],
		},
	];
	const diagsAfterFix = extractRunLoopFailureDiagnostics( {
		runReport: failedReport,
		steps: fixedSteps,
		edges,
		abilities,
	} );
	assert.equal( diagsAfterFix.length, 1 );
	assert.equal( diagsAfterFix[ 0 ].isResolved, true );

	// Passing runs return no failure diagnostics.
	assert.deepEqual(
		extractRunLoopFailureDiagnostics( {
			runReport: { success: true, steps: [] },
			steps: brokenSteps,
			edges,
			abilities,
		} ),
		[]
	);
} );

test( 'regression: removePathKey preserves existing empty objects when deleting a non-existent child path', () => {
	const original = { title: {}, other: 1 };
	const next = removePathKey( original, 'title.nonexistent', null );
	assert.deepEqual( next, { title: {}, other: 1 } );
} );

test( 'regression: insertTemplateToken truncates fractional selection offsets and handles non-string tokens safely', () => {
	const res = insertTemplateToken(
		' ',
		'{{previous.A}}',
		8.881784197001254e-16,
		null
	);
	assert.equal( res.value, '{{previous.A}} ' );
	assert.equal( res.cursor, 14 );
	assert.equal( Number.isInteger( res.cursor ), true );

	const nullToken = insertTemplateToken( 'abc', null, 1, 2 );
	assert.deepEqual( nullToken, { value: 'ac', cursor: 1 } );
} );

test( 'regression: tree, wire, and field-label helpers tolerate malformed and non-stringable inputs without throwing', () => {
	assert.deepEqual( filterTokenTree( null, {} ), [] );
	assert.equal( hasDescendantWire( [], [ undefined ] ), false );
	assert.equal( findWireForPath( 'a.b', [ undefined, null ], false ), null );
	assert.deepEqual( getAncestorNodeIdsForPath( [ null ], 'a' ), [] );
	assert.equal( hasTreePath( [ null ], 'a' ), false );
	assert.equal( isMultilineStringHint( '', { toString: 0 }, '' ), false );
	assert.equal( formatFieldLabel( { toString: 0 }, {} ), '' );
} );
