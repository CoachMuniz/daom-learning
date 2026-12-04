/**
 * DAOM Learning — Integración Mínima y Reversible con DAOM ID Central (H021 Auth-Only)
 *
 * - Controlado por feature flag `ENABLE_DAOM_ID_AUTH === "true"`.
 * - Cookies estrictamente host-only (jamás `Domain=.daom-weightlifting.com`).
 * - Google Identity Services (`ux_mode: "popup"`) + Supabase Auth `signInWithIdToken`
 *   con `external_google_skip_nonce_check = false` y verificación criptográfica JWKS (ES256).
 * - Vinculación explícita obligatoria (`provider = 'daom_id'`); jamás auto-vincula por email ni `google_sub`.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey, type KeyLike } from "jose";
import { getDatabase } from "@/lib/db/client";
import { recordAuditLog } from "@/lib/db/repository";

export const DAOM_ID_ACCESS_COOKIE = "daom_learning_daom_id_token";
export const DAOM_ID_GIS_NONCE_COOKIE = "daom_learning_gis_nonce";
export const DEFAULT_DAOM_ID_SUPABASE_URL = "https://udngffoyxuidcayheqhi.supabase.co";
export const DEFAULT_DAOM_GOOGLE_CLIENT_ID =
  "106240666752-tdulf51p24o3d55m7sbhmrj7g1g1cmni.apps.googleusercontent.com";

const localReplayCache = new Set<string>();
const MAX_LOCAL_REPLAY_CACHE = 2000;
const jwksCache = new Map<string, { jwks: ReturnType<typeof createLocalJWKSet>; fetchedAt: number }>();
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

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

export function isDaomIdAuthEnabled(): boolean {
  return readRuntimeVar("ENABLE_DAOM_ID_AUTH").toLowerCase() === "true";
}

export interface DaomIdRuntimeConfig {
  enabled: boolean;
  supabaseUrl: string;
  supabaseApiKey: string;
  googleClientId: string;
  publicAppUrl: string;
}

export function getDaomIdConfig(): DaomIdRuntimeConfig {
  const supabaseUrl = (
    readRuntimeVar("DAOM_ID_SUPABASE_URL") ||
    readRuntimeVar("SUPABASE_URL") ||
    DEFAULT_DAOM_ID_SUPABASE_URL
  ).replace(/\/+$/, "");

  const supabaseApiKey =
    readRuntimeVar("DAOM_ID_SUPABASE_ANON_KEY") ||
    readRuntimeVar("SUPABASE_ANON_KEY") ||
    "";

  const googleClientId =
    readRuntimeVar("DAOM_ID_GOOGLE_CLIENT_ID") ||
    readRuntimeVar("GOOGLE_OAUTH_CLIENT_ID") ||
    DEFAULT_DAOM_GOOGLE_CLIENT_ID;

  const publicAppUrl = (
    readRuntimeVar("APP_URL") || "https://learning.daom-weightlifting.com"
  ).replace(/\/+$/, "");

  return {
    enabled: isDaomIdAuthEnabled(),
    supabaseUrl,
    supabaseApiKey,
    googleClientId,
    publicAppUrl,
  };
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface GisNonceChallenge {
  rawNonce: string;
  hashedNonce: string;
  csrfState: string;
  cookieValue: string;
}

export function issueGoogleGisNonceChallenge(): GisNonceChallenge {
  const rawNonce = randomBytes(32).toString("hex");
  const hashedNonce = sha256Hex(rawNonce);
  const csrfState = randomBytes(16).toString("hex");
  return {
    rawNonce,
    hashedNonce,
    csrfState,
    cookieValue: `${csrfState}.${rawNonce}`,
  };
}

export function parseGoogleGisNonceCookie(
  rawCookieValue: string | undefined | null
): { csrfState: string; rawNonce: string } | null {
  if (!rawCookieValue) return null;
  const parts = rawCookieValue.trim().split(".");
  if (parts.length !== 2) return null;
  const [csrfState, rawNonce] = parts;
  if (!/^[a-f0-9]{32}$/i.test(csrfState) || !/^[a-f0-9]{64}$/i.test(rawNonce)) {
    return null;
  }
  return { csrfState, rawNonce };
}

export function isAllowedDaomIdOrigin(
  originHeader: string | null | undefined,
  configuredPublicUrl: string
): boolean {
  const origin = String(originHeader || "").trim().replace(/\/+$/, "");
  if (!origin) return false;

  const allowed = new Set<string>([
    "https://learning.daom-weightlifting.com",
    "https://daom-learning.daom-weightlifting.workers.dev",
    "https://daom-learning-daomid-preview.daom-weightlifting.workers.dev",
    "https://daom-learning.onrender.com",
  ]);

  if (configuredPublicUrl) {
    try {
      allowed.add(new URL(configuredPublicUrl).origin);
    } catch {}
  }

  if (allowed.has(origin)) return true;

  if (process.env.NODE_ENV !== "production") {
    try {
      const parsed = new URL(origin);
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
        return true;
      }
    } catch {}
  }

  return false;
}

export interface PreValidatedGoogleClaims {
  googleSub: string;
  email: string;
  name: string;
  exp: number;
  replayHash: string;
}

export type PreValidationResult =
  | { ok: true; claims: PreValidatedGoogleClaims }
  | { ok: false; statusCode: number; error: string };

function decodeBase64UrlJson(segment: string): any {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

export function preValidateGoogleIdTokenClaims(input: {
  idToken: string;
  expectedClientId: string;
  rawNonce: string;
  nowSec?: number;
}): PreValidationResult {
  const token = String(input.idToken || "").trim();
  const segments = token.split(".");
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
    return { ok: false, statusCode: 400, error: "GOOGLE_ID_TOKEN_MALFORMED" };
  }

  let header: any;
  let payload: any;
  try {
    header = decodeBase64UrlJson(segments[0]);
    payload = decodeBase64UrlJson(segments[1]);
  } catch {
    return { ok: false, statusCode: 400, error: "GOOGLE_ID_TOKEN_INVALID_JSON" };
  }

  if (!header?.alg || !["RS256", "ES256"].includes(String(header.alg))) {
    return { ok: false, statusCode: 401, error: "GOOGLE_ID_TOKEN_UNSUPPORTED_ALG" };
  }

  const iss = String(payload?.iss || "");
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") {
    return { ok: false, statusCode: 401, error: "GOOGLE_ID_TOKEN_INVALID_ISS" };
  }

  const aud = String(payload?.aud || "");
  if (!input.expectedClientId || aud !== input.expectedClientId) {
    return { ok: false, statusCode: 401, error: "GOOGLE_ID_TOKEN_INVALID_AUD" };
  }

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = Number(payload?.exp || 0);
  const iat = Number(payload?.iat || 0);
  if (!Number.isFinite(exp) || exp <= nowSec - 30) {
    return { ok: false, statusCode: 401, error: "GOOGLE_ID_TOKEN_EXPIRED" };
  }
  if (!Number.isFinite(iat) || iat > nowSec + 120) {
    return { ok: false, statusCode: 401, error: "GOOGLE_ID_TOKEN_INVALID_IAT" };
  }

  if (payload?.email_verified !== true) {
    return { ok: false, statusCode: 403, error: "GOOGLE_EMAIL_NOT_VERIFIED" };
  }

  const googleSub = String(payload?.sub || "").trim();
  const email = String(payload?.email || "").trim().toLowerCase();
  if (!googleSub || !email) {
    return { ok: false, statusCode: 401, error: "GOOGLE_ID_TOKEN_MISSING_SUBJECT" };
  }

  const expectedHashedNonce = sha256Hex(input.rawNonce);
  const tokenNonce = String(payload?.nonce || "").trim();
  if (!tokenNonce || !timingSafeEqualStr(tokenNonce, expectedHashedNonce)) {
    return { ok: false, statusCode: 403, error: "GOOGLE_ID_TOKEN_NONCE_MISMATCH" };
  }

  const name =
    String(payload?.name || "").trim() ||
    `${String(payload?.given_name || "").trim()} ${String(payload?.family_name || "").trim()}`.trim() ||
    "Alumno DAOM";

  return {
    ok: true,
    claims: {
      googleSub,
      email,
      name,
      exp,
      replayHash: sha256Hex(`daom_learning_gis:${token}`),
    },
  };
}

export async function consumeGoogleIdTokenReplay(
  replayHash: string,
  email: string
): Promise<boolean> {
  const key = `daom_id_gis:${replayHash}`;
  if (localReplayCache.has(key)) {
    return false;
  }

  try {
    const db = getDatabase();
    const existing = await db.get<{ id: string }>(
      `SELECT id FROM audit_logs WHERE action = 'DAOM_ID_GIS_CONSUMED' AND entity_id = ? LIMIT 1`,
      [key]
    );
    if (existing?.id) {
      localReplayCache.add(key);
      return false;
    }
    await recordAuditLog({
      userId: null,
      action: "DAOM_ID_GIS_CONSUMED",
      entityType: "auth_replay",
      entityId: key,
      details: { email },
    });
  } catch {
    // Fallback acotado en memoria
  }

  if (localReplayCache.size >= MAX_LOCAL_REPLAY_CACHE) {
    localReplayCache.clear();
  }
  localReplayCache.add(key);
  return true;
}

export function clearLocalGisReplayCache(): void {
  localReplayCache.clear();
  jwksCache.clear();
}

async function getSupabaseJwks(
  supabaseUrl: string,
  httpFetch: typeof fetch = fetch
): Promise<ReturnType<typeof createLocalJWKSet>> {
  const jwksUri = `${supabaseUrl.replace(/\/+$/, "")}/auth/v1/.well-known/jwks.json`;
  const cached = jwksCache.get(jwksUri);
  if (cached && Date.now() - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cached.jwks;
  }
  const res = await httpFetch(jwksUri, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`JWKS_FETCH_FAILED_${res.status}`);
  }
  const jwksJson = (await res.json()) as JSONWebKeySet;
  const jwks = createLocalJWKSet(jwksJson);
  jwksCache.set(jwksUri, { jwks, fetchedAt: Date.now() });
  return jwks;
}

export interface VerifiedDaomIdClaims {
  daomIdSub: string;
  email: string;
  name: string;
  iss: string;
  exp: number;
}

export async function verifyDaomIdJwtWithJwks(params: {
  accessToken: string;
  supabaseUrl: string;
  fetchImpl?: typeof fetch;
  customVerificationKey?: KeyLike | Uint8Array | JWTVerifyGetKey;
}): Promise<{ ok: true; claims: VerifiedDaomIdClaims } | { ok: false; error: string }> {
  try {
    const expectedIssuer = `${params.supabaseUrl.replace(/\/+$/, "")}/auth/v1`;
    const keyOrJwks =
      params.customVerificationKey ||
      (await getSupabaseJwks(params.supabaseUrl, params.fetchImpl || fetch));
    const { payload } = await jwtVerify(params.accessToken, keyOrJwks as any, {
      issuer: expectedIssuer,
      audience: "authenticated",
      clockTolerance: 5,
    });

    const daomIdSub = String(payload.sub || "").trim();
    const email = String(payload.email || "").trim().toLowerCase();
    if (!daomIdSub || !email) {
      return { ok: false, error: "DAOM_ID_JWT_MISSING_CLAIMS" };
    }

    const meta = (payload.user_metadata as Record<string, any> | undefined) || {};
    const name = String(meta.full_name || meta.name || "").trim() || "Alumno DAOM";

    return {
      ok: true,
      claims: {
        daomIdSub,
        email,
        name,
        iss: String(payload.iss),
        exp: Number(payload.exp || 0),
      },
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || "DAOM_ID_JWT_VERIFICATION_FAILED" };
  }
}

export async function exchangeGoogleIdTokenWithSupabase(params: {
  supabaseUrl: string;
  supabaseApiKey: string;
  idToken: string;
  rawNonce: string;
  fetchImpl?: typeof fetch;
  customVerificationKey?: KeyLike | Uint8Array | JWTVerifyGetKey;
}): Promise<
  | {
      ok: true;
      accessToken: string;
      expiresIn: number;
      daomIdSub: string;
      email: string;
      name: string;
    }
  | { ok: false; statusCode: number; error: string }
> {
  const httpFetch = params.fetchImpl || fetch;
  const endpoint = `${params.supabaseUrl.replace(/\/+$/, "")}/auth/v1/token?grant_type=id_token`;

  const res = await httpFetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: params.supabaseApiKey,
    },
    body: JSON.stringify({
      provider: "google",
      id_token: params.idToken,
      nonce: params.rawNonce,
    }),
  });

  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !data?.access_token) {
    return {
      ok: false,
      statusCode: res.status >= 400 && res.status < 500 ? res.status : 401,
      error: data?.error_description || data?.msg || data?.error || "SUPABASE_ID_TOKEN_EXCHANGE_FAILED",
    };
  }

  const accessToken = String(data.access_token);
  const verified = await verifyDaomIdJwtWithJwks({
    accessToken,
    supabaseUrl: params.supabaseUrl,
    customVerificationKey: params.customVerificationKey,
  });

  if (!verified.ok) {
    return {
      ok: false,
      statusCode: 401,
      error: `DAOM_ID_JWT_INVALID: ${verified.error}`,
    };
  }

  return {
    ok: true,
    accessToken,
    expiresIn: Number(data.expires_in || 3600),
    daomIdSub: verified.claims.daomIdSub,
    email: verified.claims.email,
    name: verified.claims.name,
  };
}

export async function revokeDaomIdGlobalSession(
  accessToken: string,
  opts?: { supabaseUrl?: string; supabaseApiKey?: string; fetchImpl?: typeof fetch }
): Promise<boolean> {
  if (!accessToken) return false;
  const cfg = getDaomIdConfig();
  const supabaseUrl = (opts?.supabaseUrl || cfg.supabaseUrl).replace(/\/+$/, "");
  const apiKey = opts?.supabaseApiKey || cfg.supabaseApiKey;
  if (!apiKey) return false;
  const httpFetch = opts?.fetchImpl || fetch;

  try {
    const res = await httpFetch(`${supabaseUrl}/auth/v1/logout?scope=global`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: apiKey,
      },
    });
    return res.ok || res.status === 204;
  } catch {
    return false;
  }
}
