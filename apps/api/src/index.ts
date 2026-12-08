import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import { DeleteObjectsCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { and, desc, eq, gt, inArray, isNotNull, isNull, like, lt, or } from "drizzle-orm";
import { zValidator } from "@hono/zod-validator";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { decrypt, encrypt } from "@mini/crypto";
import {
  cliTokens,
  db,
  deployments,
  domains,
  envVars,
  projects,
  sessions,
  users,
  webhookEvents,
  workspaceInvites,
  workspaceMembers,
  workspaces
} from "@mini/db";
import { createProjectSchema, envVarSchema, projectSlugSchema, updateProjectSchema } from "@mini/shared";

const port = Number(process.env.API_PORT ?? 4000);
const appUrl = process.env.APP_URL ?? "http://localhost:3000";
const deployDomain = process.env.DEPLOY_DOMAIN ?? "127-0-0-1.sslip.io";
const sessionSecret = process.env.SESSION_SECRET ?? "";
if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters.");
if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) {
  console.warn("GitHub OAuth is disabled until GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are configured.");
}

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: null });
const deployQueue = new Queue("deployments", { connection: redis });
type AuthVariables = { userId: string; githubToken: string; authMethod: "session" | "cli" };
const api = new Hono<{ Variables: AuthVariables }>();
api.use("*", cors({ origin: appUrl, credentials: true, allowHeaders: ["Content-Type", "X-CSRF-Token"], allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"] }));

const error = (c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 502, code: string, message: string) =>
  c.json({ error: { code, message } }, status);

const s3 = new S3Client({
  endpoint: `http${process.env.MINIO_USE_SSL === "true" ? "s" : ""}://${process.env.MINIO_ENDPOINT ?? "localhost"}:${process.env.MINIO_PORT ?? "9000"}`,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MINIO_ACCESS_KEY ?? "minio",
    secretAccessKey: process.env.MINIO_SECRET_KEY ?? "miniosecret"
  }
});
const artifactBucket = process.env.MINIO_BUCKET ?? "mini-vercel";

function sign(value: string): string {
  return createHmac("sha256", sessionSecret).update(value).digest("hex");
}

const auth: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  const authorization = c.req.header("Authorization");
  let userId: string;
  let authMethod: AuthVariables["authMethod"];
  if (authorization?.startsWith("Bearer ")) {
    const tokenHash = createHash("sha256").update(authorization.slice(7)).digest("hex");
    const [token] = await db.select({ id: cliTokens.id, userId: cliTokens.userId }).from(cliTokens)
      .where(and(eq(cliTokens.tokenHash, tokenHash), or(isNull(cliTokens.expiresAt), gt(cliTokens.expiresAt, new Date())))).limit(1);
    if (!token) return error(c, 401, "UNAUTHENTICATED", "CLI token is invalid or expired.");
    userId = token.userId;
    authMethod = "cli";
    await db.update(cliTokens).set({ lastUsedAt: new Date() }).where(eq(cliTokens.id, token.id));
  } else {
    const sessionId = getCookie(c, "mini_session");
    if (!sessionId) return error(c, 401, "UNAUTHENTICATED", "Sign in to continue.");
    const [session] = await db.select({ userId: sessions.userId })
      .from(sessions).where(and(eq(sessions.id, sign(sessionId)), gt(sessions.expiresAt, new Date()))).limit(1);
    if (!session) return error(c, 401, "UNAUTHENTICATED", "Your session has expired.");
    userId = session.userId;
    authMethod = "session";
  }
  const [user] = await db.select({ accessTokenEncrypted: users.accessTokenEncrypted, accessTokenIv: users.accessTokenIv })
    .from(users).where(eq(users.id, userId)).limit(1);
  if (!user) return error(c, 401, "UNAUTHENTICATED", "Your session is no longer valid.");
  const rateKey = `rate:${userId}:${Math.floor(Date.now() / 60_000)}`;
  const requestCount = await redis.incr(rateKey);
  if (requestCount === 1) await redis.expire(rateKey, 60);
  if (requestCount > 120) {
    c.header("Retry-After", "60");
    return error(c, 429, "RATE_LIMITED", "Too many requests. Try again in a minute.");
  }
  c.set("userId", userId);
  c.set("githubToken", decrypt(user.accessTokenEncrypted, user.accessTokenIv));
  c.set("authMethod", authMethod);
  await next();
};

const requireCsrf: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  if (c.get("authMethod") === "cli") return next();
  const csrf = getCookie(c, "mini_csrf");
  const header = c.req.header("X-CSRF-Token");
  if (!csrf || !header || csrf !== header) return error(c, 403, "CSRF_INVALID", "CSRF token is missing or invalid.");
  await next();
};

function projectAccessCondition(userId: string) {
  const workspaceIds = db.select({ workspaceId: workspaceMembers.workspaceId }).from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId));
  return or(
    and(isNull(projects.workspaceId), eq(projects.ownerId, userId)),
    inArray(projects.workspaceId, workspaceIds)
  );
}

function projectManagerCondition(userId: string) {
  const ownedWorkspaceIds = db.select({ workspaceId: workspaceMembers.workspaceId }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "owner")));
  return or(
    and(isNull(projects.workspaceId), eq(projects.ownerId, userId)),
    inArray(projects.workspaceId, ownedWorkspaceIds)
  );
}

