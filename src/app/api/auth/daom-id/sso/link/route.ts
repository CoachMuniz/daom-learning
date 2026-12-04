import { NextRequest, NextResponse } from "next/server";
import {
  DAOM_SSO_CHECKED_COOKIE,
  DAOM_SSO_PENDING_LINK_COOKIE,
  SSO_NO_STORE_HEADERS,
  clearHostOnlyCookie,
  getDaomIdSsoConfig,
  isAdminPath,
  isDaomIdSsoEnabled,
  readCookieFromRequest,
  sanitizeSsoReturnTo,
  setHostOnlyCookie,
  verifySsoPendingLinkCookie,
} from "@/lib/auth/daom-id-sso";
import { verifyPassword } from "@/lib/auth/passwords";
import {
  createSession,
  getCurrentSession,
  getCurrentUser,
  SESSION_COOKIE_NAME,
} from "@/lib/auth/session";
import {
  findIdentityByProvider,
  findIdentityByUserAndProvider,
  findUserByEmail,
  linkUserIdentity,
  recordAuditLog,
  revokeUserSessionBySid,
} from "@/lib/db/repository";

export const dynamic = "force-dynamic";

function isAllowedSameOriginRequest(request: NextRequest, publicOrigin: string): boolean {
  let expectedOrigin = "";
  try {
    expectedOrigin = new URL(publicOrigin).origin.toLowerCase();
  } catch {
    return false;
  }

  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    const trimmed = originHeader.trim();
    if (!trimmed) return false;
    try {
      return new URL(trimmed).origin.toLowerCase() === expectedOrigin;
    } catch {
      return false;
    }
  }

  const secFetchSite = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin.toLowerCase() === expectedOrigin;
    } catch {
      return false;
    }
  }

  return true;
}

