/** Cancellation acknowledgement for the OpenAI HTTP provider's owned response bodies. */

/** Observe the SDK's reader cancellation without interposing on response reads. */
export class OpenAiResponseCleanup {
  private readonly cancellations = new Set<Promise<void>>()

  /** The SDK's request-local fetch implementation. */
  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await globalThis.fetch(input, init)
    const body = response.body
    const signal = init?.signal
    if (signal?.aborted === true) {
      if (body !== null) {
        const closed = body.cancel()
        this.observeCancellation(closed)
        await closed
      }
      signal.throwIfAborted()
    }
    if (body === null) return response
    const getReader = body.getReader.bind(body)
    Object.defineProperty(body, 'getReader', {
      configurable: true,
      value: (options?: ReadableStreamGetReaderOptions) => options?.mode === 'byob'
        ? this.observeReader(getReader({ mode: 'byob' }))
        : this.observeReader(getReader()),
    })
    return response
  }

  private observeReader<T extends ReadableStreamGenericReader>(reader: T): T {
    const cancel = reader.cancel.bind(reader)
    reader.cancel = (reason?: unknown) => {
      const closed = cancel(reason)
      this.observeCancellation(closed)
      return closed
    }
    return reader
  }

  private observeCancellation(closed: Promise<void>): void {
    this.cancellations.add(closed)
    void closed.then(
      () => { this.cancellations.delete(closed) },
      () => { /* retain rejected acknowledgements because closure is unconfirmed */ },
    )
  }

  /**
   * Read cancellation acknowledgements after the provider's producer ends.
   * @returns pending or rejected acknowledgement, or absence after confirmed cancellation.
   */
  pending(): Promise<void> | undefined {
    if (this.cancellations.size === 0) return undefined
    return Promise.all(this.cancellations).then(() => {})
  }
}
