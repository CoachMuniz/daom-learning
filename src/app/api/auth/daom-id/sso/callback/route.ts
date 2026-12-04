import { NextRequest, NextResponse } from "next/server";
import {
  DAOM_SSO_CHECKED_COOKIE,
  DAOM_SSO_PENDING_LINK_COOKIE,
  DAOM_SSO_TX_COOKIE,
  SSO_NO_STORE_HEADERS,
  clearHostOnlyCookie,
  exchangeSsoAuthorizationCode,
  getDaomIdSsoConfig,
  isAdminPath,
  isDaomIdSsoEnabled,
  readCookieFromRequest,
  sanitizeSsoReturnTo,
  setHostOnlyCookie,
  signSsoPendingLinkCookie,
  timingSafeEqualStr,
  verifySsoEs256Jwt,
  verifySsoTxCookie,
} from "@/lib/auth/daom-id-sso";
import { createSession, SESSION_COOKIE_NAME } from "@/lib/auth/session";
import {
  createUserWithIdentity,
  findIdentityByProvider,
  findUserByEmail,
  findUserById,
  recordAuditLog,
  touchUserIdentityLogin,
} from "@/lib/db/repository";

export const dynamic = "force-dynamic";

function isAuthorizedAdminRole(role?: string | null): boolean {
  return role === "ADMIN" || role === "STAFF";
}

function finalizeResponse(res: NextResponse): NextResponse {
  clearHostOnlyCookie(res, DAOM_SSO_TX_COOKIE);
  return res;
}

