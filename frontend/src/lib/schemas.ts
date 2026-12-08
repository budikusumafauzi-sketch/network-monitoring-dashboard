import { z } from 'zod';

/**
 * Shared frontend runtime Zod schemas & inferred TypeScript types (R-CODE-07, ADR-04).
 * Expanded in P1 as page APIs are added.
 */

export const DataModeSchema = z.enum(['demo', 'live']);
export type DataMode = z.infer<typeof DataModeSchema>;

export const FreshnessSchema = z.enum([
  'fresh',
  'stale',
  'no_data',
  'unsupported',
  'not_configured',
  'collector_disconnected',
  'error',
]);
export type FreshnessState = z.infer<typeof FreshnessSchema>;

export const RoleSchema = z.enum(['admin', 'operator', 'triage', 'user']);
export type UserRole = z.infer<typeof RoleSchema>;

export const AggregateMetaSchema = z.object({
  data_mode: DataModeSchema,
  as_of: z.string(),
  freshness: FreshnessSchema,
  source: z.string(),
});
export type AggregateMeta = z.infer<typeof AggregateMetaSchema>;

export const ApiErrorSchema = z.object({
  success: z.literal(false),
  code: z.string(),
  message: z.string(),
  details: z
    .array(
      z.object({
        path: z.string(),
        message: z.string(),
      })
    )
    .optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const AppMetaSchema = z.object({
  data_mode: DataModeSchema,
  version: z.string(),
  revision: z.number().int().nonnegative(),
  server_time: z.string().optional(),
});
export type AppMeta = z.infer<typeof AppMetaSchema>;

export const UserSchema = z.object({
  id: z.number().int().positive(),
  username: z.string(),
  email: z.string(),
  role: RoleSchema,
  display_name: z.string(),
  job_title: z.string().nullable(),
  is_active: z.boolean(),
  last_login_at: z.string().nullable(),
  password_changed_at: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
});
export type User = z.infer<typeof UserSchema>;

export const AuthSessionSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
  user: UserSchema,
});
export type AuthSession = z.infer<typeof AuthSessionSchema>;

export const PlatformStatusSchema = z.object({
  status: z.enum(['NOMINAL', 'DEGRADED', 'DOWN']),
  data_mode: DataModeSchema,
  as_of: z.string(),
  reasons: z.array(z.string()),
  components: z.record(z.string(), z.unknown()).optional(),
});
export type PlatformStatus = z.infer<typeof PlatformStatusSchema>;

export const SettingsResponseSchema = z.object({
  meta: AggregateMetaSchema,
  revision: z.number().int().nonnegative(),
  synced: z.boolean(),
  settings: z.record(z.string(), z.unknown()),
  integrity: z.object({
    checksum: z.string(),
    verified: z.boolean(),
    algorithm: z.string(),
  }),
});
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

export const ConfigRevisionEventSchema = z.object({
  revision: z.number().int().nonnegative(),
});

export const HealthStatusEventSchema = z.object({
  status: z.enum(['NOMINAL', 'DEGRADED', 'DOWN']),
  reasons: z.array(z.string()),
  as_of: z.string().optional(),
});
