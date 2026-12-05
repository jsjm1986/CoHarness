/** Control the VM deadline for the fixture's own hook matcher. */
import { Script } from 'node:vm'

const original = Script.prototype.runInContext
Script.prototype.runInContext = function (context, options) {
  if (context.query === 'bash' && context.pattern?.source === '^bash$') {
    throw Object.assign(new Error('fixture VM deadline'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' })
  }
  return original.call(this, context, options)
}
