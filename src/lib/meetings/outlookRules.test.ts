import { describe, expect, test } from "bun:test";
import {
  grantsOutlookCalendarRead, graphUtc, isUnchanged, outlookAccountEmail, outlookAuthorizeUrl, outlookSignInRefusal, outlookWindow,
  parseOutlookEvent, type OutlookEventLike,
} from "./outlookRules";
import { signOAuthState, verifyOAuthState } from "./oauthState";

const context = { internalDomains: new Set(["contoso.com"]), ownEmail: "rep@contoso.com" };
const at = (dateTime: string) => ({ dateTime, timeZone: "UTC" });
const person = (address: string, response = "none", type = "required") => ({ emailAddress: { address, name: address.split("@")[0] }, status: { response }, type });
const event = (over: Partial<OutlookEventLike> = {}): OutlookEventLike => ({
  id: "AAk1", iCalUId: "040000", subject: " Demo ", start: at("2026-12-20T10:00:00.0000000"), end: at("2026-12-20T10:30:00.0000000"),
  organizer: { emailAddress: { address: "Rep@Contoso.com", name: "Rep" } }, attendees: [person("asha@lead.com", "accepted")], ...over,
});
const parse = (over: Partial<OutlookEventLike> = {}) => parseOutlookEvent(event(over), context)!;

describe("an Outlook event", () => {
  test("times are UTC whatever this machine's zone, and another zone is not guessed at", () => {
    expect(graphUtc(at("2026-12-20T10:00:00.0000000"))?.toISOString()).toBe("2026-12-20T10:00:00.000Z");
    expect(graphUtc({ dateTime: "2026-12-20T10:00:00", timeZone: "India Standard Time" })).toBeNull();
  });

  test("a lead who invited us is an outside attendee, though Outlook lists only us", () => {
    const parsed = parse({ organizer: { emailAddress: { address: "Asha@Lead.com", name: "Asha" } }, attendees: [person("rep@contoso.com")] });
    expect(parsed.externalEmails).toEqual(["asha@lead.com"]);
    expect(parsed.attendees[0]).toMatchObject({ email: "asha@lead.com", organizer: true, responseStatus: "accepted" });
  });

  test("rooms and colleagues are not leads; a decline reads as Google's", () => {
    const parsed = parse({ attendees: [person("room@other.com", "accepted", "resource"), person("colleague@contoso.com"), person("asha@lead.com", "declined")] });
    expect(parsed.externalEmails).toEqual(["asha@lead.com"]);
    expect(parsed.attendees.find((a) => a.email === "asha@lead.com")?.responseStatus).toBe("declined");
    expect(parse({ attendees: [person("a@lead.com", "tentativelyAccepted")] }).attendees.at(-1)?.responseStatus).toBe("tentative");
  });

  test("the call link comes from Teams, else from the location", () => {
    expect(parse({ onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/1" }, location: { displayName: "https://zoom.us/j/2" } }).meetingUrl).toBe("https://teams.microsoft.com/l/1");
    expect(parse({ location: { displayName: "Zoom: https://zoom.us/j/2" } }).meetingUrl).toBe("https://zoom.us/j/2");
    expect(parse().meetingUrl).toBeNull();
  });

  test("cancelled is kept, an unsent draft is not a meeting", () => {
    expect(parse({ isCancelled: true }).status).toBe("cancelled");
    expect(parseOutlookEvent(event({ isDraft: true }), context)).toBeNull();
  });

  test("only what changed, or was not applied, is applied again", () => {
    const read = parse();
    // As Postgres returns it: jsonb does not keep the order of keys.
    const stored = { ...read, googleUpdatedAt: new Date(), attendees: read.attendees.map((a) => Object.fromEntries(Object.entries(a).reverse()) as typeof a) };
    expect(isUnchanged(stored, read)).toBe(true);
    expect(isUnchanged({ ...stored, googleUpdatedAt: null }, read)).toBe(false);
    expect(isUnchanged(stored, parse({ attendees: [person("asha@lead.com", "declined")] }))).toBe(false);
    expect(isUnchanged(stored, parse({ start: at("2026-12-20T09:00:00.0000000") }))).toBe(false);
  });
});

test("the window: 180 days back once, then a week, or since a longer break", () => {
  const now = new Date("2026-12-25T00:00:00Z");
  const days = (date: Date) => Math.round((date.getTime() - now.getTime()) / 86_400_000);
  const from = (fullSyncAt: string | null, ago: number) => days(outlookWindow(now, { fullSyncAt }, new Date(now.getTime() - ago * 86_400_000)).from);
  expect(from(null, 0)).toBe(-180);
  expect(from("2026-12-01T00:00:00Z", 0)).toBe(-7);
  expect(from("2026-12-01T00:00:00Z", 20)).toBe(-21);
  expect(from("2026-01-01T00:00:00Z", 300)).toBe(-180);
  expect(days(outlookWindow(now, {}, null).to)).toBe(180);
});

describe("signing in to Microsoft", () => {
  test("goes to the organization's own directory, read-only, and asks for nothing about mail", () => {
    const url = new URL(outlookAuthorizeUrl({ tenantId: "Contoso.com", clientId: "c", redirectUri: "https://app.test/cb", state: "s" }));
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/contoso.com/oauth2/v2.0/authorize");
    expect(url.searchParams.get("scope")).toContain("Calendars.Read");
    expect(url.searchParams.get("scope")).not.toMatch(/Mail|Write/);
  });

  test("a refusal says who can fix it", () => {
    expect(outlookSignInRefusal("access_denied", "AADSTS90094: Admin consent is required")).toBe("outlook_admin_approval");
    expect(outlookSignInRefusal("access_denied", "AADSTS65004: User declined to consent")).toBe("outlook_access_denied");
    expect(outlookSignInRefusal("server_error", null)).toBe("outlook_exchange_failed");
  });

  test("the calendar permission is recognised in both spellings", () => {
    expect(grantsOutlookCalendarRead("openid https://graph.microsoft.com/Calendars.Read")).toBe(true);
    expect(grantsOutlookCalendarRead("openid Calendars.Read")).toBe(true);
    expect(grantsOutlookCalendarRead("openid Calendars.ReadBasic")).toBe(false);
  });

  test("the account's address, without an email claim", () => {
    const token = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
    expect(outlookAccountEmail(token({ preferred_username: "Rep@Contoso.com" }))).toBe("rep@contoso.com");
    expect(outlookAccountEmail(token({ email: "a@contoso.com", preferred_username: "b@contoso.com" }))).toBe("a@contoso.com");
    expect(outlookAccountEmail("nonsense")).toBeNull();
  });

  test("a state made for Google's sign-in is not accepted for Microsoft's", () => {
    const who = { organizationId: "o", userId: "u" };
    const given = { ...who, secret: "s", cookieNonce: "n" };
    expect(verifyOAuthState(signOAuthState({ ...who, nonce: "n" }, "s"), { ...given, purpose: "outlook-calendar" })).toBeNull();
    const own = signOAuthState({ ...who, nonce: "n" }, "s", new Date(), "outlook-calendar");
    expect(verifyOAuthState(own, { ...given, purpose: "outlook-calendar" })).not.toBeNull();
    expect(verifyOAuthState(own, { ...given, organizationId: "other", purpose: "outlook-calendar" })).toBeNull();
    expect(verifyOAuthState(own, given)).toBeNull();
  });
});