export async function GET(request: NextRequest) {
  if (!isDaomIdSsoEnabled()) {
    return NextResponse.json(
      { success: false, error: "DAOM_ID_SSO_DISABLED" },
      { status: 404, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const cfg = getDaomIdSsoConfig(request);
  if (!cfg.clientSecret) {
    return finalizeResponse(
      NextResponse.json(
        { success: false, error: "DAOM_ID_SSO_NOT_CONFIGURED" },
        { status: 503, headers: SSO_NO_STORE_HEADERS }
      )
    );
  }

  const rawTxCookie =
    request.cookies.get(DAOM_SSO_TX_COOKIE)?.value ||
    readCookieFromRequest(request, DAOM_SSO_TX_COOKIE);
  const tx = await verifySsoTxCookie(rawTxCookie);

  const url = new URL(request.url);
  const state = String(url.searchParams.get("state") || "").trim();
  const code = String(url.searchParams.get("code") || "").trim();
  const oauthError = String(url.searchParams.get("error") || "").trim();

  if (!tx || !state || !timingSafeEqualStr(tx.state, state)) {
    return finalizeResponse(
      NextResponse.json(
        { success: false, error: "SSO_STATE_MISMATCH" },
        { status: 400, headers: SSO_NO_STORE_HEADERS }
      )
    );
  }

  const returnTo = sanitizeSsoReturnTo(tx.returnTo, "/campus");
  const isAdminFlow = isAdminPath(returnTo);

  // Silent SSO (`prompt=none`) sin sesión en broker -> anti-loop cookie y redirect limpio a /login
  if (oauthError) {
    if (
      oauthError === "login_required" ||
      oauthError === "interaction_required" ||
      oauthError === "consent_required"
    ) {
      const loginUrl = `${cfg.publicOrigin}/login?redirect=${encodeURIComponent(returnTo)}`;
      const res = NextResponse.redirect(loginUrl, {
        status: 302,
        headers: SSO_NO_STORE_HEADERS,
      });
      setHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE, "1", 120);
      return finalizeResponse(res);
    }

    const errLoginUrl = `${cfg.publicOrigin}/login?redirect=${encodeURIComponent(returnTo)}&error=sso_error`;
    const res = NextResponse.redirect(errLoginUrl, {
      status: 302,
      headers: SSO_NO_STORE_HEADERS,
    });
    setHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE, "1", 120);
    return finalizeResponse(res);
  }

  if (!code) {
    return finalizeResponse(
      NextResponse.json(
        { success: false, error: "SSO_MISSING_CODE" },
        { status: 400, headers: SSO_NO_STORE_HEADERS }
      )
    );
  }

  const exchanged = await exchangeSsoAuthorizationCode({
    tokenUrl: cfg.tokenUrl,
    code,
    redirectUri: cfg.callbackUrl,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    codeVerifier: tx.codeVerifier,
  });

  if (!exchanged.ok) {
    return finalizeResponse(
      NextResponse.json(
        { success: false, error: exchanged.error },
        { status: 401, headers: SSO_NO_STORE_HEADERS }
      )
    );
  }

  const verified = await verifySsoEs256Jwt({
    token: exchanged.data.id_token,
    expectedType: "id_token",
    issuer: cfg.issuer,
    clientId: cfg.clientId,
    expectedNonce: tx.nonce,
  });

  if (!verified.ok) {
    return finalizeResponse(
      NextResponse.json(
        { success: false, error: verified.error },
        { status: 401, headers: SSO_NO_STORE_HEADERS }
      )
    );
  }

  const { sub: daomIdSub, sid: ssoSid, email, name } = verified.claims;

  if (exchanged.data.sub && exchanged.data.sub !== daomIdSub) {
    return finalizeResponse(
      NextResponse.json(
        { success: false, error: "SSO_SUB_MISMATCH" },
        { status: 401, headers: SSO_NO_STORE_HEADERS }
      )
    );
  }

  if (exchanged.data.sid && exchanged.data.sid !== ssoSid) {
    return finalizeResponse(
      NextResponse.json(
        { success: false, error: "SSO_SID_MISMATCH" },
        { status: 401, headers: SSO_NO_STORE_HEADERS }
      )
    );
  }

  // 1. Resolución estricta por identidad federada (`provider = 'daom_id'`, `provider_subject = daomIdSub`)
  const existingIdentity = await findIdentityByProvider("daom_id", daomIdSub);
  if (existingIdentity) {
    const user = await findUserById(existingIdentity.user_id);
    if (!user || !user.is_active) {
      await recordAuditLog({
        userId: user?.id || null,
        action: "AUTH_DAOM_ID_SSO_LOGIN_DENIED_INACTIVE",
        entityType: "user",
        entityId: existingIdentity.user_id,
        details: { daomIdSub, ssoSid, email },
      });
      const res = NextResponse.redirect(
        `${cfg.publicOrigin}/login?redirect=${encodeURIComponent(returnTo)}&error=account_disabled`,
        { status: 302, headers: SSO_NO_STORE_HEADERS }
      );
      setHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE, "1", 120);
      return finalizeResponse(res);
    }

    await touchUserIdentityLogin(existingIdentity.id);

    // Jamás escalar a ADMIN/STAFF
    if (isAdminFlow && !isAuthorizedAdminRole(user.role)) {
      await recordAuditLog({
        userId: user.id,
        action: "AUTH_DAOM_ID_SSO_ADMIN_ACCESS_DENIED",
        entityType: "user",
        entityId: user.id,
        details: { role: user.role, daomIdSub, ssoSid, email },
      });
      const res = NextResponse.redirect(
        `${cfg.publicOrigin}/login?redirect=${encodeURIComponent(returnTo)}&error=unauthorized_admin`,
        { status: 302, headers: SSO_NO_STORE_HEADERS }
      );
      setHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE, "1", 120);
      return finalizeResponse(res);
    }

    const sessionToken = await createSession(user, {
      daomIdSub,
      ssoSid,
      revocable: true,
    });

    await recordAuditLog({
      userId: user.id,
      action: isAdminFlow
        ? "AUTH_DAOM_ID_SSO_ADMIN_LOGIN_SUCCESS"
        : "AUTH_DAOM_ID_SSO_LOGIN_SUCCESS",
      entityType: "user",
      entityId: user.id,
      details: { role: user.role, daomIdSub, ssoSid, email },
    });

    const res = NextResponse.redirect(`${cfg.publicOrigin}${returnTo}`, {
      status: 302,
      headers: SSO_NO_STORE_HEADERS,
    });
    setHostOnlyCookie(res, SESSION_COOKIE_NAME, sessionToken, 60 * 60 * 24 * 7);
    clearHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE);
    return finalizeResponse(res);
  }

  // 2. ANTI-AUTO-MERGE: si existe cuenta histórica local con ese email, JAMÁS fusionar automáticamente
  const existingUser = await findUserByEmail(email);
  if (existingUser) {
    if (!existingUser.is_active) {
      await recordAuditLog({
        userId: existingUser.id,
        action: "AUTH_DAOM_ID_SSO_LINK_DENIED_INACTIVE",
        entityType: "user",
        entityId: existingUser.id,
        details: { daomIdSub, ssoSid, email: existingUser.email },
      });
      const res = NextResponse.redirect(
        `${cfg.publicOrigin}/login?redirect=${encodeURIComponent(returnTo)}&error=account_disabled`,
        { status: 302, headers: SSO_NO_STORE_HEADERS }
      );
      setHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE, "1", 120);
      return finalizeResponse(res);
    }

    const hasPassword = Boolean(
      existingUser.password_hash && existingUser.password_hash.trim().length > 0
    );

    const pendingLinkToken = await signSsoPendingLinkCookie({
      daomIdSub,
      ssoSid,
      email: existingUser.email,
      fullName: name || existingUser.full_name,
      returnTo,
      hasPassword,
    });

    await recordAuditLog({
      userId: existingUser.id,
      action: "AUTH_DAOM_ID_SSO_LINK_REQUIRED",
      entityType: "user",
      entityId: existingUser.id,
      details: {
        role: existingUser.role,
        email: existingUser.email,
        daomIdSub,
        hasPassword,
      },
    });

    const res = NextResponse.redirect(
      `${cfg.publicOrigin}/login?sso_link_required=1&redirect=${encodeURIComponent(returnTo)}`,
      { status: 302, headers: SSO_NO_STORE_HEADERS }
    );
    setHostOnlyCookie(res, DAOM_SSO_PENDING_LINK_COOKIE, pendingLinkToken, 60 * 10);
    setHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE, "1", 120);
    return finalizeResponse(res);
  }

  // 3. Usuario nuevo sin cuenta previa en DAOM Learning: JAMÁS crear ADMIN/STAFF
  if (isAdminFlow) {
    await recordAuditLog({
      userId: null,
      action: "AUTH_DAOM_ID_SSO_ADMIN_ACCESS_DENIED_UNREGISTERED",
      entityType: "user",
      entityId: daomIdSub,
      details: { daomIdSub, ssoSid, email },
    });
    const res = NextResponse.redirect(
      `${cfg.publicOrigin}/login?redirect=${encodeURIComponent(returnTo)}&error=unauthorized_admin`,
      { status: 302, headers: SSO_NO_STORE_HEADERS }
    );
    setHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE, "1", 120);
    return finalizeResponse(res);
  }

  const newUser = await createUserWithIdentity({
    email,
    fullName: name,
    role: "PARTICIPANT",
    provider: "daom_id",
    providerSubject: daomIdSub,
    providerEmail: email,
  });

  const sessionToken = await createSession(newUser, {
    daomIdSub,
    ssoSid,
    revocable: true,
  });

  await recordAuditLog({
    userId: newUser.id,
    action: "AUTH_DAOM_ID_SSO_REGISTER_SUCCESS",
    entityType: "user",
    entityId: newUser.id,
    details: { daomIdSub, ssoSid, email, role: "PARTICIPANT" },
  });

  const res = NextResponse.redirect(`${cfg.publicOrigin}${returnTo}`, {
    status: 302,
    headers: SSO_NO_STORE_HEADERS,
  });
  setHostOnlyCookie(res, SESSION_COOKIE_NAME, sessionToken, 60 * 60 * 24 * 7);
  clearHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE);
  return finalizeResponse(res);
}
