import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { destroySession, SESSION_COOKIE_NAME } from "@/lib/auth/session";
import { verifySessionToken } from "@/lib/auth/jwt";
import { resolveSafeRedirectUrl } from "@/lib/auth/google";
import {
  DAOM_ID_ACCESS_COOKIE,
  DAOM_ID_GIS_NONCE_COOKIE,
  revokeDaomIdGlobalSession,
} from "@/lib/auth/daom-id";
import {
  DAOM_SSO_CHECKED_COOKIE,
  DAOM_SSO_PENDING_LINK_COOKIE,
  DAOM_SSO_TX_COOKIE,
  SSO_NO_STORE_HEADERS,
  buildDaomIdSsoLogoutUrl,
  clearHostOnlyCookie,
  getDaomIdSsoConfig,
  revokeSsoBrokerSession,
} from "@/lib/auth/daom-id-sso";

async function readCookieFromRequest(request: Request | undefined, name: string): Promise<string | null> {
  const raw = request?.headers?.get("cookie") || "";
  if (raw) {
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
  }
  try {
    const cookieStore = await cookies();
    return cookieStore.get(name)?.value || null;
  } catch {
    return null;
  }
}

function clearAllAuthCookies(res: NextResponse): NextResponse {
  clearHostOnlyCookie(res, SESSION_COOKIE_NAME);
  clearHostOnlyCookie(res, DAOM_ID_ACCESS_COOKIE);
  clearHostOnlyCookie(res, DAOM_ID_GIS_NONCE_COOKIE);
  clearHostOnlyCookie(res, DAOM_SSO_TX_COOKIE);
  clearHostOnlyCookie(res, DAOM_SSO_PENDING_LINK_COOKIE);
  clearHostOnlyCookie(res, DAOM_SSO_CHECKED_COOKIE);
  return res;
}

export async function POST(request: Request) {
  const ssoCfg = getDaomIdSsoConfig(request);
  const sessionToken = await readCookieFromRequest(request, SESSION_COOKIE_NAME);
  const sessionPayload = sessionToken ? await verifySessionToken(sessionToken) : null;

  // Fallback server-to-server acotado (3500ms) para revocación en Broker SSO cuando hay `ssoSid`
  if (ssoCfg.enabled && ssoCfg.clientSecret && sessionPayload?.ssoSid) {
    await revokeSsoBrokerSession({
      logoutUrl: ssoCfg.logoutUrl,
      clientId: ssoCfg.clientId,
      clientSecret: ssoCfg.clientSecret,
      sid: sessionPayload.ssoSid,
      timeoutMs: 3500,
    });
  }

  const daomIdToken = await readCookieFromRequest(request, DAOM_ID_ACCESS_COOKIE);
  if (daomIdToken) {
    await revokeDaomIdGlobalSession(daomIdToken);
  }

  // `destroySession(request)` revoca el `sid` local en `user_sessions` y limpia la cookie de sesión
  await destroySession(request);

  const accept = request?.headers?.get("accept") || "";
  const contentType = request?.headers?.get("content-type") || "";
  const isHtmlFormSubmit =
    accept.includes("text/html") && !contentType.includes("application/json");
  const globalLogoutUrl = ssoCfg.enabled ? buildDaomIdSsoLogoutUrl(request) : null;

  if (isHtmlFormSubmit && request) {
    const targetUrl = globalLogoutUrl || resolveSafeRedirectUrl("/login", request);
    const res = NextResponse.redirect(targetUrl, {
      status: 303,
      headers: SSO_NO_STORE_HEADERS,
    });
    return clearAllAuthCookies(res);
  }

  const body: Record<string, unknown> = {
    success: true,
    message: "Sesión cerrada correctamente.",
  };
  if (globalLogoutUrl) {
    body.globalLogoutUrl = globalLogoutUrl;
  }

  const res = NextResponse.json(body, {
    status: 200,
    headers: SSO_NO_STORE_HEADERS,
  });
  return clearAllAuthCookies(res);
}
