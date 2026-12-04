/**
 * DAOM Learning — Cliente Bidireccional SSO con DAOM ID (H022 Phase 3)
 *
 * - Controlado estrictamente por feature flag `ENABLE_DAOM_ID_SSO === "true"` (default `"false"`).
 * - Todas las cookies son estrictamente host-only (JAMÁS `Domain=`).
 * - Cero access tokens en URLs.
 * - Verificación criptográfica ES256 mediante WebCrypto nativo (`globalThis.crypto.subtle`, ECDSA P-256 SHA-256).
 * - Cero auto-merge por email: vinculación explícita 1:1 con consentimiento y prueba de titularidad.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { NextResponse } from "next/server";
import { getPublicBaseUrl } from "@/lib/auth/google";

export const DEFAULT_DAOM_ID_SSO_ISSUER = "https://www.daom-weightlifting.com/api/v1/auth/daom-id/sso";
export const DEFAULT_DAOM_ID_SSO_CLIENT_ID = "daom-learning";

export const DAOM_SSO_TX_COOKIE = "daom_learning_sso_tx";
export const DAOM_SSO_PENDING_LINK_COOKIE = "daom_learning_sso_pending_link";
export const DAOM_SSO_CHECKED_COOKIE = "daom_sso_checked";

export const OIDC_BACKCHANNEL_LOGOUT_EVENT =
  "http://schemas.openid.net/event/backchannel-logout";

export const SSO_NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  "Referrer-Policy": "no-referrer",
} as const;

const DEFAULT_JWT_SECRET = "super_secret_jwt_key_at_least_32_characters_long_daom_2026";
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedJwks {
  keys: Record<string, any>[];
  fetchedAt: number;
}

const es256JwksCache = new Map<string, CachedJwks>();

function readRuntimeVar(name: string): string {
  try {
    const cfContext = (globalThis as any)[Symbol.for("__cloudflare-context__")];
    const cfEnv = cfContext?.env || (globalThis as any).env;
    if (cfEnv && typeof cfEnv[name] === "string" && cfEnv[name].trim()) {
      return cfEnv[name].trim();
    }
  } catch {}
  return String(process.env[name] || "").trim();
}

function getSigningSecret(): Uint8Array {
  const configured = readRuntimeVar("JWT_SECRET");
  const isProd = process.env.NODE_ENV === "production" && process.env.VITEST !== "true";
  if (isProd) {
    if (!configured || configured.length < 32) {
      throw new Error("JWT_SECRET_MISSING_OR_TOO_SHORT_IN_PRODUCTION");
    }
    return new TextEncoder().encode(configured);
  }
  return new TextEncoder().encode(configured || DEFAULT_JWT_SECRET);
}

const DEFAULT_OUTBOUND_TIMEOUT_MS = 4500;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_OUTBOUND_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function isDaomIdSsoEnabled(): boolean {
  return readRuntimeVar("ENABLE_DAOM_ID_SSO").toLowerCase() === "true";
}

export interface DaomIdSsoConfig {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicOrigin: string;
  callbackUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  introspectUrl: string;
  logoutUrl: string;
}

export function getDaomIdSsoConfig(request?: Request): DaomIdSsoConfig {
  const issuer = (readRuntimeVar("DAOM_ID_SSO_ISSUER") || DEFAULT_DAOM_ID_SSO_ISSUER).replace(
    /\/+$/,
    ""
  );
  const clientId = readRuntimeVar("DAOM_ID_SSO_CLIENT_ID") || DEFAULT_DAOM_ID_SSO_CLIENT_ID;
  const clientSecret = readRuntimeVar("DAOM_ID_SSO_CLIENT_SECRET");
  const publicOrigin = (readRuntimeVar("APP_URL") || getPublicBaseUrl(request)).replace(/\/+$/, "");

  return {
    enabled: isDaomIdSsoEnabled(),
    issuer,
    clientId,
    clientSecret,
    publicOrigin,
    callbackUrl: `${publicOrigin}/api/auth/daom-id/sso/callback`,
    authorizeUrl: `${issuer}/authorize`,
    tokenUrl: `${issuer}/token`,
    jwksUrl: `${issuer}/jwks`,
    introspectUrl: `${issuer}/introspect`,
    logoutUrl: `${issuer}/logout`,
  };
}

export function buildDaomIdSsoLogoutUrl(request?: Request): string {
  const cfg = getDaomIdSsoConfig(request);
  const postLogoutRedirectUri = `${cfg.publicOrigin}/login`;
  return `${cfg.logoutUrl}?client_id=${encodeURIComponent(cfg.clientId)}&post_logout_redirect_uri=${encodeURIComponent(postLogoutRedirectUri)}`;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

export function createPkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

export function generateSsoRandomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sanitizeSsoReturnTo(
  raw: string | null | undefined,
  defaultPath = "/campus"
): string {
  if (!raw || typeof raw !== "string") return defaultPath;
  // Rechazar cualquier carácter de control (CR, LF, NUL, tabs, etc.)
  if (/[\x00-\x1f\x7f]/.test(raw)) return defaultPath;

  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return defaultPath;
  if (trimmed.startsWith("//")) return defaultPath;
  if (trimmed.includes("\\")) return defaultPath;

  const pathPart = trimmed.split(/[?#]/, 1)[0];
  if (pathPart.includes("://") || /^\/+https?:/i.test(trimmed)) {
    return defaultPath;
  }

  try {
    const sentinelOrigin = "https://learning.daom-weightlifting.com";
    const parsed = new URL(trimmed, sentinelOrigin);
    if (parsed.origin !== sentinelOrigin) return defaultPath;
    if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) {
      return defaultPath;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return defaultPath;
  }
}

export function isAdminPath(redirectPath: string | null | undefined): boolean {
  if (!redirectPath || typeof redirectPath !== "string") return false;
  const trimmed = redirectPath.trim();
  return trimmed === "/admin" || trimmed.startsWith("/admin/") || trimmed.startsWith("/admin?");
}

export function readCookieFromRequest(request: Request | undefined, name: string): string | null {
  const raw = request?.headers?.get("cookie") || "";
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return null;
}

export function setHostOnlyCookie(
  res: NextResponse,
  name: string,
  value: string,
  maxAgeSeconds: number
): void {
  // Estrictamente host-only: JAMÁS se define `domain`.
  res.cookies.set({
    name,
    value,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeSeconds,
  });
}

export function clearHostOnlyCookie(res: NextResponse, name: string): void {
  res.cookies.set({
    name,
    value: "",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}

// ==============================================================================
// Cookies Firmadas de Transacción y Vinculación Pendiente (Host-Only, 10m TTL)
// ==============================================================================

export interface SsoTxPayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  prompt?: "none" | "login" | null;
}

export async function signSsoTxCookie(payload: SsoTxPayload): Promise<string> {
  return await new SignJWT({
    state: payload.state,
    nonce: payload.nonce,
    codeVerifier: payload.codeVerifier,
    returnTo: sanitizeSsoReturnTo(payload.returnTo, "/campus"),
    prompt: payload.prompt || null,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .setIssuer("daom-learning-sso-tx")
    .sign(getSigningSecret());
}

export async function verifySsoTxCookie(
  token: string | null | undefined
): Promise<SsoTxPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getSigningSecret(), {
      issuer: "daom-learning-sso-tx",
      algorithms: ["HS256"],
    });
    const state = String(payload.state || "").trim();
    const nonce = String(payload.nonce || "").trim();
    const codeVerifier = String(payload.codeVerifier || "").trim();
    const returnTo = sanitizeSsoReturnTo(
      typeof payload.returnTo === "string" ? payload.returnTo : "/campus",
      "/campus"
    );
    const prompt =
      payload.prompt === "none" || payload.prompt === "login" ? payload.prompt : null;

    if (!state || !nonce || !codeVerifier) return null;
    return { state, nonce, codeVerifier, returnTo, prompt };
  } catch {
    return null;
  }
}

export interface SsoPendingLinkPayload {
  daomIdSub: string;
  ssoSid: string;
  email: string;
  fullName: string;
  returnTo: string;
  hasPassword: boolean;
}

export async function signSsoPendingLinkCookie(payload: SsoPendingLinkPayload): Promise<string> {
  return await new SignJWT({
    daomIdSub: payload.daomIdSub,
    ssoSid: payload.ssoSid,
    email: payload.email.toLowerCase().trim(),
    fullName: payload.fullName,
    returnTo: sanitizeSsoReturnTo(payload.returnTo, "/campus"),
    hasPassword: Boolean(payload.hasPassword),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .setIssuer("daom-learning-sso-pending-link")
    .sign(getSigningSecret());
}

export async function verifySsoPendingLinkCookie(
  token: string | null | undefined
): Promise<SsoPendingLinkPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getSigningSecret(), {
      issuer: "daom-learning-sso-pending-link",
      algorithms: ["HS256"],
    });
    const daomIdSub = String(payload.daomIdSub || "").trim();
    const ssoSid = String(payload.ssoSid || "").trim();
    const email = String(payload.email || "").trim().toLowerCase();
    const fullName = String(payload.fullName || "").trim();
    const returnTo = sanitizeSsoReturnTo(
      typeof payload.returnTo === "string" ? payload.returnTo : "/campus",
      "/campus"
    );
    const hasPassword = Boolean(payload.hasPassword);

    if (!daomIdSub || !email) return null;
    return { daomIdSub, ssoSid, email, fullName, returnTo, hasPassword };
  } catch {
    return null;
  }
}

// ==============================================================================
// Verificador Criptográfico ES256 Nativo con WebCrypto (ECDSA P-256 + SHA-256)
// ==============================================================================

function base64UrlToBytes(segment: string): Uint8Array<ArrayBuffer> {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const buf = Buffer.from(padded, "base64");
  const out = new Uint8Array(new ArrayBuffer(buf.length));
  out.set(buf);
  return out;
}

function decodeBase64UrlJson(segment: string): Record<string, any> {
  const bytes = base64UrlToBytes(segment);
  const parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JWT_SEGMENT_NOT_OBJECT");
  }
  return parsed;
}

async function importEs256Jwk(jwk: Record<string, any>): Promise<CryptoKey | null> {
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256") return null;
  if (typeof jwk.x !== "string" || typeof jwk.y !== "string") return null;
  if (jwk.use && jwk.use !== "sig") return null;
  if (jwk.alg && jwk.alg !== "ES256") return null;

  try {
    return await globalThis.crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: jwk.x,
        y: jwk.y,
        ext: true,
      },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
  } catch {
    return null;
  }
}

async function fetchJwksKeys(
  jwksUrl: string,
  opts: { forceRefresh?: boolean; fetchImpl?: typeof fetch } = {}
): Promise<{ keys: Record<string, any>[]; fromCache: boolean }> {
  const cached = es256JwksCache.get(jwksUrl);
  if (!opts.forceRefresh && cached && Date.now() - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return { keys: cached.keys, fromCache: true };
  }

  const httpFetch = opts.fetchImpl || fetch;
  const res = await fetchWithTimeout(
    jwksUrl,
    {
      method: "GET",
      headers: { Accept: "application/json" },
    },
    DEFAULT_OUTBOUND_TIMEOUT_MS,
    httpFetch
  );
  if (!res.ok) {
    throw new Error(`JWKS_FETCH_FAILED_${res.status}`);
  }
  const data = (await res.json()) as { keys?: unknown };
  const keys = Array.isArray(data?.keys)
    ? data.keys.filter((k): k is Record<string, any> => Boolean(k && typeof k === "object"))
    : [];

  es256JwksCache.set(jwksUrl, { keys, fetchedAt: Date.now() });
  return { keys, fromCache: false };
}

export function clearSsoJwksCache(): void {
  es256JwksCache.clear();
}

export type Es256RawVerifyResult =
  | { ok: true; header: Record<string, any>; payload: Record<string, any> }
  | { ok: false; error: string };

/**
 * Verifica un JWT firmado con ES256 (ECDSA P-256 / SHA-256) usando exclusivamente
 * `globalThis.crypto.subtle` contra un endpoint JWKS (caché 5m + 1 refresco ante `kid` desconocido)
 * o una clave pública explícita.
 */
