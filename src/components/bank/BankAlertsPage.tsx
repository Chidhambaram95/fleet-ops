"use client";

import { useMemo, useState } from "react";
import {
  getBankSettings,
  listBankTransactions,
  listCrewLoginBuses,
  listPayeeRules,
  listSavedForImport,
  listTagUsage,
  listUnreadableMails,
  reviewBankTransaction,
  saveImport,
  setUnreadableResolved,
  type BankTransaction,
  type ReviewInput,
} from "@data/bank/repository";
import { listCrewPeople, listDayCrewBetween } from "@data/crew/people";
import { createSupabaseOperationsRepository } from "@data/operations/supabaseRepository";
import { bankTypeLabel, bankTypeOf, bankTypesFor } from "@domain/bank/catalog";
import { planImport, readPastedMails, type ImportPlan, type PayeeRule } from "@domain/bank/importPlan";
import { balanceGaps, type ChainGap } from "@domain/bank/match";
import { FeedCard } from "./FeedCard";
import { endOfMonth, firstOfMonth, shiftDate, todayInIst } from "@domain/platform/dates";
import { useSession } from "@/components/billing/OrgContext";
import { createBrowserSupabaseClient } from "@/lib/supabase/browser";
import {
  Badge,
  Card,
  Empty,
  ErrorText,
  FIELD,
  KpiTile,
  LABEL,
  PageHeader,
  PRIMARY,
  SECONDARY,
  Tabs,
  messageFromUnknown,
  useLoaded,
} from "@/components/ui/kit";

/**
 * Bank alerts: transactions read from the company's bank alert mails, for a
 * reviewer to tag (bus, company, crew pay, personal …). Stage 1 only stores
 * the tags; nothing is filed as an expense from here yet.
 */

const rupees = (paise: number) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 }).format(paise / 100);

const istTime = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));

const SOURCE_LABEL = { kvb: "KVB", hdfc: "HDFC", hpcl: "HPCL card" } as const;
type Usage = Awaited<ReturnType<typeof listTagUsage>>;

type Filter = "new" | "tagged" | "ignored" | "all" | "in" | "out";
type Named = { id: string; name: string };

