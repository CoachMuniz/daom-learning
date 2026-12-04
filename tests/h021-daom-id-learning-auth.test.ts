import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { GET as getConfig } from "@/app/api/auth/daom-id/config/route";
import { POST as postGoogleNonce } from "@/app/api/auth/daom-id/google-nonce/route";
import { POST as postGoogleIdToken } from "@/app/api/auth/daom-id/google-id-token/route";
import { POST as postLinkAccount } from "@/app/api/auth/link-account/route";
import { POST as postLogout } from "@/app/api/auth/logout/route";
import { POST as postLegacyLogin } from "@/app/api/auth/login/route";
import {
  clearLocalGisReplayCache,
  DAOM_ID_ACCESS_COOKIE,
  DAOM_ID_GIS_NONCE_COOKIE,
  DEFAULT_DAOM_GOOGLE_CLIENT_ID,
  sha256Hex,
} from "@/lib/auth/daom-id";
import { hashPassword } from "@/lib/auth/passwords";
import { getDatabase } from "@/lib/db/client";
import { createUser, findIdentityByProvider } from "@/lib/db/repository";

const TEST_SUPABASE_URL = "https://udngffoyxuidcayheqhi.supabase.co";
const TEST_CLIENT_ID = DEFAULT_DAOM_GOOGLE_CLIENT_ID;

