/** Statement classification shared with the Gateway steward endpoint. */
import { classifyStewardStatement } from '@deepseek-ai/dsh-gateway-runtime/steward-statement'

/**
 * Whether the tool can submit a statement without an approval interaction.
 * @param sql - model-supplied statement text.
 * @returns true for the read lane.
 */
export function isReadOnly(sql: string): boolean {
  return classifyStewardStatement(sql) === 'read'
}
