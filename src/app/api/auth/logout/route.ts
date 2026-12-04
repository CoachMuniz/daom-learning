import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { destroySession, SESSION_COOKIE_NAME } from "@/lib/auth/session";
import { resolveSafeRedirectUrl } from "@/lib/auth/google";
import {
  DAOM_ID_ACCESS_COOKIE,
  DAOM_ID_GIS_NONCE_COOKIE,
  revokeDaomIdGlobalSession,
} from "@/lib/auth/daom-id";

function readCookieFromRequest(request: Request | undefined, name: string): string | null {
  const raw = request?.headers?.get("cookie") || "";
  if (raw) {
    for (const part of raw.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0 && part.slice(0, idx).trim() === name) {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
  }
  try {
    return cookies().get(name)?.value || null;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  const daomIdToken = readCookieFromRequest(request, DAOM_ID_ACCESS_COOKIE);
  if (daomIdToken) {
    await revokeDaomIdGlobalSession(daomIdToken);
  }

  await destroySession();
  const accept = request?.headers?.get("accept") || "";
  const contentType = request?.headers?.get("content-type") || "";
  const isHtmlFormSubmit =
    accept.includes("text/html") && !contentType.includes("application/json");

  if (isHtmlFormSubmit && request) {
    const res = NextResponse.redirect(resolveSafeRedirectUrl("/login", request), {
      status: 303,
    });
    res.cookies.delete(SESSION_COOKIE_NAME);
    res.cookies.delete(DAOM_ID_ACCESS_COOKIE);
    res.cookies.delete(DAOM_ID_GIS_NONCE_COOKIE);
    return res;
  }

  const res = NextResponse.json({
    success: true,
    message: "Sesión cerrada correctamente.",
  });
  res.cookies.delete(SESSION_COOKIE_NAME);
  res.cookies.delete(DAOM_ID_ACCESS_COOKIE);
  res.cookies.delete(DAOM_ID_GIS_NONCE_COOKIE);
  return res;
}
