"use client";

import React, { useState, useEffect, useRef, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Lock, Mail, ArrowRight, AlertCircle, ShieldCheck, CheckCircle2, Loader2 } from "lucide-react";

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (config: Record<string, any>) => void;
          renderButton: (parent: HTMLElement, options: Record<string, any>) => void;
        };
      };
    };
  }
}

interface DaomIdConfigResponse {
  enabled?: boolean;
  configured?: boolean;
  googleClientId?: string | null;
  ssoEnabled?: boolean;
  ssoConfigured?: boolean;
  ssoChecked?: boolean;
}

interface SsoPendingLinkInfo {
  pending: boolean;
  email?: string;
  fullName?: string;
  hasPassword?: boolean;
  hasGoogleIdentity?: boolean;
  returnTo?: string;
  hasActiveMatchingSession?: boolean;
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirectUrl = searchParams.get("redirect") || "/participante";
  const isAdminLogin = redirectUrl === "/admin" || redirectUrl.startsWith("/admin/") || redirectUrl.startsWith("/admin?");
  const linkPending = searchParams.get("link_pending") === "true";
  const ssoLinkRequired = searchParams.get("sso_link_required") === "1";
  const linkToken = searchParams.get("token") || "";
  const initialEmail = searchParams.get("email") || "";
  const errParam = searchParams.get("error");

  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [linkPassword, setLinkPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [linkingLoading, setLinkingLoading] = useState(false);

  // H022 SSO: vinculación explícita única de cuenta histórica
  const [ssoLinkInfo, setSsoLinkInfo] = useState<SsoPendingLinkInfo | null>(null);
  const [ssoLinkConsent, setSsoLinkConsent] = useState(false);
  const [ssoLinkPassword, setSsoLinkPassword] = useState("");
  const [ssoLinkLoading, setSsoLinkLoading] = useState(false);

  // H021 Auth-Only: estado DAOM ID GIS controlado por feature flag ENABLE_DAOM_ID_AUTH
  const [daomIdConfig, setDaomIdConfig] = useState<DaomIdConfigResponse | null>(null);
  const [gisReady, setGisReady] = useState(false);
  const [gisBusy, setGisBusy] = useState(false);
  const gisButtonRef = useRef<HTMLDivElement | null>(null);
  const csrfStateRef = useRef<string>("");

  useEffect(() => {
    if (initialEmail && !email) {
      setEmail(initialEmail);
    }
  }, [initialEmail, email]);

  // Reutilización segura de sesión si ya está autenticado con los permisos requeridos
  useEffect(() => {
    if (errParam || linkPending || ssoLinkRequired) return;
    let active = true;
    fetch("/api/auth/me")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data?.authenticated || !data?.user) return;
        if (isAdminLogin) {
          if (data.user.role === "ADMIN" || data.user.role === "STAFF") {
            router.replace(redirectUrl);
            router.refresh();
          }
        } else {
          router.replace(redirectUrl);
          router.refresh();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [errParam, linkPending, ssoLinkRequired, isAdminLogin, redirectUrl, router]);

  useEffect(() => {
    if (!ssoLinkRequired) return;
    let cancelled = false;
    fetch("/api/auth/daom-id/sso/link", { cache: "no-store", credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : { pending: false }))
      .then((data: SsoPendingLinkInfo) => {
        if (!cancelled) setSsoLinkInfo(data);
      })
      .catch(() => {
        if (!cancelled) setSsoLinkInfo({ pending: false });
      });
    return () => {
      cancelled = true;
    };
  }, [ssoLinkRequired]);

  useEffect(() => {
    if (errParam) {
      if (errParam === "unauthorized_admin") {
        setError("Tu cuenta está identificada, pero no tiene permisos para acceder a este panel");
      } else if (errParam === "account_disabled") {
        setError("Esta cuenta institucional se encuentra deshabilitada.");
      } else if (errParam === "google_oauth_pending_configuration") {
        setError(
          "El inicio de sesión con Google requiere credenciales activas en Google Cloud Console. Podés ingresar con tu correo y contraseña habituales."
        );
      } else if (errParam === "sso_error") {
        setError("No pudimos completar el ingreso con DAOM ID. Intentá nuevamente o ingresá con tus credenciales habituales.");
      } else {
        setError("No pudimos completar el ingreso con Google. Intentá nuevamente");
      }
    }
  }, [errParam]);

  // H022: verificación silenciosa automática desde /login cuando aún no se consultó el Broker central
  const [silentSsoRedirecting, setSilentSsoRedirecting] = useState(false);

  useEffect(() => {
    if (linkPending || ssoLinkRequired) return;
    let cancelled = false;
    Promise.all([
      fetch("/api/auth/daom-id/config", { cache: "no-store", credentials: "same-origin" })
        .then((res) => (res.ok ? res.json() : { enabled: false, ssoEnabled: false }))
        .catch(() => ({ enabled: false, ssoEnabled: false })),
      fetch("/api/auth/me", { cache: "no-store", credentials: "same-origin" })
        .then((res) => (res.ok ? res.json() : { authenticated: false }))
        .catch(() => ({ authenticated: false })),
    ]).then(([data, me]: [DaomIdConfigResponse, any]) => {
      if (cancelled) return;
      setDaomIdConfig(data);
      if (
        !me?.authenticated &&
        !errParam &&
        data?.ssoEnabled &&
        data?.ssoConfigured &&
        !data?.ssoChecked
      ) {
        setSilentSsoRedirecting(true);
        window.location.replace(
          `/api/auth/daom-id/sso/start?prompt=none&returnTo=${encodeURIComponent(redirectUrl || "/campus")}`
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [linkPending, ssoLinkRequired, errParam, redirectUrl]);

  useEffect(() => {
    if (
      linkPending ||
      ssoLinkRequired ||
      (daomIdConfig?.ssoEnabled && daomIdConfig?.ssoConfigured) ||
      !daomIdConfig?.enabled ||
      !daomIdConfig?.configured ||
      !daomIdConfig?.googleClientId
    ) {
      return;
    }

    let cancelled = false;

    async function initGis() {
      try {
        const nonceRes = await fetch("/api/auth/daom-id/google-nonce", {
          method: "POST",
          credentials: "same-origin",
        });
        const nonceData = await nonceRes.json();
        if (cancelled || !nonceRes.ok || !nonceData?.hashedNonce || !nonceData?.csrfState) {
          return;
        }
        csrfStateRef.current = nonceData.csrfState;

        if (!window.google?.accounts?.id) {
          await new Promise<void>((resolve, reject) => {
            const existing = document.querySelector<HTMLScriptElement>(
              'script[src="https://accounts.google.com/gsi/client"]'
            );
            if (existing) {
              existing.addEventListener("load", () => resolve(), { once: true });
              existing.addEventListener("error", () => reject(new Error("GIS load failed")), { once: true });
              if ((existing as any).dataset?.loaded === "true") resolve();
              return;
            }
            const script = document.createElement("script");
            script.src = "https://accounts.google.com/gsi/client";
            script.async = true;
            script.defer = true;
            script.onload = () => {
              script.dataset.loaded = "true";
              resolve();
            };
            script.onerror = () => reject(new Error("GIS load failed"));
            document.head.appendChild(script);
          });
        }

        if (cancelled || !window.google?.accounts?.id || !gisButtonRef.current) return;

        window.google.accounts.id.initialize({
          client_id: daomIdConfig!.googleClientId,
          nonce: nonceData.hashedNonce,
          ux_mode: "popup",
          auto_select: false,
          callback: async (response: { credential?: string }) => {
            if (!response?.credential) {
              setError("No pudimos completar el ingreso con Google. Intentá nuevamente");
              return;
            }
            setError(null);
            setGisBusy(true);
            try {
              const authRes = await fetch("/api/auth/daom-id/google-id-token", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({
                  id_token: response.credential,
                  csrf_state: csrfStateRef.current,
                  redirect: redirectUrl,
                }),
              });
              const authData = await authRes.json();
              if (authRes.status === 409 && authData?.linkRequired && authData?.linkToken) {
                router.push(
                  `/login?link_pending=true&token=${encodeURIComponent(authData.linkToken)}&email=${encodeURIComponent(
                    authData.email || ""
                  )}&redirect=${encodeURIComponent(authData.redirectPath || redirectUrl)}`
                );
                return;
              }
              if (!authRes.ok || !authData?.success) {
                throw new Error(authData?.message || "No pudimos validar tu ingreso con DAOM ID.");
              }
              router.push(authData.redirectUrl || redirectUrl);
              router.refresh();
            } catch (err: any) {
              setError(err?.message || "No pudimos completar el ingreso con Google. Intentá nuevamente");
            } finally {
              setGisBusy(false);
            }
          },
        });

        gisButtonRef.current.innerHTML = "";
        window.google.accounts.id.renderButton(gisButtonRef.current, {
          type: "standard",
          theme: "outline",
          size: "large",
          text: "continue_with",
          shape: "rectangular",
          locale: "es",
          width: 340,
        });
        setGisReady(true);
      } catch {
        // Mantiene fallback legacy intacto si GIS no carga
      }
    }

    initGis();
    return () => {
      cancelled = true;
    };
  }, [linkPending, daomIdConfig, redirectUrl, router]);

  // Manejo de inicio de sesión tradicional (correo y contraseña)
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), password }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || "Error al iniciar sesión.");
      }

      if (isAdminLogin && data.user?.role !== "ADMIN" && data.user?.role !== "STAFF") {
        setError("Tu cuenta está identificada, pero no tiene permisos para acceder a este panel");
        setLoading(false);
        return;
      }

      router.push(redirectUrl);
      router.refresh();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  // Manejo de vinculación segura de cuenta Google/DAOM ID con perfil existente
  async function handleLinkAccount(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLinkingLoading(true);

    try {
      const res = await fetch("/api/auth/link-account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: linkToken,
          password: linkPassword,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || "Error al vincular la cuenta.");
      }

      setSuccess("¡Cuenta vinculada exitosamente! Redirigiendo a tu espacio...");
      setTimeout(() => {
        router.push(data.redirectUrl || redirectUrl);
        router.refresh();
      }, 800);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLinkingLoading(false);
    }
  }

  // H022 SSO: vinculación explícita única de cuenta histórica con DAOM ID
  async function handleSsoLinkAccount(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!ssoLinkConsent) {
      setError("Debés marcar la casilla de consentimiento explícito para vincular tu cuenta.");
      return;
    }
    setSsoLinkLoading(true);
    try {
      const payload: Record<string, unknown> = {
        explicitConsent: true,
      };
      if (!ssoLinkInfo?.hasActiveMatchingSession && ssoLinkPassword) {
        payload.password = ssoLinkPassword;
      }

      const res = await fetch("/api/auth/daom-id/sso/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || "No pudimos confirmar la vinculación con DAOM ID.");
      }

      setSuccess("¡Cuenta histórica vinculada con DAOM ID! Redirigiendo a tu espacio...");
      setTimeout(() => {
        router.push(data.redirectUrl || redirectUrl);
        router.refresh();
      }, 700);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSsoLinkLoading(false);
    }
  }

