"use client";

import { useEffect, useMemo, useState } from "react";
import { createFeedKey, disableFeedKey, getFeedKey } from "@data/bank/feed";
import { createBrowserSupabaseClient } from "@/lib/supabase/browser";
import { ErrorText, FIELD, LABEL, PRIMARY, SECONDARY, messageFromUnknown, useLoaded } from "@/components/ui/kit";

/**
 * The company's automatic Gmail feed (bank alerts stage 2): whether it is on,
 * when the last mail came in, and for reviewers the key and install steps.
 */

const when = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(iso))
    : "not yet";

export function FeedCard({ organizationId, reviewer }: { organizationId: string; reviewer: boolean }) {
  const supabase = useMemo(() => createBrowserSupabaseClient(), []);
  const { data: key, loading, reload } = useLoaded(() => getFeedKey(supabase, organizationId), null, organizationId);
  const [newKey, setNewKey] = useState("");
  const [asking, setAsking] = useState<"" | "new" | "off">("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [copied, setCopied] = useState("");
  const [address, setAddress] = useState("");

  useEffect(() => setAddress(`${window.location.origin}/api/bank/ingest`), []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailure("");
    try {
      await action();
      setAsking("");
      reload();
    } catch (actionError) {
      setFailure(messageFromUnknown(actionError));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
    } catch {
      setCopied("");
    }
  };

  if (loading && !key && !newKey) return null;

  // The card stays folded to one line while the feed is working, and opens
  // itself when it needs a look: no key, the script hasn't checked in for an
  // hour, or no bank mail has come in for a day.
  const now = Date.now();
  const olderThan = (iso: string | null, hours: number) => !iso || now - Date.parse(iso) > hours * 3_600_000;
  const problem = !key
    ? "Off"
    : olderThan(key.lastUsedAt, 1)
      ? "The Gmail script hasn't checked in for over an hour"
      : olderThan(key.lastMailAt, 24)
        ? "No bank mail has come in for a day"
        : "";

  return (
    <details open={Boolean(problem || newKey || asking)} className="rounded-xl border border-line bg-surface p-4 text-sm">
      <summary className="cursor-pointer">
        <strong>Gmail feed: </strong>
        {problem ? (
          <span className="text-warn-ink">{problem}.</span>
        ) : (
          <span className="text-muted">
            on · last mail {when(key?.lastMailAt ?? null)} · last check {when(key?.lastUsedAt ?? null)}
          </span>
        )}
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        {key ? (
          <p className="text-sm">
            <strong>On.</strong> Key ending {key.hint}, made {when(key.createdAt)}. Last mail received {when(key.lastMailAt)}.
            Last check {when(key.lastUsedAt)}.
          </p>
        ) : (
          <p className="text-sm">
            <strong>Off.</strong> Bank mails come in only when pasted below.
            {reviewer ? " Make a feed key to read them from Gmail every 15 minutes." : ""}
          </p>
        )}

        {newKey ? (
          <div className="flex flex-col gap-2 rounded-lg bg-subtle p-3 text-sm">
            <label className={LABEL} htmlFor="bank-feed-key">
              New feed key. Copy it now: it won&apos;t be shown again.
            </label>
            <div className="flex gap-2">
              <input id="bank-feed-key" readOnly className={`${FIELD} font-mono text-xs`} value={newKey} />
              <button type="button" className={SECONDARY} onClick={() => copy("key", newKey)}>
                {copied === "key" ? "Copied" : "Copy"}
              </button>
            </div>
            <p className="text-muted">Anyone with this key can add bank rows to this company, so keep it private.</p>
          </div>
        ) : null}

        {reviewer ? (
          <>
            <div className="flex flex-col gap-1 text-sm">
              <span className={LABEL}>Feed address</span>
              <div className="flex gap-2">
                <input readOnly aria-label="Feed address" className={`${FIELD} font-mono text-xs`} value={address} />
                <button type="button" className={SECONDARY} onClick={() => copy("address", address)}>
                  {copied === "address" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
            <details className="text-sm">
              <summary className="cursor-pointer font-semibold">How to install the Gmail script</summary>
              <ol className="ml-5 mt-2 list-decimal space-y-1 text-muted">
                <li>
                  Sign in to the Gmail that gets the bank alerts and open script.google.com. Make a new project.
                </li>
                <li>
                  Paste in <code>Code.gs</code> and <code>appsscript.json</code> from the <code>extensions/bank-gmail-feed</code>{" "}
                  folder of Fleet Ops.
                </li>
                <li>
                  In Script Properties add FLEETOPS_URL (the feed address above), FEED_KEY (your key) and START_DATE (for
                  example 2026-12-01).
                </li>
                <li>Run checkKey and allow the access Google asks for. Then run setup once.</li>
              </ol>
            </details>
            {asking ? (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>
                  {asking === "new"
                    ? "The old key stops working. Make a new one?"
                    : "The Gmail script will be refused until a new key is made. Switch off?"}
                </span>
                <button
                  type="button"
                  className={PRIMARY}
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      if (asking === "new") setNewKey(await createFeedKey(supabase, organizationId));
                      else {
                        await disableFeedKey(supabase, organizationId);
                        setNewKey("");
                      }
                    })
                  }
                >
                  {asking === "new" ? "Make new key" : "Switch off"}
                </button>
                <button type="button" className={SECONDARY} disabled={busy} onClick={() => setAsking("")}>
                  Cancel
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {key ? (
                  <>
                    <button type="button" className={SECONDARY} disabled={busy} onClick={() => setAsking("new")}>
                      Make a new key
                    </button>
                    <button type="button" className={SECONDARY} disabled={busy} onClick={() => setAsking("off")}>
                      Switch off
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={PRIMARY}
                    disabled={busy}
                    onClick={() => run(async () => setNewKey(await createFeedKey(supabase, organizationId)))}
                  >
                    Make feed key
                  </button>
                )}
              </div>
            )}
          </>
        ) : null}
        {failure ? <ErrorText message={failure} /> : null}
      </div>
    </details>
  );
}
