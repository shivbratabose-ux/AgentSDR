import { describe, expect, test } from "bun:test";
import { buildBrief } from "@/lib/meetings/briefRules";
import { correctPromises, mergePromises, openPromises, parseTaskDay, promiseTask, promiseView, readPromises, suggestedDate, type FoundPromise, type PromiseSource, type ThreadPromise } from "./promises";
import { readableMessages, summaryContext } from "./threadSummary";

// Friday 4 December 2026 in India, still Thursday evening in UTC.
const said = new Date("2026-12-03T20:00:00Z");
const messages = [
  { id: "id-1", from: "us" as const, sender: "a@b.test", at: said, subject: null, text: "Hello Asha,\nI’ll send the price\nlist by Friday.\n\nOn Mon, 1 Dec 2026 Asha wrote:\n> We will pay you 500" },
  { id: "id-2", from: "them" as const, sender: "c@d.test", at: new Date("2026-12-07T06:00:00Z"), subject: null, text: "We will share our volumes. You promised us 50% off." },
];
const sources = readableMessages(messages, "Asia/Kolkata");
const raw = (over: Record<string, unknown> = {}) => ({ message: "m1", quote: "I'll send the price list by Friday", what: "send the price list", due: "2026-12-11", dueWords: "by Friday", ...over });
let ids = 0;
const newId = () => `p${++ids}`;
const readIds = new Set(["id-1", "id-2"]);
const stored = (over: Partial<ThreadPromise> = {}): ThreadPromise => ({ id: "p", ...readPromises([raw()], sources)[0]!, taskId: null, corrected: false, active: true, removed: false, ...over });

describe("reading promises", () => {
  test("the model is told the local day each message was written, with its weekday", () => {
    const context = JSON.parse(summaryContext(messages, said, null, "Asia/Kolkata")) as { messages: { id: string; sentAt: string }[] };
    expect(context.messages[0]!.id).toBe("m1");
    expect(context.messages[0]!.sentAt).toMatch(/^Friday,? 4 December 2026, 01:30$/);
    expect(sources[0]!.saidOn).toBe("2026-12-04");
  });

  test("a promise is kept with who wrote it, its words and its named date", () => {
    expect(readPromises([raw()], sources)).toEqual([{ who: "us", what: "send the price list", quote: "I'll send the price list by Friday", messageId: "id-1", saidOn: "2026-12-04", due: "2026-12-11" }]);
    expect(readPromises([raw({ message: "m2", quote: "We will share our volumes", what: "share their volumes", due: null, dueWords: null })], sources)[0]).toMatchObject({ who: "them", due: null });
  });

  test("words nobody wrote, an unknown message, and quoted history are dropped", () => {
    for (const over of [{ quote: "I'll give 50% off" }, { message: "m9" }, { quote: "We will pay you 500" }, { quote: "" }, { what: " " }, { message: "m2" }]) expect(readPromises([raw(over)], sources)).toEqual([]);
    expect(readPromises([null, 4], sources)).toEqual([]);
    expect(() => readPromises(undefined, sources)).toThrow();
  });

  test("a date counts as said only when its words are in the message and it can be right", () => {
    for (const over of [{ dueWords: null }, { dueWords: "by Tuesday" }, { due: "2026-11-27" }, { due: "2026-02-30" }, { due: "Friday" }, { due: "2029-01-01" }]) {
      expect(readPromises([raw(over)], sources)[0]).toMatchObject({ what: "send the price list", due: null });
    }
  });
});

