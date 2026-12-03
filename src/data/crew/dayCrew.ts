import type { SupabaseClient } from "@supabase/supabase-js";
import type { CrewSlotChange, DayCrewRow } from "@domain/crew/dayCrew";
import type { CrewJob } from "@domain/crew/types";

/** The Town crew on duty on one day, for every bus of the company. */
export async function listDayCrew(
  client: SupabaseClient,
  organizationId: string,
  day: string,
): Promise<DayCrewRow[]> {
  const { data, error } = await client
    .from("day_crew")
    .select("id, day, bus_id, duty, person_id")
    .eq("organization_id", organizationId)
    .eq("day", day);
  if (error) {
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => ({
    id: String(row.id),
    day: String(row.day),
    busId: String(row.bus_id),
    duty: row.duty as CrewJob,
    personId: String(row.person_id),
  }));
}

/**
 * Saves several jobs in one go: all of them or none. The one-bus-a-day rule is
 * checked on the finished day, so two people can swap buses in one save.
 */
export async function setDayCrewRows(
  client: SupabaseClient,
  organizationId: string,
  day: string,
  rows: readonly CrewSlotChange[],
): Promise<void> {
  if (!rows.length) return;
  const { error } = await client.rpc("set_day_crew", {
    p_org: organizationId,
    p_day: day,
    p_rows: rows.map((row) => ({ bus_id: row.busId, duty: row.duty, person_id: row.personId })),
  });
  if (error) {
    throw new Error(error.message);
  }
}
