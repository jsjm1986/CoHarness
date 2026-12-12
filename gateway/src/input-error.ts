/** Request values rejected by a Gateway service. The message must be safe to return to the caller. */
export class GatewayInputError extends Error {
  override readonly name = 'GatewayInputError'
}
