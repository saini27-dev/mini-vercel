import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, lstat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { PassThrough } from "node:stream";
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { Queue, Worker, type Job } from "bullmq";
import Docker from "dockerode";
import Redis from "ioredis";
import { decrypt } from "@mini/crypto";
import { db, deployments, domains, envVars, projects, users } from "@mini/db";
import mime from "mime-types";

const execFileAsync = promisify(execFile);
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue("deployments", { connection: redis });
const docker = new Docker();
const workRoot = path.resolve(process.env.WORK_DIR ?? "./data/builds");
const bucket = process.env.MINIO_BUCKET ?? "mini-vercel";
const domain = process.env.DEPLOY_DOMAIN ?? "127-0-0-1.sslip.io";
const deployProtocol = process.env.DEPLOY_PROTOCOL === "https" ? "https" : "http";
const s3 = new S3Client({
  endpoint: `http${process.env.MINIO_USE_SSL === "true" ? "s" : ""}://${process.env.MINIO_ENDPOINT ?? "localhost"}:${process.env.MINIO_PORT ?? "9000"}`,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MINIO_ACCESS_KEY ?? "minio",
    secretAccessKey: process.env.MINIO_SECRET_KEY ?? "miniosecret"
  }
});

async function ensureBucket() {
  try { await s3.send(new HeadBucketCommand({ Bucket: bucket })); }
  catch (cause) {
    if ((cause as { name?: string }).name === "NotFound" || (cause as { name?: string }).name === "NoSuchBucket") {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      return;
    }
    throw cause;
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

async function readFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) found.push(...await readFiles(fullPath));
    else if (entry.isFile()) found.push(fullPath);
  }
  return found;
}

function dependencyInstallCommand(files: Set<string>) {
  if (files.has("bun.lock") || files.has("bun.lockb")) return "bun install --frozen-lockfile";
  if (files.has("pnpm-lock.yaml")) return "corepack pnpm install --frozen-lockfile";
  if (files.has("yarn.lock")) return "corepack yarn install --immutable";
  if (files.has("package-lock.json")) return "npm ci";
  return "npm install";
}

