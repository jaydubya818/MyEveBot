import { isPartnerPrincipal, partnerPrivateRoute } from "./private-owner-boundary.ts";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { apiError } from "./api-errors.ts";
import { deploymentOwnerId } from "./owner-identity.ts";

export const WEB_SESSION_COOKIE = "myeve_session";
export const LEGACY_WEB_SESSION_COOKIE = "sofie_session";
/** A device stays signed in while it is used: each visit after a day re-issues the session (sliding renewal), so only 30 days without a visit signs it out. */
export const WEB_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const WEB_SESSION_RENEW_AFTER_SECONDS = 24 * 60 * 60;

const MIN_PASSWORD_LENGTH = 12;
const MIN_SECRET_LENGTH = 32;

interface WebSessionPayload {
  exp: number;
  iat: number;
  sub: string;
  v: 1;
  nonce?: string;
  credentialVersion?: number;
  installation?: string;
}

export interface WebPrincipal {
  id: string;
}

export interface WebAuthConfigStatus {
  configured: boolean;
  missing: string[];
}

function configuredValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value && value.length > 0 ? value : null;
}

function configuredAlias(
  env: NodeJS.ProcessEnv,
  preferred: string,
  legacy: string,
): string | null {
  return configuredValue(env, preferred) ?? configuredValue(env, legacy);
}

export function webAuthConfigStatus(env: NodeJS.ProcessEnv = process.env): WebAuthConfigStatus {
  const missing: string[] = [];
  const password = configuredAlias(env, "MYEVE_ACCESS_PASSWORD", "SOFIE_ACCESS_PASSWORD");
  const secret = configuredAlias(env, "MYEVE_SESSION_SECRET", "SOFIE_SESSION_SECRET");
  if (!applicationPasswordsEnabled(env) && (password === null || password.length < MIN_PASSWORD_LENGTH)) {
    missing.push("MYEVE_ACCESS_PASSWORD");
  }
  if (secret === null || secret.length < MIN_SECRET_LENGTH) {
    missing.push("MYEVE_SESSION_SECRET");
  }
  if (applicationPasswordsEnabled(env) && !env.DATABASE_URL?.trim()) missing.push("DATABASE_URL");
  if (applicationPasswordsEnabled(env) && env.VERCEL && !env.VERCEL_PROJECT_ID?.trim()) missing.push("VERCEL_PROJECT_ID");
  const partnerId = configuredValue(env, "MYEVE_PARTNER_OWNER_ID");
  const partnerPassword = configuredValue(env, "MYEVE_PARTNER_ACCESS_PASSWORD");
  if (partnerId || partnerPassword) {
    if (!partnerId || partnerId === deploymentOwnerId(env)) missing.push("MYEVE_PARTNER_OWNER_ID");
    if (!applicationPasswordsEnabled(env) && (!partnerPassword || partnerPassword.length < MIN_PASSWORD_LENGTH || (password && safeEqual(partnerPassword, password)))) missing.push("MYEVE_PARTNER_ACCESS_PASSWORD");
  }
  return { configured: missing.length === 0, missing };
}

export function applicationPasswordsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MYEVE_APPLICATION_PASSWORDS === "true";
}

export function webAuthRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  // The engineering pilot exercises real owner boundaries even on a dev server.
  return env.NODE_ENV === "production" || env.MYEVE_ENGINEERING_MODE === "dogfood" || !!env.MYEVE_PARTNER_OWNER_ID;
}

function signature(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedPayload).digest("base64url");
}

function safeEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left.normalize("NFC")).digest();
  const rightHash = createHash("sha256").update(right.normalize("NFC")).digest();
  return timingSafeEqual(leftHash, rightHash);
}

export function passwordMatches(
  candidate: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = configuredAlias(env, "MYEVE_ACCESS_PASSWORD", "SOFIE_ACCESS_PASSWORD");
  return expected !== null && safeEqual(candidate, expected);
}