async function detectBuildSettings(provider: "github" | "gitlab", repoFullName: string, branch: string, token: string) {
  const response = provider === "github"
    ? await fetch(`https://api.github.com/repos/${repoFullName}/contents/package.json?ref=${encodeURIComponent(branch)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }
    })
    : await fetch(`https://gitlab.com/api/v4/projects/${encodeURIComponent(repoFullName)}/repository/files/package.json?ref=${encodeURIComponent(branch)}`, {
      headers: process.env.GITLAB_TOKEN ? { "PRIVATE-TOKEN": process.env.GITLAB_TOKEN } : {}
    });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${provider} package.json lookup failed with HTTP ${response.status}.`);
  const contents = await response.json() as { content?: string; encoding?: string };
  if (!contents.content || contents.encoding !== "base64") throw new Error("GitHub returned an unsupported package.json response.");
  const manifest = JSON.parse(Buffer.from(contents.content, "base64").toString("utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  if (dependencies.next) return { framework: "Next.js", deploymentMode: "ssr" as const };
  if (dependencies.vite) return { framework: "Vite", deploymentMode: "static" as const };
  return null;
}

async function ownsWorkspace(workspaceId: string, userId: string) {
  const [membership] = await db.select({ id: workspaceMembers.id }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "owner"))).limit(1);
  return Boolean(membership);
}

api.get("/health", (c) => c.json({ status: "ok" }));
api.get("/api/v1/auth/github", async (c) => {
  if (!process.env.GITHUB_CLIENT_ID) return error(c, 500, "OAUTH_NOT_CONFIGURED", "GitHub OAuth is not configured.");
  const state = randomBytes(24).toString("hex");
  await redis.set(`oauth-state:${state}`, "1", "EX", 600);
  const callback = `${process.env.API_URL ?? "http://localhost:4000"}/api/v1/auth/github/callback`;
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", process.env.GITHUB_CLIENT_ID);
  url.searchParams.set("redirect_uri", callback);
  url.searchParams.set("scope", "read:user user:email repo");
  url.searchParams.set("state", state);
  return c.redirect(url.toString());
});

api.get("/api/v1/auth/github/callback", async (c) => {
  const { code, state } = c.req.query();
  if (!code || !state || !(await redis.getdel(`oauth-state:${state}`))) {
    return error(c, 400, "OAUTH_STATE_INVALID", "OAuth state is missing, expired, or invalid.");
  }
  const callback = `${process.env.API_URL ?? "http://localhost:4000"}/api/v1/auth/github/callback`;
  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code, redirect_uri: callback })
  });
  if (!tokenResponse.ok) return error(c, 502, "GITHUB_OAUTH_FAILED", "GitHub did not complete OAuth.");
  const tokenBody = await tokenResponse.json() as { access_token?: string; error?: string };
  if (!tokenBody.access_token) return error(c, 400, "GITHUB_OAUTH_FAILED", "GitHub did not return an access token.");
  const githubResponse = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${tokenBody.access_token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }
  });
  if (!githubResponse.ok) return error(c, 502, "GITHUB_USER_FAILED", "Could not load the GitHub user.");
  const githubUser = await githubResponse.json() as { id: number; login: string; avatar_url?: string };
  const token = encrypt(tokenBody.access_token);
  const [user] = await db.insert(users).values({
    githubId: String(githubUser.id),
    username: githubUser.login,
    avatarUrl: githubUser.avatar_url ?? null,
    accessTokenEncrypted: token.ciphertext,
    accessTokenIv: token.iv
  }).onConflictDoUpdate({
    target: users.githubId,
    set: { username: githubUser.login, avatarUrl: githubUser.avatar_url ?? null, accessTokenEncrypted: token.ciphertext, accessTokenIv: token.iv }
  }).returning({ id: users.id });
  const sessionId = randomBytes(32).toString("hex");
  const csrfToken = randomBytes(24).toString("hex");
  await db.insert(sessions).values({ id: sign(sessionId), userId: user.id, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14) });
  setCookie(c, "mini_session", sessionId, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "Lax", path: "/", maxAge: 60 * 60 * 24 * 14 });
  setCookie(c, "mini_csrf", csrfToken, { httpOnly: false, secure: process.env.NODE_ENV === "production", sameSite: "Lax", path: "/", maxAge: 60 * 60 * 24 * 14 });
  return c.redirect(`${appUrl}/`);
});

api.get("/api/v1/me", auth, async (c) => {
  const [user] = await db.select({ id: users.id, username: users.username, avatarUrl: users.avatarUrl })
    .from(users).where(eq(users.id, c.get("userId"))).limit(1);
  return c.json({ user });
});
api.get("/api/v1/auth/cli-tokens", auth, async (c) => {
  const rows = await db.select({
    id: cliTokens.id, name: cliTokens.name, createdAt: cliTokens.createdAt, lastUsedAt: cliTokens.lastUsedAt
  }).from(cliTokens).where(eq(cliTokens.userId, c.get("userId"))).orderBy(desc(cliTokens.createdAt));
  return c.json({ tokens: rows });
});
api.post("/api/v1/auth/cli-tokens", auth, requireCsrf, async (c) => {
  if (c.get("authMethod") !== "session") return error(c, 403, "SESSION_REQUIRED", "Create CLI tokens from the dashboard session.");
  const body: { name?: string } = await c.req.json<{ name?: string }>().catch(() => ({}));
  const token = `mv_${randomBytes(32).toString("base64url")}`;
  const name = body.name?.trim().slice(0, 80) || "Mini Vercel CLI";
  await db.insert(cliTokens).values({
    userId: c.get("userId"),
    name,
    tokenHash: createHash("sha256").update(token).digest("hex")
  });
  return c.json({ token }, 201);
});
api.delete("/api/v1/auth/cli-tokens/:id", auth, requireCsrf, async (c) => {
  const [deleted] = await db.delete(cliTokens)
    .where(and(eq(cliTokens.id, c.req.param("id")), eq(cliTokens.userId, c.get("userId"))))
    .returning({ id: cliTokens.id });
  return deleted ? c.json({ ok: true }) : error(c, 404, "TOKEN_NOT_FOUND", "CLI token not found.");
});
api.post("/api/v1/auth/logout", auth, requireCsrf, async (c) => {
  await db.delete(sessions).where(eq(sessions.id, sign(getCookie(c, "mini_session")!)));
  deleteCookie(c, "mini_session", { path: "/" });
  deleteCookie(c, "mini_csrf", { path: "/" });
  return c.json({ ok: true });
});

api.get("/api/v1/workspaces", auth, async (c) => {
  const rows = await db.select({
    id: workspaces.id, name: workspaces.name, slug: workspaces.slug,
    role: workspaceMembers.role, createdAt: workspaces.createdAt
  }).from(workspaceMembers).innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, c.get("userId"))).orderBy(desc(workspaces.createdAt));
  return c.json({ workspaces: rows });
});
api.post("/api/v1/workspaces", auth, requireCsrf, async (c) => {
  const body: { name?: string } = await c.req.json<{ name?: string }>().catch(() => ({}));
  const name = body.name?.trim();
  if (!name || name.length > 80) return error(c, 400, "INVALID_WORKSPACE_NAME", "Workspace name must be 1–80 characters.");
  const baseSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  if (!projectSlugSchema.safeParse(baseSlug).success) return error(c, 400, "INVALID_WORKSPACE_NAME", "Workspace name must include letters or numbers.");
  let slug = baseSlug;
  for (let suffix = 2; ; suffix += 1) {
    const [existing] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, slug)).limit(1);
    if (!existing) break;
    slug = `${baseSlug}-${suffix}`;
  }
  const workspace = await db.transaction(async (tx) => {
    const [created] = await tx.insert(workspaces).values({ name, slug, ownerId: c.get("userId") }).returning();
    await tx.insert(workspaceMembers).values({ workspaceId: created.id, userId: c.get("userId"), role: "owner" });
    return created;
  });
  return c.json({ workspace }, 201);
});
api.post("/api/v1/workspaces/:id/invites", auth, requireCsrf, async (c) => {
  if (!await ownsWorkspace(c.req.param("id"), c.get("userId"))) return error(c, 404, "WORKSPACE_NOT_FOUND", "Workspace not found.");
  const body: { username?: string } = await c.req.json<{ username?: string }>().catch(() => ({}));
  const username = body.username?.trim();
  if (!username || !/^[A-Za-z0-9-]{1,39}$/.test(username)) return error(c, 400, "INVALID_GITHUB_USERNAME", "Provide a valid GitHub username.");
  const response = await fetch(`https://api.github.com/users/${encodeURIComponent(username)}`, {
    headers: { Authorization: `Bearer ${c.get("githubToken")}`, Accept: "application/vnd.github+json" }
  });
  if (response.status === 404) return error(c, 404, "GITHUB_USER_NOT_FOUND", "GitHub user not found.");
  if (!response.ok) return error(c, 502, "GITHUB_USER_FAILED", "Could not look up that GitHub user.");
  const invitedUser = await response.json() as { id: number; login: string };
  const [invite] = await db.insert(workspaceInvites).values({
    workspaceId: c.req.param("id"), githubId: String(invitedUser.id), invitedBy: c.get("userId"), role: "member"
  }).onConflictDoUpdate({
    target: [workspaceInvites.workspaceId, workspaceInvites.githubId],
    set: { role: "member", invitedBy: c.get("userId"), createdAt: new Date(), acceptedAt: null }
  }).returning({ id: workspaceInvites.id, createdAt: workspaceInvites.createdAt });
  return c.json({ invite: { ...invite, githubUsername: invitedUser.login } }, 201);
});
api.get("/api/v1/me/invites", auth, async (c) => {
  const [user] = await db.select({ githubId: users.githubId }).from(users).where(eq(users.id, c.get("userId"))).limit(1);
  const rows = await db.select({
    id: workspaceInvites.id, workspaceId: workspaces.id, workspaceName: workspaces.name,
    role: workspaceInvites.role, createdAt: workspaceInvites.createdAt
  }).from(workspaceInvites).innerJoin(workspaces, eq(workspaceInvites.workspaceId, workspaces.id))
    .where(and(eq(workspaceInvites.githubId, user.githubId), isNull(workspaceInvites.acceptedAt)));
  return c.json({ invites: rows });
});
api.post("/api/v1/invites/:id/accept", auth, requireCsrf, async (c) => {
  const [user] = await db.select({ githubId: users.githubId }).from(users).where(eq(users.id, c.get("userId"))).limit(1);
  const [invite] = await db.select().from(workspaceInvites)
    .where(and(eq(workspaceInvites.id, c.req.param("id")), eq(workspaceInvites.githubId, user.githubId), isNull(workspaceInvites.acceptedAt))).limit(1);
  if (!invite) return error(c, 404, "INVITE_NOT_FOUND", "Workspace invite not found.");
  await db.transaction(async (tx) => {
    await tx.insert(workspaceMembers).values({ workspaceId: invite.workspaceId, userId: c.get("userId"), role: invite.role })
      .onConflictDoNothing({ target: [workspaceMembers.workspaceId, workspaceMembers.userId] });
    await tx.update(workspaceInvites).set({ acceptedAt: new Date() }).where(eq(workspaceInvites.id, invite.id));
  });
  return c.json({ ok: true, workspaceId: invite.workspaceId });
});
api.get("/api/v1/workspaces/:id/members", auth, async (c) => {
  const [membership] = await db.select({ id: workspaceMembers.id }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, c.req.param("id")), eq(workspaceMembers.userId, c.get("userId")))).limit(1);
  if (!membership) return error(c, 404, "WORKSPACE_NOT_FOUND", "Workspace not found.");
  const rows = await db.select({
    userId: users.id, username: users.username, avatarUrl: users.avatarUrl,
    role: workspaceMembers.role, joinedAt: workspaceMembers.createdAt
  }).from(workspaceMembers).innerJoin(users, eq(workspaceMembers.userId, users.id))
    .where(eq(workspaceMembers.workspaceId, c.req.param("id")));
  return c.json({ members: rows });
});
api.delete("/api/v1/workspaces/:id/members/:userId", auth, requireCsrf, async (c) => {
  if (!await ownsWorkspace(c.req.param("id"), c.get("userId"))) return error(c, 404, "WORKSPACE_NOT_FOUND", "Workspace not found.");
  const [removed] = await db.delete(workspaceMembers)
    .where(and(
      eq(workspaceMembers.workspaceId, c.req.param("id")),
      eq(workspaceMembers.userId, c.req.param("userId")),
      eq(workspaceMembers.role, "member")
    )).returning({ id: workspaceMembers.id });
  return removed ? c.json({ ok: true }) : error(c, 404, "MEMBER_NOT_FOUND", "Workspace member not found.");
});

