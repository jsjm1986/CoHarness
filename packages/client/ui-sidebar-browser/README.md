---
description: "Right-Sidebar browser tabs for sandboxed HTTP(S) pages, including loopback services."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-sidebar-browser

English | [中文](README.zh.md)

The address field precedes the navigation controls in reading and focus order. Compact and coarse-pointer layouts put the address on its own row, use 44px action targets and 16px input text, and wrap the loopback notice. Go remains visible when the address field loses focus, so pointer submission also works in browsers that do not focus clicked buttons. Short panes scroll the toolbar, page, and notices together; the iframe retains a readable height bounded by the pane, so browser chrome cannot collapse the visited page. Address refusals and sandbox warnings use the theme’s semantic text colors. The page refresh command uses the same action as Reload when the focused tab has a current entry.

## Summary

Open HTTP(S) pages and local services in independent sidebar tabs. The default preview uses a sandboxed iframe without Electron or Node access. On Gateway deployments, choose a persistent personal or organization browser, inspect its fingerprint, and hand control between yourself and the agent.

Authorized members of the same root session can view the browser together. Other sessions wait in order. Switching identities cancels a pending wait. Use **Release** to end a shared lease. If release fails, the window stays open and reports the error. VNC supports human control only. Personal VNC profiles require explicit consent to allow developer tools.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The shipped Web composition includes Browser among its required entries so it can handle the first conversation link when the link-opening preference is set to the sidebar. Open **Browser** from the right-Sidebar guide, enter an HTTP(S) URL, or select an HTTP(S) link in assistant Markdown. A host name without a scheme becomes HTTPS. Public and loopback targets use the same default sandbox. Each guide action or sidebar message-link activation creates another Browser tab.

### When to choose it

Choose Browser for a Web page that should remain beside the current Session. Choose [Workspace file preview](../ui-workbench/README.md) for local files, and use the explicit external-browser action when a site refuses iframe embedding or needs browser capabilities this package withholds.

### Minimal configuration

The package has no configuration. A custom Web composition mounts its Host companion; the Client loader then discovers the browser entry declared by the package manifest:

```yaml
- id: ui-sidebar-browser
  name: '@deepseek-ai/dsh-client-ui-sidebar-browser'
```

Client plugins can open a tab through `ctx.sidebarRight.openSessionTab(sessionId, 'browser', { params: { url } })`. The optional URL passes the same validation as address-bar input before navigation.

Loopback and localhost refer to the visitor’s machine, not the Gateway or an SSH execution target.

The toolbar provides Back, Forward, Reload, Go, Open in system browser, and a rightmost per-tab sandbox toggle. Disabling the sandbox is temporary and displays a warning. The external action accepts a known HTTP(S) target. The tab title is the Web host. A tab reopened from saved history shows the saved address and offers an explicit **Restore page** action instead of loading it.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Protocol policy

The address parser accepts HTTP and HTTPS, including loopback targets. It rejects `file:` URLs, script/data/blob input, embedded credentials, the DSH application origin, and malformed addresses. Workspace file preview owns local-file rendering.

### Iframe carrier

The Web application uses `sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox"` by default. The frame has no direct download or top-navigation flag. Popups leave the sandbox; in Web, an escaped popup retains its opener and can navigate the top-level application. The visited origin can use its own cookies and Web storage but a cross-origin target cannot read DSH DOM, storage, or API responses. The iframe sends no referrer and adds no package-owned Permissions Policy, so browser defaults and user grants apply. The toolbar can remove the sandbox for the current tab occurrence; the choice is not persisted. An unsandboxed page can navigate the top-level application under browser activation rules and use downloads, modal dialogs, and input locks. The package does not proxy or probe remote pages.

After a navigation, the pane closes any readable document from the application origin and shows the same refusal as the address bar. The Host and Gateway send an enforcing `frame-ancestors 'none'` policy on application shell pages. External sites can still navigate within the frame. Project question forms and PDF previews keep their own embedding policies.

Web records toolbar submissions and typed tab opens. The first load of a new iframe preserves the tab's known position even if the body remounts at the same revision. A later load in that frame marks the address unknown, disabling Back, Forward, and external opening until Reload or a controlled navigation. A tab restored only from a saved checkpoint waits for an explicit restore or a new address. Each occurrence consumes its typed initial URL once. History API and fragment changes that emit no load remain invisible. An iframe error displays a notice until the next controlled load without changing history. Replacing a Session view or releasing its store stops that instance’s identity and persistence subscriptions. The verified owner can still restore the saved navigation history.

### Controller

Each tab receives one `BrowserController` class. Its public commands are `loadUrl`, `goBack`, `goForward`, and `reload`; address validation and history mutation stay behind that object. Its `BrowserNavigation` class owns the serializable URL state machine. The `BrowserFrame` interface owns transient sandbox and document state plus carrier operations, and `IframeImpl` implements that interface for the current iframe carrier. Slot injection exposes keyed frame state through `useBrowserFrame` and supplies plain callbacks, so the React body receives neither the controller nor an observable source; it keeps only the editable draft and iframe DOM.

The controller interface does not depend on iframe APIs. A future `ElectronWebViewImpl` can implement `BrowserFrame` while owning `<webview>` attachment and target identity. That deferred carrier is documented in the same Sidebar Browser decision, but is not registered or tested today.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Right Sidebar](../ui-sidebar-right/README.md) — tab composition, navigation, and lifecycle.
- [Workspace file preview](../ui-workbench/README.md) — authorized workspace resources and current file rendering.
- [Scoped sidebar decision](../../../.agents/notes/implemented/architecture/2026-09-23-account-scoped-auxiliary-sidebar.md) — account ownership and resource lifetimes.

-----

<a id="model-experience"></a>
## Model Experience

None, as Browser tabs are user-facing presentation state and register no tool, prompt section, or Session event.

#### KV Cache effect

None; browsing does not enter a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

The isolation policy deliberately gives up some browser compatibility:

- Many sites refuse iframe embedding or need downloads or top-level navigation withheld from the frame by the default sandbox. An HTTPS application can also block public HTTP pages as mixed content. Disabling the sandbox trades its restrictions for compatibility but does not bypass mixed-content or private-network policy. The unsandboxed frame can navigate the top-level application under browser activation rules and use downloads, modal dialogs, and input locks. It does not isolate the visited origin's cookies per Browser tab or prevent an in-frame page from choosing its own next URL.
- In Web, a popup that escapes the sandbox retains its opener and can use that chain to navigate the top-level application. There is no native browser carrier in this package.
- A later iframe load reveals that navigation occurred but not the new cross-origin URL. History API and fragment changes may remain invisible; Web Back and Forward are unavailable after the state becomes unknown.
- Browsers conceal many iframe failures for security: DNS, TLS, mixed-content, CSP, and `X-Frame-Options` failures may emit `load` or no actionable event instead of `error`. The load-failure notice is best-effort.
- Browser history survives body remounts and ordinary page reloads under a verified principal/runtime/Session key. Identity loss clears live tabs without assigning their stored history to a new account. Closing a tab removes its history; unloading or hot-reloading the Sidebar preserves it. Stored URLs are validated again before restoration; sandbox overrides are never persisted.
- Local files are rejected and remain owned by Workspace file preview.
- The proposed Electron `<webview>` carrier, per-tab cookie partitions, native history, and target-specific CDP connection are not implemented.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The create and fingerprint dialogs use the theme’s prominent elevation for both the outline and shadow. The outline takes no space in the form layout.

</details>