export function createWebSessionToken(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
  ownerId = deploymentOwnerId(env),
  credentialVersion?: number,
): string {
  const auth = webAuthConfigStatus(env);
  if (!auth.configured) throw new Error("MyEve web authentication is not configured");
  const secret = configuredAlias(env, "MYEVE_SESSION_SECRET", "SOFIE_SESSION_SECRET")!;
  if (!configuredOwnerIds(env).includes(ownerId)) throw new Error("Unknown owner");
  const issuedAt = Math.floor(now / 1000);
  const payload: WebSessionPayload = {
    exp: issuedAt + WEB_SESSION_MAX_AGE_SECONDS,
    iat: issuedAt,
    sub: ownerId,
    v: 1,
    nonce: randomUUID(),
    ...(credentialVersion === undefined ? {} : { credentialVersion }),
    ...(applicationPasswordsEnabled(env) ? { installation: env.VERCEL_PROJECT_ID?.trim() || "local" } : {}),
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encodedPayload}.${signature(encodedPayload, secret)}`;
}

export function verifyWebSessionToken(
  token: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): WebPrincipal | null {
  if (!token || token.length > 4096 || !webAuthConfigStatus(env).configured) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) return null;
  const [encodedPayload, suppliedSignature] = parts;
  const secret = configuredAlias(env, "MYEVE_SESSION_SECRET", "SOFIE_SESSION_SECRET")!;
  const expectedSignature = signature(encodedPayload, secret);
  if (!safeEqual(suppliedSignature, expectedSignature)) return null;

  try {
    const payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Partial<WebSessionPayload>;
    const current = Math.floor(now / 1000);
    if (
      payload.v !== 1 ||
      typeof payload.sub !== "string" || !configuredOwnerIds(env).includes(payload.sub) ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number" ||
      payload.iat > current + 60 ||
      payload.exp <= current
      || (payload.credentialVersion !== undefined && (!Number.isSafeInteger(payload.credentialVersion) || payload.credentialVersion < 0))
      || (payload.installation !== undefined && payload.installation !== (env.VERCEL_PROJECT_ID?.trim() || "local"))
    ) {
      return null;
    }
    return { id: payload.sub };
  } catch {
    return null;
  }
}

/**
 * Sliding renewal. A session token that already verifies and is older than a day is re-issued for the same owner and credential version
 * (a changed password still invalidates it). Callers must have authenticated the request first (revocation and credential checks).
 */
export function renewedWebSessionToken(token: string | null, env: NodeJS.ProcessEnv = process.env, now = Date.now()): string | null {
  const principal = verifyWebSessionToken(token, env, now);
  if (!token || !principal) return null;
  const payload = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8")) as WebSessionPayload;
  if (Math.floor(now / 1000) - payload.iat < WEB_SESSION_RENEW_AFTER_SECONDS) return null;
  return createWebSessionToken(env, now, principal.id, payload.credentialVersion);
}

export function cookieValue(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie");
  if (raw === null) return null;
  for (const pair of raw.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  return null;
}

export function webPrincipal(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): WebPrincipal | null {
  if (!webAuthRequired(env)) return { id: deploymentOwnerId(env) };
  const principal = verifyWebSessionToken(
    cookieValue(request, WEB_SESSION_COOKIE) ?? cookieValue(request, LEGACY_WEB_SESSION_COOKIE),
    env,
  );
  const browserOwner=request.headers.get("x-myeve-browser-owner");
  return browserOwner && browserOwner!==principal?.id ? null : principal;
}

/** Normalize loopback hostnames for the same-origin check so that
 * http://127.0.0.1:PORT and http://localhost:PORT are treated as the same
 * origin. Next.js rewrites request.url hostname to `localhost`, but the
 * browser may send `Origin: http://127.0.0.1:PORT`. This is safe because
 * development aliases are used only outside production. Production keeps
 * the exact scheme/host/port origin comparison. */
function normalizeOriginForComparison(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    // URL.hostname for IPv6 addresses includes the brackets, e.g. "[::1]".
    if (u.hostname === "127.0.0.1" || u.hostname === "[::1]") u.hostname = "localhost";
    return u.origin;
  } catch {
    return rawUrl;
  }
}