api.get("/api/v1/repos", auth, async (c) => {
  const response = await fetch("https://api.github.com/user/repos?sort=updated&per_page=100", {
    headers: { Authorization: `Bearer ${c.get("githubToken")}`, Accept: "application/vnd.github+json" }
  });
  if (!response.ok) return error(c, 502, "GITHUB_REPOS_FAILED", "Could not retrieve repositories from GitHub.");
  const repos = await response.json() as Array<{ full_name: string; default_branch: string; private: boolean; html_url: string }>;
  return c.json({ repos: repos.map(({ full_name, default_branch, private: isPrivate, html_url }) => ({ fullName: full_name, defaultBranch: default_branch, private: isPrivate, url: html_url })) });
});

api.get("/api/v1/projects", auth, async (c) => {
  const userId = c.get("userId");
  const rows = await db.select({ project: projects, workspaceRole: workspaceMembers.role })
    .from(projects)
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, projects.workspaceId), eq(workspaceMembers.userId, userId)))
    .where(projectAccessCondition(userId)).orderBy(desc(projects.createdAt));
  return c.json({ projects: rows.map(({ project, workspaceRole }) => ({
    ...project,
    workspaceRole,
    canManageSettings: project.ownerId === userId || workspaceRole === "owner"
  })) });
});
api.post("/api/v1/projects", auth, requireCsrf, zValidator("json", createProjectSchema, (result, c) =>
  result.success ? undefined : error(c, 400, "VALIDATION_ERROR", result.error.issues[0]?.message ?? "Request body is invalid.")), async (c) => {
  const input = c.req.valid("json");
  let detectedBuild: Awaited<ReturnType<typeof detectBuildSettings>>;
  try {
    detectedBuild = await detectBuildSettings(input.repoProvider, input.repoFullName, input.branch, c.get("githubToken"));
  } catch (cause) {
    console.error("Could not detect repository framework:", cause);
    return error(c, 502, "FRAMEWORK_DETECTION_FAILED", "Could not inspect package.json on the selected repository branch.");
  }
  const framework = detectedBuild?.framework ?? input.framework;
  const deploymentMode = detectedBuild?.deploymentMode ?? input.deploymentMode;
  if (deploymentMode === "ssr" && framework !== "Next.js") {
    return error(c, 400, "UNSUPPORTED_SSR_FRAMEWORK", "SSR deployments currently require framework to be Next.js.");
  }
  if (input.workspaceId) {
    const [membership] = await db.select({ id: workspaceMembers.id }).from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, input.workspaceId), eq(workspaceMembers.userId, c.get("userId")))).limit(1);
    if (!membership) return error(c, 404, "WORKSPACE_NOT_FOUND", "Workspace not found.");
  }
  const baseSlug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  const parsed = projectSlugSchema.safeParse(baseSlug);
  if (!parsed.success) return error(c, 400, "INVALID_PROJECT_NAME", "Project name must include lowercase letters or numbers.");
  let slug = parsed.data;
  for (let suffix = 2; ; suffix += 1) {
    const [existing] = await db.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug)).limit(1);
    if (!existing) break;
    slug = `${parsed.data}-${suffix}`;
  }
  const [project] = await db.insert(projects).values({
    ...input,
    ...(detectedBuild ?? {}),
    slug,
    ownerId: c.get("userId")
  }).returning();
  return c.json({ project }, 201);
});
api.get("/api/v1/projects/:id", auth, async (c) => {
  const [project] = await db.select().from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  return c.json({ project });
});
api.patch("/api/v1/projects/:id", auth, requireCsrf, zValidator("json", updateProjectSchema, (result, c) =>
  result.success ? undefined : error(c, 400, "VALIDATION_ERROR", result.error.issues[0]?.message ?? "Request body is invalid.")), async (c) => {
  const input = c.req.valid("json");
  const [current] = await db.select({ framework: projects.framework, deploymentMode: projects.deploymentMode }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).limit(1);
  if (!current) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  if ((input.deploymentMode ?? current.deploymentMode) === "ssr" && (input.framework ?? current.framework) !== "Next.js") {
    return error(c, 400, "UNSUPPORTED_SSR_FRAMEWORK", "SSR deployments currently require framework to be Next.js.");
  }
  if (input.workspaceId) {
    const [membership] = await db.select({ id: workspaceMembers.id }).from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, input.workspaceId), eq(workspaceMembers.userId, c.get("userId")))).limit(1);
    if (!membership) return error(c, 403, "WORKSPACE_FORBIDDEN", "You are not a member of that workspace.");
  }
  const [project] = await db.update(projects).set(input).where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).returning();
  return project ? c.json({ project }) : error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
});
api.delete("/api/v1/projects/:id", auth, requireCsrf, async (c) => {
  const [deleted] = await db.delete(projects).where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).returning({ id: projects.id });
  if (!deleted) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  await redis.del(`proxy:${deleted.id}`);
  return c.json({ ok: true });
});

