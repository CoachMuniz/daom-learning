import { redirect } from "next/navigation";

export default async function AdminLoginRedirectPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolvedParams = searchParams ? await searchParams : {};
  const params = new URLSearchParams();
  params.set("redirect", "/admin");
  if (resolvedParams) {
    for (const [k, v] of Object.entries(resolvedParams)) {
      if (k !== "redirect" && typeof v === "string") {
        params.set(k, v);
      }
    }
  }
  redirect(`/login?${params.toString()}`);
}
