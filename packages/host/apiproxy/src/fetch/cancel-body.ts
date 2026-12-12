/** Release an abandoned Fetch body without delaying a settled response, error or cancellation. */

/**
 * Request cancellation after the caller has stopped consuming bytes.
 * @param source - owning reader or unlocked body, if the transport provided one.
 */
export function cancelBody(source: Pick<ReadableStream<Uint8Array>, 'cancel'> | null | undefined): void {
  void source?.cancel().catch(() => {
    // A rejected transport acknowledgement cannot change the caller's outcome.
  })
}
