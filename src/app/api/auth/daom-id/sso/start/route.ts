import { NextRequest, NextResponse } from "next/server";
import {
  DAOM_SSO_TX_COOKIE,
  SSO_NO_STORE_HEADERS,
  createPkcePair,
  generateSsoRandomToken,
  getDaomIdSsoConfig,
  isDaomIdSsoEnabled,
  sanitizeSsoReturnTo,
  setHostOnlyCookie,
  signSsoTxCookie,
} from "@/lib/auth/daom-id-sso";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!isDaomIdSsoEnabled()) {
    return NextResponse.json(
      { success: false, error: "DAOM_ID_SSO_DISABLED" },
      { status: 404, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const cfg = getDaomIdSsoConfig(request);
  if (!cfg.clientSecret) {
    return NextResponse.json(
      { success: false, error: "DAOM_ID_SSO_NOT_CONFIGURED" },
      { status: 503, headers: SSO_NO_STORE_HEADERS }
    );
  }

  const url = new URL(request.url);
  const rawPrompt = url.searchParams.get("prompt");
  const prompt: "none" | "login" | null =
    rawPrompt === "none" || rawPrompt === "login" ? rawPrompt : null;
  const returnTo = sanitizeSsoReturnTo(url.searchParams.get("returnTo"), "/campus");

  const pkce = createPkcePair();
  const state = generateSsoRandomToken(32);
  const nonce = generateSsoRandomToken(32);

  const txToken = await signSsoTxCookie({
    state,
    nonce,
    codeVerifier: pkce.codeVerifier,
    returnTo,
    prompt,
  });

  const authorizeUrl = new URL(cfg.authorizeUrl);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", cfg.clientId);
  authorizeUrl.searchParams.set("redirect_uri", cfg.callbackUrl);
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("nonce", nonce);
  authorizeUrl.searchParams.set("code_challenge", pkce.codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);
  if (prompt) {
    authorizeUrl.searchParams.set("prompt", prompt);
  }

  const res = NextResponse.redirect(authorizeUrl.toString(), {
    status: 302,
    headers: SSO_NO_STORE_HEADERS,
  });
  setHostOnlyCookie(res, DAOM_SSO_TX_COOKIE, txToken, 60 * 10);
  return res;
}
