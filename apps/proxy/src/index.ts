import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Queue } from "bullmq";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { Hono } from "hono";
import Redis from "ioredis";
import mime from "mime-types";
import { db, deployments, domains, projects } from "@mini/db";

const port = Number(process.env.PROXY_PORT ?? 8080);
const domain = (process.env.DEPLOY_DOMAIN ?? "127-0-0-1.sslip.io").toLowerCase();
const bucket = process.env.MINIO_BUCKET ?? "mini-vercel";
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const redis = new Redis(redisUrl);
const deployQueue = new Queue("deployments", { connection: new Redis(redisUrl, { maxRetriesPerRequest: null }) });
const client = new S3Client({
  endpoint: `http${process.env.MINIO_USE_SSL === "true" ? "s" : ""}://${process.env.MINIO_ENDPOINT ?? "localhost"}:${process.env.MINIO_PORT ?? "9000"}`,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MINIO_ACCESS_KEY ?? "minio",
    secretAccessKey: process.env.MINIO_SECRET_KEY ?? "miniosecret"
  }
});

const app = new Hono();
app.get("/health", (c) => c.json({ status: "ok" }));

async function recordRequest(projectId: string, requestPath: string, status: number, bytes: number) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `analytics:${projectId}:${day}`;
  const pathKey = `analytics-paths:${projectId}:${day}`;
  const pathname = requestPath.slice(0, 160) || "/";
  const pipeline = redis.multi();
  pipeline.hincrby(key, "requests", 1);
  pipeline.hincrby(key, "bytes", Math.max(0, bytes));
  pipeline.hincrby(key, `${Math.floor(status / 100)}xx`, 1);
  if (status >= 400) pipeline.hincrby(key, "errors", 1);
  pipeline.expire(key, 60 * 60 * 24 * 90);
  pipeline.zincrby(pathKey, 1, pathname);
  pipeline.zremrangebyrank(pathKey, 0, -101);
  pipeline.expire(pathKey, 60 * 60 * 24 * 90);
  await pipeline.exec();
}

