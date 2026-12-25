/**
 * Compaction-position control plugin, node half. The empty apply lets the
 * Loader list the plugin; the browser half ships through
 * `exports["./client"]`, discovered from the package.json `dsh.client`
 * declaration.
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
