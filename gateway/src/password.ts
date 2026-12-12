import { GatewayInputError } from './input-error.ts'
import argon2 from 'argon2'

const OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 }
const DUMMY_PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$jXVYi2qhgjpSj3RGmuYeVg$boG4Z6yJ9CoKKvdNf2rURS5weuV0ctWo01r8ITOdopM'
export const MIN_PASSWORD_LENGTH = 8
export const MAX_PASSWORD_LENGTH = 1024

/** Validate the password policy shared by every account mutation path. */
export function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new GatewayInputError(`password must be at least ${String(MIN_PASSWORD_LENGTH)} characters`)
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new GatewayInputError(`password must be at most ${String(MAX_PASSWORD_LENGTH)} characters`)
  }
}

export function hashPassword(password: string): Promise<string> {
  validatePassword(password)
  return argon2.hash(password, OPTIONS)
}

export function verifyPassword(hash: string, password: string): Promise<boolean> {
  // Avoid handing attacker-controlled megabyte strings to Argon2 during login;
  // the same policy that bounds password creation also bounds verification.
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return Promise.resolve(false)
  }
  return argon2.verify(hash, password).catch(() => false)
}

/**
 * Give absent and ineligible accounts the same password verification cost.
 * @param hash - active account's password hash, if any.
 * @param password - submitted password.
 * @returns whether the active account's password matches.
 */
export async function verifyLoginPassword(hash: string | undefined, password: string): Promise<boolean> {
  const verified = await verifyPassword(hash ?? DUMMY_PASSWORD_HASH, password)
  return hash !== undefined && verified
}