export async function verifyEs256JwtWithJwks(params: {
  token: string;
  jwksUrl?: string;
  fetchImpl?: typeof fetch;
  customPublicKey?: CryptoKey | Record<string, any>;
  clockToleranceSec?: number;
  nowSec?: number;
}): Promise<Es256RawVerifyResult> {
  const raw = String(params.token || "").trim();
  const segments = raw.split(".");
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
    return { ok: false, error: "JWT_MALFORMED" };
  }

  let header: Record<string, any>;
  let payload: Record<string, any>;
  let signatureBytes: Uint8Array<ArrayBuffer>;
  try {
    header = decodeBase64UrlJson(segments[0]);
    payload = decodeBase64UrlJson(segments[1]);
    signatureBytes = base64UrlToBytes(segments[2]);
  } catch {
    return { ok: false, error: "JWT_DECODE_FAILED" };
  }

  if (header.alg !== "ES256") {
    return { ok: false, error: "JWT_UNSUPPORTED_ALG" };
  }

  // Firma JWS ES256 estándar (IEEE P1363 raw r||s de 64 bytes para P-256)
  if (signatureBytes.byteLength !== 64) {
    return { ok: false, error: "JWT_INVALID_SIGNATURE_LENGTH" };
  }

  const signingInput = new TextEncoder().encode(`${segments[0]}.${segments[1]}`);
  const kid = typeof header.kid === "string" && header.kid.trim() ? header.kid.trim() : null;

  let verifiedSig = false;

  if (params.customPublicKey) {
    const key =
      "type" in params.customPublicKey
        ? (params.customPublicKey as CryptoKey)
        : await importEs256Jwk(params.customPublicKey as Record<string, any>);
    if (!key) {
      return { ok: false, error: "JWT_INVALID_CUSTOM_KEY" };
    }
    try {
      verifiedSig = await globalThis.crypto.subtle.verify(
        { name: "ECDSA", hash: { name: "SHA-256" } },
        key,
        signatureBytes,
        signingInput
      );
    } catch {
      verifiedSig = false;
    }
  } else {
    if (!params.jwksUrl) {
      return { ok: false, error: "JWKS_URL_MISSING" };
    }

    const selectCandidates = (keys: Record<string, any>[]) =>
      kid ? keys.filter((k) => k.kid === kid) : keys;

    try {
      let { keys, fromCache } = await fetchJwksKeys(params.jwksUrl, {
        forceRefresh: false,
        fetchImpl: params.fetchImpl,
      });
      let candidates = selectCandidates(keys);

      if (candidates.length === 0 && fromCache) {
        const refreshed = await fetchJwksKeys(params.jwksUrl, {
          forceRefresh: true,
          fetchImpl: params.fetchImpl,
        });
        candidates = selectCandidates(refreshed.keys);
      }

      if (candidates.length === 0) {
        return { ok: false, error: "JWKS_KEY_NOT_FOUND" };
      }

      for (const jwk of candidates) {
        const cryptoKey = await importEs256Jwk(jwk);
        if (!cryptoKey) continue;
        try {
          const ok = await globalThis.crypto.subtle.verify(
            { name: "ECDSA", hash: { name: "SHA-256" } },
            cryptoKey,
            signatureBytes,
            signingInput
          );
          if (ok) {
            verifiedSig = true;
            break;
          }
        } catch {
          // Probar siguiente candidato si existe
        }
      }
    } catch (err: any) {
      return { ok: false, error: err?.message || "JWKS_VERIFICATION_ERROR" };
    }
  }

  if (!verifiedSig) {
    return { ok: false, error: "JWT_SIGNATURE_INVALID" };
  }

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = params.clockToleranceSec ?? 5;

  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp <= nowSec - tolerance) {
    return { ok: false, error: "JWT_EXPIRED" };
  }

  if (payload.nbf !== undefined) {
    const nbf = Number(payload.nbf);
    if (!Number.isFinite(nbf) || nbf > nowSec + tolerance) {
      return { ok: false, error: "JWT_NOT_YET_VALID" };
    }
  }

  if (payload.iat !== undefined) {
    const iat = Number(payload.iat);
    if (!Number.isFinite(iat) || iat > nowSec + 120) {
      return { ok: false, error: "JWT_INVALID_IAT" };
    }
  }

  return { ok: true, header, payload };
}