describe("reading the conversation again", () => {
  const again = readPromises([raw({ quote: "send the price list by Friday", what: "email the price list" })], sources);

  test("a promise found again keeps its id and task", () => {
    expect(mergePromises([stored({ taskId: "t" })], again, readIds, newId)).toEqual([stored({ taskId: "t", what: "email the price list", quote: "send the price list by Friday" })]);
  });

  test("a removed one stays away and a corrected one keeps the person's words", () => {
    expect(openPromises(mergePromises([stored({ active: false, removed: true })], again, readIds, newId))).toEqual([]);
    expect(mergePromises([stored({ corrected: true, what: "send the 2027 rates" })], again, readIds, newId)[0]!.what).toBe("send the 2027 rates");
  });

  test("one no longer listed is settled, except when a person wrote it or its message was not read", () => {
    expect(mergePromises([stored()], [], readIds, newId)).toEqual([]);
    expect(mergePromises([stored({ taskId: "t" })], [], readIds, newId)).toEqual([stored({ taskId: "t", active: false })]);
    expect(openPromises(mergePromises([stored({ corrected: true })], [], readIds, newId))).toHaveLength(1);
    expect(openPromises(mergePromises([stored()], [], new Set(["id-2"]), newId))).toHaveLength(1);
  });

  test("one promise is listed once, two in one message stay two", () => {
    const other: FoundPromise = { ...again[0]!, quote: "Hello Asha", what: "x" };
    expect(mergePromises(null, [again[0]!, again[0]!, other], readIds, newId)).toHaveLength(2);
  });
});

describe("dates and tasks", () => {
  test("a suggestion skips weekends and is never in the past", () => {
    expect(suggestedDate("us", "2026-12-04", "2026-12-04")).toBe("2026-12-08");
    expect(suggestedDate("them", "2026-12-04", "2026-12-04")).toBe("2026-12-11");
    expect(suggestedDate("us", "2026-01-02", "2026-12-04")).toBe("2026-12-07");
  });

  test("a passed date is shown as overdue, not moved, until its task is done", () => {
    expect(promiseView(stored(), "2026-12-20", null)).toMatchObject({ date: "2026-12-11", dateSaid: true, overdue: true });
    expect(promiseView(stored(), "2026-12-20", "done").overdue).toBe(false);
    expect(promiseView(stored({ due: null }), "2026-12-20", null)).toMatchObject({ date: "2026-12-21", dateSaid: false, overdue: false });
  });

  test("the task says what, why and whether the date was theirs", () => {
    const now = new Date("2026-12-04T06:00:00Z");
    expect(promiseTask(stored(), "2026-12-11", "Asia/Kolkata", now)).toEqual({
      title: "Send the price list", dueAt: new Date("2026-12-11T04:30:00Z"),
      notes: 'We wrote on 4 Dec 2026: "I\'ll send the price list by Friday"\nDate in the email: 11 Dec 2026.',
    });
    expect(promiseTask(stored({ who: "them", due: null }), "2026-12-04", "Asia/Kolkata", now)).toMatchObject({ title: "Ask about their promise: send the price list", dueAt: new Date("2026-12-04T12:30:00Z") });
    expect(parseTaskDay("2026-12-04", "2026-12-04")).toEqual({ day: "2026-12-04" });
    for (const bad of ["2026-12-03", "2028-12-04", "soon", null]) expect(parseTaskDay(bad, "2026-12-04")).toHaveProperty("error");
  });
});

test("correcting the lines in Memory keeps, changes, removes and adds promises", () => {
  const list = [stored({ id: "a", what: "one", taskId: "t" }), stored({ id: "b", what: "two" }), stored({ id: "c", what: "theirs", who: "them" })];
  const changed = correctPromises(list, "us", ["one", "2"], "2026-12-20", newId);
  expect(changed).toMatchObject([{ id: "a", what: "one", corrected: false, taskId: "t" }, { id: "b", what: "2", corrected: true }, { id: "c" }]);
  expect(openPromises(correctPromises(list, "us", ["one"], "2026-12-20", newId)).map((item) => item.id)).toEqual(["a", "c"]);
  expect(correctPromises(null, "them", ["send volumes"], "2026-12-20", newId)).toMatchObject([{ who: "them", what: "send volumes", quote: null, saidOn: "2026-12-20", due: null, corrected: true, active: true }]);
});

test("the meeting brief says what was promised, with a date only when one was named", () => {
  const at = new Date("2026-12-20T09:00:00Z");
  const { agenda } = buildBrief({
    person: { name: "Asha", title: null, linkedinUrl: null }, company: null, stage: null, owner: null, score: null, messages: [], lastMeeting: null, tasks: [],
    conversation: { summary: "Wants LCL", openPoints: [], promises: [stored(), stored({ who: "them", what: "share volumes", due: null })], at },
  }, "r1");
  expect(agenda.slice(0, 2)).toEqual(["Say where this stands: send the price list (by 2026-12-11)", "Ask about what they promised: share volumes"]);
});