  if (silentSsoRedirecting) {
    return (
      <div className="max-w-md mx-auto px-4 py-24 text-center space-y-3">
        <Loader2 className="w-7 h-7 animate-spin text-daom-blue mx-auto" />
        <p className="text-sm font-semibold text-daom-neutral-700">
          Verificando tu acceso DAOM...
        </p>
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto px-4 py-16 sm:py-24 space-y-8">
      <div className="text-center space-y-2">
        <div className="w-12 h-12 rounded-full bg-daom-blue-soft text-daom-blue flex items-center justify-center mx-auto">
          {isAdminLogin ? <ShieldCheck className="w-6 h-6" /> : <Lock className="w-6 h-6" />}
        </div>
        <h1 className="text-2xl sm:text-3xl font-extrabold text-daom-neutral-900 tracking-tight">
          {isAdminLogin ? "Panel Administrativo — DAOM Learning" : "Acceso al Área de Alumnos"}
        </h1>
        <p className="text-xs sm:text-sm text-daom-neutral-600">
          {isAdminLogin
            ? "Ingreso exclusivo para administradores y equipo académico autorizado."
            : "Iniciá sesión para acceder a tus capacitaciones, materiales ZIP y certificados oficiales."}
        </p>
      </div>

      {error && (
        <div
          role="alert"
          className="bg-[#FFF1F0] border border-[#FBC5C2] p-4 rounded-lg flex items-start gap-2.5 text-[#B42318] text-xs font-semibold leading-relaxed"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {success && (
        <div
          role="status"
          className="bg-emerald-50 border border-emerald-200 p-4 rounded-lg flex items-center gap-2.5 text-emerald-800 text-xs leading-relaxed"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
          <span>{success}</span>
        </div>
      )}

      {/* Caso A (H022 SSO): Vinculación Explícita Única de Cuenta Histórica con DAOM ID */}
      {ssoLinkRequired ? (
        <div
          data-testid="learning-sso-link-box"
          className="bg-white p-6 sm:p-8 rounded-lg border border-daom-blue-soft shadow-card space-y-5"
        >
          <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-900 flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 text-daom-blue mt-0.5" />
            <div>
              <p className="font-bold">Encontramos tu cuenta anterior de DAOM Learning</p>
              <p className="text-neutral-700 mt-1">
                Para proteger tu historial, te pedimos confirmar una única vez que esta cuenta te pertenece. Tus cursos, inscripciones, certificados y permisos se conservan intactos.
              </p>
              {ssoLinkInfo?.email && (
                <p className="text-[11px] text-neutral-600 font-mono mt-1">
                  Correo: <strong>{ssoLinkInfo.email}</strong>
                </p>
              )}
            </div>
          </div>

          {ssoLinkInfo === null ? (
            <div className="py-6 text-center text-xs text-daom-neutral-500 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-daom-blue" />
              <span>Verificando solicitud de vinculación...</span>
            </div>
          ) : !ssoLinkInfo.pending ? (
            <div className="space-y-4 text-center">
              <p className="text-xs text-daom-neutral-600">
                La solicitud de vinculación expiró o ya fue procesada.
              </p>
              <a
                href={`/api/auth/daom-id/sso/start?returnTo=${encodeURIComponent(redirectUrl)}`}
                className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 text-sm font-bold text-white bg-daom-blue hover:bg-daom-blue-dark rounded-md min-h-[44px] transition-colors shadow-sm"
              >
                <span>Intentar nuevamente con DAOM ID</span>
                <ArrowRight className="w-4 h-4" />
              </a>
            </div>
          ) : (
            <form onSubmit={handleSsoLinkAccount} className="space-y-4">
              {ssoLinkInfo.hasActiveMatchingSession ? (
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-md text-xs text-emerald-800 flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 mt-0.5" />
                  <span>
                    Tu sesión local histórica ya está verificada. Solo confirmá tu consentimiento para completar la vinculación.
                  </span>
                </div>
              ) : ssoLinkInfo.hasPassword ? (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="sso-link-password"
                        className="block text-xs font-bold text-daom-neutral-800 uppercase"
                      >
                        Contraseña de tu cuenta histórica DAOM Learning
                      </label>
                      <Link
                        href="/recuperar-password"
                        className="text-[11px] text-daom-blue hover:underline font-semibold"
                      >
                        Recuperar contraseña
                      </Link>
                    </div>
                    <div className="relative">
                      <input
                        type="password"
                        id="sso-link-password"
                        required
                        value={ssoLinkPassword}
                        onChange={(e) => setSsoLinkPassword(e.target.value)}
                        placeholder="••••••••"
                        className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-daom-neutral-300 rounded-md focus:outline-none focus:ring-2 focus:ring-daom-blue min-h-[44px]"
                      />
                      <Lock className="w-4 h-4 text-daom-neutral-400 absolute left-3 top-3.5" />
                    </div>
                  </div>

                  {ssoLinkInfo.hasGoogleIdentity && (
                    <div className="pt-1 border-t border-daom-neutral-100 space-y-2">
                      <p className="text-[11px] text-daom-neutral-600">
                        También podés verificar titularidad iniciando sesión con tu cuenta Google histórica:
                      </p>
                      <a
                        href={`/api/auth/google?redirect=${encodeURIComponent(
                          `/login?sso_link_required=1&redirect=${encodeURIComponent(redirectUrl)}`
                        )}`}
                        className="w-full min-h-[44px] px-4 py-2.5 bg-white border border-daom-neutral-300 hover:bg-neutral-50 text-neutral-800 rounded-md font-bold text-xs inline-flex items-center justify-center gap-2 transition-colors shadow-sm"
                      >
                        <span>Verificar titularidad con Google histórico</span>
                        <ArrowRight className="w-4 h-4" />
                      </a>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-daom-neutral-700 leading-relaxed">
                    Tu cuenta histórica usa acceso previo con Google sin contraseña local. Iniciá sesión una vez con tu Google histórico para verificar titularidad y volver automáticamente aquí:
                  </p>
                  <a
                    href={`/api/auth/google?redirect=${encodeURIComponent(
                      `/login?sso_link_required=1&redirect=${encodeURIComponent(redirectUrl)}`
                    )}`}
                    className="w-full min-h-[44px] px-4 py-3 bg-white border border-daom-neutral-300 hover:bg-neutral-50 text-neutral-800 rounded-md font-bold text-xs inline-flex items-center justify-center gap-2 transition-colors shadow-sm"
                  >
                    <span>Verificar titularidad con Google histórico</span>
                    <ArrowRight className="w-4 h-4" />
                  </a>
                  <div className="text-center">
                    <Link
                      href="/recuperar-password"
                      className="text-[11px] text-daom-blue hover:underline font-semibold"
                    >
                      ¿Preferís crear o recuperar tu contraseña local?
                    </Link>
                  </div>
                </div>
              )}

              {(ssoLinkInfo.hasActiveMatchingSession || ssoLinkInfo.hasPassword) && (
                <>
                  <label className="flex items-start gap-2.5 text-xs text-daom-neutral-700 cursor-pointer select-none">
                    <input
                      id="sso-link-consent"
                      type="checkbox"
                      checked={ssoLinkConsent}
                      onChange={(e) => setSsoLinkConsent(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-daom-neutral-300 text-daom-blue focus:ring-daom-blue"
                    />
                    <span>
                      Autorizo vincular mi cuenta histórica de DAOM Learning con mi DAOM ID (conservando mis inscripciones, pagos, certificados y rol).
                    </span>
                  </label>

                  <button
                    type="submit"
                    disabled={ssoLinkLoading || !ssoLinkConsent}
                    className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 text-sm font-bold text-white bg-daom-blue hover:bg-daom-blue-dark disabled:opacity-50 rounded-md min-h-[44px] transition-colors shadow-sm"
                  >
                    {ssoLinkLoading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Confirmando vinculación...</span>
                      </>
                    ) : (
                      <>
                        <span>Confirmar y vincular con DAOM ID</span>
                        <ArrowRight className="w-4 h-4" />
                      </>
                    )}
                  </button>
                </>
              )}

              <div className="text-center pt-2">
                <Link
                  href={`/login?redirect=${encodeURIComponent(redirectUrl)}`}
                  className="text-xs text-daom-neutral-500 hover:text-daom-blue underline"
                >
                  Cancelar y volver al acceso tradicional
                </Link>
              </div>
            </form>
          )}
        </div>
      ) : linkPending && linkToken ? (
        /* Caso B: Vinculación Segura de Cuenta Existente (Legacy Google / H021) */
        <div className="bg-white p-6 sm:p-8 rounded-lg border border-daom-blue-soft shadow-card space-y-5">
          <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-900 flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 text-daom-blue mt-0.5" />
            <div>
              <p className="font-bold">Verificación de titularidad requerida</p>
              <p className="text-neutral-700 mt-1">
                Encontramos una cuenta institucional existente. Para vincularla con Google / DAOM ID, verificá primero tu acceso habitual
              </p>
              {initialEmail && (
                <p className="text-[11px] text-neutral-600 font-mono mt-1">
                  Cuenta: <strong>{initialEmail}</strong>
                </p>
              )}
            </div>
          </div>

          <form onSubmit={handleLinkAccount} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="link-password" className="block text-xs font-bold text-daom-neutral-800 uppercase">
                Contraseña de tu cuenta DAOM
              </label>
              <div className="relative">
                <input
                  type="password"
                  id="link-password"
                  required
                  value={linkPassword}
                  onChange={(e) => setLinkPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-daom-neutral-300 rounded-md focus:outline-none focus:ring-2 focus:ring-daom-blue min-h-[44px]"
                />
                <Lock className="w-4 h-4 text-daom-neutral-400 absolute left-3 top-3.5" />
              </div>
            </div>

            <button
              type="submit"
              disabled={linkingLoading}
              className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 text-sm font-bold text-white bg-daom-blue hover:bg-daom-blue-dark disabled:opacity-50 rounded-md min-h-[44px] transition-colors shadow-sm"
            >
              {linkingLoading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Verificando y vinculando...</span>
                </>
              ) : (
                <>
                  <span>Verificar y Vincular Cuenta</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>

            <div className="text-center pt-2">
              <Link
                href={`/login?redirect=${encodeURIComponent(redirectUrl)}`}
                className="text-xs text-daom-neutral-500 hover:text-daom-blue underline"
              >
                Cancelar y volver al acceso tradicional
              </Link>
            </div>
          </form>
        </div>
      ) : (
        /* Caso: Flujo Normal de Inicio de Sesión */
        <div className="bg-white p-6 sm:p-8 rounded-lg border border-daom-neutral-200 shadow-card space-y-6">
          {/* ACCIÓN PRINCIPAL: DAOM ID SSO (cuando ENABLE_DAOM_ID_SSO=true) + Google + Correo */}
          <div className="space-y-2.5">
            {daomIdConfig?.ssoEnabled && daomIdConfig?.ssoConfigured && (
              <a
                href={`/api/auth/daom-id/sso/start?returnTo=${encodeURIComponent(redirectUrl)}`}
                data-testid="learning-daom-id-sso-button"
                className="w-full min-h-[44px] px-4 py-3 bg-daom-blue hover:bg-daom-blue-dark text-white rounded-md font-bold text-sm inline-flex items-center justify-center gap-2.5 transition-colors shadow-sm focus:outline-none focus:ring-2 focus:ring-daom-blue"
              >
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span>Continuar con DAOM ID</span>
                <ArrowRight className="w-4 h-4 shrink-0" />
              </a>
            )}

            {!(daomIdConfig?.ssoEnabled && daomIdConfig?.ssoConfigured) &&
              daomIdConfig?.enabled &&
              daomIdConfig?.configured && (
                <div className="flex flex-col items-center justify-center gap-2">
                  <div
                    ref={gisButtonRef}
                    data-testid="learning-daom-id-gis-button"
                    className="w-full flex justify-center min-h-[44px]"
                  />
                  {gisBusy && (
                    <span className="text-xs text-daom-neutral-500 inline-flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Validando acceso con DAOM ID...
                    </span>
                  )}
                </div>
              )}

            {((daomIdConfig?.ssoEnabled && daomIdConfig?.ssoConfigured) ||
              !daomIdConfig?.enabled ||
              !daomIdConfig?.configured ||
              !gisReady) && (
              <a
                href={`/api/auth/google?redirect=${encodeURIComponent(redirectUrl)}`}
                data-testid="learning-google-login-button"
                className="w-full min-h-[44px] px-4 py-3 bg-white border border-daom-neutral-300 hover:bg-neutral-50 hover:border-neutral-400 text-neutral-800 rounded-md font-bold text-sm inline-flex items-center justify-center gap-3 transition-colors shadow-sm focus:outline-none focus:ring-2 focus:ring-daom-blue"
              >
                <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                  />
                </svg>
                <span>CONTINUAR CON GOOGLE</span>
              </a>
            )}
          </div>

          {/* SEPARADOR: O INGRESÁ CON TU CORREO */}
          <div className="relative my-4">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-daom-neutral-200" />
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-white px-3 text-daom-neutral-500 font-bold tracking-wider">
                O INGRESÁ CON TU CORREO
              </span>
            </div>
          </div>

          {/* ACCESO ALTERNATIVO: CORREO Y CONTRASEÑA */}
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="email" className="block text-xs font-bold text-daom-neutral-800 uppercase">
                Correo Electrónico
              </label>
              <div className="relative">
                <input
                  type="email"
                  id="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="tu@email.com"
                  className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-daom-neutral-300 rounded-md focus:outline-none focus:ring-2 focus:ring-daom-blue min-h-[44px]"
                />
                <Mail className="w-4 h-4 text-daom-neutral-400 absolute left-3 top-3.5" />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="password" className="block text-xs font-bold text-daom-neutral-800 uppercase">
                  Contraseña
                </label>
              </div>
              <div className="relative">
                <input
                  type="password"
                  id="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-daom-neutral-300 rounded-md focus:outline-none focus:ring-2 focus:ring-daom-blue min-h-[44px]"
                />
                <Lock className="w-4 h-4 text-daom-neutral-400 absolute left-3 top-3.5" />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full inline-flex items-center justify-center gap-2 px-6 py-3.5 text-base font-bold text-white bg-daom-blue hover:bg-daom-blue-dark disabled:opacity-50 rounded-md min-h-[44px] transition-colors shadow-sm"
            >
              {loading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Accediendo...</span>
                </>
              ) : (
                <>
                  <span>{isAdminLogin ? "Ingresar al panel" : "Ingresar"}</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>

            {/* ACCIONES ADICIONALES */}
            <div className="pt-2 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-daom-neutral-600">
              {!isAdminLogin && (
                <div>
                  ¿No tenés cuenta aún?{" "}
                  <Link
                    href={`/registro?redirect=${encodeURIComponent(redirectUrl)}`}
                    className="font-bold text-daom-blue hover:underline"
                  >
                    Registrarse
                  </Link>
                </div>
              )}
              <div>
                <Link
                  href="/recuperar-password"
                  className="text-daom-neutral-500 hover:text-daom-blue hover:underline"
                >
                  Recuperar contraseña
                </Link>
              </div>
            </div>

            <div className="pt-4 border-t border-daom-neutral-100 text-center text-[11px] text-daom-neutral-400">
              Al ingresar a DAOM Learning, aceptás los{" "}
              <Link href="/terms" target="_blank" className="underline hover:text-daom-blue">
                Términos
              </Link>{" "}
              y la{" "}
              <Link href="/privacy" target="_blank" className="underline hover:text-daom-blue">
                Privacidad
              </Link>.
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="p-12 text-center text-xs text-daom-neutral-500 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-daom-blue" />
          <span>Cargando formulario de acceso...</span>
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
