/** Browser metadata transport fixture; real Stagehand and provider operations use their own fixtures. */

/** Metadata transport with one enabled Stagehand runtime. */
export const chromium = {
  async connectOverCDP() {
    return {
      async newBrowserCDPSession() { return { async send() { return { extensions: [{ id: 'fixture-extension', name: 'Stagehand Runtime', enabled: true }] } } } },
      async close() {},
    }
  },
}
