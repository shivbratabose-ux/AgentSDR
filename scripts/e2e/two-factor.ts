/**
 * Two-factor sign-in end to end, through Better Auth's own HTTP handler and a
 * real database: what a password alone gets, codes, backup codes, an AI
 * assistant's (OAuth) sign-in, and who may reset whom.
 *
 *   bun --conditions=react-server scripts/e2e/two-factor.ts
 *
 * Needs an EMPTY schema'd database (`bun run db:setup`) and refuses anything
 * but localhost. No server is needed.
 */
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(2);
}
const BASE = "http://localhost:3000";
process.env.BETTER_AUTH_SECRET = "two-factor-test-secret-two-factor-test-secret";
process.env.BETTER_AUTH_URL = BASE;
process.env.AUTH_SIGNUP = "open";
delete process.env.RESEND_API_KEY;

const { createOTP } = await import("@better-auth/utils/otp");
const { base32 } = await import("@better-auth/utils/base32");
const { db } = await import("@/lib/db");
const { auth } = await import("@/lib/auth/server");
const { requireOrgContext } = await import("@/lib/auth/context");
const { clearTwoFactor } = await import("@/lib/auth/clearTwoFactor.server");
const { membersWithTwoFactor, resetMemberTwoFactor, twoFactorStatus } = await import("@/lib/auth/twoFactor.server");
const { members, sessions, twoFactors, users, verifications } = await import("@/lib/auth/schema");

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || !detail ? "" : `: ${detail}`}`);
  if (!ok) failures++;
};

const [existing] = await db.select({ id: users.id }).from(users).limit(1);
if (existing) {
  console.error("This database already has users; run against a fresh `bun run db:setup` database.");
  process.exit(2);
}

const PASSWORD = "two-factor-test-password";
type Json = Record<string, unknown>;

/** A browser: keeps the cookies it is given and sends them back. */
class Browser {
  readonly cookies = new Map<string, string>();
  async post(path: string, body: Json): Promise<{ status: number; json: Json }> {
    const response = await auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie: this.header() },
        body: JSON.stringify(body),
      }),
    );
    this.keep(response);
    return { status: response.status, json: ((await response.json().catch(() => null)) ?? {}) as Json };
  }
  async get(url: string): Promise<Response> {
    const response = await auth.handler(new Request(url, { headers: { cookie: this.header(), accept: "text/html", "sec-fetch-mode": "navigate" } }));
    this.keep(response);
    return response;
  }
  headers = () => new Headers({ cookie: this.header() });
  signedIn = async () => Boolean(await auth.api.getSession({ headers: this.headers() }));
  signIn = (email: string, extra: Json = {}) => this.post("/sign-in/email", { email, password: PASSWORD, ...extra });
  private header = () => [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  private keep(response: Response) {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      const value = pair.slice(at + 1);
      if (!value || /max-age=0/i.test(cookie)) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), value);
    }
  }
}

async function person(name: string): Promise<{ id: string; email: string }> {
  const email = `${name}@example.com`;
  await auth.api.signUpEmail({ body: { name, email, password: PASSWORD } });
  const [user] = await db.update(users).set({ emailVerified: true }).where(eq(users.email, email)).returning({ id: users.id });
  return { id: user.id, email };
}

const codeFor = (totpURI: string) =>
  createOTP(new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret")!))).totp();
const wrongCode = async (totpURI: string) => String((Number(await codeFor(totpURI)) + 1) % 1_000_000).padStart(6, "0");

async function turnOn(email: string) {
  const browser = new Browser();
  await browser.signIn(email);
  const { json } = await browser.post("/two-factor/enable", { password: PASSWORD });
  const totpURI = json.totpURI as string;
  const verified = await browser.post("/two-factor/verify-totp", { code: await codeFor(totpURI) });
  if (verified.status !== 200) throw new Error(`could not turn on for ${email}: ${JSON.stringify(verified)}`);
  return { browser, totpURI, backupCodes: json.backupCodes as string[] };
}

// ---- setting up ------------------------------------------------------------
const owner = await person("owner");
{
  const browser = new Browser();
  const plain = await browser.signIn(owner.email);
  check("without it, a password signs in as before", plain.status === 200 && !plain.json.twoFactorRedirect && (await browser.signedIn()));

  const refused = await browser.post("/two-factor/enable", { password: "not-my-password" });
  check("setting up needs the right password", refused.status === 400 && refused.json.code === "INVALID_PASSWORD");

  const { json } = await browser.post("/two-factor/enable", { password: PASSWORD });
  check("setting up gives a key for the app and 10 backup codes", String(json.totpURI).startsWith("otpauth://totp/AgentSDR") && (json.backupCodes as string[]).length === 10);
  const other = new Browser();
  await other.signIn(owner.email);
  check("until a code is confirmed, the password alone still signs in", await other.signedIn());
  const wrong = await browser.post("/two-factor/verify-totp", { code: await wrongCode(json.totpURI as string) });
  check("a wrong code does not turn it on", wrong.status === 401 && !(await twoFactorStatus(owner.id)).enabled);

  const again = await browser.post("/two-factor/enable", { password: PASSWORD });
  check("setup that was left half way can be started again", again.status === 200 && again.json.totpURI !== json.totpURI);
  await browser.post("/two-factor/verify-totp", { code: await codeFor(again.json.totpURI as string) });
  const status = await twoFactorStatus(owner.id);
  check("the right code turns it on", status.enabled && status.hasPassword && (await browser.signedIn()));

  const [stored] = await db.select().from(twoFactors).where(eq(twoFactors.userId, owner.id));
  const key = new TextDecoder().decode(base32.decode(new URL(again.json.totpURI as string).searchParams.get("secret")!));
  check("the key and the backup codes are stored encrypted", !stored.secret.includes(key) && !(again.json.backupCodes as string[]).some((code) => stored.backupCodes.includes(code)));
  await clearTwoFactor(owner.id);
}

// ---- signing in ------------------------------------------------------------
const mine = await turnOn(owner.email);
{
  const browser = new Browser();
  const first = await browser.signIn(owner.email);
  check("a password alone gets a request for a code, and no session", first.json.twoFactorRedirect === true && !first.json.token && !(await browser.signedIn()));
  const wrong = await browser.post("/two-factor/verify-totp", { code: await wrongCode(mine.totpURI) });
  check("a wrong code is refused", wrong.status === 401 && wrong.json.code === "INVALID_CODE" && !(await browser.signedIn()));
  const right = await browser.post("/two-factor/verify-totp", { code: await codeFor(mine.totpURI) });
  check("the right code signs in", right.status === 200 && (await browser.signedIn()));

  const stranger = await new Browser().post("/two-factor/verify-totp", { code: await codeFor(mine.totpURI) });
  check("a code without the password is worth nothing", stranger.status === 401);

  const lost = new Browser();
  await lost.signIn(owner.email);
  await lost.post("/two-factor/verify-backup-code", { code: mine.backupCodes[0] });
  check("a backup code signs in", await lost.signedIn());
  const reuse = new Browser();
  await reuse.signIn(owner.email);
  const spent = await reuse.post("/two-factor/verify-backup-code", { code: mine.backupCodes[0] });
  check("a backup code works only once", spent.status === 401 && !(await reuse.signedIn()));

  const guesser = new Browser();
  await guesser.signIn(owner.email);
  let last: Json = {};
  for (let i = 0; i < 6; i++) last = (await guesser.post("/two-factor/verify-totp", { code: await wrongCode(mine.totpURI) })).json;
  check("after 5 wrong codes the password is asked for again", last.code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", JSON.stringify(last));
  await guesser.signIn(owner.email);
  for (let i = 0; i < 5; i++) last = (await guesser.post("/two-factor/verify-totp", { code: await wrongCode(mine.totpURI) })).json;
  await guesser.signIn(owner.email);
  last = (await guesser.post("/two-factor/verify-totp", { code: await codeFor(mine.totpURI) })).json;
  check("after 10 in a row even the right code waits", last.code === "ACCOUNT_TEMPORARILY_LOCKED" && !(await guesser.signedIn()), JSON.stringify(last));
  await db.update(twoFactors).set({ failedVerificationCount: 0, lockedUntil: null }).where(eq(twoFactors.userId, owner.id));

  const fresh = await mine.browser.post("/two-factor/generate-backup-codes", { password: PASSWORD });
  const old = new Browser();
  await old.signIn(owner.email);
  const oldCode = await old.post("/two-factor/verify-backup-code", { code: mine.backupCodes[1] });
  const newCode = await old.post("/two-factor/verify-backup-code", { code: (fresh.json.backupCodes as string[])[0] });
  check("new backup codes replace the old ones", oldCode.status === 401 && newCode.status === 200);
}

// ---- an AI assistant's sign-in (OAuth) -------------------------------------
{
  const callback = "http://localhost:9999/callback";
  const registered = await new Browser().post("/oauth2/register", { client_name: "Test assistant", redirect_uris: [callback], token_endpoint_auth_method: "none" });
  const verifier = "v".repeat(64);
  const authorize = new URL(`${BASE}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    client_id: String(registered.json.client_id),
    response_type: "code",
    redirect_uri: callback,
    scope: "openid",
    state: "state-1234567890",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const browser = new Browser();
  const sent = await browser.get(authorize.toString());
  const signInPage = new URL(sent.headers.get("location") ?? "/", BASE);
  check("an assistant's request leads to the sign-in page", signInPage.pathname === "/sign-in" && signInPage.searchParams.has("sig"), `${sent.status} ${signInPage}`);
  const oauth_query = signInPage.search.slice(1);

  const first = await browser.signIn(owner.email, { oauth_query });
  check(
    "there too, a password alone gets no session and no authorization",
    first.json.twoFactorRedirect === true && !first.json.url && !(await browser.signedIn()),
    JSON.stringify(first),
  );
  const second = await browser.post("/two-factor/verify-totp", { code: await codeFor(mine.totpURI), oauth_query });
  check("the code then continues the assistant's connection", second.json.redirect === true && typeof second.json.url === "string", JSON.stringify(second));
}