async function enqueueDeployment(
  project: typeof projects.$inferSelect,
  commitSha: string,
  commitMessage: string | null,
  branch: string,
  options: { isPreview?: boolean; prNumber?: string; sourceRepoFullName?: string; sourceArchivePrefix?: string } = {}
) {
  const [deployment] = await db.insert(deployments).values({
    projectId: project.id,
    commitSha,
    commitMessage,
    branch,
    status: "queued",
    isPreview: options.isPreview ?? false,
    prNumber: options.prNumber ?? null,
    sourceRepoFullName: options.sourceRepoFullName ?? project.repoFullName,
    sourceArchivePrefix: options.sourceArchivePrefix ?? null
  }).returning();
  try {
    await deployQueue.add("build", { deploymentId: deployment.id }, { jobId: deployment.id, removeOnComplete: 100, removeOnFail: 100 });
  } catch (cause) {
    await db.update(deployments).set({ status: "failed", error: "Could not enqueue deployment.", finishedAt: new Date() }).where(eq(deployments.id, deployment.id));
    throw cause;
  }
  return deployment;
}

async function enqueuePreviewCleanup(projectId: string, prNumber: string, deliveryId: string) {
  await db.update(deployments).set({ previewState: "closed" })
    .where(and(eq(deployments.projectId, projectId), eq(deployments.isPreview, true), eq(deployments.prNumber, prNumber)));
  const pending = await db.select({ id: deployments.id }).from(deployments)
    .where(and(eq(deployments.projectId, projectId), eq(deployments.isPreview, true), eq(deployments.prNumber, prNumber), inArray(deployments.status, ["queued", "building", "uploading"])));
  for (const row of pending) {
    const [canceled] = await db.update(deployments).set({ status: "canceled", finishedAt: new Date() })
      .where(and(eq(deployments.id, row.id), inArray(deployments.status, ["queued", "building", "uploading"])))
      .returning({ id: deployments.id });
    if (!canceled) continue;
    await redis.set(`deployment:${row.id}:cancel-requested`, "1", "EX", 600);
    await redis.publish(`deployment:${row.id}:cancel`, "cancel");
    await redis.publish(`deployment:${row.id}:logs`, JSON.stringify({ type: "status", status: "canceled" }));
  }
  await deployQueue.add("close-preview", { projectId, prNumber }, {
    jobId: `close-preview-${projectId}-${prNumber}-${deliveryId}`,
    attempts: 5,
    backoff: { type: "exponential", delay: 1000 },
    removeOnComplete: 100,
    removeOnFail: 100
  });
}

