import { NextResponse } from "next/server";
import { getDaomIdConfig } from "@/lib/auth/daom-id";
import { getDaomIdSsoConfig } from "@/lib/auth/daom-id-sso";

export const dynamic = "force-dynamic";

export async function GET() {
  const cfg = getDaomIdConfig();
  const ssoCfg = getDaomIdSsoConfig();
  const ssoConfigured = Boolean(
    ssoCfg.enabled && ssoCfg.issuer && ssoCfg.clientId && ssoCfg.clientSecret
  );

  return NextResponse.json(
    {
      enabled: cfg.enabled,
      configured: Boolean(cfg.enabled && cfg.googleClientId && cfg.supabaseUrl && cfg.supabaseApiKey),
      googleClientId: cfg.enabled ? cfg.googleClientId : null,
      authMode: ssoCfg.enabled ? "daom_id_sso" : cfg.enabled ? "daom_id_gis" : "legacy",
      ssoEnabled: ssoCfg.enabled,
      ssoConfigured,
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