// ---- resetting a lost phone ------------------------------------------------
await clearTwoFactor(owner.id);
const ownerBrowser = new Browser();
await ownerBrowser.signIn(owner.email);
const org = await auth.api.createOrganization({ headers: ownerBrowser.headers(), body: { name: "Forwarders", slug: "forwarders" } });
const otherOrg = await auth.api.createOrganization({ headers: ownerBrowser.headers(), body: { name: "Elsewhere", slug: "elsewhere" } });
const [admin, member, shared, outsider] = [await person("admin"), await person("member"), await person("shared"), await person("outsider")];
await db.insert(members).values([
  { organizationId: org!.id, userId: admin.id, role: "admin" },
  { organizationId: org!.id, userId: member.id, role: "member" },
  { organizationId: org!.id, userId: shared.id, role: "member" },
  { organizationId: otherOrg!.id, userId: shared.id, role: "member" },
  { organizationId: otherOrg!.id, userId: outsider.id, role: "member" },
]);
const contextOf = async (email: string) => {
  const browser = new Browser();
  await browser.signIn(email);
  await browser.post("/organization/set-active", { organizationId: org!.id });
  return requireOrgContext({ headers: browser.headers() });
};
const adminCtx = await contextOf(admin.email);
const memberCtx = await contextOf(member.email);
const refusedFor = async (ctx: typeof adminCtx, userId: string) =>
  resetMemberTwoFactor(ctx, userId).then(
    () => "",
    (error: Error) => error.message,
  );

