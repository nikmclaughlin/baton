#!/usr/bin/env bash
#
# Lightweight local + CI security guardrails for Baton.
# Runs in <1s with zero external dependencies (complementing PHPCS, PHPStan,
# ESLint, Semgrep, and tests/php/Test_Security_Invariants.php).
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAILED=0

fail() {
	echo "SECURITY GUARD FAILED: $1" >&2
	FAILED=1
}

# 1. Ban high-risk PHP sinks in production code (ignoring comment-only lines).
if grep -rnE '\b(wp_redirect|wp_remote_post|wp_remote_get|wp_remote_request|unserialize|maybe_unserialize|eval|extract|shell_exec|passthru|proc_open|popen)\s*\(' \
	"$ROOT/baton.php" "$ROOT/includes" "$ROOT/uninstall.php" \
	| grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)' \
	| grep -v 'baton-security-allow:' > /tmp/baton-sec-php.out 2>/dev/null; then
	cat /tmp/baton-sec-php.out >&2
	fail "Banned PHP sink found in production files (use wp_safe_redirect / wp_safe_remote_* or safe alternatives)."
fi
rm -f /tmp/baton-sec-php.out

# 2. Ban DOM XSS / eval sinks in frontend JS (ignoring comment-only lines).
if grep -rnE '(dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|document\.write\s*\(|\beval\s*\(|new\s+Function\s*\()' \
	"$ROOT/src" "$ROOT/assets" \
	| grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)' > /tmp/baton-sec-js.out 2>/dev/null; then
	cat /tmp/baton-sec-js.out >&2
	fail "Banned JS DOM/eval sink found in src/ or assets/."
fi
rm -f /tmp/baton-sec-js.out

# 3. Ban executable inline <script> assignments or inline onclick= in PHP templates.
if grep -rnE 'onclick="|<script>window\.Baton' "$ROOT/includes" > /tmp/baton-sec-csp.out 2>/dev/null; then
	cat /tmp/baton-sec-csp.out >&2
	fail "Strict-CSP violation: inline onclick= or executable <script> found in includes/."
fi
rm -f /tmp/baton-sec-csp.out

# 4. Require explicit `-- <reason>` comment on Security/DB phpcs:ignore directives.
if grep -rnE 'phpcs:ignore[^\n]*(WordPress\.Security|WordPress\.DB)' \
	"$ROOT/baton.php" "$ROOT/includes" "$ROOT/uninstall.php" \
	| grep -v -- '--' > /tmp/baton-sec-phpcs.out 2>/dev/null; then
	cat /tmp/baton-sec-phpcs.out >&2
	fail "Security/DB phpcs:ignore without '-- <justification>' comment."
fi
rm -f /tmp/baton-sec-phpcs.out

# 5. Verify .distignore protects against leaking secrets, sourcemaps, and dev files.
for pattern in '/.env' '*.map' '/.vscode' '/.idea' '*.log' '/tests' '/docs' '/.semgrep'; do
	if ! grep -Fxq "$pattern" "$ROOT/.distignore"; then
		fail ".distignore is missing required exclusion: $pattern"
	fi
done

if [[ "$FAILED" -ne 0 ]]; then
	exit 1
fi

echo "Security guards passed."