function brandedErrorPage(title: string, message: string, status: 404 | 502 | 503) {
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Mini Vercel</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#090b10;color:#f5f6fa;font:16px/1.6 system-ui,sans-serif}.card{width:min(560px,calc(100% - 32px));padding:36px;border:1px solid #252a35;border-radius:20px;background:#11141c}.brand{color:#8e9cff;font-size:13px;font-weight:700;letter-spacing:.14em;text-transform:uppercase}h1{margin:22px 0 8px;font-size:32px}p{margin:0;color:#a6adbb}.code{margin-top:24px;color:#727b8d;font-size:12px}</style><main class="card"><div class="brand">▲ Mini Vercel</div><h1>${title}</h1><p>${message}</p><div class="code">Self-hosted deployment platform</div></main></html>`;
  return new Response(page, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

app.all("*", async (c) => {
  const host = (c.req.header("host") ?? "").split(":")[0].toLowerCase();
  const suffix = `.${domain}`;
  let project: { id: string; activeDeploymentId: string | null } | undefined;
  let deploymentPrefix: string | undefined;
  if (host.endsWith(suffix)) {
    const label = host.slice(0, -suffix.length);
    if (!/^[a-z0-9-]+(?:--[a-f0-9]{8})?$/.test(label)) return brandedErrorPage("Site not found", "This hostname is not connected to a project.", 404);
    const split = label.lastIndexOf("--");
    const slug = split < 0 ? label : label.slice(0, split);
    deploymentPrefix = split < 0 ? undefined : label.slice(split + 2);
    [project] = await db.select({ id: projects.id, activeDeploymentId: projects.activeDeploymentId })
      .from(projects).where(eq(projects.slug, slug)).limit(1);
  } else {
    const [domainRecord] = await db.select({ projectId: domains.projectId }).from(domains)
      .where(and(eq(domains.hostname, host), eq(domains.verified, true))).limit(1);
    if (domainRecord) {
      [project] = await db.select({ id: projects.id, activeDeploymentId: projects.activeDeploymentId })
        .from(projects).where(eq(projects.id, domainRecord.projectId)).limit(1);
    }
  }
  if (!project) return brandedErrorPage("Site not found", "This hostname is not connected to a project.", 404);
  const reply = async (response: Response, bytes = 0) => {
    await recordRequest(project.id, c.req.path, response.status, bytes);
    return response;
  };
  let deploymentId: string | null = null;
  let sleepingPreview = false;
  if (deploymentPrefix) {
    const [deployment] = await db.select({ id: deployments.id, previewState: deployments.previewState }).from(deployments)
      .where(and(
        eq(deployments.projectId, project.id),
        like(sql<string>`${deployments.id}::text`, `${deploymentPrefix}%`),
        eq(deployments.status, "ready"),
        inArray(deployments.previewState, ["open", "sleeping"])
      )).limit(1);
    deploymentId = deployment?.id ?? null;
    sleepingPreview = deployment?.previewState === "sleeping";
  } else {
    const cacheKey = `proxy:${project.id}`;
    const cached = await redis.get(cacheKey);
    if (cached !== null) deploymentId = cached || null;
    else {
      deploymentId = project.activeDeploymentId;
      await redis.set(cacheKey, deploymentId ?? "", "EX", 30);
    }
  }
  if (!deploymentId) return reply(brandedErrorPage("Deployment not ready", "This project has no active deployment yet. Try again after the next deploy is ready.", 404));
  const [deployment] = await db.select({
    id: deployments.id,
    status: deployments.status,
    previewState: deployments.previewState,
    runtimePort: deployments.runtimePort,
    isPreview: deployments.isPreview
  }).from(deployments).where(eq(deployments.id, deploymentId)).limit(1);
  if (sleepingPreview && deployment) {
    try {
      await deployQueue.add("wake-preview", { deploymentId }, {
        jobId: `wake-preview-${deploymentId}`,
        attempts: 3,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 100
      });
    } catch (cause) {
      console.error(`Could not queue preview wake-up for ${deploymentId}:`, cause);
      return reply(brandedErrorPage("Preview unavailable", "This preview could not be started. Please try again shortly.", 502));
    }
    return reply(brandedErrorPage("Preview waking up", "This preview was idle and is starting again. Refresh in a few seconds.", 503));
  }
  if (!deployment || deployment.status !== "ready" || deployment.previewState !== "open") {
    return reply(brandedErrorPage("Deployment unavailable", "This deployment is no longer available.", 404));
  }
  if (deployment.isPreview && deployment.runtimePort) {
    await redis.set(`preview:${deployment.id}:last-request`, String(Date.now()), "EX", 60 * 60 * 24);
  }
  if (deployment.runtimePort) {
    const target = new URL(c.req.url);
    target.hostname = "127.0.0.1";
    target.port = String(deployment.runtimePort);
    const headers = new Headers(c.req.raw.headers);
    headers.set("X-Forwarded-Host", host);
    headers.set("X-Forwarded-Proto", c.req.header("x-forwarded-proto") ?? target.protocol.slice(0, -1));
    const original = new Request(c.req.raw, { headers });
    try {
      const response = await fetch(new Request(target, original));
      return reply(response, Number(response.headers.get("content-length") ?? 0));
    } catch (cause) {
      console.error(`SSR upstream request failed for deployment ${deployment.id}:`, cause);
      return reply(brandedErrorPage("Application unavailable", "The application server is starting or temporarily unavailable. Please try again shortly.", 502));
    }
  }
  const relativePath = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, "");
  if (relativePath.includes("\0") || relativePath.split("/").some((part) => part === "..")) return reply(c.text("Invalid path", 400));
  const keyFor = (file: string) => `${deploymentId}/${file}`;
  const attempt = async (key: string) => client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  let key = keyFor(relativePath || "index.html");
  let object;
  try { object = await attempt(key); }
  catch (cause) {
    if ((cause as { name?: string }).name !== "NoSuchKey" && (cause as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) {
      console.error("Artifact lookup failed:", cause);
      return reply(brandedErrorPage("Deployment unavailable", "The deployed files could not be loaded. Please try again shortly.", 502));
    }
    if (relativePath && !relativePath.includes(".")) {
      key = keyFor("index.html");
      try { object = await attempt(key); }
      catch (fallbackCause) {
        if ((fallbackCause as { name?: string }).name !== "NoSuchKey" && (fallbackCause as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) {
          console.error("Artifact lookup failed:", fallbackCause);
          return reply(brandedErrorPage("Deployment unavailable", "The deployed files could not be loaded. Please try again shortly.", 502));
        }
      }
    }
  }
  if (!object?.Body) return reply(brandedErrorPage("Page not found", "The requested page does not exist in this deployment.", 404));
  const headers = new Headers();
  headers.set("Content-Type", object.ContentType ?? (mime.lookup(key) || "application/octet-stream"));
  headers.set("Cache-Control", "public, max-age=60");
  if (object.ETag) headers.set("ETag", object.ETag);
  return reply(new Response(c.req.method === "HEAD" ? null : object.Body.transformToWebStream(), {
    status: 200,
    headers
  }), object.ContentLength ?? 0);
});

export default { port, fetch: app.fetch };