check("nothing to reset is said plainly", (await resetMemberTwoFactor(adminCtx, member.id)) === false);
const theirs = await turnOn(member.email);
for (const { email } of [shared, outsider]) await turnOn(email);
// The owner belongs to two organizations; leave them in one, to test the owner rule by itself.
await db.delete(members).where(and(eq(members.organizationId, otherOrg!.id), eq(members.userId, owner.id)));
await turnOn(owner.email);

const listed = new Map((await membersWithTwoFactor(adminCtx)).map((row) => [row.userId, row.canReset]));
check(
  "an admin sees who has it on here, and whom they may reset",
  listed.size === 3 && listed.get(member.id) === true && listed.get(owner.id) === false && listed.get(shared.id) === false,
  JSON.stringify([...listed]),
);
check("a member may not see the list", await membersWithTwoFactor(memberCtx).then(() => false, () => true));
check("a member may not reset anyone", (await refusedFor(memberCtx, shared.id)) !== "");
check("an admin may not reset an owner", (await refusedFor(adminCtx, owner.id)).includes("owner"));
check("nobody resets someone who belongs to another organization too", (await refusedFor(adminCtx, shared.id)).includes("another organization"));
check("someone who is not a member here is not found", (await resetMemberTwoFactor(adminCtx, outsider.id)) === null && (await twoFactorStatus(outsider.id)).enabled);

const waiting = new Browser();
await waiting.signIn(member.email);
check("an admin resets a member", (await resetMemberTwoFactor(adminCtx, member.id)) === true && !(await twoFactorStatus(member.id)).enabled);
const left = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, member.id));
const pending = await db.select({ id: verifications.id }).from(verifications).where(eq(verifications.value, member.id));
check("the reset ends their sessions and half-finished sign-ins", left.length === 0 && pending.length === 0);
const late = await waiting.post("/two-factor/verify-totp", { code: await codeFor(theirs.totpURI) });
check("the lost phone's code is worth nothing now", late.status === 401 && !(await waiting.signedIn()));
const back = new Browser();
await back.signIn(member.email);
check("they get back in with their password", await back.signedIn());
await turnOn(member.email);
check("and can set it up again", (await twoFactorStatus(member.id)).enabled);

console.log(failures ? `\n✗ ${failures} failure(s)` : "\n✓ all two-factor checks pass");
process.exit(failures ? 1 : 0);
