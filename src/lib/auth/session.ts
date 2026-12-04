import { cookies } from "next/headers";
import { signSessionToken, verifySessionToken, type SessionPayload } from "./jwt";
import {
  createUserSession,
  findUserById,
  isUserSessionActive,
  revokeUserSessionBySid,
} from "@/lib/db/repository";
import type { User } from "@/lib/types";

export const SESSION_COOKIE_NAME = "daom_learning_session";

function readCookieFromRequestHeader(request: Request | undefined, name: string): string | null {
  const raw = request?.headers?.get("cookie") || "";
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

export interface CreateSessionOptions {
  daomIdSub?: string | null;
  ssoSid?: string | null;
  sid?: string;
  revocable?: boolean;
}

export async function createSession(
  user: {
    id: string;
    email: string;
    role: "ADMIN" | "PARTICIPANT" | "STAFF";
    full_name: string;
  },
  options?: CreateSessionOptions
): Promise<string> {
  let sid: string | undefined;
  const ssoSid = options?.ssoSid ? options.ssoSid.trim() : undefined;
  const strictRevocable = Boolean(
    options?.daomIdSub || options?.ssoSid || options?.sid || options?.revocable
  );

  try {
    const record = await createUserSession({
      sid: options?.sid,
      userId: user.id,
      daomIdSub: options?.daomIdSub || null,
      ssoSid: ssoSid || null,
      ttlSeconds: 60 * 60 * 24 * 7,
    });
    sid = record.sid;
  } catch (err) {
    if (strictRevocable) {
      throw err;
    }
  }

  const token = await signSessionToken({
    userId: user.id,
    email: user.email,
    role: user.role,
    fullName: user.full_name,
    sid,
    ssoSid,
  });

  try {
    const cookieStore = await cookies();
    cookieStore.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7, // 7 días
    });
  } catch {}

  return token;
}

export async function verifyActiveSessionToken(token: string): Promise<SessionPayload | null> {
  const payload = await verifySessionToken(token);
  if (!payload) return null;
  if (payload.sid) {
    const active = await isUserSessionActive(payload.sid);
    if (!active) return null;
  }
  return payload;
}

export async function getCurrentSession(request?: Request): Promise<SessionPayload | null> {
  try {
    let token = readCookieFromRequestHeader(request, SESSION_COOKIE_NAME);
    if (!token) {
      const cookieStore = await cookies();
      token = cookieStore.get(SESSION_COOKIE_NAME)?.value || null;
    }
    if (!token) return null;
    return await verifyActiveSessionToken(token);
  } catch {
    return null;
  }
}

export async function getCurrentUser(request?: Request): Promise<User | null> {
  const session = await getCurrentSession(request);
  if (!session) return null;
  const user = await findUserById(session.userId);
  if (!user || !user.is_active) return null;
  return user;
}

export async function destroySession(request?: Request): Promise<void> {
  try {
    let token = readCookieFromRequestHeader(request, SESSION_COOKIE_NAME);
    if (!token) {
      try {
        const cookieStore = await cookies();
        token = cookieStore.get(SESSION_COOKIE_NAME)?.value || null;
      } catch {}
    }
    if (token) {
      const payload = await verifySessionToken(token);
      if (payload?.sid) {
        await revokeUserSessionBySid(payload.sid);
      }
    }
  } catch {}

  try {
    const cookieStore = await cookies();
    cookieStore.delete(SESSION_COOKIE_NAME);
  } catch {}
}