api.post("/api/v1/projects/:id/deployments", auth, requireCsrf, async (c) => {
  const [project] = await db.select().from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const response = project.repoProvider === "github"
    ? await fetch(`https://api.github.com/repos/${project.repoFullName}/commits/${encodeURIComponent(project.branch)}`, {
      headers: { Authorization: `Bearer ${c.get("githubToken")}`, Accept: "application/vnd.github+json" }
    })
    : await fetch(`https://gitlab.com/api/v4/projects/${encodeURIComponent(project.repoFullName)}/repository/commits?ref_name=${encodeURIComponent(project.branch)}&per_page=1`, {
      headers: process.env.GITLAB_TOKEN ? { "PRIVATE-TOKEN": process.env.GITLAB_TOKEN } : {}
    });
  if (!response.ok) return error(c, 502, "REPOSITORY_COMMIT_FAILED", "Could not resolve the latest repository commit.");
  let commitSha: string;
  let commitMessage: string | null;
  if (project.repoProvider === "github") {
    const commit = await response.json() as { sha: string; commit?: { message?: string } };
    commitSha = commit.sha;
    commitMessage = commit.commit?.message ?? null;
  } else {
    const commit = (await response.json() as Array<{ id: string; message?: string }>)[0];
    if (!commit) return error(c, 502, "REPOSITORY_COMMIT_MISSING", "The repository did not return a commit for its configured branch.");
    commitSha = commit.id;
    commitMessage = commit.message ?? null;
  }
  const deployment = await enqueueDeployment(project, commitSha, commitMessage, project.branch);
  return c.json({ deployment }, 202);
});
api.post("/api/v1/projects/:id/deployments/upload", auth, requireCsrf, async (c) => {
  const [project] = await db.select().from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  if (!c.req.header("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    return error(c, 400, "UPLOAD_CONTENT_TYPE_INVALID", "Local deploys must use multipart form data.");
  }
  const contentLength = c.req.header("content-length");
  const declaredLength = contentLength ? Number(contentLength) : 0;
  const maxBytes = Number(process.env.MAX_CLI_UPLOAD_BYTES ?? 100 * 1024 * 1024);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return error(c, 500, "UPLOAD_LIMIT_INVALID", "MAX_CLI_UPLOAD_BYTES must be a positive safe integer.");
  if (contentLength && (!Number.isSafeInteger(declaredLength) || declaredLength < 0)) {
    return error(c, 400, "UPLOAD_LENGTH_INVALID", "Content-Length must be a non-negative integer.");
  }
  if (declaredLength > maxBytes + 1_048_576) return error(c, 413, "UPLOAD_TOO_LARGE", "Local deployment upload exceeds the configured size limit.");
  let form: FormData;
  try { form = await c.req.formData(); }
  catch { return error(c, 400, "UPLOAD_FORM_INVALID", "The multipart source upload could not be parsed."); }
  const files: Array<{ path: string; file: File }> = [];
  let totalBytes = 0;
  for (const [field, value] of form.entries() as IterableIterator<[string, FormDataEntryValue]>) {
    if (!field.startsWith("file:")) continue;
    if (typeof value === "string") return error(c, 400, "UPLOAD_FILE_INVALID", "Every uploaded source entry must be a file.");
    const relativePath = field.slice(5);
    const parts = relativePath.split("/");
    if (!relativePath || relativePath.length > 1024 || relativePath.startsWith("/") || relativePath.includes("\\") ||
      parts.some((part) => !part || part === "." || part === ".." || part.includes("\0") || part.includes(":") || part.toLowerCase() === ".git" ||
        part.toLowerCase() === "node_modules" || part.toLowerCase() === ".env" || part.toLowerCase().startsWith(".env."))) {
      return error(c, 400, "UPLOAD_PATH_INVALID", `Source path "${relativePath}" is invalid or excluded.`);
    }
    totalBytes += value.size;
    if (totalBytes > maxBytes) return error(c, 413, "UPLOAD_TOO_LARGE", "Local deployment upload exceeds the configured size limit.");
    files.push({ path: relativePath, file: value });
    if (files.length > 10_000) return error(c, 413, "UPLOAD_TOO_MANY_FILES", "Local deployment may contain at most 10,000 files.");
  }
  if (!files.length) return error(c, 400, "UPLOAD_EMPTY", "Upload at least one source file.");
  const deploymentId = randomUUID();
  const sourceArchivePrefix = `sources/${deploymentId}/`;
  const uploadedKeys: string[] = [];
  try {
    for (const item of files) {
      const key = `${sourceArchivePrefix}${item.path}`;
      await s3.send(new PutObjectCommand({
        Bucket: artifactBucket,
        Key: key,
        Body: Buffer.from(await item.file.arrayBuffer()),
        ContentType: item.file.type || "application/octet-stream"
      }));
      uploadedKeys.push(key);
    }
    const [deployment] = await db.insert(deployments).values({
      id: deploymentId,
      projectId: project.id,
      commitSha: "local-upload",
      commitMessage: "Local CLI deployment",
      branch: project.branch,
      status: "queued",
      sourceRepoFullName: null,
      sourceArchivePrefix
    }).returning();
    try {
      await deployQueue.add("build", { deploymentId }, { jobId: deploymentId, removeOnComplete: 100, removeOnFail: 100 });
    } catch (cause) {
      await db.update(deployments).set({
        status: "failed",
        error: "Could not enqueue local deployment.",
        sourceArchivePrefix: null,
        finishedAt: new Date()
      })
        .where(eq(deployments.id, deploymentId));
      throw cause;
    }
    return c.json({ deployment }, 202);
  } catch (cause) {
    if (uploadedKeys.length) {
      for (let offset = 0; offset < uploadedKeys.length; offset += 1000) {
        await s3.send(new DeleteObjectsCommand({
          Bucket: artifactBucket,
          Delete: { Objects: uploadedKeys.slice(offset, offset + 1000).map((Key) => ({ Key })), Quiet: true }
        }));
      }
    }
    throw cause;
  }
});
api.get("/api/v1/projects/:id/deployments", auth, async (c) => {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const before = c.req.query("before");
  const rows = await db.select().from(deployments).where(before
    ? and(eq(deployments.projectId, project.id), lt(deployments.createdAt, new Date(before)))
    : eq(deployments.projectId, project.id)).orderBy(desc(deployments.createdAt)).limit(30);
  return c.json({ deployments: rows, nextCursor: rows.length === 30 ? rows[rows.length - 1]?.createdAt : null });
});
api.get("/api/v1/deployments/:id", auth, async (c) => {
  const [row] = await db.select({ deployment: deployments }).from(deployments)
    .innerJoin(projects, eq(deployments.projectId, projects.id))
    .where(and(eq(deployments.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  return row ? c.json({ deployment: row.deployment }) : error(c, 404, "DEPLOYMENT_NOT_FOUND", "Deployment not found.");
});
api.post("/api/v1/deployments/:id/cancel", auth, requireCsrf, async (c) => {
  const [row] = await db.select({ deployment: deployments }).from(deployments)
    .innerJoin(projects, eq(deployments.projectId, projects.id))
    .where(and(eq(deployments.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!row) return error(c, 404, "DEPLOYMENT_NOT_FOUND", "Deployment not found.");
  if (row.deployment.status === "queued") {
    const [canceled] = await db.update(deployments).set({ status: "canceled", finishedAt: new Date() })
      .where(and(eq(deployments.id, row.deployment.id), eq(deployments.status, "queued"))).returning({ id: deployments.id });
    if (!canceled) return error(c, 409, "DEPLOYMENT_STATE_CHANGED", "Deployment has already started or finished.");
    await redis.publish(`deployment:${row.deployment.id}:logs`, JSON.stringify({ type: "status", status: "canceled" }));
    return c.json({ ok: true });
  }
  if (row.deployment.status === "building") {
    await redis.set(`deployment:${row.deployment.id}:cancel-requested`, "1", "EX", 600);
    await redis.publish(`deployment:${row.deployment.id}:cancel`, "cancel");
    const [canceled] = await db.update(deployments).set({ status: "canceled", finishedAt: new Date() })
      .where(and(eq(deployments.id, row.deployment.id), eq(deployments.status, "building"))).returning({ id: deployments.id });
    if (canceled) {
      await redis.publish(`deployment:${row.deployment.id}:logs`, JSON.stringify({ type: "status", status: "canceled" }));
      return c.json({ ok: true, cancelRequested: true }, 202);
    }
    await redis.del(`deployment:${row.deployment.id}:cancel-requested`);
    const [latest] = await db.select({ status: deployments.status }).from(deployments).where(eq(deployments.id, row.deployment.id)).limit(1);
    if (latest?.status === "canceled") return c.json({ ok: true });
  }
  return error(c, 409, "DEPLOYMENT_NOT_CANCELABLE", "Deployment can no longer be canceled.");
});
api.post("/api/v1/projects/:id/rollback", auth, requireCsrf, async (c) => {
  const body: { deploymentId?: string } = await c.req.json<{ deploymentId?: string }>().catch(() => ({}));
  if (!body.deploymentId) return error(c, 400, "DEPLOYMENT_REQUIRED", "deploymentId is required.");
  const [old] = await db.select({ id: deployments.id }).from(deployments)
    .innerJoin(projects, eq(deployments.projectId, projects.id))
    .where(and(
      eq(deployments.id, body.deploymentId),
      eq(deployments.projectId, c.req.param("id")),
      eq(deployments.status, "ready"),
      or(isNotNull(deployments.artifactPath), isNotNull(deployments.runtimeContainerId)),
      projectManagerCondition(c.get("userId"))
    )).limit(1);
  if (!old) return error(c, 404, "DEPLOYMENT_NOT_FOUND", "Ready deployment not found for this project.");
  const [project] = await db.update(projects).set({ activeDeploymentId: old.id })
    .where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).returning({ id: projects.id });
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  await redis.del(`proxy:${project.id}`);
  return c.json({ ok: true, activeDeploymentId: old.id });
});

api.get("/api/v1/projects/:id/env", auth, async (c) => {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const rows = await db.select({ id: envVars.id, key: envVars.key, target: envVars.target }).from(envVars).where(eq(envVars.projectId, project.id));
  return c.json({ env: rows });
});
api.put("/api/v1/projects/:id/env", auth, requireCsrf, zValidator("json", envVarSchema, (result, c) =>
  result.success ? undefined : error(c, 400, "VALIDATION_ERROR", result.error.issues[0]?.message ?? "Request body is invalid.")), async (c) => {
  const input = c.req.valid("json");
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const secret = encrypt(input.value);
  const [saved] = await db.insert(envVars).values({
    projectId: project.id, key: input.key, target: input.target, valueEncrypted: secret.ciphertext, iv: secret.iv
  }).onConflictDoUpdate({
    target: [envVars.projectId, envVars.key, envVars.target],
    set: { valueEncrypted: secret.ciphertext, iv: secret.iv }
  }).returning({ id: envVars.id, key: envVars.key, target: envVars.target });
  return c.json({ env: saved });
});
api.delete("/api/v1/projects/:id/env/:key", auth, requireCsrf, async (c) => {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const target = c.req.query("target");
  if (target && target !== "production" && target !== "preview") return error(c, 400, "INVALID_TARGET", "target must be production or preview.");
  await db.delete(envVars).where(target
    ? and(eq(envVars.projectId, project.id), eq(envVars.key, c.req.param("key")), eq(envVars.target, target))
    : and(eq(envVars.projectId, project.id), eq(envVars.key, c.req.param("key"))));
  return c.json({ ok: true });
});
api.post("/api/v1/projects/:id/domains", auth, requireCsrf, async (c) => {
  const body: { hostname?: string } = await c.req.json<{ hostname?: string }>().catch(() => ({}));
  const hostname = body.hostname?.toLowerCase().trim();
  if (!hostname || hostname.length > 253 || !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname)) {
    return error(c, 400, "INVALID_HOSTNAME", "Provide a valid fully-qualified domain name.");
  }
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const verificationToken = `mini-vercel-verify=${randomBytes(24).toString("hex")}`;
  const [domain] = await db.insert(domains).values({ projectId: project.id, hostname, verificationToken }).returning();
  return c.json({ domain }, 201);
});
api.get("/api/v1/projects/:id/domains", auth, async (c) => {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const rows = await db.select().from(domains).where(eq(domains.projectId, project.id));
  return c.json({ domains: rows });
});
api.post("/api/v1/projects/:id/domains/:domainId/verify", auth, requireCsrf, async (c) => {
  const [record] = await db.select({ domain: domains }).from(domains)
    .innerJoin(projects, eq(domains.projectId, projects.id))
    .where(and(
      eq(domains.id, c.req.param("domainId")),
      eq(domains.projectId, c.req.param("id")),
      projectManagerCondition(c.get("userId"))
    )).limit(1);
  if (!record) return error(c, 404, "DOMAIN_NOT_FOUND", "Domain not found.");
  let records: string[][];
  try {
    records = await resolveTxt(`_mini-vercel.${record.domain.hostname}`);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENODATA" || code === "ENOTFOUND") return error(c, 409, "DNS_NOT_VERIFIED", "The verification TXT record was not found yet.");
    throw cause;
  }
  if (!records.some((parts) => parts.join("") === record.domain.verificationToken)) {
    return error(c, 409, "DNS_NOT_VERIFIED", "The verification TXT record does not match.");
  }
  const [verified] = await db.update(domains).set({ verified: true, sslStatus: "pending" })
    .where(eq(domains.id, record.domain.id)).returning();
  return c.json({ domain: verified, ssl: "pending" });
});
api.delete("/api/v1/projects/:id/domains/:domainId", auth, requireCsrf, async (c) => {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectManagerCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  await db.delete(domains).where(and(eq(domains.id, c.req.param("domainId")), eq(domains.projectId, project.id)));
  return c.json({ ok: true });
});

api.get("/internal/caddy/authorize", async (c) => {
  const hostname = c.req.query("domain")?.toLowerCase();
  if (!hostname) return c.text("Domain is required", 400);
  const [domain] = await db.select({ id: domains.id }).from(domains)
    .where(and(eq(domains.hostname, hostname), eq(domains.verified, true))).limit(1);
  if (domain) {
    await db.update(domains).set({ sslStatus: "authorized" }).where(eq(domains.id, domain.id));
    return c.text("OK");
  }
  const suffix = `.${deployDomain.toLowerCase()}`;
  if (!hostname.endsWith(suffix)) return c.text("Domain is not verified", 403);
  const label = hostname.slice(0, -suffix.length);
  const separator = label.lastIndexOf("--");
  const slug = separator < 0 ? label : label.slice(0, separator);
  const deploymentPrefix = separator < 0 ? null : label.slice(separator + 2);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
    (deploymentPrefix !== null && !/^[a-f0-9]{8}$/.test(deploymentPrefix))) {
    return c.text("Deployment host is invalid", 403);
  }
  const [project] = await db.select({ id: projects.id, activeDeploymentId: projects.activeDeploymentId })
    .from(projects).where(eq(projects.slug, slug)).limit(1);
  if (!project) return c.text("Deployment host is not active", 403);
  if (deploymentPrefix === null) {
    return project.activeDeploymentId ? c.text("OK") : c.text("Deployment host is not active", 403);
  }
  const [deployment] = await db.select({ id: deployments.id }).from(deployments)
    .where(and(
      eq(deployments.projectId, project.id),
      like(deployments.id, `${deploymentPrefix}%`),
      eq(deployments.status, "ready"),
      eq(deployments.previewState, "open")
    )).limit(1);
  return deployment ? c.text("OK") : c.text("Deployment host is not active", 403);
});

api.get("/api/v1/projects/:id/analytics", auth, async (c) => {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!project) return error(c, 404, "PROJECT_NOT_FOUND", "Project not found.");
  const days = Number(c.req.query("days") ?? "30");
  if (!Number.isInteger(days) || days < 1 || days > 90) return error(c, 400, "INVALID_RANGE", "days must be between 1 and 90.");
  const paths = new Map<string, number>();
  const daily = await Promise.all(Array.from({ length: days }, async (_, offset) => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - offset);
    const day = date.toISOString().slice(0, 10);
    const [values, dailyPaths] = await Promise.all([
      redis.hgetall(`analytics:${project.id}:${day}`),
      redis.zrevrange(`analytics-paths:${project.id}:${day}`, 0, 99, "WITHSCORES")
    ]);
    for (let index = 0; index < dailyPaths.length; index += 2) {
      const path = dailyPaths[index];
      if (path) paths.set(path, (paths.get(path) ?? 0) + Number(dailyPaths[index + 1] ?? 0));
    }
    return {
      date: day,
      requests: Number(values.requests ?? 0),
      bytes: Number(values.bytes ?? 0),
      errors: Number(values.errors ?? 0),
      statusCodes: {
        "2xx": Number(values["2xx"] ?? 0),
        "3xx": Number(values["3xx"] ?? 0),
        "4xx": Number(values["4xx"] ?? 0),
        "5xx": Number(values["5xx"] ?? 0)
      }
    };
  }));
  const statusCodes = daily.reduce((total, item) => ({
    "2xx": total["2xx"] + item.statusCodes["2xx"],
    "3xx": total["3xx"] + item.statusCodes["3xx"],
    "4xx": total["4xx"] + item.statusCodes["4xx"],
    "5xx": total["5xx"] + item.statusCodes["5xx"]
  }), { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 });
  return c.json({
    analytics: daily.reverse(),
    statusCodes,
    topPaths: [...paths].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([path, requests]) => ({ path, requests })),
    totals: daily.reduce((total, item) => ({
      requests: total.requests + item.requests,
      bytes: total.bytes + item.bytes,
      errors: total.errors + item.errors
    }), { requests: 0, bytes: 0, errors: 0 })
  });
});

