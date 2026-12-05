import { describe, expect, it } from "vitest";
import { copyFromDay, dayCrewMap, missingDuties, otherDuties, peopleForDuty } from "@domain/crew/dayCrew";
import type { CrewPerson } from "@domain/crew/types";

function person(id: string, job: CrewPerson["job"], overrides: Partial<CrewPerson> = {}): CrewPerson {
  return { id, name: id, job, phone: "", monthlySalaryInr: 0, licenceNo: "", active: true, module: "town", ...overrides };
}

const row = (busId: string, duty: CrewPerson["job"], personId: string) => ({ id: `${busId}${duty}`, day: "2026-10-30", busId, duty, personId });

describe("Town day crew", () => {
  it("needs a driver and a conductor, not a cleaner", () => {
    const crew = dayCrewMap([row("b1", "driver", "d1"), row("b2", "driver", "d2"), row("b2", "conductor", "c2")]);
    expect(missingDuties(crew, "b1")).toEqual(["conductor"]);
    expect(missingDuties(crew, "b2")).toEqual([]);
    expect(missingDuties(crew, "b3")).toEqual(["driver", "conductor"]);
  });

  it("copies yesterday's crew into empty slots only, skipping people who left", () => {
    const yesterday = dayCrewMap([
      row("b1", "driver", "d1"),
      row("b1", "conductor", "c1"),
      row("b2", "driver", "d2"),
      row("b2", "cleaner", "x1"),
    ]);
    const today = dayCrewMap([row("b1", "driver", "d9"), row("b3", "driver", "d2")]);
    const people = [person("d1", "driver"), person("c1", "conductor"), person("d2", "driver"), person("x1", "cleaner", { active: false })];
    // d2 is already driving b3 today; a person may work two buses, so b2 still gets d2.
    expect(copyFromDay(yesterday, today, ["b1", "b2", "b3"], people)).toEqual([
      { busId: "b1", duty: "conductor", personId: "c1" },
      { busId: "b2", duty: "driver", personId: "d2" },
    ]);
  });

  it("offers people hired for the job first, and keeps someone who left if already picked", () => {
    const people = [
      person("d1", "driver"),
      person("c1", "conductor"),
      person("c2", "conductor", { active: false }),
      person("o1", "driver", { module: "omni" }),
    ];
    const choices = peopleForDuty(people, "conductor", "c2");
    expect(choices.main.map((item) => item.id)).toEqual(["c1", "c2"]);
    expect(choices.others.map((item) => item.id)).toEqual(["d1"]);
  });
  it("copies someone who is already on another bus today, in any job", () => {
    const yesterday = dayCrewMap([row("b1", "conductor", "p1")]);
    const today = dayCrewMap([row("b2", "cleaner", "p1")]);
    expect(copyFromDay(yesterday, today, ["b1", "b2"], [person("p1", "conductor")])).toEqual([
      { busId: "b1", duty: "conductor", personId: "p1" },
    ]);
  });

  it("copies one person to two buses when they worked both yesterday", () => {
    const yesterday = dayCrewMap([row("b1", "driver", "d1"), row("b2", "conductor", "d1")]);
    expect(copyFromDay(yesterday, dayCrewMap([]), ["b1", "b2"], [person("d1", "driver")])).toEqual([
      { busId: "b1", duty: "driver", personId: "d1" },
      { busId: "b2", duty: "conductor", personId: "d1" },
    ]);
  });

  it("names the other buses and jobs a person has today", () => {
    const today = dayCrewMap([
      row("b1", "conductor", "arul"),
      row("b2", "conductor", "ravi"),
      row("b3", "driver", "ravi"),
    ]);
    expect(otherDuties(today, "b1", "ravi")).toEqual([
      { busId: "b2", duty: "conductor" },
      { busId: "b3", duty: "driver" },
    ]);
    expect(otherDuties(today, "b2", "ravi")).toEqual([{ busId: "b3", duty: "driver" }]);
    expect(otherDuties(today, "b1", "arul")).toEqual([]);
    expect(otherDuties(today, "b1", "")).toEqual([]);
  });
});