export async function GET(request: NextRequest) {
  if (!isDaomIdSsoEnabled()) {
    return NextResponse.json(
      { success: false, error: "DAOM_ID_SSO_DISABLED" },
      { status: 404, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const rawCookie =
    request.cookies.get(DAOM_SSO_PENDING_LINK_COOKIE)?.value ||
    readCookieFromRequest(request, DAOM_SSO_PENDING_LINK_COOKIE);
  const pending = await verifySsoPendingLinkCookie(rawCookie);

  if (!pending) {
    return NextResponse.json(
      { pending: false },
      { status: 200, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const historicalUser = await findUserByEmail(pending.email);
  const googleIdentity = historicalUser
    ? await findIdentityByUserAndProvider(historicalUser.id, "google")
    : null;
  const hasPassword = historicalUser
    ? Boolean(historicalUser.password_hash && historicalUser.password_hash.trim().length > 0)
    : pending.hasPassword;

  const activeUser = await getCurrentUser(request);
  const hasActiveMatchingSession = Boolean(
    activeUser && activeUser.email.toLowerCase() === pending.email.toLowerCase()
  );

  return NextResponse.json(
    {
      pending: true,
      email: pending.email,
      fullName: pending.fullName,
      hasPassword,
      hasGoogleIdentity: Boolean(googleIdentity),
      returnTo: pending.returnTo,
      hasActiveMatchingSession,
    },
    { status: 200, headers: SSO_NO_STORE_HEADERS }
  );
}

export async function POST(request: NextRequest) {
  if (!isDaomIdSsoEnabled()) {
    return NextResponse.json(
      { success: false, error: "DAOM_ID_SSO_DISABLED" },
      { status: 404, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const cfg = getDaomIdSsoConfig(request);
  if (!isAllowedSameOriginRequest(request, cfg.publicOrigin)) {
    return NextResponse.json(
      { success: false, error: "SSO_ORIGIN_NOT_ALLOWED" },
      { status: 403, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return NextResponse.json(
      { success: false, error: "UNSUPPORTED_MEDIA_TYPE" },
      { status: 415, headers: SSO_NO_STORE_HEADERS }
    );
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "INVALID_JSON_BODY" },
      { status: 400, headers: SSO_NO_STORE_HEADERS }
    );
  }

  // Consentimiento explícito obligatorio
  if (body?.explicitConsent !== true) {
    return NextResponse.json(
      {
        success: false,
        error: "EXPLICIT_CONSENT_REQUIRED",
        message: "Debés confirmar explícitamente tu consentimiento para vincular tu cuenta con DAOM ID.",
      },
      { status: 403, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const rawCookie =
    request.cookies.get(DAOM_SSO_PENDING_LINK_COOKIE)?.value ||
    readCookieFromRequest(request, DAOM_SSO_PENDING_LINK_COOKIE);
  const pending = await verifySsoPendingLinkCookie(rawCookie);

  if (!pending) {
    return NextResponse.json(
      {
        success: false,
        error: "SSO_PENDING_LINK_INVALID",
        message: "La solicitud de vinculación ha expirado o es inválida. Iniciá sesión con DAOM ID nuevamente.",
      },
      { status: 400, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const user = await findUserByEmail(pending.email);
  if (!user) {
    return NextResponse.json(
      { success: false, error: "USER_NOT_FOUND", message: "No se encontró la cuenta histórica local." },
      { status: 404, headers: SSO_NO_STORE_HEADERS }
    );
  }

  if (!user.is_active) {
    return NextResponse.json(
      { success: false, error: "ACCOUNT_INACTIVE", message: "Esta cuenta institucional se encuentra deshabilitada." },
      { status: 403, headers: SSO_NO_STORE_HEADERS }
    );
  }

  // Prueba de titularidad histórica: (a) contraseña local válida OR (b) sesión local autenticada activa de la misma cuenta
  const providedPassword = typeof body?.password === "string" ? body.password : "";
  let proofMethod: "password" | "active_session" | null = null;
  let priorLocalSessionSid: string | null = null;

  if (providedPassword.length > 0) {
    const hasPasswordHash = Boolean(user.password_hash && user.password_hash.trim().length > 0);
    const passwordOk = hasPasswordHash && (await verifyPassword(providedPassword, user.password_hash));
    if (!passwordOk) {
      await recordAuditLog({
        userId: user.id,
        action: "AUTH_DAOM_ID_SSO_LINK_FAILED_BAD_PASSWORD",
        entityType: "user",
        entityId: user.id,
        details: { email: user.email, daomIdSub: pending.daomIdSub },
      });
      return NextResponse.json(
        {
          success: false,
          error: "INVALID_PASSWORD",
          message: "Contraseña incorrecta. Verificá tu contraseña histórica para confirmar la vinculación.",
        },
        { status: 401, headers: SSO_NO_STORE_HEADERS }
      );
    }
    proofMethod = "password";
  } else {
    const activeSession = await getCurrentSession(request);
    const activeUser = activeSession ? await getCurrentUser(request) : null;
    if (
      activeSession &&
      activeUser &&
      activeUser.id === user.id &&
      activeUser.email.toLowerCase() === user.email.toLowerCase()
    ) {
      proofMethod = "active_session";
      priorLocalSessionSid = activeSession.sid || null;
    }
  }

  if (!proofMethod) {
    await recordAuditLog({
      userId: user.id,
      action: "AUTH_DAOM_ID_SSO_LINK_FAILED_NO_PROOF",
      entityType: "user",
      entityId: user.id,
      details: { email: user.email, daomIdSub: pending.daomIdSub },
    });
    return NextResponse.json(
      {
        success: false,
        error: "OWNERSHIP_PROOF_REQUIRED",
        message:
          "Para vincular tu cuenta histórica necesitás ingresar tu contraseña local o iniciar sesión primero con tu método anterior.",
      },
      { status: 401, headers: SSO_NO_STORE_HEADERS }
    );
  }

  // Verificar unicidad 1:1 estricta antes de insertar
  const existingBySub = await findIdentityByProvider("daom_id", pending.daomIdSub);
  if (existingBySub && existingBySub.user_id !== user.id) {
    return NextResponse.json(
      {
        success: false,
        error: "DAOM_ID_ALREADY_BOUND",
        message: "Este DAOM ID ya se encuentra vinculado a otra cuenta de DAOM Learning.",
      },
      { status: 409, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const existingByUser = await findIdentityByUserAndProvider(user.id, "daom_id");
  if (existingByUser && existingByUser.provider_subject !== pending.daomIdSub) {
    return NextResponse.json(
      {
        success: false,
        error: "USER_ALREADY_BOUND_TO_DIFFERENT_DAOM_ID",
        message: "Esta cuenta de DAOM Learning ya está vinculada a otro DAOM ID.",
      },
      { status: 409, headers: SSO_NO_STORE_HEADERS }
    );
  }

  // Vincular 1:1 preservando rol local (`ADMIN`/`STAFF`/`PARTICIPANT`) e historial íntegro
  await linkUserIdentity({
    userId: user.id,
    provider: "daom_id",
    providerSubject: pending.daomIdSub,
    providerEmail: user.email,
  });

  const returnTo = sanitizeSsoReturnTo(pending.returnTo, "/campus");
  const isAdminFlow = isAdminPath(returnTo);

  await recordAuditLog({
    userId: user.id,
    action: "AUTH_DAOM_ID_SSO_LINK_SUCCESS",
    entityType: "user",
    entityId: user.id,
    details: {
      email: user.email,
      role: user.role,
      daomIdSub: pending.daomIdSub,
      ssoSid: pending.ssoSid || null,
      proofMethod,
    },
  });

  if (isAdminFlow && user.role !== "ADMIN" && user.role !== "STAFF") {
    const deniedRes = NextResponse.json(
      {
        success: false,
        error: "UNAUTHORIZED_ADMIN",
        message: "Tu cuenta fue vinculada correctamente, pero no tiene permisos para acceder al panel administrativo.",
      },
      { status: 403, headers: SSO_NO_STORE_HEADERS }
    );
    clearHostOnlyCookie(deniedRes, DAOM_SSO_PENDING_LINK_COOKIE);
    return deniedRes;
  }

  if (proofMethod === "active_session" && priorLocalSessionSid) {
    await revokeUserSessionBySid(priorLocalSessionSid);
  }

  const sessionToken = await createSession(user, {
    daomIdSub: pending.daomIdSub,
    ssoSid: pending.ssoSid || null,
    revocable: true,
  });

  const res = NextResponse.json(
    {
      success: true,
      message: "Cuenta histórica vinculada exitosamente con DAOM ID.",
      redirectUrl: returnTo,
      proofMethod,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        role: user.role,
      },
    },
    { status: 200, headers: SSO_NO_STORE_HEADERS }
  );

  setHostOnlyCookie(res, SESSION_COOKIE_NAME, sessionToken, 60 * 60 * 24 * 7);
  clearHostOnlyCookie(res, DAOM_SSO_PENDING_LINK_COOKIE);
  clearHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE);
  return res;
}
