import { sql } from 'drizzle-orm';
import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const providerCredentials = sqliteTable(
  'provider_credentials',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    label: text('label').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    endpoint: text('endpoint'),
    encryptedKey: text('encrypted_key').notNull(),
    iv: text('iv').notNull(),
    keyHint: text('key_hint').notNull(),
    createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [index('idx_provider_credentials_user').on(table.userId)],
);

export type ProviderCredential = typeof providerCredentials.$inferSelect;
