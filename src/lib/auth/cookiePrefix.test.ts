import { afterEach, describe, expect, test } from "bun:test";
import { authCookiePrefix, sessionCookie } from "./cookiePrefix";

const original = process.env.AUTH_COOKIE_PREFIX;
afterEach(() => {
  if (original === undefined) delete process.env.AUTH_COOKIE_PREFIX;
  else process.env.AUTH_COOKIE_PREFIX = original;
});
const request = (cookie: string) => new Request("http://localhost/", { headers: { cookie } });

describe("sign-in cookie prefix", () => {
  test("defaults to Better Auth's, so existing sessions keep working", () => {
    expect(authCookiePrefix({})).toBe("better-auth");
    expect(authCookiePrefix({ AUTH_COOKIE_PREFIX: " " })).toBe("better-auth");
  });

  test("refuses characters a cookie name cannot hold", () => {
    expect(() => authCookiePrefix({ AUTH_COOKIE_PREFIX: "demo; Path=/" })).toThrow();
  });

  test("each copy reads only its own session", () => {
    const both = request("better-auth.session_token=real; agentsdr-demo.session_token=demo");
    delete process.env.AUTH_COOKIE_PREFIX;
    expect(sessionCookie(both)).toBe("real");
    process.env.AUTH_COOKIE_PREFIX = "agentsdr-demo";
    expect(sessionCookie(both)).toBe("demo");
    expect(sessionCookie(request("better-auth.session_token=real"))).toBeNull();
    expect(sessionCookie(request("__Secure-agentsdr-demo.session_token=https"))).toBe("https");
  });
});
