import { NextRequest, NextResponse } from "next/server";
import {
  SSO_NO_STORE_HEADERS,
  getDaomIdSsoConfig,
  isDaomIdSsoEnabled,
  verifySsoEs256Jwt,
} from "@/lib/auth/daom-id-sso";
import {
  consumeSsoJti,
  recordAuditLog,
  revokeUserSessionsByDaomIdentity,
} from "@/lib/db/repository";

export const dynamic = "force-dynamic";

async function extractLogoutToken(request: NextRequest): Promise<string> {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  const rawBody = await request.text();
  if (!rawBody.trim()) return "";

  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawBody);
      return typeof parsed?.logout_token === "string" ? parsed.logout_token.trim() : "";
    } catch {
      return "";
    }
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(rawBody);
    return (params.get("logout_token") || "").trim();
  }

  // Fallback tolerante si falta Content-Type explícito
  try {
    const parsed = JSON.parse(rawBody);
    if (typeof parsed?.logout_token === "string") {
      return parsed.logout_token.trim();
    }
  } catch {
    const params = new URLSearchParams(rawBody);
    const token = params.get("logout_token");
    if (token) return token.trim();
  }

  return "";
}

export async function POST(request: NextRequest) {
  if (!isDaomIdSsoEnabled()) {
    return NextResponse.json(
      { revoked: false, error: "DAOM_ID_SSO_DISABLED" },
      { status: 404, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const logoutToken = await extractLogoutToken(request);
  if (!logoutToken) {
    return NextResponse.json(
      { revoked: false, error: "MISSING_LOGOUT_TOKEN" },
      { status: 400, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const cfg = getDaomIdSsoConfig(request);
  const verified = await verifySsoEs256Jwt({
    token: logoutToken,
    expectedType: "logout_token",
    issuer: cfg.issuer,
    clientId: cfg.clientId,
  });

  if (!verified.ok) {
    return NextResponse.json(
      { revoked: false, error: verified.error },
      { status: 400, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const { jti, sub, sid, exp } = verified.claims;
  const expiresAtIso = new Date(exp * 1000).toISOString();

  // Protección atómica anti-replay por jti
  const consumed = await consumeSsoJti(jti, expiresAtIso);
  if (!consumed) {
    return NextResponse.json(
      { revoked: false, error: "LOGOUT_TOKEN_REPLAY" },
      { status: 400, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const revokedCount = await revokeUserSessionsByDaomIdentity(sub, sid);

  await recordAuditLog({
    userId: null,
    action: "AUTH_DAOM_ID_SSO_BACKCHANNEL_LOGOUT",
    entityType: "user_session",
    entityId: sid || sub || jti,
    details: { sub, sid, jti, revokedCount },
  });

  return NextResponse.json(
    { revoked: true, revokedCount },
    { status: 200, headers: SSO_NO_STORE_HEADERS }
  );
}