function audienceMatches(aud: unknown, expectedClientId: string): boolean {
  if (typeof aud === "string") {
    return aud === expectedClientId;
  }
  if (Array.isArray(aud)) {
    return aud.some((item) => typeof item === "string" && item === expectedClientId);
  }
  return false;
}

export interface VerifiedSsoIdTokenClaims {
  sub: string;
  sid: string;
  email: string;
  emailVerified: true;
  name: string;
  nonce: string;
  iss: string;
  aud: string | string[];
  exp: number;
}

export interface VerifiedSsoLogoutTokenClaims {
  jti: string;
  sub: string | null;
  sid: string | null;
  iss: string;
  aud: string | string[];
  exp: number;
}

export async function verifySsoEs256Jwt(params: {
  token: string;
  expectedType: "id_token";
  issuer: string;
  clientId: string;
  expectedNonce: string;
  fetchImpl?: typeof fetch;
  nowSec?: number;
}): Promise<{ ok: true; claims: VerifiedSsoIdTokenClaims } | { ok: false; error: string }>;

export async function verifySsoEs256Jwt(params: {
  token: string;
  expectedType: "logout_token";
  issuer: string;
  clientId: string;
  fetchImpl?: typeof fetch;
  nowSec?: number;
}): Promise<{ ok: true; claims: VerifiedSsoLogoutTokenClaims } | { ok: false; error: string }>;

