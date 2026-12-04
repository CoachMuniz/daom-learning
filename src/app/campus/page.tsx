import React from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/session";
import { DAOM_SSO_CHECKED_COOKIE, getDaomIdSsoConfig } from "@/lib/auth/daom-id-sso";
import {
  getUserEnrollments,
  getUserMaterialEntitlements,
  getUserCertificates,
  getUserAttendance,
} from "@/lib/db/repository";
import { CampusClient } from "./CampusClient";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Campus de Alumnos • Biblioteca Académica | DAOM Learning",
  description: "Acceso permanente a capacitaciones, materiales preparatorios, grabaciones masterizadas y certificados de DAOM Learning.",
};

export default async function CampusPage() {
  const user = await getCurrentUser();
  if (!user) {
    const ssoCfg = getDaomIdSsoConfig();
    if (ssoCfg.enabled && ssoCfg.clientSecret) {
      const cookieStore = await cookies();
      const ssoChecked = cookieStore.get(DAOM_SSO_CHECKED_COOKIE)?.value;
      if (ssoChecked !== "1") {
        redirect("/api/auth/daom-id/sso/start?prompt=none&returnTo=/campus");
      }
    }
    redirect("/login?redirect=/campus");
  }

  const enrollments = await getUserEnrollments(user.id);
  const materials = await getUserMaterialEntitlements(user.id);
  const certificates = await getUserCertificates(user.id);
  const attendances = await getUserAttendance(user.id);

  return (
    <CampusClient
      user={{
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        profile: user.profile,
      }}
      enrollments={enrollments}
      materials={materials}
      certificates={certificates}
      attendances={attendances}
    />
  );
}
