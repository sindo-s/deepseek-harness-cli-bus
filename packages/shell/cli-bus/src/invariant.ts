/** Package-owned invariant companion for `@deepseek-ai/dsh-cli-bus`. */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-cli-bus'

/** Cordis companion plugin name. */
export const name = 'cli-bus-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: adapter registration, duplicate exclusion, policy,
 * schema validation, and effect-scoped removal are synchronous registry
 * transitions with no independent observation stream; package tests assert
 * each relation directly.
 */
const install: InvariantInstaller = () => {}

/** Register this package's invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