export async function verifySsoEs256Jwt(params: {
  token: string;
  expectedType: "id_token" | "logout_token";
  issuer: string;
  clientId: string;
  expectedNonce?: string;
  fetchImpl?: typeof fetch;
  nowSec?: number;
}): Promise<
  | { ok: true; claims: VerifiedSsoIdTokenClaims | VerifiedSsoLogoutTokenClaims }
  | { ok: false; error: string }
> {
  const normalizedIssuer = params.issuer.replace(/\/+$/, "");
  const jwksUrl = `${normalizedIssuer}/jwks`;

  const verified = await verifyEs256JwtWithJwks({
    token: params.token,
    jwksUrl,
    fetchImpl: params.fetchImpl,
    nowSec: params.nowSec,
  });

  if (!verified.ok) {
    return verified;
  }

  const { header, payload } = verified;
  const headerTyp = String(header.typ || "").trim().toLowerCase();

  if (String(payload.iss || "").replace(/\/+$/, "") !== normalizedIssuer) {
    return { ok: false, error: "SSO_JWT_INVALID_ISS" };
  }

  if (!audienceMatches(payload.aud, params.clientId)) {
    return { ok: false, error: "SSO_JWT_INVALID_AUD" };
  }

  if (params.expectedType === "id_token") {
    if (headerTyp === "logout+jwt") {
      return { ok: false, error: "SSO_ID_TOKEN_FORBIDDEN_TYP" };
    }

    const tokenNonce = typeof payload.nonce === "string" ? payload.nonce.trim() : "";
    const expectedNonce = String(params.expectedNonce || "").trim();
    if (!expectedNonce || !tokenNonce || !timingSafeEqualStr(tokenNonce, expectedNonce)) {
      return { ok: false, error: "SSO_ID_TOKEN_NONCE_MISMATCH" };
    }

    if (payload.email_verified !== true) {
      return { ok: false, error: "SSO_ID_TOKEN_EMAIL_NOT_VERIFIED" };
    }

    const sub = String(payload.sub || "").trim();
    const sid = String(payload.sid || "").trim();
    const email = String(payload.email || "").trim().toLowerCase();

    if (!sub) return { ok: false, error: "SSO_ID_TOKEN_MISSING_SUB" };
    if (!sid) return { ok: false, error: "SSO_ID_TOKEN_MISSING_SID" };
    if (!email) return { ok: false, error: "SSO_ID_TOKEN_MISSING_EMAIL" };

    const name =
      String(payload.name || payload.full_name || "").trim() ||
      `${String(payload.given_name || "").trim()} ${String(payload.family_name || "").trim()}`.trim() ||
      "Alumno DAOM";

    return {
      ok: true,
      claims: {
        sub,
        sid,
        email,
        emailVerified: true,
        name,
        nonce: tokenNonce,
        iss: String(payload.iss),
        aud: payload.aud,
        exp: Number(payload.exp),
      },
    };
  }

  // OIDC Back-Channel Logout 1.0 (`logout_token`)
  if (headerTyp !== "logout+jwt") {
    return { ok: false, error: "SSO_LOGOUT_TOKEN_INVALID_TYP" };
  }

  if (payload.nonce !== undefined) {
    return { ok: false, error: "SSO_LOGOUT_TOKEN_MUST_NOT_CONTAIN_NONCE" };
  }

  const events = payload.events;
  const logoutEvent =
    events && typeof events === "object" && !Array.isArray(events)
      ? (events as Record<string, unknown>)[OIDC_BACKCHANNEL_LOGOUT_EVENT]
      : undefined;
  if (!logoutEvent || typeof logoutEvent !== "object" || Array.isArray(logoutEvent)) {
    return { ok: false, error: "SSO_LOGOUT_TOKEN_MISSING_EVENT" };
  }

  const jti = typeof payload.jti === "string" ? payload.jti.trim() : "";
  if (!jti) {
    return { ok: false, error: "SSO_LOGOUT_TOKEN_MISSING_JTI" };
  }

  const sub = typeof payload.sub === "string" && payload.sub.trim() ? payload.sub.trim() : null;
  const sid = typeof payload.sid === "string" && payload.sid.trim() ? payload.sid.trim() : null;
  if (!sub && !sid) {
    return { ok: false, error: "SSO_LOGOUT_TOKEN_MISSING_SUB_OR_SID" };
  }

  return {
    ok: true,
    claims: {
      jti,
      sub,
      sid,
      iss: String(payload.iss),
      aud: payload.aud,
      exp: Number(payload.exp),
    },
  };
}

