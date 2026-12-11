import { z } from 'zod'

/** TAL-2660: server-owned environment key sections in canonical display order. */
export const EnvKeySectionIdSchema = z.enum(['provider', 'tool', 'skill', 'setting', 'custom'])
export type EnvKeySectionId = z.infer<typeof EnvKeySectionIdSchema>

/** Where the active value for an environment key currently comes from. */
export const EnvKeySourceSchema = z.enum(['none', 'dotenv', 'process_env', 'managed'])
export type EnvKeySource = z.infer<typeof EnvKeySourceSchema>

/** One environment key row rendered by Settings clients; masked_value never holds plaintext. */
export const EnvKeyItemSchema = z.object({
  key: z.string().min(1).describe('Environment variable name, e.g. OPENROUTER_API_KEY.'),
  label: z.string().min(1).describe('Server-formatted display label for the key.'),
  description: z.string().describe('Human-readable explanation of what this key configures; empty when unknown.'),
  section: EnvKeySectionIdSchema.describe('Canonical section id owning this entry.'),
  url: z.string().nullable().describe('Optional documentation or provider console URL.'),
  is_secret: z.boolean().describe('Whether the value is treated as a secret credential (custom keys default to true).'),
  advanced: z.boolean().describe('Whether the Agent marks this entry as advanced.'),
  custom: z.boolean().describe('True for user-defined keys not declared in the Agent catalog.'),
  provider: z.string().nullable().describe('Canonical provider slug when associated with a provider, else null.'),
  provider_label: z.string().nullable().describe('Provider display name when associated with a provider, else null.'),
  tools: z.array(z.string()).describe('Agent tool names that use this key, if any.'),
  is_set: z.boolean().describe('Whether this profile currently resolves a non-empty value for the key.'),
  source: EnvKeySourceSchema.describe('Where the active value comes from: none, dotenv, process_env, or managed.'),
  masked_value: z.string().nullable().describe('Display-only masked value when is_set is true, else null. Never plaintext.'),
  can_edit: z.boolean().describe('Whether the authenticated caller can set or replace this key on this profile.'),
  can_remove: z.boolean().describe('Whether the authenticated caller can remove this key from this profile .env.'),
  edit_refusal: z.string().nullable().describe('Why editing is disabled when can_edit is false, else null.'),
  remove_refusal: z.string().nullable().describe('Why removal is disabled when can_remove is false and a refusal applies, else null.'),
})
export type EnvKeyItem = z.infer<typeof EnvKeyItemSchema>

export const EnvKeySectionSchema = z.object({
  id: EnvKeySectionIdSchema,
  label: z.string().min(1),
  keys: z.array(EnvKeyItemSchema),
})
export type EnvKeySection = z.infer<typeof EnvKeySectionSchema>

export const EnvKeysListInputSchema = z.object({
  profile: z.string().trim().min(1).max(64).optional().describe('Target profile name; defaults to the active profile. Restricted callers cannot select another profile.'),
  q: z.string().max(200).optional().describe('Optional case-insensitive filter matching key name, label, description, or provider label.'),
})
export type EnvKeysListInput = z.infer<typeof EnvKeysListInputSchema>

export const EnvKeysListSchema = z.object({
  profile: z.string().min(1).describe('Resolved profile name that owns this listing.'),
  can_manage: z.boolean().describe('Whether the authenticated caller has authority to mutate keys on this profile.'),
  can_add_custom: z.boolean().describe('Whether custom environment keys may be added on this profile.'),
  managed_install: z.boolean().describe('True when the Agent installation is package-managed and refuses .env writes.'),
  refusal: z.string().nullable().describe('Profile-wide write refusal reason (e.g. non-owner session or package-managed install), else null.'),
  sections: z.array(EnvKeySectionSchema).describe('Ordered non-empty sections containing permitted environment keys.'),
  set_count: z.number().int().nonnegative().describe('Count of keys with is_set === true across the returned sections.'),
  total_count: z.number().int().nonnegative().describe('Total count of keys across the returned sections.'),
})
export type EnvKeysList = z.infer<typeof EnvKeysListSchema>

export const EnvKeySetInputSchema = z.strictObject({
  key: z.string().min(1).max(256).describe('Environment variable name to set or replace.'),
  value: z.string().min(1).max(16384).describe('Secret or setting value to persist in the target profile .env. Display-mask sentinels are refused.'),
  profile: z.string().trim().min(1).max(64).optional().describe('Target profile name; defaults to the active profile.'),
})
export type EnvKeySetInput = z.infer<typeof EnvKeySetInputSchema>

export const EnvKeyDeleteInputSchema = z.strictObject({
  key: z.string().min(1).max(256).describe('Environment variable name to remove from the target profile .env.'),
  profile: z.string().trim().min(1).max(64).optional().describe('Target profile name; defaults to the active profile.'),
})
export type EnvKeyDeleteInput = z.infer<typeof EnvKeyDeleteInputSchema>

export const EnvKeyMutationResultSchema = z.object({
  ok: z.literal(true),
  profile: z.string().min(1),
  key: z.string().min(1),
  action: z.enum(['added', 'updated']),
  item: EnvKeyItemSchema,
})
export type EnvKeyMutationResult = z.infer<typeof EnvKeyMutationResultSchema>

export const EnvKeyDeleteResultSchema = z.object({
  ok: z.literal(true),
  profile: z.string().min(1),
  key: z.string().min(1),
  action: z.enum(['removed', 'unchanged']),
  removed: z.boolean(),
  item: EnvKeyItemSchema.nullable().describe('Updated catalog entry for known keys, or null when a removed custom key leaves the list.'),
})
export type EnvKeyDeleteResult = z.infer<typeof EnvKeyDeleteResultSchema>
