import { createClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { getPublicSupabaseEnv } from "@data/supabase/env";
import { FEED_LIMITS, feedContextFrom, feedDays, feedKeyFrom, feedSaveArgs, planFeed, readFeedRequest } from "@domain/bank/feed";

/**
 * Receives bank alert mails from a company's Gmail script (bank alerts stage 2).
 *
 * The feed key in "Authorization: Bearer …" decides the company. This route
 * has no login and holds no key that can reach every company: it uses the
 * public (anon) key and two database functions that find the key's company
 * themselves and read or write only that company's bank rows.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });

export async function POST(request: NextRequest) {
  const key = feedKeyFrom(request.headers.get("authorization"));
  if (!key) return refuse(401, "Feed key not recognised.");

  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > FEED_LIMITS.requestBytes) return refuse(413, "Send fewer mails at a time.");
  const raw = await request.text();
  if (raw.length > FEED_LIMITS.requestBytes) return refuse(413, "Send fewer mails at a time.");

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return refuse(400, "Send JSON.");
  }
  const parsed = readFeedRequest(body);
  if ("error" in parsed) return refuse(400, parsed.error);

  const { url, anonKey } = getPublicSupabaseEnv();
  const supabase = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });

  const days = feedDays(parsed.mails);
  if (!days) {
    // An empty post checks the key.
    const today = new Date().toISOString().slice(0, 10);
    const check = await supabase.rpc("bank_feed_context", { p_key: key, p_from: today, p_to: today });
    if (check.error) return refuse(500, "Fleetops could not check the key. Try again later.");
    return check.data ? NextResponse.json({ ok: true, saved: 0 }) : refuse(401, "Feed key not recognised.");
  }

  const loaded = await supabase.rpc("bank_feed_context", { p_key: key, p_from: days.from, p_to: days.to });
  if (loaded.error) return refuse(500, "Fleetops could not read this company's settings. Try again later.");
  const context = feedContextFrom(loaded.data);
  if (!context) return refuse(401, "Feed key not recognised.");
  if (!context.configured) return refuse(409, "Bank alerts are not set up for this company.");

  const plan = planFeed(parsed.mails, context);
  const saved = await supabase.rpc("bank_feed_save", feedSaveArgs(key, plan));
  if (saved.error) {
    if (saved.error.code === "28000") return refuse(401, "Feed key not recognised.");
    return refuse(500, `Fleetops could not save these mails: ${saved.error.message}`);
  }
  const result = (saved.data ?? {}) as { saved?: number; unreadable?: number };
  return NextResponse.json({
    ok: true,
    received: parsed.mails.length,
    saved: result.saved ?? 0,
    unreadable: result.unreadable ?? 0,
    alreadyRead: plan.alreadyRead,
    skipped: plan.skipped,
    beforeStart: plan.beforeStart,
    settledWithoutDebit: plan.settledWithoutDebit,
  });
}
