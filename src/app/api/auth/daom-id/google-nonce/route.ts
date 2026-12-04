import { NextResponse } from "next/server";
import {
  DAOM_ID_GIS_NONCE_COOKIE,
  getDaomIdConfig,
  issueGoogleGisNonceChallenge,
} from "@/lib/auth/daom-id";

export const dynamic = "force-dynamic";

export async function POST() {
  const cfg = getDaomIdConfig();
  const headers = {
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    "Referrer-Policy": "no-referrer",
  };

  if (!cfg.enabled) {
    return NextResponse.json(
      { success: false, error: "DAOM_ID_AUTH_DISABLED" },
      { status: 404, headers }
    );
  }

  const challenge = issueGoogleGisNonceChallenge();
  const res = NextResponse.json(
    {
      hashedNonce: challenge.hashedNonce,
      csrfState: challenge.csrfState,
      googleClientId: cfg.googleClientId,
    },
    { status: 200, headers }
  );

  res.cookies.set({
    name: DAOM_ID_GIS_NONCE_COOKIE,
    value: challenge.cookieValue,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 300,
  });

  return res;
}