export function BankAlertsPage({ organizationId }: { organizationId: string }) {
  const session = useSession();
  const supabase = useMemo(() => createBrowserSupabaseClient(), []);
  const [month, setMonth] = useState(() => firstOfMonth(todayInIst()).slice(0, 7));
  const [filter, setFilter] = useState<Filter>("new");
  const range = { from: `${month}-01`, to: endOfMonth(`${month}-01`) };

  const { data, loading, error, reload } = useLoaded(
    async () => {
      const [settings, transactions, unreadable, crew, buses, rules, usage] = await Promise.all([
        getBankSettings(supabase, organizationId),
        listBankTransactions(supabase, organizationId, range),
        listUnreadableMails(supabase, organizationId),
        listCrewPeople(supabase, organizationId),
        createSupabaseOperationsRepository(supabase).listBuses(organizationId),
        listPayeeRules(supabase, organizationId),
        listTagUsage(supabase, organizationId),
      ]);
      return { settings, transactions, unreadable, crew, buses, rules, usage };
    },
    null,
    `${organizationId}:${month}`,
  );

  const reviewer = Boolean(data?.settings.reviewers.includes(session.userId));
  const crew: Named[] = data?.crew.map((person) => ({ id: person.id, name: person.name })) ?? [];
  const buses: Named[] = data?.buses.map((bus) => ({ id: bus.id, name: bus.registrationNumber })) ?? [];
  const nameOf = (list: Named[], id: string | null) => list.find((item) => item.id === id)?.name ?? "";

  const transactions = data?.transactions ?? [];
  const counts = {
    new: transactions.filter((row) => row.status === "new").length,
    tagged: transactions.filter((row) => row.status === "tagged").length,
    ignored: transactions.filter((row) => row.status === "ignored").length,
  };
  const out = transactions.filter((row) => row.direction === "debit").reduce((sum, row) => sum + row.amountPaise, 0);
  const into = transactions.filter((row) => row.direction === "credit").reduce((sum, row) => sum + row.amountPaise, 0);
  // HDFC rows are only the transfers and payouts the reader keeps (its other
  // spends are left out on purpose), so only the other accounts can be chained.
  const gaps = balanceGaps(transactions.filter((row) => row.source !== "hdfc"));
  const shown =
    filter === "all"
      ? transactions
      : filter === "in"
        ? transactions.filter((row) => row.direction === "credit")
        : filter === "out"
          ? transactions.filter((row) => row.direction === "debit")
          : transactions.filter((row) => row.status === filter);
  const moneyCount = (direction: "debit" | "credit") => transactions.filter((row) => row.direction === direction).length;
  const openUnreadable = (data?.unreadable ?? []).filter((mail) => !mail.resolved);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Bank alerts"
        hint={reviewer ? "Tag each bank spend. Nothing is filed as an expense yet." : "What the bank alert mails show. Only the reviewer can change tags."}
        action={
          <input
            type="month"
            aria-label="Month"
            className={`${FIELD} w-auto`}
            value={month}
            max={todayInIst().slice(0, 7)}
            onChange={(event) => event.target.value && setMonth(event.target.value)}
          />
        }
      />
      {error ? <ErrorText message={error} /> : null}
      {loading && !data ? <p className="text-sm text-muted">Loading…</p> : null}
      {data && !data.settings.configured ? (
        <Empty>Bank alerts aren&apos;t set up for this company yet.</Empty>
      ) : null}

      {data?.settings.configured ? (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <KpiTile label="To tag" value={counts.new} onClick={() => setFilter("new")} pressed={filter === "new"} />
            <KpiTile
              label="Tagged"
              value={counts.tagged}
              detail={counts.ignored ? `${counts.ignored} ignored` : undefined}
              onClick={() => setFilter("tagged")}
              pressed={filter === "tagged"}
            />
            <KpiTile
              label="Money out"
              value={rupees(out)}
              tone="out"
              detail={`${moneyCount("debit")} transactions · tap to list`}
              onClick={() => setFilter("out")}
              pressed={filter === "out"}
            />
            <KpiTile
              label="Money in"
              value={rupees(into)}
              tone="in"
              detail={`${moneyCount("credit")} transactions · tap to list`}
              onClick={() => setFilter("in")}
              pressed={filter === "in"}
            />
          </div>

          {gaps.length ? <BalanceGaps gaps={gaps} /> : null}

          <Tabs
            value={filter}
            onChange={setFilter}
            options={[
              { id: "new", label: `To tag (${counts.new})` },
              { id: "tagged", label: `Tagged (${counts.tagged})` },
              { id: "ignored", label: `Ignored (${counts.ignored})` },
              { id: "all", label: "All" },
              { id: "in", label: `Money in (${moneyCount("credit")})` },
              { id: "out", label: `Money out (${moneyCount("debit")})` },
            ]}
          />
          {shown.length ? (
            <div className="flex flex-col gap-3">
              {shown.map((row) => (
                <TransactionCard
                  key={row.id}
                  row={row}
                  reviewer={reviewer}
                  crew={crew}
                  buses={buses}
                  nameOf={nameOf}
                  rules={data.rules}
                  usage={data.usage}
                  onSave={async (input, remember) => {
                    await reviewBankTransaction(supabase, organizationId, row, input, remember, session.userId);
                    reload();
                  }}
                />
              ))}
            </div>
          ) : (
            <Empty>Nothing here for this month.</Empty>
          )}

          {openUnreadable.length ? (
            <Card title="Bank mails that couldn't be read">
              <p className="text-sm text-muted">Open these in Gmail. They may be a transaction in a new wording, or a mail whose bank signature couldn&apos;t be confirmed (check it isn&apos;t fake).</p>
              {openUnreadable.map((mail) => (
                <div key={mail.id} className="flex items-center justify-between gap-3 border-t border-line py-2 text-sm">
                  <span className="min-w-0 truncate">
                    {istTime(mail.receivedAt)} · {mail.subject || "(no subject)"}
                  </span>
                  {reviewer ? (
                    <button
                      type="button"
                      className="shrink-0 text-sm font-semibold text-brand"
                      onClick={async () => {
                        await setUnreadableResolved(supabase, organizationId, mail.id, true);
                        reload();
                      }}
                    >
                      Checked
                    </button>
                  ) : null}
                </div>
              ))}
            </Card>
          ) : null}

          <FeedCard organizationId={organizationId} reviewer={reviewer} />

          {reviewer ? (
            <ImportCard
              organizationId={organizationId}
              settings={data.settings}
              onSaved={reload}
              lookbackFrom={shiftDate(range.from, -40)}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function ImportCard({
  organizationId,
  settings,
  onSaved,
  lookbackFrom,
}: {
  organizationId: string;
  settings: Awaited<ReturnType<typeof getBankSettings>>;
  onSaved: () => void;
  lookbackFrom: string;
}) {
  const supabase = useMemo(() => createBrowserSupabaseClient(), []);
  const [text, setText] = useState("");
  const [plan, setPlan] = useState<(ImportPlan & { badBlocks: number }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");

  const read = async () => {
    setBusy(true);
    setFailure("");
    setMessage("");
    try {
      const { mails, badBlocks } = readPastedMails(text);
      const [saved, rules, crew, crewDays, loginBus] = await Promise.all([
        listSavedForImport(supabase, organizationId),
        listPayeeRules(supabase, organizationId),
        listCrewPeople(supabase, organizationId),
        listDayCrewBetween(supabase, organizationId, { from: lookbackFrom, to: todayInIst() }),
        listCrewLoginBuses(supabase, organizationId),
      ]);
      const next = planImport(mails, {
        settings,
        crew: crew.map((person) => ({ id: person.id, name: person.name })),
        crewDays: crewDays.map((row) => ({ personId: row.personId, busId: row.busId, day: row.date })),
        loginBus,
        rules,
        ...saved,
      });
      setPlan({ ...next, badBlocks });
    } catch (readError) {
      setFailure(messageFromUnknown(readError));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!plan) return;
    setBusy(true);
    setFailure("");
    try {
      await saveImport(supabase, organizationId, plan);
      setMessage(`Saved ${plan.inserts.length} transaction${plan.inserts.length === 1 ? "" : "s"}.`);
      setPlan(null);
      setText("");
      onSaved();
    } catch (saveError) {
      setFailure(messageFromUnknown(saveError));
    } finally {
      setBusy(false);
    }
  };

  const skippedTotal = plan ? Object.values(plan.skipped).reduce((sum, count) => sum + (count ?? 0), 0) : 0;

  return (
    <details open={Boolean(text || plan || message)} className="rounded-xl border border-line bg-surface p-4">
      <summary className="cursor-pointer text-sm">
        <strong>Add alert mails by hand</strong>
        <span className="text-muted"> · for mails the Gmail feed missed</span>
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <p className="text-sm text-muted">
          Paste mails written out with From, Subject and Date lines, a blank line and the mail, with a line of ===== between
          mails. An export list in JSON works too. Pasting a mail twice saves it once.
        </p>
        <textarea
          aria-label="Alert mails"
          className={`${FIELD} h-40 py-2 font-mono text-xs lg:h-40`}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setPlan(null);
          }}
        />
        {plan ? (
          <div className="flex flex-col gap-1 rounded-lg bg-subtle p-3 text-sm">
            <p>
              <strong>{plan.inserts.length}</strong> new transaction{plan.inserts.length === 1 ? "" : "s"} to save.
            </p>
            {plan.payeeUpdates.length ? <p>{plan.payeeUpdates.length} saved payee name(s) get their full name.</p> : null}
            {plan.unreadable.length ? <p>{plan.unreadable.length} bank mail(s) couldn&apos;t be read and will be listed.</p> : null}
            {skippedTotal ? <p>{skippedTotal} mail(s) left out: OTPs, notices and accounts not tracked.</p> : null}
            {plan.alreadyRead ? <p>{plan.alreadyRead} mail(s) were read before.</p> : null}
            {plan.settledWithoutDebit ? <p>{plan.settledWithoutDebit} &quot;settled&quot; mail(s) have no debit mail yet.</p> : null}
            {plan.badBlocks ? <p>{plan.badBlocks} pasted block(s) had no sender, date or text.</p> : null}
          </div>
        ) : null}
        {message ? <p className="text-sm text-money-in">{message}</p> : null}
        {failure ? <ErrorText message={failure} /> : null}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={SECONDARY} disabled={busy || !text.trim()} onClick={read}>
            Read mails
          </button>
          {plan && (plan.inserts.length || plan.payeeUpdates.length || plan.unreadable.length) ? (
            <button type="button" className={PRIMARY} disabled={busy} onClick={save}>
              Save
            </button>
          ) : null}
        </div>
      </div>
    </details>
  );
}


/**
 * Balance gaps, one line per account. The list behind each line opens on
 * "Show", so a month with many gaps doesn't push the transactions down.
 */
function BalanceGaps({ gaps }: { gaps: ChainGap[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const accounts = [...new Set(gaps.map((gap) => gap.accountRef))];
  return (
    <section className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4 text-sm">
      {accounts.map((account) => {
        const list = gaps.filter((gap) => gap.accountRef === account);
        const total = list.reduce((sum, gap) => sum + Math.abs(gap.shownPaise - gap.expectedPaise), 0);
        return (
          <div key={account} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <strong>Account …{account}:</strong> {list.length} balance gap{list.length === 1 ? "" : "s"},{" "}
                {rupees(total)} moved with no mail.
              </span>
              <button
                type="button"
                className="text-sm font-semibold text-brand"
                aria-expanded={open === account}
                onClick={() => setOpen(open === account ? null : account)}
              >
                {open === account ? "Hide" : "Show"}
              </button>
            </div>
            {open === account ? (
              <ul className="flex flex-col gap-1 border-t border-line pt-2 text-muted">
                {list.map((gap) => {
                  const difference = gap.shownPaise - gap.expectedPaise;
                  return (
                    <li key={gap.at}>
                      Before {istTime(gap.at)}: {rupees(Math.abs(difference))} {difference < 0 ? "went out" : "came in"} with no
                      mail.
                    </li>
                  );
                })}
                <li className="text-xs">
                  Often a UPI payment or cash withdrawal the bank alerts by SMS only. The bank statement shows what it was.
                </li>
              </ul>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

/** Why a transaction came with a suggestion, in words. Empty when there is none. */
function suggestionReason(row: BankTransaction, rules: PayeeRule[], crewName: string, busName: string): string {
  if (row.status !== "new") return "";
  if (row.tag) {
    const label = bankTypeLabel(row.tag, row.category);
    if (row.payeeKey && rules.some((rule) => rule.payeeKey === row.payeeKey)) {
      return `${label}: you tagged this payee that way before.`;
    }
    if (row.kind === "fuel_recharge") return `${label}: a top-up of the fuel card wallet.`;
    if (row.kind === "transfer_out") return `${label}: money sent to another account of the company.`;
    if (row.source === "hdfc" && row.direction === "credit") return `${label}: paid in by an IntrCity payer.`;
    return label;
  }
  if (crewName) {
    return `Crew pay: the name matches ${crewName}${busName ? `, who worked on ${busName} around this day` : ""}.`;
  }
  return "";
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs font-medium uppercase tracking-wide text-muted">{label}</dt>
      <dd className="text-sm text-ink">{children}</dd>
    </div>
  );
}

function TransactionCard({
  row,
  reviewer,
  crew,
  buses,
  nameOf,
  rules,
  usage,
  onSave,
}: {
  row: BankTransaction;
  reviewer: boolean;
  crew: Named[];
  buses: Named[];
  nameOf: (list: Named[], id: string | null) => string;
  rules: PayeeRule[];
  usage: Usage;
  onSave: (input: ReviewInput, remember: boolean) => Promise<void>;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const [open, setOpen] = useState(false);
  const [typeId, setTypeId] = useState(bankTypeOf(row.tag, row.category)?.id ?? (row.suggestedCrewPersonId ? "salary" : ""));
  const [option, setOption] = useState(row.category ?? "");
  const [busIds, setBusIds] = useState<string[]>(
    row.busIds.length ? row.busIds : row.suggestedBusId ? [row.suggestedBusId] : [],
  );
  const [personId, setPersonId] = useState(row.crewPersonId ?? row.suggestedCrewPersonId ?? "");
  const [note, setNote] = useState(row.note);
  const [remember, setRemember] = useState(row.channel === "card");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  const types = bankTypesFor(row.direction, usage);
  const type = types.find((item) => item.id === typeId);
  const chosenOption = type?.options?.find((item) => item.category === option) ?? type?.options?.[0];
  const ready = Boolean(type) && (!type?.needsPerson || personId);

  const submit = async (status: ReviewInput["status"]) => {
    setBusy(true);
    setFailure("");
    try {
      const tagged = status === "tagged" && type;
      await onSave(
        {
          status,
          tag: tagged ? type.tag : null,
          busIds: tagged ? buses.filter((bus) => busIds.includes(bus.id)).map((bus) => bus.id) : [],
          category: tagged ? (chosenOption?.category ?? type.category) : null,
          crewPersonId: tagged && type.needsPerson ? personId || null : null,
          note,
        },
        Boolean(tagged) && remember,
      );
      setOpen(false);
    } catch (saveError) {
      setFailure(messageFromUnknown(saveError));
    } finally {
      setBusy(false);
    }
  };

  const busNames = (list: string[]) => list.map((id) => nameOf(buses, id)).filter(Boolean).join(", ");
  const reason = suggestionReason(
    row,
    rules,
    nameOf(crew, row.suggestedCrewPersonId),
    nameOf(buses, row.suggestedBusId),
  );
  const taggedAs =
    row.status === "tagged"
      ? [bankTypeLabel(row.tag, row.category), nameOf(crew, row.crewPersonId), busNames(row.busIds)].filter(Boolean).join(" · ")
      : "";
  const account = row.accountRef === "HPCL" ? "HPCL fuel card" : `${SOURCE_LABEL[row.source]} …${row.accountRef}`;

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
      <button
        type="button"
        aria-expanded={showDetails}
        onClick={() => setShowDetails((now) => !now)}
        className="flex items-start justify-between gap-3 text-left"
      >
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-ink">{row.counterparty || "(no name in the mail)"}</p>
          <p className="truncate text-xs text-muted">
            {istTime(row.occurredAt)} · {account}
            {row.place ? ` · ${row.place}` : ""}
          </p>
          {reason && !showDetails ? <p className="text-xs text-brand">Suggested: {reason}</p> : null}
          {taggedAs ? <p className="text-xs text-muted">{taggedAs}</p> : null}
          {row.note && !open ? <p className="text-xs text-muted">{row.note}</p> : null}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span className={`text-sm font-semibold tabular-nums ${row.direction === "credit" ? "text-money-in" : "text-money-out"}`}>
            {row.direction === "credit" ? "+" : "−"}
            {rupees(row.amountPaise)}
          </span>
          {row.status === "ignored" ? (
            <Badge>Ignored</Badge>
          ) : row.status === "new" && row.tag ? (
            <Badge tone="warn">{bankTypeLabel(row.tag, row.category)}?</Badge>
          ) : null}
          <span className="text-xs text-muted">{showDetails ? "Less" : "Details"}</span>
        </div>
      </button>

      {showDetails ? (
        <dl className="grid gap-3 rounded-lg bg-subtle p-3 sm:grid-cols-2">
          <Detail label="When">{istTime(row.occurredAt)}</Detail>
          <Detail label="Account">{account}</Detail>
          <Detail label={row.direction === "credit" ? "From" : "To"}>
            {row.counterparty || "Not in the mail"}
            {row.counterpartyAccount ? ` · a/c …${row.counterpartyAccount}` : ""}
          </Detail>
          {row.place ? <Detail label="Place">{row.place}</Detail> : null}
          <div className="sm:col-span-2">
            <Detail label="Description">{row.description || "Not saved for this transaction."}</Detail>
          </div>
          <div className="sm:col-span-2">
            <Detail label="Suggested tag">
              {reason ||
                (row.status === "new"
                  ? "None yet. Tag it and tick “Suggest the same” to have the next one from this payee suggested."
                  : "Already reviewed.")}
            </Detail>
          </div>
        </dl>
      ) : null}

      {reviewer && !open ? (
        <button type="button" className="self-start text-sm font-semibold text-brand" onClick={() => setOpen(true)}>
          {row.status === "new" ? "Tag" : "Change"}
        </button>
      ) : null}

      {reviewer && open ? (
        <div className="grid gap-3 lg:grid-cols-2">
          <label className={LABEL}>
            What is it
            <select className={FIELD} value={typeId} onChange={(event) => setTypeId(event.target.value)}>
              <option value="">Choose</option>
              {types.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          {type?.options ? (
            <label className={LABEL}>
              Which {type.label.toLowerCase()}
              <select className={FIELD} value={chosenOption?.category ?? ""} onChange={(event) => setOption(event.target.value)}>
                {type.options.map((item) => (
                  <option key={item.category} value={item.category}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {type?.needsPerson ? (
            <label className={LABEL}>
              Crew person
              <select className={FIELD} value={personId} onChange={(event) => setPersonId(event.target.value)}>
                <option value="">Choose</option>
                {crew.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {type && buses.length ? (
            <fieldset className="flex flex-col gap-1.5 lg:col-span-2">
              <legend className="text-sm font-semibold">Buses (optional, pick one or more)</legend>
              <div className="flex flex-wrap gap-2">
                {buses.map((bus) => {
                  const picked = busIds.includes(bus.id);
                  return (
                    <label
                      key={bus.id}
                      className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm ${
                        picked ? "border-brand bg-brand-soft font-semibold text-brand" : "border-line"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="size-4 accent-brand"
                        checked={picked}
                        onChange={() =>
                          setBusIds((now) => (picked ? now.filter((id) => id !== bus.id) : [...now, bus.id]))
                        }
                      />
                      {bus.name}
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ) : null}
          <label className={`${LABEL} lg:col-span-2`}>
            Note
            <input className={FIELD} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
          {row.payeeKey ? (
            <label className="flex items-center gap-2 text-sm lg:col-span-2">
              <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
              Suggest the same for “{row.payeeKey}” next time
            </label>
          ) : null}
          {failure ? <ErrorText message={failure} /> : null}
          <div className="flex flex-wrap gap-2 lg:col-span-2">
            <button type="button" className={PRIMARY} disabled={busy || !ready} onClick={() => submit("tagged")}>
              Save tag
            </button>
            <button type="button" className={SECONDARY} disabled={busy} onClick={() => submit("ignored")}>
              Ignore
            </button>
            {row.status !== "new" ? (
              <button type="button" className={SECONDARY} disabled={busy} onClick={() => submit("new")}>
                Back to “To tag”
              </button>
            ) : null}
            <button type="button" className="px-2 text-sm font-semibold text-muted" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