// ==============================================================================
// Clientes HTTP al Broker DAOM ID SSO (Token Exchange & Introspection)
// ==============================================================================

export interface SsoTokenResponse {
  token_type: string;
  id_token: string;
  expires_in?: number;
  sid?: string;
  sub?: string;
}

export async function exchangeSsoAuthorizationCode(params: {
  tokenUrl: string;
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  codeVerifier: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; data: SsoTokenResponse } | { ok: false; statusCode: number; error: string }> {
  const httpFetch = params.fetchImpl || fetch;
  try {
    const res = await fetchWithTimeout(
      params.tokenUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code: params.code,
          redirect_uri: params.redirectUri,
          client_id: params.clientId,
          client_secret: params.clientSecret,
          code_verifier: params.codeVerifier,
        }),
      },
      DEFAULT_OUTBOUND_TIMEOUT_MS,
      httpFetch
    );

    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !data?.id_token) {
      return {
        ok: false,
        statusCode: res.status >= 400 && res.status < 500 ? res.status : 401,
        error: data?.error || data?.message || "SSO_TOKEN_EXCHANGE_FAILED",
      };
    }

    return {
      ok: true,
      data: {
        token_type: String(data.token_type || "Bearer"),
        id_token: String(data.id_token),
        expires_in: typeof data.expires_in === "number" ? data.expires_in : undefined,
        sid: typeof data.sid === "string" ? data.sid : undefined,
        sub: typeof data.sub === "string" ? data.sub : undefined,
      },
    };
  } catch (err: any) {
    return {
      ok: false,
      statusCode: 502,
      error: err?.message || "SSO_TOKEN_ENDPOINT_UNREACHABLE",
    };
  }
}