async function waitForRuntime(port: number) {
  const deadline = Date.now() + 60_000;
  let lastError = "the server did not return HTTP 200";
  const healthPath = process.env.SSR_HEALTH_PATH ?? "/";
  if (!healthPath.startsWith("/") || healthPath.startsWith("//")) throw new Error("SSR_HEALTH_PATH must be an absolute path.");
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${healthPath}`, { signal: AbortSignal.timeout(2_000) });
      if (response.status === 200) {
        await response.body?.cancel();
        return;
      }
      lastError = `the server returned HTTP ${response.status}`;
      await response.body?.cancel();
    } catch (cause) {
      lastError = cause instanceof Error ? cause.message : "connection failed";
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`SSR runtime did not become ready within 60 seconds: ${lastError}.`);
}

async function extractUploadedSource(prefix: string, source: string) {
  let continuationToken: string | undefined;
  let extracted = 0;
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: continuationToken
    }));
    for (const object of page.Contents ?? []) {
      if (!object.Key || !object.Key.startsWith(prefix)) continue;
      const relative = object.Key.slice(prefix.length);
      const parts = relative.split("/");
      if (!relative || parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" ||
        part.toLowerCase() === "node_modules" || part.toLowerCase() === ".env" || part.toLowerCase().startsWith(".env."))) {
        throw new Error(`Uploaded source contains an unsafe path: ${relative}`);
      }
      const destination = path.resolve(source, ...parts);
      if (!isWithin(source, destination)) throw new Error(`Uploaded source path escapes the workspace: ${relative}`);
      const objectBody = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: object.Key }));
      if (!objectBody.Body) throw new Error(`Uploaded source file is empty: ${relative}`);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, await objectBody.Body.transformToByteArray());
      extracted += 1;
    }
    continuationToken = page.NextContinuationToken;
  } while (continuationToken);
  if (!extracted) throw new Error("The uploaded source archive contains no files.");
}

async function deleteUploadedSource(prefix: string) {
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: continuationToken
    }));
    if (page.Contents?.length) {
      await s3.send(new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: page.Contents.flatMap((object) => object.Key ? [{ Key: object.Key }] : []), Quiet: true }
      }));
    }
    continuationToken = page.NextContinuationToken;
  } while (continuationToken);
}

async function streamRuntimeLogs(container: Docker.Container, deploymentId: string, secrets: string[]) {
  const output = await container.attach({ stream: true, stdout: true, stderr: true, logs: true });
  let chain = Promise.resolve();
  const publish = (chunk: Buffer) => {
    const safeText = secrets.reduce((value, secret) => secret ? value.split(secret).join("[REDACTED]") : value, chunk.toString("utf8"));
    chain = chain.then(async () => {
      await redis.rpush(`deployment:${deploymentId}:log-history`, safeText);
      await redis.ltrim(`deployment:${deploymentId}:log-history`, -1000, -1);
      await redis.expire(`deployment:${deploymentId}:log-history`, 60 * 60 * 24 * 7);
      await redis.publish(`deployment:${deploymentId}:logs`, JSON.stringify({ type: "log", line: `[runtime] ${safeText}` }));
    });
  };
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  docker.modem.demuxStream(output, stdout, stderr);
  stdout.on("data", publish);
  stderr.on("data", publish);
  output.on("error", (cause) => console.error(`Runtime log stream failed for ${deploymentId}:`, cause));
}

async function launchNextRuntime(sourcePath: string, buildEnv: string[]) {
  const runtimeOptions: Docker.ContainerCreateOptions = {
    Image: process.env.BUILD_IMAGE ?? "mini-vercel-builder:local",
    Cmd: ["sh", "-lc", "./node_modules/.bin/next start --hostname 0.0.0.0"],
    WorkingDir: "/app",
    User: "1000:1000",
    Env: [...buildEnv, "PORT=3000", "HOSTNAME=0.0.0.0"],
    ExposedPorts: { "3000/tcp": {} },
    HostConfig: {
      Binds: [`${sourcePath}:/app:rw`],
      PortBindings: { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] },
      NetworkMode: "bridge",
      Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m" },
      AutoRemove: false,
      Memory: 512 * 1024 * 1024,
      MemorySwap: 512 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      PidsLimit: 256,
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"]
    }
  };
  const container = await docker.createContainer(runtimeOptions);
  try {
    await container.start();
    const runtimeInfo = await container.inspect();
    const portBinding = runtimeInfo.NetworkSettings.Ports["3000/tcp"]?.[0];
    const port = Number(portBinding?.HostPort);
    if (!Number.isInteger(port) || port <= 0) throw new Error("Docker did not allocate an SSR runtime port.");
    await waitForRuntime(port);
    return { container, port };
  } catch (cause) {
    await container.remove({ force: true }).catch(() => undefined);
    throw cause;
  }
}

async function wakePreview(deploymentId: string) {
  const [record] = await db.select({
    deployment: deployments,
    project: projects
  }).from(deployments).innerJoin(projects, eq(deployments.projectId, projects.id))
    .where(and(
      eq(deployments.id, deploymentId),
      eq(deployments.status, "ready"),
      eq(deployments.previewState, "sleeping")
    )).limit(1);
  if (!record?.deployment.runtimePath) return;
  if (await redis.get(`preview-sleep:${deploymentId}`)) throw new Error("Preview sleep cleanup is still in progress.");
  const lock = await redis.set(`preview-wake:${deploymentId}`, "1", "EX", 120, "NX");
  if (lock !== "OK") return;
  try {
    const allowedTarget = (record.deployment.sourceRepoFullName ?? record.project.repoFullName) === record.project.repoFullName
      ? "preview"
      : null;
    const storedVars = allowedTarget
      ? await db.select().from(envVars).where(and(eq(envVars.projectId, record.project.id), eq(envVars.target, allowedTarget)))
      : [];
    const secrets = storedVars.map((item) => decrypt(item.valueEncrypted, item.iv));
    const { container, port } = await launchNextRuntime(record.deployment.runtimePath, storedVars.map((item, index) => `${item.key}=${secrets[index]}`));
    const [updated] = await db.update(deployments).set({
      runtimeContainerId: container.id,
      runtimePort: port,
      previewState: "open"
    }).where(and(
      eq(deployments.id, deploymentId),
      eq(deployments.status, "ready"),
      eq(deployments.previewState, "sleeping")
    )).returning({ id: deployments.id });
    if (!updated) {
      await stopAndRemoveRuntime(container.id);
      return;
    }
    await redis.set(`preview:${deploymentId}:last-request`, String(Date.now()), "EX", 60 * 60 * 24);
    void streamRuntimeLogs(container, deploymentId, secrets)
      .catch((cause) => console.error(`Could not attach runtime logs for ${deploymentId}:`, cause));
    await redis.publish(`deployment:${deploymentId}:logs`, JSON.stringify({
      type: "status",
      status: "ready",
      runtime: true
    }));
  } finally {
    await redis.del(`preview-wake:${deploymentId}`);
  }
}

async function sleepIdlePreviews(idleMinutes: number) {
  const lock = await redis.set("preview-sleep-sweep", "1", "EX", 55, "NX");
  if (lock !== "OK") return;
  const idleBefore = Date.now() - idleMinutes * 60 * 1000;
  const candidates = await db.select({
    id: deployments.id,
    runtimeContainerId: deployments.runtimeContainerId,
    createdAt: deployments.createdAt
  }).from(deployments).where(and(
    eq(deployments.isPreview, true),
    eq(deployments.status, "ready"),
    eq(deployments.previewState, "open"),
    isNotNull(deployments.runtimeContainerId)
  ));
  for (const deployment of candidates) {
    const lastRequest = Number(await redis.get(`preview:${deployment.id}:last-request`) ?? deployment.createdAt.getTime());
    if (lastRequest > idleBefore || !deployment.runtimeContainerId) continue;
    const deploymentLock = await redis.set(`preview-sleep:${deployment.id}`, "1", "EX", 120, "NX");
    if (deploymentLock !== "OK") continue;
    try {
      const [sleeping] = await db.update(deployments).set({ previewState: "sleeping" })
        .where(and(eq(deployments.id, deployment.id), eq(deployments.previewState, "open")))
        .returning({ id: deployments.id });
      if (!sleeping) continue;
      try {
        await stopAndRemoveRuntime(deployment.runtimeContainerId);
        await db.update(deployments).set({ runtimeContainerId: null, runtimePort: null })
          .where(and(eq(deployments.id, deployment.id), eq(deployments.previewState, "sleeping")));
        await redis.del(`preview:${deployment.id}:last-request`);
        await redis.publish(`deployment:${deployment.id}:logs`, JSON.stringify({
          type: "status",
          status: "ready",
          runtime: false,
          sleeping: true
        }));
      } catch (cause) {
        await db.update(deployments).set({ previewState: "open" })
          .where(and(eq(deployments.id, deployment.id), eq(deployments.previewState, "sleeping")));
        throw cause;
      }
    } finally {
      await redis.del(`preview-sleep:${deployment.id}`);
    }
  }
}

async function deleteDeploymentArtifacts(deploymentId: string) {
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `${deploymentId}/`,
      ContinuationToken: continuationToken
    }));
    if (page.Contents?.length) {
      await s3.send(new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: page.Contents.flatMap((object) => object.Key ? [{ Key: object.Key }] : []), Quiet: true }
      }));
    }
    continuationToken = page.NextContinuationToken;
  } while (continuationToken);
}

async function stopAndRemoveRuntime(containerId: string) {
  const runtime = docker.getContainer(containerId);
  try { await runtime.stop({ t: 5 }); }
  catch (cause) {
    const statusCode = (cause as { statusCode?: number }).statusCode;
    if (statusCode !== 304 && statusCode !== 404) throw cause;
  }
  try { await runtime.remove({ force: true }); }
  catch (cause) {
    if ((cause as { statusCode?: number }).statusCode !== 404) throw cause;
  }
}

async function pruneOldDeployments(projectId: string) {
  const [project] = await db.select({ activeDeploymentId: projects.activeDeploymentId }).from(projects)
    .where(eq(projects.id, projectId)).limit(1);
  if (!project) return;
  const ready = await db.select({
    id: deployments.id,
    artifactPath: deployments.artifactPath,
    runtimeContainerId: deployments.runtimeContainerId,
    runtimePath: deployments.runtimePath
  }).from(deployments)
    .where(and(eq(deployments.projectId, projectId), eq(deployments.status, "ready")))
    .orderBy(desc(deployments.createdAt));
  const keep = new Set(ready.slice(0, 5).map((item) => item.id));
  if (project.activeDeploymentId) keep.add(project.activeDeploymentId);
  for (const old of ready) {
    if (keep.has(old.id)) continue;
    if (old.runtimeContainerId) await stopAndRemoveRuntime(old.runtimeContainerId);
    if (old.runtimePath) {
      const sourcePath = path.resolve(old.runtimePath);
      const buildDir = path.dirname(sourcePath);
      if (isWithin(workRoot, buildDir)) {
        await rm(buildDir, { recursive: true, force: true });
      }
    }
    await deleteDeploymentArtifacts(old.id);
    await db.update(deployments).set({ artifactPath: null, runtimeContainerId: null, runtimePort: null, runtimePath: null, url: null })
      .where(eq(deployments.id, old.id));
  }
}

async function closePullRequestPreviews(projectId: string, prNumber: string) {
  const rows = await db.select({
    id: deployments.id,
    runtimeContainerId: deployments.runtimeContainerId,
    runtimePath: deployments.runtimePath
  }).from(deployments)
    .where(and(
      eq(deployments.projectId, projectId),
      eq(deployments.prNumber, prNumber),
      eq(deployments.isPreview, true)
    ));
  for (const deployment of rows) {
      if (deployment.runtimeContainerId) await stopAndRemoveRuntime(deployment.runtimeContainerId);
    if (deployment.runtimePath) {
      const buildDir = path.dirname(path.resolve(deployment.runtimePath));
      if (isWithin(workRoot, buildDir)) await rm(buildDir, { recursive: true, force: true });
    }
    await deleteDeploymentArtifacts(deployment.id);
    await redis.del(`preview:${deployment.id}:last-request`);
    await db.update(deployments).set({ artifactPath: null, runtimeContainerId: null, runtimePort: null, runtimePath: null, url: null })
      .where(eq(deployments.id, deployment.id));
  }
}

async function processDeployment(deploymentId: string) {
  const [record] = await db.select({
    deployment: deployments,
    project: projects,
    ownerToken: users.accessTokenEncrypted,
    ownerTokenIv: users.accessTokenIv
  }).from(deployments)
    .innerJoin(projects, eq(deployments.projectId, projects.id))
    .innerJoin(users, eq(projects.ownerId, users.id))
    .where(eq(deployments.id, deploymentId)).limit(1);
  if (!record || record.deployment.status !== "queued") return;
  const { deployment, project } = record;
  const transition = async (from: string[], status: string, extra: Partial<typeof deployments.$inferInsert> = {}) => {
    const [updated] = await db.update(deployments).set({ status, ...extra })
      .where(and(eq(deployments.id, deployment.id), inArray(deployments.status, from)))
      .returning({ id: deployments.id });
    if (updated) await redis.publish(`deployment:${deployment.id}:logs`, JSON.stringify({ type: "status", status }));
    return Boolean(updated);
  };
  if (!await transition(["queued"], "building", { startedAt: new Date() })) return;
  let root: string | undefined;
  let buildCache: string | undefined;
  let logFile: string | undefined;
  let logStream: ReturnType<typeof createWriteStream> | undefined;
  let logChain = Promise.resolve();
  let pendingBuildOutput = "";
  const secrets: string[] = [];
  let container: Docker.Container | undefined;
  let runtimeContainer: Docker.Container | undefined;
  let keepRuntime = false;
  let canceled = false;
  let buildOutputOverflow = false;
  const cancelSub = new Redis(redisUrl);
  const log = async (text: string) => {
    const safeText = secrets.reduce((value, secret) => secret ? value.split(secret).join("[REDACTED]") : value, text);
    logStream?.write(safeText);
    await redis.rpush(`deployment:${deployment.id}:log-history`, safeText);
    await redis.ltrim(`deployment:${deployment.id}:log-history`, -1000, -1);
    await redis.expire(`deployment:${deployment.id}:log-history`, 60 * 60 * 24 * 7);
    await redis.publish(`deployment:${deployment.id}:logs`, JSON.stringify({ type: "log", line: safeText }));
  };
  const queueBuildOutput = (chunk: string) => {
    pendingBuildOutput += chunk;
    while (true) {
      const newline = pendingBuildOutput.indexOf("\n");
      if (newline < 0) {
        if (pendingBuildOutput.length > 65_536) {
          buildOutputOverflow = true;
          pendingBuildOutput = "";
          void container?.stop({ t: 1 }).catch(() => undefined);
        }
        return;
      }
      const lineLength = newline + 1;
      if (lineLength > 65_536) {
        buildOutputOverflow = true;
        pendingBuildOutput = pendingBuildOutput.slice(lineLength);
        void container?.stop({ t: 1 }).catch(() => undefined);
        continue;
      }
      const completeLine = pendingBuildOutput.slice(0, lineLength);
      pendingBuildOutput = pendingBuildOutput.slice(lineLength);
      logChain = logChain.then(() => log(completeLine));
    }
  };
  const flushBuildOutput = async () => {
    await logChain;
    if (!pendingBuildOutput) return;
    const remaining = pendingBuildOutput;
    pendingBuildOutput = "";
    await log(remaining);
  };
  try {
    root = await mkdtemp(path.join(workRoot, `${deployment.id}-`));
    const source = path.join(root, "source");
    logFile = path.join(root, "build.log");
    logStream = createWriteStream(logFile, { flags: "a" });
    const sourceRepoFullName = deployment.sourceRepoFullName ?? project.repoFullName;
    if (deployment.sourceArchivePrefix) {
      await log("Preparing source uploaded from the Mini Vercel CLI\n");
      await mkdir(source, { recursive: true });
      await extractUploadedSource(deployment.sourceArchivePrefix, source);
    } else {
      if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(sourceRepoFullName)) throw new Error("Repository name is invalid.");
      const repoProvider = project.repoProvider === "gitlab" ? "gitlab" : "github";
      const gitEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP
      };
      if (repoProvider === "github") {
        const githubToken = decrypt(record.ownerToken, record.ownerTokenIv);
        const authorization = Buffer.from(`x-access-token:${githubToken}`).toString("base64");
        gitEnv.GIT_CONFIG_COUNT = "1";
        gitEnv.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
        gitEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${authorization}`;
      } else if (process.env.GITLAB_TOKEN) {
        gitEnv.GIT_CONFIG_COUNT = "1";
        gitEnv.GIT_CONFIG_KEY_0 = "http.https://gitlab.com/.extraheader";
        gitEnv.GIT_CONFIG_VALUE_0 = `PRIVATE-TOKEN: ${process.env.GITLAB_TOKEN}`;
      }
      await log(`Cloning ${sourceRepoFullName} at ${deployment.commitSha.slice(0, 7)}\n`);
      await execFileAsync("git", [
        "clone", "--no-checkout", "--filter=blob:none",
        `https://${repoProvider === "gitlab" ? "gitlab.com" : "github.com"}/${sourceRepoFullName}.git`, source
      ], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv });
      await execFileAsync("git", ["-C", source, "fetch", "--depth", "1", "origin", deployment.commitSha], {
        timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv
      });
      await execFileAsync("git", ["-C", source, "checkout", "--detach", deployment.commitSha], { timeout: 30_000 });
      await rm(path.join(source, ".git"), { recursive: true, force: true });
    }
    const sourceFiles = new Set(await readdir(source));
    const cacheInputs = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"];
    const cacheFile = cacheInputs.find((name) => sourceFiles.has(name)) ?? "package.json";
    const cacheContent = sourceFiles.has(cacheFile) ? await readFile(path.join(source, cacheFile)) : Buffer.from(deployment.commitSha);
    const cacheKey = createHash("sha256").update(cacheContent).digest("hex");
    const projectCacheKey = createHash("sha256").update(`${project.repoProvider}:${sourceRepoFullName}`).digest("hex");
    buildCache = path.join(workRoot, "cache", projectCacheKey, cacheKey);
    await mkdir(buildCache, { recursive: true });
    if (project.deploymentMode === "ssr") {
      if (!sourceFiles.has("package.json")) throw new Error("SSR deployments require a Next.js package.json; choose Static site for this repository.");
      const packageJson = JSON.parse(await readFile(path.join(source, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (!packageJson.dependencies?.next && !packageJson.devDependencies?.next) {
        const framework = packageJson.dependencies?.vite || packageJson.devDependencies?.vite ? "Vite" : "a non-Next.js application";
        throw new Error(`SSR mode requires Next.js, but this repository uses ${framework}. Set its deployment mode to Static site and redeploy.`);
      }
    }
    const installCommand = dependencyInstallCommand(sourceFiles);
    await log(`Installing dependencies and running ${project.buildCommand}\n`);

    const allowedTarget = deployment.isPreview
      ? sourceRepoFullName === project.repoFullName ? "preview" : null
      : "production";
    const storedVars = allowedTarget
      ? await db.select().from(envVars).where(and(eq(envVars.projectId, project.id), eq(envVars.target, allowedTarget)))
      : [];
    const buildEnv = storedVars.map((item) => {
      const value = decrypt(item.valueEncrypted, item.iv);
      secrets.push(value);
      return `${item.key}=${value}`;
    });
    const buildBinds = [`${source}:/workspace:rw`, `${buildCache}:/build-cache:rw`];
    if (project.framework === "Next.js") {
      const nextCache = path.join(buildCache, "next-cache");
      await mkdir(path.join(source, ".next", "cache"), { recursive: true });
      await mkdir(nextCache, { recursive: true });
      buildBinds.push(`${nextCache}:/workspace/.next/cache:rw`);
    }
    const containerOptions: Docker.ContainerCreateOptions = {
      Image: process.env.BUILD_IMAGE ?? "mini-vercel-builder:local",
      Cmd: ["sh", "-lc", `${installCommand} && ${project.buildCommand}`],
      WorkingDir: "/workspace",
      User: "1000:1000",
      Env: [...buildEnv, "HOME=/build-cache/home", "npm_config_cache=/build-cache/npm"],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      HostConfig: {
        Binds: buildBinds,
        NetworkMode: "bridge",
        Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m" },
        AutoRemove: false,
        Memory: 512 * 1024 * 1024,
        MemorySwap: 512 * 1024 * 1024,
        NanoCpus: 1_000_000_000,
        PidsLimit: 256,
        CapDrop: ["ALL"],
        ReadonlyRootfs: true,
        SecurityOpt: ["no-new-privileges:true"]
      }
    };
    const buildContainer = await new Promise<Docker.Container>((resolve, reject) => {
      docker.createContainer(containerOptions, (cause, created) => {
        if (cause) reject(cause);
        else if (!created) reject(new Error("Docker did not return the created build container."));
        else resolve(created);
      });
    });
    container = buildContainer;
    const output = await buildContainer.attach({ stream: true, stdout: true, stderr: true });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    docker.modem.demuxStream(output, stdout, stderr);
    for (const stream of [stdout, stderr]) {
      stream.on("data", (chunk: Buffer) => { queueBuildOutput(chunk.toString("utf8")); });
    }
    await cancelSub.subscribe(`deployment:${deployment.id}:cancel`);
    cancelSub.on("message", async (_channel, message) => {
      if (message !== "cancel") return;
      canceled = true;
      await buildContainer.stop({ t: 5 }).catch(() => undefined);
    });
    await buildContainer.start();
    await redis.set(`deployment:${deployment.id}:container`, buildContainer.id, "EX", 720);
    if (await redis.get(`deployment:${deployment.id}:cancel-requested`)) {
      canceled = true;
      await buildContainer.stop({ t: 5 }).catch(() => undefined);
    }
    const timeout = setTimeout(async () => { await buildContainer.stop({ t: 2 }).catch(() => undefined); }, 10 * 60 * 1000);
    let result;
    try { result = await buildContainer.wait(); }
    finally { clearTimeout(timeout); }
    await flushBuildOutput();
    const [current] = await db.select({ status: deployments.status }).from(deployments).where(eq(deployments.id, deployment.id)).limit(1);
    if (current?.status === "canceled") {
      canceled = true;
      return;
    }
    if (buildOutputOverflow) throw new Error("Build output contained a line longer than 64 KiB; the build was stopped.");
    if (canceled) {
      await transition(["building"], "canceled", { finishedAt: new Date() });
      return;
    }
    if (result.StatusCode !== 0) throw new Error(`Build exited with code ${result.StatusCode}.`);
    if (!await transition(["building"], "uploading")) {
      const [latest] = await db.select({ status: deployments.status }).from(deployments).where(eq(deployments.id, deployment.id)).limit(1);
      if (latest?.status === "canceled") {
        canceled = true;
        return;
      }
      throw new Error("Deployment state changed before artifact upload.");
    }
    const outputDir = path.resolve(source, project.outputDir);
    let runtimePort: number | null = null;
    let runtimePath: string | null = null;
    let runtimeContainerId: string | null = null;
    if (project.deploymentMode === "ssr") {
      if (project.framework !== "Next.js") throw new Error("SSR mode currently supports projects detected as Next.js only.");
      const launchedRuntime = await launchNextRuntime(source, buildEnv);
      runtimeContainer = launchedRuntime.container;
      runtimePort = launchedRuntime.port;
      runtimePath = source;
      runtimeContainerId = runtimeContainer.id;
    } else {
      if (!isWithin(source, outputDir)) throw new Error("Output directory must be inside the repository.");
      if (!(await lstat(outputDir)).isDirectory()) throw new Error(`Build output directory "${project.outputDir}" does not exist.`);
      const sourceRealPath = await realpath(source);
      const outputRealPath = await realpath(outputDir);
      if (!isWithin(sourceRealPath, outputRealPath)) throw new Error("Build output directory resolves outside the repository.");
      const files = await readFiles(outputRealPath);
      if (files.length === 0) throw new Error("Build output directory is empty.");
      const maxArtifactBytes = Number(process.env.MAX_ARTIFACT_BYTES ?? 512 * 1024 * 1024);
      if (!Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes <= 0) throw new Error("MAX_ARTIFACT_BYTES must be a positive safe integer.");
      let artifactBytes = 0;
      for (const file of files) {
        artifactBytes += (await lstat(file)).size;
        if (artifactBytes > maxArtifactBytes) throw new Error(`Build output exceeds the ${maxArtifactBytes}-byte artifact limit.`);
      }
      for (const file of files) {
        const relative = path.relative(outputRealPath, file).split(path.sep).join("/");
        await s3.send(new PutObjectCommand({
          Bucket: bucket,
          Key: `${deployment.id}/${relative}`,
          Body: await readFile(file),
          ContentType: mime.lookup(file) || "application/octet-stream"
        }));
      }
    }
    const portSuffix = deployProtocol === "https"
      ? ""
      : process.env.PROXY_PUBLIC_PORT ? `:${process.env.PROXY_PUBLIC_PORT}` : "";
    const [verifiedDomain] = deployment.isPreview ? [] : await db.select({ hostname: domains.hostname })
      .from(domains)
      .where(and(eq(domains.projectId, project.id), eq(domains.verified, true)))
      .limit(1);
    const url = verifiedDomain
      ? `https://${verifiedDomain.hostname}`
      : `${deployProtocol}://${project.slug}--${deployment.id.slice(0, 8)}.${domain}${portSuffix}`;
    const [ready] = await db.transaction(async (tx) => {
      const [updated] = await tx.update(deployments).set({
        status: "ready",
        artifactPath: project.deploymentMode === "static" ? deployment.id : null,
        runtimeContainerId,
        runtimePort,
        runtimePath,
        url,
        finishedAt: new Date()
      })
        .where(and(eq(deployments.id, deployment.id), eq(deployments.status, "uploading")))
        .returning({ id: deployments.id });
      if (!updated) return [undefined] as const;
      if (!deployment.isPreview) {
        await tx.update(projects).set({ activeDeploymentId: deployment.id }).where(eq(projects.id, project.id));
      }
      return [updated] as const;
    });
    if (!ready) throw new Error("Deployment state changed before activation.");
    if (runtimeContainer) keepRuntime = true;
    if (deployment.isPreview && runtimePort) {
      await redis.set(`preview:${deployment.id}:last-request`, String(Date.now()), "EX", 60 * 60 * 24);
    }
    await redis.del(`proxy:${project.id}`);
    if (runtimeContainer) {
      void streamRuntimeLogs(runtimeContainer, deployment.id, secrets)
        .catch((cause) => console.error(`Could not attach runtime logs for ${deployment.id}:`, cause));
    }
    await redis.publish(`deployment:${deployment.id}:logs`, JSON.stringify({
      type: "status",
      status: "ready",
      runtime: Boolean(runtimeContainerId),
      url
    }));
    try {
      await pruneOldDeployments(project.id);
    } catch (cause) {
      console.error(`Deployment ${deployment.id} is ready, but retention cleanup failed:`, cause);
    }
  } catch (cause) {
    const [latest] = await db.select({ status: deployments.status }).from(deployments)
      .where(eq(deployments.id, deployment.id)).limit(1);
    if (latest?.status === "canceled") {
      canceled = true;
      await deleteDeploymentArtifacts(deployment.id);
      return;
    }
    const message = cause instanceof Error ? cause.message : "Build failed for an unknown reason.";
    logChain = logChain.then(async () => {
      if (pendingBuildOutput) await log(pendingBuildOutput);
      pendingBuildOutput = "";
      await log(`\nBuild failed: ${message}\n`);
    });
    await logChain;
    if (!canceled) await transition(["building", "uploading"], "failed", { error: message.slice(0, 2000), finishedAt: new Date() });
  } finally {
    cancelSub.disconnect();
    if (pendingBuildOutput) {
      logChain = logChain.then(() => log(pendingBuildOutput));
      pendingBuildOutput = "";
    }
    await logChain;
    if (logStream) await new Promise<void>((resolve) => logStream!.end(resolve));
    if (logFile && root) {
      try {
        await s3.send(new PutObjectCommand({
          Bucket: bucket,
          Key: `${deployment.id}/logs/build.log`,
          Body: await readFile(logFile),
          ContentType: "text/plain; charset=utf-8"
        }));
      } catch (cause) {
        console.error(`Could not persist logs for deployment ${deployment.id}:`, cause);
      }
    }
    if (deployment.sourceArchivePrefix) {
      try {
        await deleteUploadedSource(deployment.sourceArchivePrefix);
        await db.update(deployments).set({ sourceArchivePrefix: null }).where(eq(deployments.id, deployment.id));
      } catch (cause) {
        console.error(`Could not remove uploaded source for deployment ${deployment.id}:`, cause);
      }
    }
    if (container) await container.remove({ force: true }).catch(() => undefined);
    if (!keepRuntime && runtimeContainer) await runtimeContainer.remove({ force: true }).catch(() => undefined);
    await redis.del(`deployment:${deployment.id}:container`);
    await redis.del(`deployment:${deployment.id}:cancel-requested`);
    if (root && !keepRuntime) await rm(root, { recursive: true, force: true });
  }
}

await mkdir(path.join(workRoot, "cache"), { recursive: true });
await ensureBucket();
const previewIdleMinutes = Number(process.env.PREVIEW_IDLE_MINUTES ?? 30);
if (!Number.isSafeInteger(previewIdleMinutes) || previewIdleMinutes < 1) {
  throw new Error("PREVIEW_IDLE_MINUTES must be a positive integer.");
}
const previewSweep = setInterval(() => {
  void sleepIdlePreviews(previewIdleMinutes).catch((cause) => console.error("Preview idle-sleep sweep failed:", cause));
}, 60_000);
previewSweep.unref();
const worker = new Worker("deployments", async (job: Job<{ deploymentId?: string; projectId?: string; prNumber?: string }>) => {
  if (job.name === "close-preview") {
    if (!job.data.projectId || !job.data.prNumber) throw new Error("Close-preview job is missing its project or PR number.");
    await closePullRequestPreviews(job.data.projectId, job.data.prNumber);
    return;
  }
  if (!job.data.deploymentId) throw new Error("Build job is missing its deployment ID.");
  if (job.name === "wake-preview") {
    await wakePreview(job.data.deploymentId);
    return;
  }
  await processDeployment(job.data.deploymentId);
}, { connection: redis, concurrency: 2, lockDuration: 12 * 60 * 1000 });
worker.on("failed", (job, cause) => console.error(`Job ${job?.id ?? "unknown"} failed:`, cause));
console.info("Mini Vercel build worker is ready.");

process.on("SIGTERM", async () => {
  clearInterval(previewSweep);
  await worker.close();
  await queue.close();
  redis.disconnect();
});
