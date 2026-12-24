/** SQL condition for catalog models whose provider profile declares image generation. */

/**
 * Match a catalog row to its provider profile's image-model declaration.
 * @param provider - alias of the joined `harness.model_providers` row.
 * @param model - alias of the joined `harness.model_catalog` row.
 * @returns a boolean SQL expression; true for image models, false for chat models and undeclared models.
 */
export const imageModelSql = (provider: string, model: string): string =>
  `${provider}.profile @> jsonb_build_object('models',jsonb_build_array(jsonb_build_object('id',${model}.model_key,'kind','image-generation')))`