api.get("/api/v1/deployments/:id/logs", auth, async (c) => {
  const [row] = await db.select({
    id: deployments.id,
    status: deployments.status,
    runtimeContainerId: deployments.runtimeContainerId
  }).from(deployments)
    .innerJoin(projects, eq(deployments.projectId, projects.id))
    .where(and(eq(deployments.id, c.req.param("id")), projectAccessCondition(c.get("userId")))).limit(1);
  if (!row) return error(c, 404, "DEPLOYMENT_NOT_FOUND", "Deployment not found.");
  const subscriber = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let historyLoaded = false;
      let closed = false;
      const pending: string[] = [];
      const send = (event: string, data: unknown) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      const close = () => {
        if (closed) return;
        closed = true;
        subscriber.disconnect();
        controller.close();
      };
      const deliver = (message: string) => {
        const parsed = JSON.parse(message) as { type: string; status?: string; runtime?: boolean };
        send(parsed.type === "status" ? "status" : "log", parsed);
        if (parsed.type === "status" && ["failed", "canceled"].includes(String(parsed.status))) close();
        if (parsed.type === "status" && parsed.status === "ready" && parsed.runtime !== true) close();
      };
      subscriber.on("message", (_channel, message) => {
        if (closed) return;
        if (!historyLoaded) pending.push(message);
        else deliver(message);
      });
      c.req.raw.signal.addEventListener("abort", () => {
        close();
      }, { once: true });
      try {
        await subscriber.subscribe(`deployment:${row.id}:logs`);
        const history = await redis.lrange(`deployment:${row.id}:log-history`, 0, -1);
        if (closed) return;
        for (const line of history) send("log", { line });
        historyLoaded = true;
        for (const message of pending) {
          if (closed) break;
          deliver(message);
        }
        const [latest] = await db.select({
          status: deployments.status,
          runtimeContainerId: deployments.runtimeContainerId
        }).from(deployments)
          .where(eq(deployments.id, row.id)).limit(1);
        if (!closed && latest) {
          send("status", { status: latest.status, runtime: Boolean(latest.runtimeContainerId) });
          if (["failed", "canceled"].includes(latest.status) ||
            (latest.status === "ready" && !latest.runtimeContainerId)) close();
        }
      } catch (cause) {
        if (!closed) controller.error(cause);
      }
    },
    cancel() { subscriber.disconnect(); }
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } });
});

