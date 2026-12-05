import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createWebSessionToken,
  verifyWebSessionToken,
  webAuthConfigStatus,
  webPrincipal,
  requireSameOrigin,
  WEB_SESSION_COOKIE,
  renewedWebSessionToken,
  WEB_SESSION_RENEW_AFTER_SECONDS,
  WEB_SESSION_MAX_AGE_SECONDS,
} from "./web-auth";

const env = {
  NODE_ENV: "production",
  MYEVE_ACCESS_PASSWORD: "a-production-password",
  MYEVE_SESSION_SECRET: "a-session-secret-that-is-long-enough-for-production",
  MYEVE_OWNER_ID: "owner-123",
} as NodeJS.ProcessEnv;

describe("web owner authentication", () => {
  afterEach(() => vi.useRealTimers());
  it("accepts a signed owner session", () => {
    const now = Date.UTC(2026, 8, 14);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const token = createWebSessionToken(env, now);
    const request = new Request("https://sofie.example/api/files", {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${encodeURIComponent(token)}` },
    });

    expect(webAuthConfigStatus(env)).toEqual({ configured: true, missing: [] });
    expect(webPrincipal(request, env)).toEqual({ id: "owner-123" });
  });

  it("rejects a modified session token", () => {
    const now = Date.UTC(2026, 8, 14);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const token = createWebSessionToken(env, now);

    expect(verifyWebSessionToken(`${token}modified`, env, now)).toBeNull();
  });
  it("renews an aged verified session with the same owner and credential version", () => {
    const issued=Date.UTC(2026,11,1),now=issued+(WEB_SESSION_RENEW_AFTER_SECONDS+1)*1000;
    const token=createWebSessionToken(env,issued,env.MYEVE_OWNER_ID,7),renewed=renewedWebSessionToken(token,env,now);
    expect(renewed).not.toBeNull();expect(renewed).not.toBe(token);expect(verifyWebSessionToken(renewed,env,now)).toEqual({id:env.MYEVE_OWNER_ID});
    const payload=JSON.parse(Buffer.from(renewed!.split('.')[0],'base64url').toString());
    expect(payload.credentialVersion).toBe(7);expect(payload.iat).toBe(now/1000);expect(payload.exp-payload.iat).toBe(WEB_SESSION_MAX_AGE_SECONDS);
  });
  it("does not renew a fresh, expired, altered or foreign-owner session", () => {
    const issued=Date.UTC(2026,11,1),token=createWebSessionToken(env,issued);
    expect(renewedWebSessionToken(token,env,issued+1000)).toBeNull();
    expect(renewedWebSessionToken(token,env,issued+WEB_SESSION_MAX_AGE_SECONDS*1000)).toBeNull();
    expect(renewedWebSessionToken(token+'altered',env,issued+86401_000)).toBeNull();
    expect(renewedWebSessionToken(token,{...env,MYEVE_OWNER_ID:'another-owner'},issued+86401_000)).toBeNull();
  });
});

describe("QA-32 loopback origin normalization (requireSameOrigin)", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("keeps exact origins in production, including loopback aliases", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(requireSameOrigin(new Request("http://localhost:3000/api/auth/password", {method:"POST",headers:{origin:"http://127.0.0.1:3000"}}))?.status).toBe(403);
    expect(requireSameOrigin(new Request("https://tester.example/api/auth/password", {method:"POST",headers:{origin:"https://tester.example"}}))).toBeNull();
  });
  it.each(["http://localhost:3001", "https://localhost:3000", "http://other.localhost:3000", "null", "invalid origin"])("denies non-equivalent origin %s", origin => {
    expect(requireSameOrigin(new Request("http://localhost:3000/api/threads", {method:"POST",headers:{origin}}))?.status).toBe(403);
  });
  it("allows POST from 127.0.0.1 when request.url is localhost (Next.js rewrite)", () => {
    const request = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:3000" },
    });
    expect(requireSameOrigin(request)).toBeNull();
  });

  it("allows POST from ::1 when request.url is localhost", () => {
    const request = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { origin: "http://[::1]:3000" },
    });
    expect(requireSameOrigin(request)).toBeNull();
  });

  it("still blocks a genuinely cross-origin POST from a non-loopback origin", () => {
    const request = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { origin: "https://malicious.example.com" },
    });
    const response = requireSameOrigin(request);
    expect(response).not.toBeNull();
    expect(response?.status).toBe(403);
  });

  it("blocks cross-origin POST when sec-fetch-site is cross-site regardless of origin header", () => {
    const request = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        "sec-fetch-site": "cross-site",
      },
    });
    const response = requireSameOrigin(request);
    expect(response).not.toBeNull();
    expect(response?.status).toBe(403);
  });

  it("allows GET requests without an origin header (non-mutation)", () => {
    const request = new Request("http://localhost:3000/api/threads", {
      method: "GET",
    });
    expect(requireSameOrigin(request)).toBeNull();
  });
});
