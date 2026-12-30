import { describe, expect, test } from "bun:test";
import { INHERITED, SCOPED_TABLES } from "@/lib/tenancy/registry";
import { EXPORTED, isExportedColumn, NOT_EXPORTED } from "./exportTables";
import { accountBlockers, confirmsDeletion, csvCell, cutoff, erasePhrase, isOnlyAbout, parseRetention, toCsv, withoutErased } from "./rules";

describe("retention periods", () => {
  test("empty means for ever", () => {
    expect(parseRetention({ quietLeadMonths: null, recordingMonths: "" })).toEqual({ ok: true, value: { quietLeadMonths: null, recordingMonths: null, technicalDays: null } });
  });
  test("refuses periods short enough to be a slip", () => {
    expect(parseRetention({ quietLeadMonths: 1 }).ok).toBe(false);
    expect(parseRetention({ technicalDays: 0 }).ok).toBe(false);
    expect(parseRetention({ recordingMonths: 2.5 }).ok).toBe(false);
    expect(parseRetention({ recordingMonths: "6" }).ok).toBe(false);
  });
  test("months end on the last day a shorter month has", () => {
    expect(cutoff(new Date("2026-05-31T10:00:00Z"), { months: 3 }).toISOString()).toBe("2026-02-28T10:00:00.000Z");
    expect(cutoff(new Date("2026-01-15T00:00:00Z"), { months: 12 }).toISOString()).toBe("2025-01-15T00:00:00.000Z");
    expect(cutoff(new Date("2026-01-15T00:00:00Z"), { days: 30 }).toISOString()).toBe("2025-12-16T00:00:00.000Z");
  });
});

describe("typed confirmation", () => {
  test("ignores case and spacing, never empty", () => {
    expect(confirmsDeletion(" Hans  infomatic ", "Hans Infomatic")).toBe(true);
    expect(confirmsDeletion("Hans", "Hans Infomatic")).toBe(false);
    expect(confirmsDeletion("", " ")).toBe(false);
    expect(confirmsDeletion(undefined, "x")).toBe(false);
  });
  test("asks for the best thing known", () => {
    expect(erasePhrase({ email: "a@b.co", linkedinUrl: "ab", fullName: "A B" })).toBe("a@b.co");
    expect(erasePhrase({ email: null, linkedinUrl: null, fullName: " A B " })).toBe("A B");
  });
});

describe("table rows", () => {
  test("a row naming someone else too is kept", () => {
    expect(isOnlyAbout('{"a":"mira@x.com","b":"Mira"}', "mira@x.com")).toBe(true);
    expect(isOnlyAbout('{"a":"mira@x.com, raj@x.com"}', "mira@x.com")).toBe(false);
    expect(isOnlyAbout('{"a":"linkedin.com/in/mira"}', null)).toBe(true);
  });
});

describe("meetings", () => {
  const event = { title: "Call with Mira", organizerEmail: "mira@x.com" as string | null, attendees: [{ email: "Mira@x.com" }, { email: "raj@x.com" }], externalEmails: ["mira@x.com", "raj@x.com"], other: 1 };
  test("others stay, without the erased person", () => {
    expect(withoutErased(event, new Set(["mira@x.com"]))).toEqual({ title: "Meeting", organizerEmail: null, attendees: [{ email: "raj@x.com" }], externalEmails: ["raj@x.com"], other: 1 });
  });
  test("a meeting with only them is not kept, one without them is untouched", () => {
    expect(withoutErased({ ...event, externalEmails: ["mira@x.com"] }, new Set(["mira@x.com"]))).toBeNull();
    expect(withoutErased(event, new Set(["zed@x.com"]))).toBe(event);
  });
});

describe("spreadsheets", () => {
  test("a name cannot run as a formula", () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell("+919800000000")).toBe("'+919800000000");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("\t=1")).toBe("'\t=1");
    expect(csvCell(-5)).toBe("-5");
  });
  test("quotes, dates, objects and blanks", () => {
    expect(toCsv(["a", "b", "c", "d"], [{ a: "x,y", b: new Date(0), c: { k: 1 }, d: null }])).toBe('a,b,c,d\r\n"x,y",1970-01-01T00:00:00.000Z,"{""k"":1}",\r\n');
  });
});

describe("what is exported", () => {
  test("every organization table is decided on, once", () => {
    const all = [...SCOPED_TABLES.map((item) => item.table), ...Object.keys(INHERITED)].sort();
    expect([...Object.keys(EXPORTED), ...Object.keys(NOT_EXPORTED)].sort()).toEqual(all);
    expect(new Set(Object.values(EXPORTED)).size).toBe(Object.keys(EXPORTED).length);
  });
  test("nothing that opens a door", () => {
    for (const column of ["key_hash", "password_encrypted", "upload_token_hash", "credentials", "encrypted_payload", "recording_key", "request", "invite_code"]) {
      expect(isExportedColumn("call_sessions", column)).toBe(false);
    }
    expect(isExportedColumn("people", "raw")).toBe(true);
    expect(isExportedColumn("crm_messages", "raw")).toBe(false);
  });
});

describe("leaving", () => {
  test("nobody is left without an owner", () => {
    expect(accountBlockers([
      { organizationName: "A", isOwner: true, owners: 1, members: 3 },
      { organizationName: "B", isOwner: true, owners: 2, members: 3 },
      { organizationName: "C", isOwner: false, owners: 1, members: 2 },
      { organizationName: "D", isOwner: true, owners: 1, members: 1 },
    ])).toEqual([{ organizationName: "A", reason: "sole_owner" }, { organizationName: "D", reason: "only_member" }]);
  });
});