function isUnsafeCrossOrigin(request: Request): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())) return false;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site") return true;
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    return process.env.NODE_ENV === "production"
      ? new URL(origin).origin !== new URL(request.url).origin
      : normalizeOriginForComparison(origin) !== normalizeOriginForComparison(request.url);
  } catch {
    return true;
  }
}

export function requireSameOrigin(request: Request): Response | null {
  return isUnsafeCrossOrigin(request)
    ? apiError(request, 403, "cross_origin_request", "This request was not allowed.")
    : null;
}

/**
 * Protects Next.js route handlers with the same signed owner session used by
 * the Eve HTTP channel. Development stays frictionless; production fails
 * closed when credentials are missing or the cookie is invalid.
 */
export async function requireWebAuth(request: Request): Promise<Response | null> {
  if (!webAuthRequired()) return null;
  if (!webAuthConfigStatus().configured) {
    return apiError(
      request,
      503,
      "auth_not_configured",
      "Personal-agent access is not configured for this deployment.",
    );
  }
  const crossOrigin = requireSameOrigin(request);
  if (crossOrigin) return crossOrigin;
  const principal=await authenticateWebPrincipal(request);
  if (principal === null) {
    return apiError(request, 401, "authentication_required", "Sign in to continue.");
  }
  if(isPartnerPrincipal(principal.id) && !new URL(request.url).pathname.startsWith("/api/auth/") && !partnerPrivateRoute(new URL(request.url).pathname,request.method))
    return apiError(request,403,"deployment_account_private","This connection or service belongs to the deployment owner. It is not shared with your account.");
  return null;
}

export function configuredOwnerIds(env: NodeJS.ProcessEnv = process.env): string[] {
  const partner = configuredValue(env, "MYEVE_PARTNER_OWNER_ID");
  return [deploymentOwnerId(env), ...(partner ? [partner] : [])];
}
export function ownerForPassword(candidate: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!webAuthConfigStatus(env).configured) return null;
  const primary = passwordMatches(candidate, env);
  const partnerPassword = configuredValue(env, "MYEVE_PARTNER_ACCESS_PASSWORD");
  const partner = partnerPassword !== null && safeEqual(candidate, partnerPassword);
  if (primary === partner) return null;
  return primary ? deploymentOwnerId(env) : configuredValue(env, "MYEVE_PARTNER_OWNER_ID");
}

/** Cryptographic extraction alone is not authorization when durable revocation is enabled. */
export async function authenticateWebPrincipal(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebPrincipal | null> {
  const principal = webPrincipal(request, env);
  if (!principal) return null;
  const token = cookieValue(request, WEB_SESSION_COOKIE) ?? cookieValue(request, LEGACY_WEB_SESSION_COOKIE);
  if (!webAuthRequired(env)) return principal;
  if (!token) return null;
  try {
    if (applicationPasswordsEnabled(env)) {
      const { credentialVersion } = await import("./password-store.ts");
      const payload = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8")) as WebSessionPayload;
      if ((payload.credentialVersion ?? 0) !== await credentialVersion(principal.id, env)) return null;
    }
    if (env.MYEVE_DURABLE_WEB_SESSIONS === "true") {
      const { sessionRevoked } = await import("./web-session-store.ts");
      if (await sessionRevoked(principal.id, token)) return null;
    }
    return principal;
  } catch {
    // Missing migration, unreachable storage and ambiguous readback all deny access.
    return null;
  }
}

export async function revokeWebSession(request: Request): Promise<void> {
  if (process.env.MYEVE_DURABLE_WEB_SESSIONS !== "true") return;
  const { revokeSession } = await import("./web-session-store.ts");
  for (const name of [WEB_SESSION_COOKIE, LEGACY_WEB_SESSION_COOKIE]) {
    const token = cookieValue(request, name);
    const principal = verifyWebSessionToken(token);
    if (token && principal) {
      const payload = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8")) as WebSessionPayload;
      await revokeSession(principal.id, token, new Date(payload.exp * 1000));
    }
  }
}
