import { createHash } from "node:crypto";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const mockNextCookies = new Map<string, string>();

vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

vi.mock("next/headers", () => ({
  cookies: () => ({
    get: (name: string) => {
      const value = mockNextCookies.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
    set: (name: string, value: string) => {
      mockNextCookies.set(name, value);
    },
    delete: (name: string) => {
      mockNextCookies.delete(name);
    },
  }),
}));

import { GET as getConfig } from "@/app/api/auth/daom-id/config/route";
import { GET as getSsoStart } from "@/app/api/auth/daom-id/sso/start/route";
import { GET as getSsoCallback } from "@/app/api/auth/daom-id/sso/callback/route";
import {
  GET as getSsoLink,
  POST as postSsoLink,
} from "@/app/api/auth/daom-id/sso/link/route";
import { POST as postBackchannelLogout } from "@/app/api/auth/daom-id/sso/backchannel-logout/route";
import { POST as postLogout } from "@/app/api/auth/logout/route";
import { POST as postLegacyLogin } from "@/app/api/auth/login/route";
import { POST as postParticipantPortal } from "@/app/api/v1/public/participant/portal/route";
import CampusPage from "@/app/campus/page";

import {
  DAOM_SSO_CHECKED_COOKIE,
  DAOM_SSO_PENDING_LINK_COOKIE,
  DAOM_SSO_TX_COOKIE,
  DEFAULT_DAOM_ID_SSO_ISSUER,
  OIDC_BACKCHANNEL_LOGOUT_EVENT,
  clearSsoJwksCache,
  sanitizeSsoReturnTo,
  verifySsoTxCookie,
} from "@/lib/auth/daom-id-sso";
import { signSessionToken } from "@/lib/auth/jwt";
import { hashPassword } from "@/lib/auth/passwords";
import {
  SESSION_COOKIE_NAME,
  createSession,
  getCurrentSession,
  verifyActiveSessionToken,
} from "@/lib/auth/session";
import { getDatabase } from "@/lib/db/client";
import {
  createUser,
  createUserWithIdentity,
  findIdentityByProvider,
  findUserByEmail,
  findUserById,
  linkUserIdentity,
} from "@/lib/db/repository";

const TEST_ISSUER = DEFAULT_DAOM_ID_SSO_ISSUER;
const TEST_CLIENT_ID = "daom-learning";
const TEST_CLIENT_SECRET = "test-h022-sso-client-secret-2026";
const TEST_APP_ORIGIN = "https://learning.daom-weightlifting.com";

function extractSetCookies(res: Response): string[] {
  const list = res.headers.getSetCookie?.();
  if (list && list.length > 0) return list;
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function getCookiePair(res: Response, name: string): string {
  const found = extractSetCookies(res).find((c) => c.startsWith(`${name}=`));
  return found ? found.split(";")[0] : "";
}

function getCookieValue(res: Response, name: string): string {
  const pair = getCookiePair(res, name);
  if (!pair) return "";
  return decodeURIComponent(pair.slice(name.length + 1));
}

function assertAllCookiesHostOnly(res: Response): void {
  const cookies = extractSetCookies(res);
  for (const cookie of cookies) {
    expect(cookie.toLowerCase()).not.toContain("domain=");
  }
}

describe("H022 Phase 3 — DAOM Learning Bidirectional DAOM ID SSO Client & Global Logout", () => {
  let brokerPrivateKey: CryptoKey;
  let brokerPublicJwk: Record<string, any>;
  let rotatedPrivateKey: CryptoKey;
  let rotatedPublicJwk: Record<string, any>;
  let attackerPrivateKey: CryptoKey;

  const origEnv = { ...process.env };
  const origFetch = globalThis.fetch;
  const createdUserIds: string[] = [];
  const createdJtis: string[] = [];

  beforeAll(async () => {
    const kp1 = await generateKeyPair("ES256");
    brokerPrivateKey = kp1.privateKey as CryptoKey;
    brokerPublicJwk = {
      ...(await exportJWK(kp1.publicKey)),
      kid: "daom-sso-broker-es256-v1",
      alg: "ES256",
      use: "sig",
    };

    const kp2 = await generateKeyPair("ES256");
    rotatedPrivateKey = kp2.privateKey as CryptoKey;
    rotatedPublicJwk = {
      ...(await exportJWK(kp2.publicKey)),
      kid: "daom-sso-broker-es256-v2",
      alg: "ES256",
      use: "sig",
    };

    const kpAttacker = await generateKeyPair("ES256");
    attackerPrivateKey = kpAttacker.privateKey as CryptoKey;
  });

  beforeEach(() => {
    clearSsoJwksCache();
    mockNextCookies.clear();
    process.env.ENABLE_DAOM_ID_SSO = "true";
    process.env.ENABLE_DAOM_ID_AUTH = "false";
    process.env.DAOM_ID_SSO_ISSUER = TEST_ISSUER;
    process.env.DAOM_ID_SSO_CLIENT_ID = TEST_CLIENT_ID;
    process.env.DAOM_ID_SSO_CLIENT_SECRET = TEST_CLIENT_SECRET;
    process.env.APP_URL = TEST_APP_ORIGIN;
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();

    const db = getDatabase();
    while (createdUserIds.length > 0) {
      const uid = createdUserIds.pop()!;
      await db.run("DELETE FROM user_sessions WHERE user_id = ?", [uid]);
      await db.run("DELETE FROM user_auth_identities WHERE user_id = ?", [uid]);
      await db.run("DELETE FROM enrollments WHERE user_id = ?", [uid]);
      await db.run("DELETE FROM profiles WHERE user_id = ?", [uid]);
      await db.run("DELETE FROM users WHERE id = ?", [uid]);
    }
    while (createdJtis.length > 0) {
      const jti = createdJtis.pop()!;
      await db.run("DELETE FROM daom_sso_consumed_jtis WHERE jti = ?", [jti]);
    }
  });

  async function signBrokerIdToken(opts: {
    sub: string;
    sid: string;
    email: string;
    name: string;
    nonce: string;
    emailVerified?: boolean;
    aud?: string;
    iss?: string;
    kid?: string;
    typ?: string;
    privateKey?: CryptoKey;
    exp?: string;
  }): Promise<string> {
    const header: { alg: string; kid: string; typ?: string } = {
      alg: "ES256",
      kid: opts.kid || "daom-sso-broker-es256-v1",
    };
    if (opts.typ) header.typ = opts.typ;
    return await new SignJWT({
      sub: opts.sub,
      sid: opts.sid,
      email: opts.email,
      email_verified: opts.emailVerified ?? true,
      name: opts.name,
      nonce: opts.nonce,
    })
      .setProtectedHeader(header)
      .setIssuer(opts.iss || TEST_ISSUER)
      .setAudience(opts.aud || TEST_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime(opts.exp || "10m")
      .sign(opts.privateKey || brokerPrivateKey);
  }

  async function signBrokerLogoutToken(opts: {
    jti: string;
    sub?: string;
    sid?: string;
    aud?: string;
    iss?: string;
    includeNonce?: boolean;
    omitEvent?: boolean;
    typ?: string | null;
    privateKey?: CryptoKey;
    kid?: string;
  }): Promise<string> {
    const claims: Record<string, unknown> = {
      jti: opts.jti,
    };
    if (opts.sub) claims.sub = opts.sub;
    if (opts.sid) claims.sid = opts.sid;
    if (!opts.omitEvent) {
      claims.events = { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} };
    }
    if (opts.includeNonce) {
      claims.nonce = "forbidden-nonce";
    }
    const header: { alg: string; kid: string; typ?: string } = {
      alg: "ES256",
      kid: opts.kid || "daom-sso-broker-es256-v1",
    };
    if (opts.typ !== null) {
      header.typ = opts.typ ?? "logout+jwt";
    }
    return await new SignJWT(claims)
      .setProtectedHeader(header)
      .setIssuer(opts.iss || TEST_ISSUER)
      .setAudience(opts.aud || TEST_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(opts.privateKey || brokerPrivateKey);
  }

  function mockBrokerEndpoints(opts: {
    idTokenBuilder?: (body: any) => Promise<string>;
    sub?: string;
    sid?: string;
    jwksKeys?: Record<string, any>[];
    jwksHandler?: () => Record<string, any>[];
  }) {
    let lastTokenRequestBody: any = null;
    let jwksFetchCount = 0;
    const s2sLogoutCalls: any[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === `${TEST_ISSUER}/jwks`) {
        jwksFetchCount += 1;
        const keys = opts.jwksHandler ? opts.jwksHandler() : opts.jwksKeys || [brokerPublicJwk];
        return new Response(JSON.stringify({ keys }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === `${TEST_ISSUER}/token`) {
        lastTokenRequestBody = JSON.parse(String(init?.body || "{}"));
        const idToken = opts.idTokenBuilder ? await opts.idTokenBuilder(lastTokenRequestBody) : "";
        return new Response(
          JSON.stringify({
            token_type: "Bearer",
            id_token: idToken,
            expires_in: 600,
            sid: opts.sid,
            sub: opts.sub,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === `${TEST_ISSUER}/logout` && init?.method === "POST") {
        s2sLogoutCalls.push(JSON.parse(String(init?.body || "{}")));
        return new Response(JSON.stringify({ revoked: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Unmocked URL: " + url, { status: 500 });
    }) as any;

    return {
      getLastTokenRequestBody: () => lastTokenRequestBody,
      getJwksFetchCount: () => jwksFetchCount,
      getS2sLogoutCalls: () => s2sLogoutCalls,
    };
  }

  async function startSsoFlow(query = ""): Promise<{
    startRes: Response;
    authorizeUrl: URL;
    txCookiePair: string;
    state: string;
    nonce: string;
    codeChallenge: string;
    codeVerifier: string;
  }> {
    const startReq = new NextRequest(
      `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/start${query ? `?${query}` : ""}`
    );
    const startRes = await getSsoStart(startReq);
    expect(startRes.status).toBe(302);
    assertAllCookiesHostOnly(startRes);

    const authorizeUrl = new URL(startRes.headers.get("location") || "");
    const txCookiePair = getCookiePair(startRes, DAOM_SSO_TX_COOKIE);
    expect(txCookiePair).toContain(`${DAOM_SSO_TX_COOKIE}=`);
    const txPayload = await verifySsoTxCookie(getCookieValue(startRes, DAOM_SSO_TX_COOKIE));
    expect(txPayload).not.toBeNull();

    return {
      startRes,
      authorizeUrl,
      txCookiePair,
      state: authorizeUrl.searchParams.get("state") || "",
      nonce: authorizeUrl.searchParams.get("nonce") || "",
      codeChallenge: authorizeUrl.searchParams.get("code_challenge") || "",
      codeVerifier: txPayload!.codeVerifier,
    };
  }

  it("1. Flag OFF (ENABLE_DAOM_ID_SSO=false): todas las rutas /sso/* retornan 404 con no-store y el login legacy sigue intacto", async () => {
    process.env.ENABLE_DAOM_ID_SSO = "false";

    const cfgRes = await getConfig();
    const cfgData = await cfgRes.json();
    expect(cfgData.ssoEnabled).toBe(false);

    const startRes = await getSsoStart(new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/start`));
    expect(startRes.status).toBe(404);
    expect(startRes.headers.get("cache-control")).toContain("no-store");
    expect((await startRes.json()).error).toBe("DAOM_ID_SSO_DISABLED");

    const cbRes = await getSsoCallback(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=abc&state=xyz`)
    );
    expect(cbRes.status).toBe(404);
    expect(cbRes.headers.get("cache-control")).toContain("no-store");

    const linkGetRes = await getSsoLink(new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`));
    expect(linkGetRes.status).toBe(404);

    const linkPostRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ explicitConsent: true }),
      })
    );
    expect(linkPostRes.status).toBe(404);

    const bclRes = await postBackchannelLogout(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/backchannel-logout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "logout_token=dummy",
      })
    );
    expect(bclRes.status).toBe(404);

    // Login tradicional email+password sigue 100% funcional
    const legacyEmail = `legacy.h022.${Date.now()}@daom.test`;
    const legacyPass = "LegacySsoOff2026!";
    const created = await createUser({
      email: legacyEmail,
      passwordHash: await hashPassword(legacyPass),
      fullName: "Legacy Student H022",
      role: "PARTICIPANT",
    });
    createdUserIds.push(created.id);

    const loginRes = await postLegacyLogin(
      new Request(`${TEST_APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: legacyEmail, password: legacyPass }),
      })
    );
    expect(loginRes.status).toBe(200);

    // Logout con SSO OFF no redirige al broker
    const logoutRes = await postLogout(
      new Request(`${TEST_APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: { accept: "application/json" },
      })
    );
    const logoutData = await logoutRes.json();
    expect(logoutData.success).toBe(true);
    expect(logoutData.globalLogoutUrl).toBeUndefined();

    // Fail-closed 503 si flag ON pero falta DAOM_ID_SSO_CLIENT_SECRET
    process.env.ENABLE_DAOM_ID_SSO = "true";
    process.env.DAOM_ID_SSO_CLIENT_SECRET = "";
    const missingSecretRes = await getSsoStart(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/start`)
    );
    expect(missingSecretRes.status).toBe(503);
  });

  it("2. SSO completo (nuevo PARTICIPANT + existente vinculado ADMIN con enrollments + PKCE S256 + JWKS refresh + host-only cookies)", async () => {
    const newEmail = `sso.new.${Date.now()}@daom.test`;
    const newSub = `daom-sub-new-${Date.now()}`;
    const newSsoSid = `broker-sid-new-${Date.now()}`;

    const started = await startSsoFlow("returnTo=%2Fcampus");
    expect(started.authorizeUrl.origin + started.authorizeUrl.pathname).toBe(`${TEST_ISSUER}/authorize`);
    expect(started.authorizeUrl.searchParams.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(started.authorizeUrl.searchParams.get("response_type")).toBe("code");
    expect(started.authorizeUrl.searchParams.get("scope")).toBe("openid profile email");
    expect(started.authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(started.authorizeUrl.searchParams.get("redirect_uri")).toBe(
      `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback`
    );

    // Verificar PKCE S256 exacto
    const expectedChallenge = createHash("sha256")
      .update(started.codeVerifier, "ascii")
      .digest("base64url");
    expect(started.codeChallenge).toBe(expectedChallenge);

    const broker = mockBrokerEndpoints({
      sub: newSub,
      sid: newSsoSid,
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: newSub,
          sid: newSsoSid,
          email: newEmail,
          name: "Nuevo Alumno SSO",
          nonce: started.nonce,
        }),
    });

    const cbReq = new NextRequest(
      `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=auth-code-123&state=${encodeURIComponent(started.state)}`,
      { headers: { cookie: started.txCookiePair } }
    );
    const cbRes = await getSsoCallback(cbReq);
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe(`${TEST_APP_ORIGIN}/campus`);
    expect(cbRes.headers.get("location")).not.toContain("token");
    assertAllCookiesHostOnly(cbRes);

    // Verificar parámetros enviados a POST /token del broker
    const tokenBody = broker.getLastTokenRequestBody();
    expect(tokenBody).toEqual({
      grant_type: "authorization_code",
      code: "auth-code-123",
      redirect_uri: `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback`,
      client_id: TEST_CLIENT_ID,
      client_secret: TEST_CLIENT_SECRET,
      code_verifier: started.codeVerifier,
    });

    const createdUser = await findUserByEmail(newEmail);
    expect(createdUser).not.toBeNull();
    expect(createdUser!.role).toBe("PARTICIPANT");
    createdUserIds.push(createdUser!.id);

    const sessionCookiePair = getCookiePair(cbRes, SESSION_COOKIE_NAME);
    expect(sessionCookiePair).toContain(`${SESSION_COOKIE_NAME}=`);
    const activeSession = await getCurrentSession(
      new Request(`${TEST_APP_ORIGIN}/campus`, { headers: { cookie: sessionCookiePair } })
    );
    expect(activeSession?.userId).toBe(createdUser!.id);
    expect(activeSession?.role).toBe("PARTICIPANT");
    expect(activeSession?.sid).toBeTruthy();
    expect(activeSession?.ssoSid).toBe(newSsoSid);

    // Usuario ADMIN ya vinculado con identidad `daom_id` -> preserva rol ADMIN y accede a /admin, incluyendo rotación de `kid` en JWKS
    const adminEmail = `sso.admin.${Date.now()}@daom.test`;
    const adminSub = `daom-sub-admin-${Date.now()}`;
    const adminSsoSid = `broker-sid-admin-${Date.now()}`;
    const adminUser = await createUserWithIdentity({
      email: adminEmail,
      fullName: "Admin Vinculado SSO",
      role: "ADMIN",
      provider: "daom_id",
      providerSubject: adminSub,
      providerEmail: adminEmail,
    });
    createdUserIds.push(adminUser.id);

    const startedAdmin = await startSsoFlow("returnTo=%2Fadmin");
    let jwksCalls = 0;
    mockBrokerEndpoints({
      sub: adminSub,
      sid: adminSsoSid,
      jwksHandler: () => {
        jwksCalls += 1;
        // Primera respuesta solo v1 (o caché ya poblado con v1); en refresh devuelve v2
        return [brokerPublicJwk, rotatedPublicJwk];
      },
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: adminSub,
          sid: adminSsoSid,
          email: adminEmail,
          name: "Admin Vinculado SSO",
          nonce: startedAdmin.nonce,
          kid: "daom-sso-broker-es256-v2",
          privateKey: rotatedPrivateKey,
        }),
    });

    const adminCbRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=admin-code-456&state=${encodeURIComponent(startedAdmin.state)}`,
        { headers: { cookie: startedAdmin.txCookiePair } }
      )
    );
    expect(adminCbRes.status).toBe(302);
    expect(adminCbRes.headers.get("location")).toBe(`${TEST_APP_ORIGIN}/admin`);
    expect(jwksCalls).toBe(1); // refrescó una vez ante `kid` desconocido

    const adminSessionPair = getCookiePair(adminCbRes, SESSION_COOKIE_NAME);
    const adminSession = await getCurrentSession(
      new Request(`${TEST_APP_ORIGIN}/admin`, { headers: { cookie: adminSessionPair } })
    );
    expect(adminSession?.role).toBe("ADMIN");
    expect(adminSession?.userId).toBe(adminUser.id);
  });

  it("3. Silent SSO (prompt=none -> error=login_required) setea daom_sso_checked host-only y evita loop infinito", async () => {
    const started = await startSsoFlow("prompt=none&returnTo=%2Fcampus");
    expect(started.authorizeUrl.searchParams.get("prompt")).toBe("none");

    const cbRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?error=login_required&state=${encodeURIComponent(started.state)}`,
        { headers: { cookie: started.txCookiePair } }
      )
    );

    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe(`${TEST_APP_ORIGIN}/login?redirect=%2Fcampus`);
    assertAllCookiesHostOnly(cbRes);

    const checkedCookie = extractSetCookies(cbRes).find((c) =>
      c.startsWith(`${DAOM_SSO_CHECKED_COOKIE}=`)
    );
    expect(checkedCookie).toBeTruthy();
    expect(checkedCookie).toContain(`${DAOM_SSO_CHECKED_COOKIE}=1`);
    expect(checkedCookie!.toLowerCase()).toContain("max-age=20");
    expect(checkedCookie!.toLowerCase()).not.toContain("domain=");

    // Transacción limpia (Max-Age=0)
    const clearedTx = extractSetCookies(cbRes).find((c) =>
      c.startsWith(`${DAOM_SSO_TX_COOKIE}=`)
    );
    expect(clearedTx?.toLowerCase()).toContain("max-age=0");
  });

  it("4. Anti-auto-merge y Vinculación Explícita 1:1 (cuenta con password + cuenta passwordless Google legacy + 403 sin consentimiento + 401 password inválido + 409 unicidad)", async () => {
    const db = getDatabase();

    // 4A. Cuenta histórica con contraseña y rol ADMIN + datos preservados
    const histEmail = `hist.pass.${Date.now()}@daom.test`;
    const histPass = "HistoricalPass2026!";
    const histSub = `daom-sub-hist-pass-${Date.now()}`;
    const histSid = `broker-sid-hist-pass-${Date.now()}`;
    const histUser = await createUser({
      email: histEmail,
      passwordHash: await hashPassword(histPass),
      fullName: "Admin Histórico con Password",
      role: "ADMIN",
    });
    createdUserIds.push(histUser.id);

    // Crear historial operativo (capacitación + inscripción + pago + certificado) para comprobar preservación 100%
    const testTrainingId = `TRN-H022-${Date.now()}`;
    const testEnrollmentId = `ENR-H022-${Date.now()}`;
    const testPaymentId = `PAY-H022-${Date.now()}`;
    const testCertId = `CERT-H022-${Date.now()}`;
    const nowIso = new Date().toISOString();
    await db.run(
      `INSERT INTO trainings (capacitacion_id, tipo, titulo, estado_editorial, verificacion, synced_at)
       VALUES (?, 'seminario', 'Seminario H022 Test', 'publicado', 'verificado', ?)`,
      [testTrainingId, nowIso]
    );
    await db.run(
      `INSERT INTO enrollments (id, user_id, capacitacion_id, modality_id, status, currency, amount_total, amount_paid, created_at, updated_at)
       VALUES (?, ?, ?, 'presencial', 'confirmada', 'ARS', 50000, 50000, ?, ?)`,
      [testEnrollmentId, histUser.id, testTrainingId, nowIso, nowIso]
    );
    await db.run(
      `INSERT INTO payment_records (id, enrollment_id, provider, status, amount, currency, created_at)
       VALUES (?, ?, 'mercadopago', 'approved', 50000, 'ARS', ?)`,
      [testPaymentId, testEnrollmentId, nowIso]
    );
    await db.run(
      `INSERT INTO certificates (id, enrollment_id, user_id, certificate_code, title, issue_date, pdf_url, created_at)
       VALUES (?, ?, ?, ?, 'Certificado H022', '2026-12-01', '/api/cert/h022', ?)`,
      [testCertId, testEnrollmentId, histUser.id, `DAOM-H022-${Date.now()}`, nowIso]
    );

    const started1 = await startSsoFlow("returnTo=%2Fadmin");
    mockBrokerEndpoints({
      sub: histSub,
      sid: histSid,
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: histSub,
          sid: histSid,
          email: histEmail,
          name: "Admin Histórico con Password",
          nonce: started1.nonce,
        }),
    });

    const cbRes1 = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=code-hist-1&state=${encodeURIComponent(started1.state)}`,
        { headers: { cookie: started1.txCookiePair } }
      )
    );

    expect(cbRes1.status).toBe(302);
    expect(cbRes1.headers.get("location")).toBe(
      `${TEST_APP_ORIGIN}/login?sso_link_required=1&redirect=%2Fadmin`
    );
    assertAllCookiesHostOnly(cbRes1);

    // JAMÁS auto-vinculó
    expect(await findIdentityByProvider("daom_id", histSub)).toBeNull();
    const pendingCookiePair1 = getCookiePair(cbRes1, DAOM_SSO_PENDING_LINK_COOKIE);
    expect(pendingCookiePair1).toContain(`${DAOM_SSO_PENDING_LINK_COOKIE}=`);

    // GET /sso/link informa estado pendiente
    const pendingInfoRes = await getSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        headers: { cookie: pendingCookiePair1 },
      })
    );
    const pendingInfo = await pendingInfoRes.json();
    expect(pendingInfo.pending).toBe(true);
    expect(pendingInfo.email).toBe(histEmail);
    expect(pendingInfo.hasPassword).toBe(true);

    // Sin consentimiento explícito -> 403
    const noConsentRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: pendingCookiePair1 },
        body: JSON.stringify({ explicitConsent: false, password: histPass }),
      })
    );
    expect(noConsentRes.status).toBe(403);
    expect(await findIdentityByProvider("daom_id", histSub)).toBeNull();

    // Contraseña incorrecta -> 401
    const badPassRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: pendingCookiePair1 },
        body: JSON.stringify({ explicitConsent: true, password: "WrongPassword!" }),
      })
    );
    expect(badPassRes.status).toBe(401);
    expect(await findIdentityByProvider("daom_id", histSub)).toBeNull();

    // Consentimiento + contraseña correcta -> 200, vincula 1:1 y preserva rol ADMIN
    const okLinkRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: pendingCookiePair1 },
        body: JSON.stringify({ explicitConsent: true, password: histPass }),
      })
    );
    expect(okLinkRes.status).toBe(200);
    assertAllCookiesHostOnly(okLinkRes);
    const okLinkData = await okLinkRes.json();
    expect(okLinkData.user.role).toBe("ADMIN");
    expect(okLinkData.proofMethod).toBe("password");
    expect((await findIdentityByProvider("daom_id", histSub))?.user_id).toBe(histUser.id);
    expect((await findUserById(histUser.id))?.role).toBe("ADMIN");

    // 4B. Cuenta histórica Google legacy SIN contraseña (`password_hash = ""`)
    const googleLegacyEmail = `hist.google.${Date.now()}@daom.test`;
    const googleLegacySub = `daom-sub-hist-google-${Date.now()}`;
    const googleLegacySid = `broker-sid-hist-google-${Date.now()}`;
    const googleUser = await createUserWithIdentity({
      email: googleLegacyEmail,
      fullName: "Alumno Google Legacy",
      role: "PARTICIPANT",
      provider: "google",
      providerSubject: `google-legacy-sub-${Date.now()}`,
      providerEmail: googleLegacyEmail,
    });
    createdUserIds.push(googleUser.id);
    expect(googleUser.password_hash).toBe("");

    const started2 = await startSsoFlow("returnTo=%2Fcampus");
    mockBrokerEndpoints({
      sub: googleLegacySub,
      sid: googleLegacySid,
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: googleLegacySub,
          sid: googleLegacySid,
          email: googleLegacyEmail,
          name: "Alumno Google Legacy",
          nonce: started2.nonce,
        }),
    });

    const cbRes2 = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=code-hist-2&state=${encodeURIComponent(started2.state)}`,
        { headers: { cookie: started2.txCookiePair } }
      )
    );
    expect(cbRes2.status).toBe(302);
    expect(cbRes2.headers.get("location")).toBe(
      `${TEST_APP_ORIGIN}/login?sso_link_required=1&redirect=%2Fcampus`
    );
    expect(await findIdentityByProvider("daom_id", googleLegacySub)).toBeNull();

    const pendingCookiePair2 = getCookiePair(cbRes2, DAOM_SSO_PENDING_LINK_COOKIE);

    // Sin password y sin sesión local activa -> 401
    const noProofRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: pendingCookiePair2 },
        body: JSON.stringify({ explicitConsent: true }),
      })
    );
    expect(noProofRes.status).toBe(401);

    // Con sesión local activa del mismo usuario Google legacy -> 200 (proofMethod: "active_session")
    const legacySessionToken = await createSession(googleUser);
    const activeSessionLinkRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${pendingCookiePair2}; ${SESSION_COOKIE_NAME}=${legacySessionToken}`,
        },
        body: JSON.stringify({ explicitConsent: true }),
      })
    );
    expect(activeSessionLinkRes.status).toBe(200);
    const activeLinkData = await activeSessionLinkRes.json();
    expect(activeLinkData.proofMethod).toBe("active_session");
    expect(activeLinkData.user.role).toBe("PARTICIPANT");
    expect((await findIdentityByProvider("daom_id", googleLegacySub))?.user_id).toBe(googleUser.id);

    // 4C. Unicidad 1:1 -> intentar vincular otro DAOM ID a una cuenta ya vinculada -> 409
    const conflictingSub = `daom-sub-conflict-${Date.now()}`;
    const conflictingSid = `sid-conflict-${Date.now()}`;
    const started3 = await startSsoFlow("returnTo=%2Fcampus");
    mockBrokerEndpoints({
      sub: conflictingSub,
      sid: conflictingSid,
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: conflictingSub,
          sid: conflictingSid,
          email: histEmail,
          name: "Intento Duplicado",
          nonce: started3.nonce,
        }),
    });
    const cbRes3 = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=code-conflict&state=${encodeURIComponent(started3.state)}`,
        { headers: { cookie: started3.txCookiePair } }
      )
    );
    expect(cbRes3.status).toBe(302);
    const conflictPendingPair = getCookiePair(cbRes3, DAOM_SSO_PENDING_LINK_COOKIE);
    const conflictRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: conflictPendingPair },
        body: JSON.stringify({ explicitConsent: true, password: histPass }),
      })
    );
    expect(conflictRes.status).toBe(409);

    // Asegurar que el usuario histórico y todo su historial operativo siguen íntegros en DB
    const stillHist = await db.get<{ role: string }>("SELECT role FROM users WHERE id = ?", [
      histUser.id,
    ]);
    expect(stillHist?.role).toBe("ADMIN");
    const keptEnrollments = await db.query<{ id: string }>(
      "SELECT id FROM enrollments WHERE user_id = ?",
      [histUser.id]
    );
    expect(keptEnrollments.map((e) => e.id)).toContain(testEnrollmentId);
    const keptPayments = await db.query<{ id: string }>(
      "SELECT id FROM payment_records WHERE enrollment_id = ?",
      [testEnrollmentId]
    );
    expect(keptPayments.map((p) => p.id)).toContain(testPaymentId);
    const keptCerts = await db.query<{ id: string }>(
      "SELECT id FROM certificates WHERE user_id = ?",
      [histUser.id]
    );
    expect(keptCerts.map((c) => c.id)).toContain(testCertId);

    // Limpiar capacitación temporal de prueba
    await db.run("DELETE FROM certificates WHERE id = ?", [testCertId]);
    await db.run("DELETE FROM payment_records WHERE id = ?", [testPaymentId]);
    await db.run("DELETE FROM enrollments WHERE id = ?", [testEnrollmentId]);
    await db.run("DELETE FROM trainings WHERE capacitacion_id = ?", [testTrainingId]);
  });

  it("5. Anti-escalación de privilegios: usuario nuevo o PARTICIPANT jamás accede ni escala a /admin", async () => {
    // 5A. Usuario nuevo intentando entrar a /admin
    const unregEmail = `unreg.admin.${Date.now()}@daom.test`;
    const unregSub = `daom-sub-unreg-${Date.now()}`;
    const unregSid = `sid-unreg-${Date.now()}`;
    const started1 = await startSsoFlow("returnTo=%2Fadmin");
    mockBrokerEndpoints({
      sub: unregSub,
      sid: unregSid,
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: unregSub,
          sid: unregSid,
          email: unregEmail,
          name: "No Admin",
          nonce: started1.nonce,
        }),
    });

    const res1 = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=code-unreg&state=${encodeURIComponent(started1.state)}`,
        { headers: { cookie: started1.txCookiePair } }
      )
    );
    expect(res1.status).toBe(302);
    expect(res1.headers.get("location")).toBe(
      `${TEST_APP_ORIGIN}/login?redirect=%2Fadmin&error=unauthorized_admin`
    );
    expect(await findUserByEmail(unregEmail)).toBeNull();
    expect(getCookiePair(res1, SESSION_COOKIE_NAME)).toBe("");

    // 5B. Usuario PARTICIPANT ya vinculado intentando entrar a /admin
    const partEmail = `part.admin.${Date.now()}@daom.test`;
    const partSub = `daom-sub-part-${Date.now()}`;
    const partSid = `sid-part-${Date.now()}`;
    const partUser = await createUserWithIdentity({
      email: partEmail,
      fullName: "Participante Regular",
      role: "PARTICIPANT",
      provider: "daom_id",
      providerSubject: partSub,
      providerEmail: partEmail,
    });
    createdUserIds.push(partUser.id);

    const started2 = await startSsoFlow("returnTo=%2Fadmin%2Fcapacitaciones");
    mockBrokerEndpoints({
      sub: partSub,
      sid: partSid,
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: partSub,
          sid: partSid,
          email: partEmail,
          name: "Participante Regular",
          nonce: started2.nonce,
        }),
    });

    const res2 = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=code-part&state=${encodeURIComponent(started2.state)}`,
        { headers: { cookie: started2.txCookiePair } }
      )
    );
    expect(res2.status).toBe(302);
    expect(res2.headers.get("location")).toContain("error=unauthorized_admin");
    expect(getCookiePair(res2, SESSION_COOKIE_NAME)).toBe("");
    expect((await findUserById(partUser.id))?.role).toBe("PARTICIPANT");
  });

  it("6. Seguridad negativa: CSRF state (400), nonce (401), firma ES256 forjada (401), aud inválido (401), returnTo abierto rechazado y logout replay jti (400)", async () => {
    // Sanitizer returnTo
    expect(sanitizeSsoReturnTo("//evil.com")).toBe("/campus");
    expect(sanitizeSsoReturnTo("https://evil.com/phish")).toBe("/campus");
    expect(sanitizeSsoReturnTo("http://evil.com")).toBe("/campus");
    expect(sanitizeSsoReturnTo("/\\evil.com")).toBe("/campus");
    expect(sanitizeSsoReturnTo("/campus\r\nSet-Cookie: a=b")).toBe("/campus");
    expect(sanitizeSsoReturnTo("/campus?tab=certificados")).toBe("/campus?tab=certificados");

    const startedOpen = await startSsoFlow("returnTo=%2F%2Fevil.com");
    const openTx = await verifySsoTxCookie(
      getCookieValue(startedOpen.startRes, DAOM_SSO_TX_COOKIE)
    );
    expect(openTx?.returnTo).toBe("/campus");

    // CSRF state mismatch -> 400
    const badStateRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=c1&state=tampered-state`,
        { headers: { cookie: startedOpen.txCookiePair } }
      )
    );
    expect(badStateRes.status).toBe(400);

    // Nonce mismatch -> 401
    const startedNonce = await startSsoFlow("returnTo=%2Fcampus");
    mockBrokerEndpoints({
      sub: "sub-nonce",
      sid: "sid-nonce",
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: "sub-nonce",
          sid: "sid-nonce",
          email: "nonce@daom.test",
          name: "Nonce Test",
          nonce: "wrong-nonce-value",
        }),
    });
    const badNonceRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=c2&state=${encodeURIComponent(startedNonce.state)}`,
        { headers: { cookie: startedNonce.txCookiePair } }
      )
    );
    expect(badNonceRes.status).toBe(401);

    // Firma ES256 forjada con clave atacante -> 401
    const startedForged = await startSsoFlow("returnTo=%2Fcampus");
    mockBrokerEndpoints({
      sub: "sub-forged",
      sid: "sid-forged",
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: "sub-forged",
          sid: "sid-forged",
          email: "forged@daom.test",
          name: "Forged Sig",
          nonce: startedForged.nonce,
          privateKey: attackerPrivateKey,
        }),
    });
    const forgedRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=c3&state=${encodeURIComponent(startedForged.state)}`,
        { headers: { cookie: startedForged.txCookiePair } }
      )
    );
    expect(forgedRes.status).toBe(401);

    // Audiencia (aud) equivocada -> 401
    const startedAud = await startSsoFlow("returnTo=%2Fcampus");
    mockBrokerEndpoints({
      sub: "sub-aud",
      sid: "sid-aud",
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: "sub-aud",
          sid: "sid-aud",
          email: "aud@daom.test",
          name: "Wrong Aud",
          nonce: startedAud.nonce,
          aud: "other-rp-client",
        }),
    });
    const badAudRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=c4&state=${encodeURIComponent(startedAud.state)}`,
        { headers: { cookie: startedAud.txCookiePair } }
      )
    );
    expect(badAudRes.status).toBe(401);

    // Back-channel logout con `nonce` prohibido por OIDC Back-Channel Logout 1.0 -> 400
    const badLogoutTokenWithNonce = await signBrokerLogoutToken({
      jti: `jti-with-nonce-${Date.now()}`,
      sub: "sub-x",
      sid: "sid-x",
      includeNonce: true,
    });
    const badBclNonceRes = await postBackchannelLogout(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/backchannel-logout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `logout_token=${encodeURIComponent(badLogoutTokenWithNonce)}`,
      })
    );
    expect(badBclNonceRes.status).toBe(400);
  });

  it("7. Back-channel global logout revoca sesión inmediatamente (y bloquea replay jti 400) + Logout local redirige a broker global", async () => {
    const email = `sso.logout.${Date.now()}@daom.test`;
    const sub = `daom-sub-logout-${Date.now()}`;
    const ssoSid = `broker-sid-logout-${Date.now()}`;
    const user = await createUserWithIdentity({
      email,
      fullName: "Usuario Logout Global",
      role: "PARTICIPANT",
      provider: "daom_id",
      providerSubject: sub,
      providerEmail: email,
    });
    createdUserIds.push(user.id);

    // Crear sesión revocable vía SSO
    const ssoSessionToken = await createSession(user, {
      daomIdSub: sub,
      ssoSid,
      revocable: true,
    });

    // Sesión activa antes del back-channel logout
    const beforeReq = new Request(`${TEST_APP_ORIGIN}/campus`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${ssoSessionToken}` },
    });
    const beforeSession = await getCurrentSession(beforeReq);
    expect(beforeSession?.userId).toBe(user.id);
    expect(beforeSession?.sid).toBeTruthy();

    // Token legacy sin `sid` sigue siendo válido durante transición
    const legacyNoSidToken = await signSessionToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      fullName: user.full_name,
    });
    expect(await verifyActiveSessionToken(legacyNoSidToken)).not.toBeNull();

    // Mock JWKS para back-channel logout
    mockBrokerEndpoints({});
    const jti = `jti-bcl-${Date.now()}`;
    createdJtis.push(jti);
    const logoutToken = await signBrokerLogoutToken({ jti, sub, sid: ssoSid });

    const bclRes = await postBackchannelLogout(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/backchannel-logout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `logout_token=${encodeURIComponent(logoutToken)}`,
      })
    );
    expect(bclRes.status).toBe(200);
    expect(bclRes.headers.get("cache-control")).toContain("no-store");
    const bclData = await bclRes.json();
    expect(bclData.revoked).toBe(true);
    expect(bclData.revokedCount).toBeGreaterThanOrEqual(1);

    // La sesión local falla inmediatamente getCurrentSession()
    const afterSession = await getCurrentSession(beforeReq);
    expect(afterSession).toBeNull();

    // Replay del mismo `logout_token` (mismo `jti`) -> 400
    const replayRes = await postBackchannelLogout(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/backchannel-logout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `logout_token=${encodeURIComponent(logoutToken)}`,
      })
    );
    expect(replayRes.status).toBe(400);
    expect((await replayRes.json()).error).toBe("LOGOUT_TOKEN_REPLAY");

    // Logout frontend con SSO ON: revoca `sid`, limpia cookies host-only y redirige 303 a `${issuer}/logout?...`
    const freshSessionToken = await createSession(user, {
      daomIdSub: sub,
      ssoSid: `broker-sid-fresh-${Date.now()}`,
      revocable: true,
    });
    const browserLogoutRes = await postLogout(
      new Request(`${TEST_APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          accept: "text/html",
          cookie: `${SESSION_COOKIE_NAME}=${freshSessionToken}`,
        },
      })
    );
    expect(browserLogoutRes.status).toBe(303);
    expect(browserLogoutRes.headers.get("location")).toBe(
      `${TEST_ISSUER}/logout?client_id=${encodeURIComponent(TEST_CLIENT_ID)}&post_logout_redirect_uri=${encodeURIComponent(`${TEST_APP_ORIGIN}/login`)}`
    );
    assertAllCookiesHostOnly(browserLogoutRes);

    // La sesión recién revocada por /api/auth/logout también falla getCurrentSession()
    const revokedLocalSession = await getCurrentSession(
      new Request(`${TEST_APP_ORIGIN}/campus`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${freshSessionToken}` },
      })
    );
    expect(revokedLocalSession).toBeNull();

    // JSON logout incluye `globalLogoutUrl`
    const jsonLogoutRes = await postLogout(
      new Request(`${TEST_APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: { accept: "application/json" },
      })
    );
    expect(jsonLogoutRes.status).toBe(200);
    const jsonLogoutData = await jsonLogoutRes.json();
    expect(jsonLogoutData.globalLogoutUrl).toBe(
      `${TEST_ISSUER}/logout?client_id=${encodeURIComponent(TEST_CLIENT_ID)}&post_logout_redirect_uri=${encodeURIComponent(`${TEST_APP_ORIGIN}/login`)}`
    );
  });

  it("8. Hardening Audit (HIGH-1, HIGH-2, MEDIUM-3): portal revoca Bearer, /campus degrada sin 503 si falta secret, y enforcement estricto de header.typ", async () => {
    const db = getDatabase();
    // HIGH-1: Token SSO revocado es rechazado inmediatamente (401) en /api/v1/public/participant/portal
    const portalEmail = `portal.revoked.${Date.now()}@daom.test`;
    const portalSub = `daom-sub-portal-${Date.now()}`;
    const portalSsoSid = `broker-sid-portal-${Date.now()}`;
    const portalUser = await createUserWithIdentity({
      email: portalEmail,
      fullName: "Alumno Portal Revocable",
      role: "PARTICIPANT",
      provider: "daom_id",
      providerSubject: portalSub,
      providerEmail: portalEmail,
    });
    createdUserIds.push(portalUser.id);

    const activeToken = await createSession(portalUser, {
      daomIdSub: portalSub,
      ssoSid: portalSsoSid,
      revocable: true,
    });

    // Activo -> 200
    const portalOkRes = await postParticipantPortal(
      new Request(`${TEST_APP_ORIGIN}/api/v1/public/participant/portal`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify({ email: portalEmail }),
      })
    );
    expect(portalOkRes.status).toBe(200);

    // Revocar vía back-channel logout -> inmediatamente 401 en /api/v1/public/participant/portal
    mockBrokerEndpoints({});
    const portalJti = `jti-portal-${Date.now()}`;
    createdJtis.push(portalJti);
    const portalLogoutJwt = await signBrokerLogoutToken({
      jti: portalJti,
      sub: portalSub,
      sid: portalSsoSid,
    });
    const portalBclRes = await postBackchannelLogout(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/backchannel-logout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `logout_token=${encodeURIComponent(portalLogoutJwt)}`,
      })
    );
    expect(portalBclRes.status).toBe(200);

    const portalRevokedRes = await postParticipantPortal(
      new Request(`${TEST_APP_ORIGIN}/api/v1/public/participant/portal`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify({ email: portalEmail }),
      })
    );
    expect(portalRevokedRes.status).toBe(401);

    // Usuario inactivo con token activo -> también rechazado 401
    const activeToken2 = await createSession(portalUser, { revocable: true });
    await db.run("UPDATE users SET is_active = 0 WHERE id = ?", [portalUser.id]);
    const portalInactiveRes = await postParticipantPortal(
      new Request(`${TEST_APP_ORIGIN}/api/v1/public/participant/portal`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${activeToken2}`,
        },
        body: JSON.stringify({ email: portalEmail }),
      })
    );
    expect(portalInactiveRes.status).toBe(401);

    // HIGH-2: /campus con ENABLE_DAOM_ID_SSO=true pero sin DAOM_ID_SSO_CLIENT_SECRET cae limpio a /login?redirect=/campus (JAMÁS 503)
    mockNextCookies.clear();
    process.env.ENABLE_DAOM_ID_SSO = "true";
    process.env.DAOM_ID_SSO_CLIENT_SECRET = "";
    await expect(CampusPage()).rejects.toThrow("NEXT_REDIRECT:/login?redirect=/campus");

    // Cuando DAOM_ID_SSO_CLIENT_SECRET SÍ está configurado -> /campus SIEMPRE verifica SSO silencioso
    // incluso si existía una cookie previa daom_sso_checked=1 (evita mostrar /login tras iniciar sesión en DAOM Web)
    process.env.DAOM_ID_SSO_CLIENT_SECRET = TEST_CLIENT_SECRET;
    await expect(CampusPage()).rejects.toThrow(
      "NEXT_REDIRECT:/api/auth/daom-id/sso/start?prompt=none&returnTo=/campus"
    );
    mockNextCookies.set(DAOM_SSO_CHECKED_COOKIE, "1");
    await expect(CampusPage()).rejects.toThrow(
      "NEXT_REDIRECT:/api/auth/daom-id/sso/start?prompt=none&returnTo=/campus"
    );
    mockNextCookies.clear();

    // MEDIUM-3: logout_token sin typ="logout+jwt" rechazado (400)
    const noTypLogoutJwt = await signBrokerLogoutToken({
      jti: `jti-notyp-${Date.now()}`,
      sub: portalSub,
      sid: portalSsoSid,
      typ: null,
    });
    const noTypRes = await postBackchannelLogout(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/backchannel-logout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `logout_token=${encodeURIComponent(noTypLogoutJwt)}`,
      })
    );
    expect(noTypRes.status).toBe(400);
    expect((await noTypRes.json()).error).toBe("SSO_LOGOUT_TOKEN_INVALID_TYP");

    // MEDIUM-3: token con typ="logout+jwt" rechazado como id_token (401)
    const startedTyp = await startSsoFlow("returnTo=%2Fcampus");
    mockBrokerEndpoints({
      sub: "sub-typ-confusion",
      sid: "sid-typ-confusion",
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: "sub-typ-confusion",
          sid: "sid-typ-confusion",
          email: "typ@daom.test",
          name: "Type Confusion",
          nonce: startedTyp.nonce,
          typ: "logout+jwt",
        }),
    });
    const typConfusionRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=code-typ&state=${encodeURIComponent(startedTyp.state)}`,
        { headers: { cookie: startedTyp.txCookiePair } }
      )
    );
    expect(typConfusionRes.status).toBe(401);
    expect((await typConfusionRes.json()).error).toBe("SSO_ID_TOKEN_FORBIDDEN_TYP");
  });

  it("9. Hardening Audit (MEDIUM-4, MEDIUM-8, MEDIUM-9, LOW-10): CSRF/Content-Type en /sso/link, revocación de sid previo en active_session, S2S logout y cookie malformada", async () => {
    const email = `audit.link.${Date.now()}@daom.test`;
    const daomSub = `daom-sub-audit-${Date.now()}`;
    const daomSsoSid = `broker-sid-audit-${Date.now()}`;

    const googleHistUser = await createUserWithIdentity({
      email,
      fullName: "Histórico Google Audit",
      role: "PARTICIPANT",
      provider: "google",
      providerSubject: `google-audit-sub-${Date.now()}`,
      providerEmail: email,
    });
    createdUserIds.push(googleHistUser.id);

    const started = await startSsoFlow("returnTo=%2Fcampus");
    mockBrokerEndpoints({
      sub: daomSub,
      sid: daomSsoSid,
      idTokenBuilder: async () =>
        signBrokerIdToken({
          sub: daomSub,
          sid: daomSsoSid,
          email,
          name: "Histórico Google Audit",
          nonce: started.nonce,
        }),
    });
    const cbRes = await getSsoCallback(
      new NextRequest(
        `${TEST_APP_ORIGIN}/api/auth/daom-id/sso/callback?code=code-audit&state=${encodeURIComponent(started.state)}`,
        { headers: { cookie: started.txCookiePair } }
      )
    );
    expect(cbRes.status).toBe(302);
    const pendingPair = getCookiePair(cbRes, DAOM_SSO_PENDING_LINK_COOKIE);

    // MEDIUM-8: GET /sso/link expone hasGoogleIdentity = true
    const infoRes = await getSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        headers: { cookie: pendingPair },
      })
    );
    const infoData = await infoRes.json();
    expect(infoData.pending).toBe(true);
    expect(infoData.hasGoogleIdentity).toBe(true);

    // MEDIUM-4: Cross-origin Origin -> 403
    const badOriginRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
          cookie: pendingPair,
        },
        body: JSON.stringify({ explicitConsent: true }),
      })
    );
    expect(badOriginRes.status).toBe(403);

    // MEDIUM-4: Non-JSON Content-Type -> 415
    const badCtRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: {
          origin: TEST_APP_ORIGIN,
          "content-type": "text/plain",
          cookie: pendingPair,
        },
        body: "explicitConsent=true",
      })
    );
    expect(badCtRes.status).toBe(415);

    // MEDIUM-4: active_session upgrade revoca el sid local previo inmediatamente
    const priorLocalToken = await createSession(googleHistUser, { revocable: true });
    expect(
      await getCurrentSession(
        new Request(`${TEST_APP_ORIGIN}/campus`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${priorLocalToken}` },
        })
      )
    ).not.toBeNull();

    const linkOkRes = await postSsoLink(
      new NextRequest(`${TEST_APP_ORIGIN}/api/auth/daom-id/sso/link`, {
        method: "POST",
        headers: {
          origin: TEST_APP_ORIGIN,
          "content-type": "application/json",
          cookie: `${pendingPair}; ${SESSION_COOKIE_NAME}=${priorLocalToken}`,
        },
        body: JSON.stringify({ explicitConsent: true }),
      })
    );
    expect(linkOkRes.status).toBe(200);

    // Sesión local previa revocada!
    expect(
      await getCurrentSession(
        new Request(`${TEST_APP_ORIGIN}/campus`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${priorLocalToken}` },
        })
      )
    ).toBeNull();

    // Nueva sesión SSO-bound activa!
    const newSsoSessionPair = getCookiePair(linkOkRes, SESSION_COOKIE_NAME);
    const newSession = await getCurrentSession(
      new Request(`${TEST_APP_ORIGIN}/campus`, { headers: { cookie: newSsoSessionPair } })
    );
    expect(newSession?.ssoSid).toBe(daomSsoSid);

    // MEDIUM-9: POST /api/auth/logout dispara llamada server-to-server POST ${issuer}/logout con client_id/client_secret/sid
    const broker = mockBrokerEndpoints({});
    const logoutRes = await postLogout(
      new Request(`${TEST_APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          accept: "application/json",
          cookie: newSsoSessionPair,
        },
      })
    );
    expect(logoutRes.status).toBe(200);
    expect(broker.getS2sLogoutCalls()).toEqual([
      {
        client_id: TEST_CLIENT_ID,
        client_secret: TEST_CLIENT_SECRET,
        sid: daomSsoSid,
      },
    ]);

    // LOW-10: Cookie con percent-encoding malformado NO tira 500 en /api/auth/logout y limpia todas las cookies
    const malformedCookieRes = await postLogout(
      new Request(`${TEST_APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          accept: "application/json",
          cookie: `${SESSION_COOKIE_NAME}=%E0%A4%A; daom_learning_daom_id_token=%ZZ`,
        },
      })
    );
    expect(malformedCookieRes.status).toBe(200);
    assertAllCookiesHostOnly(malformedCookieRes);
    expect(getCookiePair(malformedCookieRes, SESSION_COOKIE_NAME)).toBe(`${SESSION_COOKIE_NAME}=`);
  });
});
