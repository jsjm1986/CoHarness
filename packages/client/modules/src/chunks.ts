/**
 * Package-local chunk file names shared by the client build preset, the Host
 * chunk route, and the browser module system.
 * @module @deepseek-ai/dsh-client-modules/src/chunks
 */

/** File name of one package-local chunk emitted beside a package's Client entry: `client.<name>.js`. */
export const CLIENT_CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
