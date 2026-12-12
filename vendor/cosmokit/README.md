# cosmokit

[![Codecov](https://img.shields.io/codecov/c/github/shigma/cosmokit?style=flat-square)](https://codecov.io/gh/shigma/cosmokit)
[![npm](https://img.shields.io/npm/v/cosmokit?style=flat-square)](https://www.npmjs.com/package/cosmokit)

A collection of common utilities.

## Usage

### Node.js

```sh
npm install cosmokit
```

```ts
import cosmokit from 'cosmokit'
``` 

### Deno

```ts
import cosmokit from 'npm:cosmokit@latest'
```

## Value helpers

`Time.parseDate()` treats zero durations such as `0s` and `0m` as the current instant. `remove()` removes the first matching array element, including `NaN`.

`Binary.fromBase64()` and `base64ToArrayBuffer()` return an `ArrayBuffer` in Node and browsers. `clone()` copies the visible bytes of a typed array, `DataView` or Node `Buffer` into a new view of the same kind. Repeated references to the same view share one copy.

## Config references

`Volatile<T>` exposes `get()` for immutable data snapshots. `createVolatile()` copies and freezes validated data; framework-owned `updateVolatile()` transfers a candidate snapshot into an existing reference. Framework-owned `volatileEntries()` enumerates references and their paths through plain config containers, stopping at snapshots and opaque objects. The shared symbol protocol recognizes references across ESM/CJS copies. Plugin consumers import the type from Cordis and retain the reference rather than caching values between operations.

`deepEqual()` treats two volatile references as equal regardless of their snapshots. Strict comparisons distinguish null from undefined recursively, compare URLs by normalized `href` and other opaque objects by identity, and treat distinct cyclic structures as unequal. Array comparison visits every index and treats holes as undefined. Snapshot-change detection must compare `.get()` results separately.
