import type { SupabaseClient } from "@supabase/supabase-js";
import { throwIfError } from "@data/supabase/errors";
import { str } from "@data/supabase/rows";

/**
 * The company's Gmail feed key (migration 0041). Owners and admins see that a
 * key exists and when it was used; only a named reviewer can make or switch
 * one off. The key itself is shown once, when made, and never stored.
 */

export type FeedKey = {
  id: string;
  hint: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastMailAt: string | null;
};

type Row = Record<string, unknown>;
const strOrNull = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** The company's working key, or null when there is none. */
export async function getFeedKey(client: SupabaseClient, organizationId: string): Promise<FeedKey | null> {
  const { data, error } = await client
    .from("bank_feed_keys")
    .select("id, key_hint, created_at, last_used_at, last_mail_at")
    .eq("organization_id", organizationId)
    .is("disabled_at", null)
    .maybeSingle();
  // Before migration 0041 the table isn't there: no key.
  if (error) return null;
  if (!data) return null;
  const row = data as Row;
  return {
    id: str(row.id),
    hint: str(row.key_hint),
    createdAt: str(row.created_at),
    lastUsedAt: strOrNull(row.last_used_at),
    lastMailAt: strOrNull(row.last_mail_at),
  };
}

/** Makes a new key (switching off the old one) and returns it. Shown once. */
export async function createFeedKey(client: SupabaseClient, organizationId: string): Promise<string> {
  const { data, error } = await client.rpc("bank_feed_create_key", { org_id: organizationId });
  throwIfError(error);
  return str(data);
}

export async function disableFeedKey(client: SupabaseClient, organizationId: string): Promise<void> {
  const { error } = await client.rpc("bank_feed_disable_key", { org_id: organizationId });
  throwIfError(error);
}
