/** Test-only PostgreSQL URI selection without opening a connection. */
/**
 * Validate the driver's database; absence permits keyless test execution.
 * @param value - configured URI, or undefined when no test database is supplied.
 * @returns the validated URI or undefined; invalid selections throw before database work.
 */
export declare function postgresTestDatabaseUrl(value: string | undefined): string | undefined

/** Name one fixture connection for observations in PostgreSQL.
 * @param databaseUrl - validated disposable database URL.
 * @param applicationName - name scoped to the fixture.
 * @returns a connection URL with this application name.
 */
export declare function postgresTestApplicationUrl(databaseUrl: string, applicationName: string): string

/** Provision one isolated database per destructive spec file over the validated test server.
 * @param baseUrl - validated disposable database URL whose server and credentials carry provisioning rights.
 * @returns the isolated connection URI, its database name, and the owner-side drop.
 */
export declare function provisionPostgresTestDatabase(baseUrl: string): Promise<{ url: string; database: string; drop(): Promise<void> }>
