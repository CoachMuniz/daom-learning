import { NextResponse } from "next/server";
import { getDaomIdConfig } from "@/lib/auth/daom-id";

export const dynamic = "force-dynamic";

export async function GET() {
  const cfg = getDaomIdConfig();
  return NextResponse.json(
    {
      enabled: cfg.enabled,
      configured: Boolean(cfg.enabled && cfg.googleClientId && cfg.supabaseUrl && cfg.supabaseApiKey),
      googleClientId: cfg.enabled ? cfg.googleClientId : null,
      authMode: cfg.enabled ? "daom_id_gis" : "legacy",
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
