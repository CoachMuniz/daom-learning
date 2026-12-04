import { SignJWT, jwtVerify } from "jose";

const DEFAULT_SECRET = "super_secret_jwt_key_at_least_32_characters_long_daom_2026";

function readEnvVar(name: string): string | undefined {
  try {
    const cfContext = (globalThis as any)[Symbol.for("__cloudflare-context__")];
    const cfEnv = cfContext?.env || (globalThis as any).env;
    if (cfEnv && typeof cfEnv[name] === "string" && cfEnv[name].trim()) {
      return cfEnv[name].trim();
    }
  } catch {}
  return process.env[name];
}

function getJwtSecret(): Uint8Array {
  const secret = readEnvVar("JWT_SECRET") || DEFAULT_SECRET;
  return new TextEncoder().encode(secret);
}

export interface SessionPayload {
  userId: string;
  email: string;
  role: "ADMIN" | "PARTICIPANT" | "STAFF";
  fullName: string;
  sid?: string;
  ssoSid?: string;
}

export async function signSessionToken(payload: SessionPayload, expiresIn = "7d"): Promise<string> {
  const claims: Record<string, unknown> = {
    userId: payload.userId,
    email: payload.email,
    role: payload.role,
    fullName: payload.fullName,
  };
  if (payload.sid) claims.sid = payload.sid;
  if (payload.ssoSid) claims.ssoSid = payload.ssoSid;

  return await new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .setIssuer("daom-learning")
    .sign(getJwtSecret());
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getJwtSecret(), {
      issuer: "daom-learning",
    });
    const result: SessionPayload = {
      userId: payload.userId as string,
      email: payload.email as string,
      role: payload.role as "ADMIN" | "PARTICIPANT" | "STAFF",
      fullName: payload.fullName as string,
    };
    if (typeof payload.sid === "string" && payload.sid.trim()) {
      result.sid = payload.sid.trim();
    }
    if (typeof payload.ssoSid === "string" && payload.ssoSid.trim()) {
      result.ssoSid = payload.ssoSid.trim();
    }
    return result;
  } catch {
    return null;
  }
}