api.post("/api/v1/webhooks/github", async (c) => {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return error(c, 500, "WEBHOOK_NOT_CONFIGURED", "GitHub webhook secret is not configured.");
  const rawBody = await c.req.text();
  const signature = c.req.header("X-Hub-Signature-256") ?? "";
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const receivedBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (receivedBytes.length !== expectedBytes.length || !timingSafeEqual(receivedBytes, expectedBytes)) {
    return error(c, 401, "WEBHOOK_SIGNATURE_INVALID", "Webhook signature is invalid.");
  }
  const deliveryId = c.req.header("X-GitHub-Delivery");
  const eventType = c.req.header("X-GitHub-Event");
  if (!deliveryId || !eventType) return error(c, 400, "WEBHOOK_HEADERS_MISSING", "GitHub delivery headers are required.");
  if (rawBody.length > 1_048_576) return error(c, 400, "WEBHOOK_TOO_LARGE", "Webhook payload exceeds the 1 MiB limit.");
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(rawBody) as Record<string, unknown>; }
  catch { return error(c, 400, "WEBHOOK_JSON_INVALID", "Webhook payload must be valid JSON."); }
  const inserted = await db.insert(webhookEvents).values({ deliveryId, eventType, payload })
    .onConflictDoNothing({ target: webhookEvents.deliveryId }).returning({ id: webhookEvents.id });
  if (!inserted.length) return c.json({ ok: true, duplicate: true });
  if (eventType === "push" || eventType === "pull_request") {
    try {
      if (eventType === "push") {
        const repository = payload.repository as { full_name?: string } | undefined;
        const ref = payload.ref;
        const head = payload.head_commit as { id?: string; message?: string } | null;
        const branch = typeof ref === "string" ? ref.replace(/^refs\/heads\//, "") : "";
        if (repository?.full_name && head?.id && branch) {
          const matching = await db.select().from(projects).where(and(
            eq(projects.repoProvider, "github"),
            eq(projects.repoFullName, repository.full_name),
            eq(projects.branch, branch)
          ));
          for (const project of matching) await enqueueDeployment(project, head.id, head.message ?? null, branch);
        }
      } else {
        const action = payload.action;
        const pullRequest = payload.pull_request as {
          number?: number;
          state?: string;
          base?: { ref?: string; repo?: { full_name?: string } };
          head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
        } | undefined;
        const number = pullRequest?.number;
        const baseRepo = pullRequest?.base?.repo?.full_name;
        if (number && baseRepo && action === "closed") {
          const matching = await db.select({ id: projects.id }).from(projects).where(and(
            eq(projects.repoProvider, "github"),
            eq(projects.repoFullName, baseRepo)
          ));
          for (const project of matching) {
            await db.update(deployments).set({ previewState: "closed" })
              .where(and(eq(deployments.projectId, project.id), eq(deployments.isPreview, true), eq(deployments.prNumber, String(number))));
            const queued = await db.select({ id: deployments.id }).from(deployments)
              .where(and(eq(deployments.projectId, project.id), eq(deployments.isPreview, true), eq(deployments.prNumber, String(number)), eq(deployments.status, "queued")));
            for (const row of queued) {
              await db.update(deployments).set({ status: "canceled", finishedAt: new Date() })
                .where(and(eq(deployments.id, row.id), eq(deployments.status, "queued")));
              await redis.publish(`deployment:${row.id}:logs`, JSON.stringify({ type: "status", status: "canceled" }));
            }
            const building = await db.select({ id: deployments.id }).from(deployments)
              .where(and(eq(deployments.projectId, project.id), eq(deployments.isPreview, true), eq(deployments.prNumber, String(number)), eq(deployments.status, "building")));
            for (const row of building) {
              await redis.set(`deployment:${row.id}:cancel-requested`, "1", "EX", 600);
              await redis.publish(`deployment:${row.id}:cancel`, "cancel");
              await db.update(deployments).set({ status: "canceled", finishedAt: new Date() })
                .where(and(eq(deployments.id, row.id), eq(deployments.status, "building")));
              await redis.publish(`deployment:${row.id}:logs`, JSON.stringify({ type: "status", status: "canceled" }));
            }
            const uploading = await db.select({ id: deployments.id }).from(deployments)
              .where(and(eq(deployments.projectId, project.id), eq(deployments.isPreview, true), eq(deployments.prNumber, String(number)), eq(deployments.status, "uploading")));
            for (const row of uploading) {
              await db.update(deployments).set({ status: "canceled", finishedAt: new Date() })
                .where(and(eq(deployments.id, row.id), eq(deployments.status, "uploading")));
              await redis.publish(`deployment:${row.id}:logs`, JSON.stringify({ type: "status", status: "canceled" }));
            }
            await deployQueue.add("close-preview", {
              projectId: project.id,
              prNumber: String(number)
            }, {
              jobId: `close-preview-${project.id}-${number}-${deliveryId}`,
              attempts: 5,
              backoff: { type: "exponential", delay: 1000 },
              removeOnComplete: 100,
              removeOnFail: 100
            });
          }
        } else if (number && baseRepo && pullRequest?.base?.ref && pullRequest.head?.sha &&
          pullRequest.head.repo?.full_name && ["opened", "reopened", "synchronize", "ready_for_review"].includes(String(action))) {
          const matching = await db.select().from(projects).where(and(
            eq(projects.repoProvider, "github"),
            eq(projects.repoFullName, baseRepo),
            eq(projects.branch, pullRequest.base.ref)
          ));
          for (const project of matching) {
            await enqueueDeployment(project, pullRequest.head.sha, `Pull request #${number}`, `pr-${number}`, {
              isPreview: true,
              prNumber: String(number),
              sourceRepoFullName: pullRequest.head.repo.full_name
            });
          }
        }
      }
      await db.update(webhookEvents).set({ processedAt: new Date() }).where(eq(webhookEvents.deliveryId, deliveryId));
    } catch (cause) {
      await db.delete(webhookEvents).where(eq(webhookEvents.deliveryId, deliveryId));
      throw cause;
    }
  }
  if (eventType !== "push" && eventType !== "pull_request") {
    await db.update(webhookEvents).set({ processedAt: new Date() }).where(eq(webhookEvents.deliveryId, deliveryId));
  }
  return c.json({ ok: true });
});

