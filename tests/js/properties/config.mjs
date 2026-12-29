/**
 * Shared configuration for Baton fast-check property-based test suites.
 *
 * Default runs keep `npm run test:js` fast (~1–2s), while
 * `npm run test:properties` sets `FC_NUM_RUNS=2000` for deep fuzzing.
 */

export const DEFAULT_NUM_RUNS = 150;

/**
 * Resolve the iteration count from `FC_NUM_RUNS` (falling back to
 * `DEFAULT_NUM_RUNS`).
 *
 * @return {number}
 */
export function getNumRuns() {
	const raw = process.env.FC_NUM_RUNS;
	const parsed = raw ? Number.parseInt( raw, 10 ) : NaN;
	return Number.isInteger( parsed ) && parsed > 0 ? parsed : DEFAULT_NUM_RUNS;
}

/**
 * Build standard `fc.assert` options, forwarding `FC_SEED` when set so CI
 * failures can be replayed deterministically.
 *
 * @param {Object} [overrides] Optional fast-check assert overrides.
 * @return {Object}
 */
export function fcOptions( overrides = {} ) {
	const opts = {
		numRuns: getNumRuns(),
		...overrides,
	};
	const rawSeed = process.env.FC_SEED;
	if ( rawSeed !== undefined && rawSeed !== '' ) {
		const parsedSeed = Number.parseInt( rawSeed, 10 );
		if ( Number.isInteger( parsedSeed ) ) {
			opts.seed = parsedSeed;
		}
	}
	return opts;
}