export async function introspectSsoSession(params: {
  introspectUrl: string;
  clientId: string;
  clientSecret: string;
  sid: string;
  sub: string;
  fetchImpl?: typeof fetch;
}): Promise<{ active: boolean }> {
  const httpFetch = params.fetchImpl || fetch;
  try {
    const res = await fetchWithTimeout(
      params.introspectUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: params.clientId,
          client_secret: params.clientSecret,
          sid: params.sid,
          sub: params.sub,
        }),
      },
      DEFAULT_OUTBOUND_TIMEOUT_MS,
      httpFetch
    );
    if (!res.ok) return { active: false };
    const data = (await res.json().catch(() => ({}))) as { active?: unknown };
    return { active: data?.active === true };
  } catch {
    return { active: false };
  }
}

export async function revokeSsoBrokerSession(params: {
  logoutUrl: string;
  clientId: string;
  clientSecret: string;
  sid: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<boolean> {
  if (!params.clientSecret || !params.sid) return false;
  const httpFetch = params.fetchImpl || fetch;
  try {
    const res = await fetchWithTimeout(
      params.logoutUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: params.clientId,
          client_secret: params.clientSecret,
          sid: params.sid,
        }),
      },
      params.timeoutMs ?? 3500,
      httpFetch
    );
    return res.ok || res.status === 204;
  } catch {
    return false;
  }
}