function buildMockGoogleIdToken(claims: Record<string, any>): string {
  const b64 = (obj: Record<string, any>) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.mock-signature`;
}

describe("H021 — DAOM Learning Auth-Only (DAOM ID GIS + Explicit Linking + Role Isolation + Reversibility)", () => {
  let es256PrivateKey: CryptoKey;
  let es256PublicJwk: Record<string, any>;
  const origEnv = { ...process.env };
  const origFetch = globalThis.fetch;

  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    es256PrivateKey = privateKey as CryptoKey;
    es256PublicJwk = {
      ...(await exportJWK(publicKey)),
      kid: "daom-id-learning-es256-1",
      alg: "ES256",
      use: "sig",
    };
  });

  beforeEach(() => {
    clearLocalGisReplayCache();
    process.env.ENABLE_DAOM_ID_AUTH = "true";
    process.env.DAOM_ID_SUPABASE_URL = TEST_SUPABASE_URL;
    process.env.DAOM_ID_SUPABASE_ANON_KEY = "test-anon-key";
    process.env.DAOM_ID_GOOGLE_CLIENT_ID = TEST_CLIENT_ID;
    process.env.APP_URL = "https://learning.daom-weightlifting.com";
  });

  afterEach(() => {
    process.env = { ...origEnv };
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  async function signTestDaomIdJwt(sub: string, email: string, name: string): Promise<string> {
    return await new SignJWT({
      sub,
      email,
      aud: "authenticated",
      user_metadata: { full_name: name },
    })
      .setProtectedHeader({ alg: "ES256", kid: "daom-id-learning-es256-1" })
      .setIssuer(`${TEST_SUPABASE_URL}/auth/v1`)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(es256PrivateKey);
  }

  function mockSupabaseExchange(params: { sub: string; email: string; name: string }) {
    let logoutCalled = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/auth/v1/.well-known/jwks.json")) {
        return new Response(JSON.stringify({ keys: [es256PublicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/auth/v1/token?grant_type=id_token")) {
        const accessToken = await signTestDaomIdJwt(params.sub, params.email, params.name);
        return new Response(
          JSON.stringify({ access_token: accessToken, expires_in: 3600 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/auth/v1/logout?scope=global")) {
        logoutCalled = true;
        return new Response(null, { status: 204 });
      }
      return new Response("Not mocked", { status: 500 });
    }) as any;
    return { wasLogoutCalled: () => logoutCalled };
  }

  it("1. Reversibilidad (Flag OFF -> 404) y compatibilidad con login tradicional por email+password", async () => {
    const db = getDatabase();
    const legacyEmail = `legacy.h021.${Date.now()}@daom.test`;
    const legacyPass = "LegacyLearning2026!";
    const passHash = await hashPassword(legacyPass);
    const created = await createUser({
      email: legacyEmail,
      passwordHash: passHash,
      fullName: "Legacy Learning User",
      role: "PARTICIPANT",
    });

    process.env.ENABLE_DAOM_ID_AUTH = "false";
    expect((await (await getConfig()).json()).enabled).toBe(false);
    expect((await postGoogleNonce()).status).toBe(404);

    // Login tradicional intacto
    const legacyReq = new Request("https://learning.daom-weightlifting.com/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: legacyEmail, password: legacyPass }),
    });
    const legacyRes = await postLegacyLogin(legacyReq);
    expect(legacyRes.status).toBe(200);

    await db.run("DELETE FROM profiles WHERE user_id = ?", [created.id]);
    await db.run("DELETE FROM users WHERE id = ?", [created.id]);
  });

  it("2. Fail-closed (Origin, CSRF, Nonce, Replay 409) + Registro PARTICIPANT + Host-only cookies + Logout global", async () => {
    const db = getDatabase();
    const uniqueEmail = `part.h021.${Date.now()}@daom.test`;
    const daomSub = `daom-id-learning-part-${Date.now()}`;

    const nonceRes = await postGoogleNonce();
    expect(nonceRes.status).toBe(200);
    const nonceJson = await nonceRes.json();
    expect(nonceJson.rawNonce).toBeUndefined();
    const setCookieHeader = nonceRes.headers.get("set-cookie") || "";
    expect(setCookieHeader.toLowerCase()).not.toContain("domain=");
    const cookiePair = setCookieHeader.split(";")[0];
    const rawNonce = cookiePair.split("=")[1].split(".")[1];
    expect(sha256Hex(rawNonce)).toBe(nonceJson.hashedNonce);

    // Origin no permitido -> 403
    const badOriginReq = new NextRequest("https://learning.daom-weightlifting.com/api/auth/daom-id/google-id-token", {
      method: "POST",
      headers: {
        origin: "https://attacker.example",
        cookie: cookiePair,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id_token: "a.b.c", csrf_state: nonceJson.csrfState }),
    });
    expect((await postGoogleIdToken(badOriginReq)).status).toBe(403);

    // Nuevo usuario intentando entrar a /admin -> 403 (jamás crea ADMIN)
    const nowSec = Math.floor(Date.now() / 1000);
    const adminAttemptToken = buildMockGoogleIdToken({
      iss: "https://accounts.google.com",
      aud: TEST_CLIENT_ID,
      sub: "google-sub-unauth-admin",
      email: uniqueEmail,
      email_verified: true,
      name: "Nuevo Alumno",
      nonce: nonceJson.hashedNonce,
      iat: nowSec - 5,
      exp: nowSec + 3600,
    });
    const mock = mockSupabaseExchange({ sub: daomSub, email: uniqueEmail, name: "Nuevo Alumno" });

    const unauthAdminReq = new NextRequest("https://learning.daom-weightlifting.com/api/auth/daom-id/google-id-token", {
      method: "POST",
      headers: {
        origin: "https://learning.daom-weightlifting.com",
        cookie: cookiePair,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id_token: adminAttemptToken,
        csrf_state: nonceJson.csrfState,
        redirect: "/admin",
      }),
    });
    expect((await postGoogleIdToken(unauthAdminReq)).status).toBe(403);

    // Mismo usuario entrando a /participante con nuevo nonce -> 200 PARTICIPANT
    const nonceRes2 = await postGoogleNonce();
    const nonceJson2 = await nonceRes2.json();
    const cookiePair2 = (nonceRes2.headers.get("set-cookie") || "").split(";")[0];
    const partToken = buildMockGoogleIdToken({
      iss: "https://accounts.google.com",
      aud: TEST_CLIENT_ID,
      sub: "google-sub-part-learning",
      email: uniqueEmail,
      email_verified: true,
      name: "Nuevo Alumno",
      nonce: nonceJson2.hashedNonce,
      iat: nowSec - 3,
      exp: nowSec + 3600,
    });

    const partReq = new NextRequest("https://learning.daom-weightlifting.com/api/auth/daom-id/google-id-token", {
      method: "POST",
      headers: {
        origin: "https://learning.daom-weightlifting.com",
        cookie: cookiePair2,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id_token: partToken,
        csrf_state: nonceJson2.csrfState,
        redirect: "/participante",
      }),
    });
    const partRes = await postGoogleIdToken(partReq);
    expect(partRes.status).toBe(200);
    const partData = await partRes.json();
    expect(partData.user.role).toBe("PARTICIPANT");

    const setCookies = partRes.headers.getSetCookie?.() || [partRes.headers.get("set-cookie") || ""];
    const joined = setCookies.join("\n").toLowerCase();
    expect(joined).toContain("daom_learning_session=");
    expect(joined).toContain(`${DAOM_ID_ACCESS_COOKIE}=`);
    expect(joined).not.toContain("domain=");

    // Replay del mismo token -> 409
    const replayReq = new NextRequest("https://learning.daom-weightlifting.com/api/auth/daom-id/google-id-token", {
      method: "POST",
      headers: {
        origin: "https://learning.daom-weightlifting.com",
        cookie: cookiePair2,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id_token: partToken,
        csrf_state: nonceJson2.csrfState,
        redirect: "/participante",
      }),
    });
    expect((await postGoogleIdToken(replayReq)).status).toBe(409);

    // Logout global revoca en DAOM ID
    const accessPair = setCookies.find((c) => c.startsWith(`${DAOM_ID_ACCESS_COOKIE}=`))?.split(";")[0] || "";
    const logoutReq = new Request("https://learning.daom-weightlifting.com/api/auth/logout", {
      method: "POST",
      headers: { accept: "application/json", cookie: accessPair },
    });
    expect((await postLogout(logoutReq)).status).toBe(200);
    expect(mock.wasLogoutCalled()).toBe(true);

    // Limpieza
    await db.run("DELETE FROM user_auth_identities WHERE provider_subject = ?", [daomSub]);
    await db.run("DELETE FROM profiles WHERE user_id = ?", [partData.user.id]);
    await db.run("DELETE FROM users WHERE id = ?", [partData.user.id]);
  });

  it("3. Cero auto-vinculación de cuenta existente (ADMIN) + Vinculación explícita con contraseña en /api/auth/link-account", async () => {
    const db = getDatabase();
    const adminEmail = `admin.h021.${Date.now()}@daom.test`;
    const adminPass = "AdminLearningH021!";
    const daomSub = `daom-id-learning-admin-${Date.now()}`;
    const passHash = await hashPassword(adminPass);
    const adminUser = await createUser({
      email: adminEmail,
      passwordHash: passHash,
      fullName: "Admin Learning H021",
      role: "ADMIN",
    });

    const nonceRes = await postGoogleNonce();
    const nonceJson = await nonceRes.json();
    const cookiePair = (nonceRes.headers.get("set-cookie") || "").split(";")[0];
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken1 = buildMockGoogleIdToken({
      iss: "https://accounts.google.com",
      aud: TEST_CLIENT_ID,
      sub: "google-sub-admin-learning",
      email: adminEmail,
      email_verified: true,
      name: "Admin Learning H021",
      nonce: nonceJson.hashedNonce,
      iat: nowSec - 5,
      exp: nowSec + 3600,
    });
    mockSupabaseExchange({ sub: daomSub, email: adminEmail, name: "Admin Learning H021" });

    // 1er intento: NO auto-vincula -> 409 linkRequired con token firmado (provider='daom_id')
    const req1 = new NextRequest("https://learning.daom-weightlifting.com/api/auth/daom-id/google-id-token", {
      method: "POST",
      headers: {
        origin: "https://learning.daom-weightlifting.com",
        cookie: cookiePair,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id_token: idToken1,
        csrf_state: nonceJson.csrfState,
        redirect: "/admin",
      }),
    });
    const res1 = await postGoogleIdToken(req1);
    expect(res1.status).toBe(409);
    const data1 = await res1.json();
    expect(data1.linkRequired).toBe(true);
    expect(data1.linkToken).toBeTruthy();
    expect(await findIdentityByProvider("daom_id", daomSub)).toBeNull();

    // Vinculación explícita con contraseña correcta via /api/auth/link-account
    const linkReq = new Request("https://learning.daom-weightlifting.com/api/auth/link-account", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: data1.linkToken, password: adminPass }),
    });
    const linkRes = await postLinkAccount(linkReq);
    expect(linkRes.status).toBe(200);
    const linkData = await linkRes.json();
    expect(linkData.user.role).toBe("ADMIN");

    const linkedRow = await findIdentityByProvider("daom_id", daomSub);
    expect(linkedRow).not.toBeNull();
    expect(linkedRow?.user_id).toBe(adminUser.id);

    // Login posterior ya vinculado -> 200 directo con rol local ADMIN
    const nonceRes2 = await postGoogleNonce();
    const nonceJson2 = await nonceRes2.json();
    const cookiePair2 = (nonceRes2.headers.get("set-cookie") || "").split(";")[0];
    const idToken2 = buildMockGoogleIdToken({
      iss: "https://accounts.google.com",
      aud: TEST_CLIENT_ID,
      sub: "google-sub-admin-learning",
      email: adminEmail,
      email_verified: true,
      name: "Admin Learning H021",
      nonce: nonceJson2.hashedNonce,
      iat: nowSec - 1,
      exp: nowSec + 3600,
    });
    const req2 = new NextRequest("https://learning.daom-weightlifting.com/api/auth/daom-id/google-id-token", {
      method: "POST",
      headers: {
        origin: "https://learning.daom-weightlifting.com",
        cookie: cookiePair2,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id_token: idToken2,
        csrf_state: nonceJson2.csrfState,
        redirect: "/admin",
      }),
    });
    const res2 = await postGoogleIdToken(req2);
    expect(res2.status).toBe(200);
    expect((await res2.json()).user.role).toBe("ADMIN");

    // Limpieza
    await db.run("DELETE FROM user_auth_identities WHERE user_id = ?", [adminUser.id]);
    await db.run("DELETE FROM profiles WHERE user_id = ?", [adminUser.id]);
    await db.run("DELETE FROM users WHERE id = ?", [adminUser.id]);
  });
});