api.post("/api/v1/webhooks/gitlab", async (c) => {
  const secret = process.env.GITLAB_WEBHOOK_SECRET;
  if (!secret) return error(c, 500, "WEBHOOK_NOT_CONFIGURED", "GitLab webhook secret is not configured.");
  const providedSecret = c.req.header("X-Gitlab-Token") ?? "";
  const providedBytes = Buffer.from(providedSecret);
  const expectedBytes = Buffer.from(secret);
  if (providedBytes.length !== expectedBytes.length || !timingSafeEqual(providedBytes, expectedBytes)) {
    return error(c, 401, "WEBHOOK_TOKEN_INVALID", "GitLab webhook token is invalid.");
  }
  const rawBody = await c.req.text();
  if (rawBody.length > 1_048_576) return error(c, 413, "WEBHOOK_TOO_LARGE", "Webhook payload exceeds the 1 MiB limit.");
  const deliveryId = c.req.header("X-Gitlab-Event-UUID");
  const eventType = c.req.header("X-Gitlab-Event");
  if (!deliveryId || !eventType) return error(c, 400, "WEBHOOK_HEADERS_MISSING", "GitLab event headers are required.");
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(rawBody) as Record<string, unknown>; }
  catch { return error(c, 400, "WEBHOOK_JSON_INVALID", "Webhook payload must be valid JSON."); }
  const storedDeliveryId = `gitlab:${deliveryId}`;
  const inserted = await db.insert(webhookEvents).values({ deliveryId: storedDeliveryId, eventType: `gitlab:${eventType}`, payload })
    .onConflictDoNothing({ target: webhookEvents.deliveryId }).returning({ id: webhookEvents.id });
  if (!inserted.length) return c.json({ ok: true, duplicate: true });
  try {
    if (payload.object_kind === "push") {
      const repo = payload.project as { path_with_namespace?: string } | undefined;
      const ref = payload.ref;
      const commit = payload.checkout_sha;
      const branch = typeof ref === "string" ? ref.replace(/^refs\/heads\//, "") : "";
      if (repo?.path_with_namespace && typeof commit === "string" && commit && !/^0+$/.test(commit) && branch) {
        const matching = await db.select().from(projects).where(and(
          eq(projects.repoProvider, "gitlab"),
          eq(projects.repoFullName, repo.path_with_namespace),
          eq(projects.branch, branch)
        ));
        const commits = payload.commits as Array<{ message?: string }> | undefined;
        for (const project of matching) await enqueueDeployment(project, commit, commits?.[0]?.message ?? null, branch);
      }
    } else if (payload.object_kind === "merge_request") {
      const attributes = payload.object_attributes as {
        action?: string;
        state?: string;
        iid?: number;
        source_branch?: string;
        target_branch?: string;
        last_commit?: { id?: string };
      } | undefined;
      const repo = payload.project as { path_with_namespace?: string } | undefined;
      const source = payload.source as { path_with_namespace?: string } | undefined;
      const number = attributes?.iid;
      const targetRepo = repo?.path_with_namespace;
      if (number && targetRepo && (attributes?.action === "close" || attributes?.action === "merge" || attributes?.state === "closed")) {
        const matching = await db.select({ id: projects.id }).from(projects).where(and(
          eq(projects.repoProvider, "gitlab"),
          eq(projects.repoFullName, targetRepo)
        ));
        for (const project of matching) await enqueuePreviewCleanup(project.id, String(number), storedDeliveryId);
      } else if (number && targetRepo && attributes?.target_branch && attributes.source_branch &&
        attributes.last_commit?.id && source?.path_with_namespace &&
        ["open", "reopen", "update"].includes(String(attributes.action))) {
        const matching = await db.select().from(projects).where(and(
          eq(projects.repoProvider, "gitlab"),
          eq(projects.repoFullName, targetRepo),
          eq(projects.branch, attributes.target_branch)
        ));
        for (const project of matching) {
          await enqueueDeployment(project, attributes.last_commit.id, `Merge request !${number}`, `mr-${number}`, {
            isPreview: true,
            prNumber: String(number),
            sourceRepoFullName: source.path_with_namespace
          });
        }
      }
    }
    await db.update(webhookEvents).set({ processedAt: new Date() }).where(eq(webhookEvents.deliveryId, storedDeliveryId));
  } catch (cause) {
    await db.delete(webhookEvents).where(eq(webhookEvents.deliveryId, storedDeliveryId));
    throw cause;
  }
  return c.json({ ok: true });
});

api.onError((cause, c) => {
  console.error("API request failed:", cause);
  return error(c, 500, "INTERNAL_ERROR", "An unexpected error occurred.");
});

export default { port, fetch: api.fetch };
