import { NextRequest, NextResponse } from "next/server";
import {
  DAOM_ID_ACCESS_COOKIE,
  DAOM_ID_GIS_NONCE_COOKIE,
  consumeGoogleIdTokenReplay,
  exchangeGoogleIdTokenWithSupabase,
  getDaomIdConfig,
  isAllowedDaomIdOrigin,
  parseGoogleGisNonceCookie,
  preValidateGoogleIdTokenClaims,
  timingSafeEqualStr,
} from "@/lib/auth/daom-id";
import { createAccountLinkingToken } from "@/lib/auth/google";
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

function isAdminRedirect(redirectPath?: string | null): boolean {
  if (!redirectPath || typeof redirectPath !== "string") return false;
  const trimmed = redirectPath.trim();
  return trimmed === "/admin" || trimmed.startsWith("/admin/") || trimmed.startsWith("/admin?");
}

function isAuthorizedAdminRole(role?: string | null): boolean {
  return role === "ADMIN" || role === "STAFF";
}

function sanitizeRelativeRedirect(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "/participante";
  const trimmed = raw.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")) {
    return trimmed;
  }
  return "/participante";
}

function clearNonceCookie(res: NextResponse): NextResponse {
  res.cookies.set({
    name: DAOM_ID_GIS_NONCE_COOKIE,
    value: "",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}

export async function POST(req: NextRequest) {
  const cfg = getDaomIdConfig();
  const baseHeaders = {
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    "Referrer-Policy": "no-referrer",
  };

  if (!cfg.enabled) {
    return NextResponse.json(
      { success: false, error: "DAOM_ID_AUTH_DISABLED" },
      { status: 404, headers: baseHeaders }
    );
  }

  const originHeader = req.headers.get("origin");
  if (!isAllowedDaomIdOrigin(originHeader, cfg.publicAppUrl)) {
    return clearNonceCookie(
      NextResponse.json(
        { success: false, error: "DAOM_ID_ORIGIN_NOT_ALLOWED" },
        { status: 403, headers: baseHeaders }
      )
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return clearNonceCookie(
      NextResponse.json(
        { success: false, error: "INVALID_JSON_BODY" },
        { status: 400, headers: baseHeaders }
      )
    );
  }

  const idToken = String(body?.id_token || "").trim();
  const csrfState = String(body?.csrf_state || "").trim();
  const redirectPath = sanitizeRelativeRedirect(body?.redirect);
  const isAdminFlow = isAdminRedirect(redirectPath);

  const nonceCookie = parseGoogleGisNonceCookie(req.cookies.get(DAOM_ID_GIS_NONCE_COOKIE)?.value);
  if (!nonceCookie || !csrfState || !timingSafeEqualStr(nonceCookie.csrfState, csrfState)) {
    return clearNonceCookie(
      NextResponse.json(
        { success: false, error: "DAOM_ID_CSRF_MISMATCH" },
        { status: 403, headers: baseHeaders }
      )
    );
  }

  if (!cfg.googleClientId || !cfg.supabaseUrl || !cfg.supabaseApiKey) {
    return clearNonceCookie(
      NextResponse.json(
        { success: false, error: "DAOM_ID_AUTH_NOT_CONFIGURED" },
        { status: 503, headers: baseHeaders }
      )
    );
  }

  const preCheck = preValidateGoogleIdTokenClaims({
    idToken,
    expectedClientId: cfg.googleClientId,
    rawNonce: nonceCookie.rawNonce,
  });
  if (!preCheck.ok) {
    return clearNonceCookie(
      NextResponse.json(
        { success: false, error: preCheck.error },
        { status: preCheck.statusCode, headers: baseHeaders }
      )
    );
  }

  const notReplayed = await consumeGoogleIdTokenReplay(
    preCheck.claims.replayHash,
    preCheck.claims.email
  );
  if (!notReplayed) {
    return clearNonceCookie(
      NextResponse.json(
        { success: false, error: "GOOGLE_ID_TOKEN_REPLAY_DETECTED" },
        { status: 409, headers: baseHeaders }
      )
    );
  }

  const exchanged = await exchangeGoogleIdTokenWithSupabase({
    supabaseUrl: cfg.supabaseUrl,
    supabaseApiKey: cfg.supabaseApiKey,
    idToken,
    rawNonce: nonceCookie.rawNonce,
  });
  if (!exchanged.ok) {
    return clearNonceCookie(
      NextResponse.json(
        { success: false, error: exchanged.error },
        { status: exchanged.statusCode, headers: baseHeaders }
      )
    );
  }

  const { daomIdSub, email, name } = exchanged;

  // Caso A: Búsqueda estricta por provider = 'daom_id' + sub central inmutable (JAMÁS por email ni google_sub)
  const existingIdentity = await findIdentityByProvider("daom_id", daomIdSub);
  if (existingIdentity) {
    const user = await findUserById(existingIdentity.user_id);
    if (!user || !user.is_active) {
      await recordAuditLog({
        userId: user?.id || null,
        action: "AUTH_DAOM_ID_LOGIN_DENIED_INACTIVE",
        entityType: "user",
        entityId: existingIdentity.user_id,
        details: { daomIdSub, email },
      });
      return clearNonceCookie(
        NextResponse.json(
          { success: false, error: "ACCOUNT_INACTIVE", message: "Esta cuenta institucional se encuentra deshabilitada." },
          { status: 403, headers: baseHeaders }
        )
      );
    }

    await touchUserIdentityLogin(existingIdentity.id);

    if (isAdminFlow && !isAuthorizedAdminRole(user.role)) {
      await recordAuditLog({
        userId: user.id,
        action: "AUTH_DAOM_ID_ADMIN_ACCESS_DENIED",
        entityType: "user",
        entityId: user.id,
        details: { role: user.role, daomIdSub, email },
      });
      return clearNonceCookie(
        NextResponse.json(
          {
            success: false,
            error: "UNAUTHORIZED_ADMIN",
            message: "Tu cuenta está identificada, pero no tiene permisos para acceder a este panel",
          },
          { status: 403, headers: baseHeaders }
        )
      );
    }

    const sessionToken = await createSession(user);
    await recordAuditLog({
      userId: user.id,
      action: isAdminFlow ? "AUTH_DAOM_ID_ADMIN_LOGIN_SUCCESS" : "AUTH_DAOM_ID_LOGIN_SUCCESS",
      entityType: "user",
      entityId: user.id,
      details: { role: user.role, daomIdSub, email },
    });

    const res = NextResponse.json(
      {
        success: true,
        authMode: "daom_id_gis",
        redirectUrl: redirectPath,
        user: {
          id: user.id,
          email: user.email,
          fullName: user.full_name,
          role: user.role,
          daomIdSub,
        },
      },
      { status: 200, headers: baseHeaders }
    );
    clearNonceCookie(res);
    res.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: sessionToken,
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    res.cookies.set({
      name: DAOM_ID_ACCESS_COOKIE,
      value: exchanged.accessToken,
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: Math.min(Math.max(exchanged.expiresIn || 3600, 300), 60 * 60 * 24),
    });
    return res;
  }

  // Caso B: Existe cuenta local con el mismo correo -> NUNCA auto-vincular; exigir prueba de titularidad explícita
  const existingUser = await findUserByEmail(email);
  if (existingUser) {
    if (!existingUser.is_active) {
      return clearNonceCookie(
        NextResponse.json(
          { success: false, error: "ACCOUNT_INACTIVE", message: "Esta cuenta institucional se encuentra deshabilitada." },
          { status: 403, headers: baseHeaders }
        )
      );
    }

    const hasPassword = Boolean(existingUser.password_hash && existingUser.password_hash.trim().length > 0);
    if (hasPassword) {
      const linkToken = await createAccountLinkingToken({
        email: existingUser.email,
        googleSub: daomIdSub,
        googleEmail: email,
        fullName: name || existingUser.full_name,
        redirectPath,
        provider: "daom_id",
      });

      await recordAuditLog({
        userId: existingUser.id,
        action: "AUTH_DAOM_ID_LINK_REQUIRED",
        entityType: "user",
        entityId: existingUser.id,
        details: { role: existingUser.role, email: existingUser.email, daomIdSub },
      });

      return clearNonceCookie(
        NextResponse.json(
          {
            success: false,
            linkRequired: true,
            error: "EXPLICIT_ACCOUNT_LINK_REQUIRED",
            message:
              "Encontramos una cuenta existente en DAOM Learning. Para vincularla con DAOM ID, verificá primero tu contraseña habitual.",
            linkToken,
            email: existingUser.email,
            redirectPath,
          },
          { status: 409, headers: baseHeaders }
        )
      );
    }

    await recordAuditLog({
      userId: existingUser.id,
      action: "AUTH_DAOM_ID_LINK_REQUIRED_NO_PASSWORD",
      entityType: "user",
      entityId: existingUser.id,
      details: { role: existingUser.role, email: existingUser.email, daomIdSub },
    });

    return clearNonceCookie(
      NextResponse.json(
        {
          success: false,
          linkRequired: true,
          manualVerificationRequired: true,
          error: "EXPLICIT_ACCOUNT_LINK_REQUIRED_NO_PASSWORD",
          message:
            "Existe una cuenta previa sin contraseña local. Iniciá sesión con tu método anterior o restablecé tu contraseña para autorizar la vinculación con DAOM ID.",
          email: existingUser.email,
        },
        { status: 409, headers: baseHeaders }
      )
    );
  }

  // Caso C: Usuario nuevo en DAOM Learning -> Jamás crear ADMIN/STAFF; solo PARTICIPANT en flujos no-admin
  if (isAdminFlow) {
    await recordAuditLog({
      userId: null,
      action: "AUTH_DAOM_ID_ADMIN_ACCESS_DENIED_UNREGISTERED",
      entityType: "user",
      entityId: daomIdSub,
      details: { daomIdSub, email },
    });
    return clearNonceCookie(
      NextResponse.json(
        {
          success: false,
          error: "UNAUTHORIZED_ADMIN",
          message: "Tu cuenta está identificada, pero no tiene permisos para acceder a este panel",
        },
        { status: 403, headers: baseHeaders }
      )
    );
  }

  const newUser = await createUserWithIdentity({
    email,
    fullName: name,
    role: "PARTICIPANT",
    provider: "daom_id",
    providerSubject: daomIdSub,
    providerEmail: email,
  });

  const sessionToken = await createSession(newUser);
  await recordAuditLog({
    userId: newUser.id,
    action: "AUTH_DAOM_ID_REGISTER_SUCCESS",
    entityType: "user",
    entityId: newUser.id,
    details: { daomIdSub, email, role: "PARTICIPANT" },
  });

  const res = NextResponse.json(
    {
      success: true,
      authMode: "daom_id_gis",
      redirectUrl: redirectPath,
      user: {
        id: newUser.id,
        email: newUser.email,
        fullName: newUser.full_name,
        role: newUser.role,
        daomIdSub,
      },
    },
    { status: 200, headers: baseHeaders }
  );
  clearNonceCookie(res);
  res.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: sessionToken,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
  res.cookies.set({
    name: DAOM_ID_ACCESS_COOKIE,
    value: exchanged.accessToken,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: Math.min(Math.max(exchanged.expiresIn || 3600, 300), 60 * 60 * 24),
  });
  return res;
}
