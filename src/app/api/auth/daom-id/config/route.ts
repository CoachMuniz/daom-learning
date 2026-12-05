import { NextRequest, NextResponse } from "next/server";
import { getDaomIdConfig } from "@/lib/auth/daom-id";
import { DAOM_SSO_CHECKED_COOKIE, getDaomIdSsoConfig } from "@/lib/auth/daom-id-sso";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const cfg = getDaomIdConfig();
  const ssoCfg = getDaomIdSsoConfig();
  const ssoConfigured = Boolean(
    ssoCfg.enabled && ssoCfg.issuer && ssoCfg.clientId && ssoCfg.clientSecret
  );
  const ssoChecked = request?.cookies?.get(DAOM_SSO_CHECKED_COOKIE)?.value === "1";

  return NextResponse.json(
    {
      enabled: cfg.enabled,
      configured: Boolean(cfg.enabled && cfg.googleClientId && cfg.supabaseUrl && cfg.supabaseApiKey),
      googleClientId: cfg.enabled ? cfg.googleClientId : null,
      authMode: ssoCfg.enabled ? "daom_id_sso" : cfg.enabled ? "daom_id_gis" : "legacy",
      ssoEnabled: ssoCfg.enabled,
      ssoConfigured,
      ssoChecked,
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, private",
        "Referrer-Policy": "no-referrer",
      },
    }
  );
}
