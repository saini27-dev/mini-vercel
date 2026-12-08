#!/usr/bin/env node

import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

type CliConfig = { token: string; apiUrl: string };
const apiUrl = (process.env.MINIVERCEL_API_URL ?? "http://localhost:4000/api/v1").replace(/\/+$/, "");
const configDirectory = process.env.APPDATA
  ? path.join(process.env.APPDATA, "mini-vercel")
  : path.join(homedir(), ".config", "mini-vercel");
const configFile = path.join(configDirectory, "config.json");

async function loadConfig(): Promise<CliConfig> {
  try {
    return JSON.parse(await readFile(configFile, "utf8")) as CliConfig;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Not logged in. Create a CLI token in the Mini Vercel dashboard and run `minivercel login <token>`.");
    }
    throw cause;
  }
}

async function request<T>(config: CliConfig, endpoint: string, init?: RequestInit): Promise<T> {
  const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
  const response = await fetch(`${config.apiUrl}${endpoint}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(init?.body && !isFormData ? { "Content-Type": "application/json" } : {}),
      ...init?.headers
    }
  });
  const body = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? `API request failed with HTTP ${response.status}.`);
  return body;
}

function showHelp() {
  console.log([
    "Mini Vercel CLI",
    "",
    "Usage:",
    "  minivercel login <token>",
    "  minivercel logout",
    "  minivercel projects",
    "  mini-vercel deploy <project-id> [directory]",
    "",
    "Deploys upload the current directory (or the optional directory) to the selected project.",
    "Set MINIVERCEL_API_URL to target a non-local API."
  ].join("\n"));
}

const excludedDirectories = new Set([".git", ".next", ".vercel", "build", "coverage", "dist", "node_modules"]);

type SourceUpload = { files: Array<{ path: string; content: Buffer }>; totalBytes: number };
const maxUploadBytes = 100 * 1024 * 1024;
const maxUploadFiles = 10_000;

async function collectSourceFiles(directory: string, root: string, result: SourceUpload = { files: [], totalBytes: 0 }): Promise<SourceUpload> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || excludedDirectories.has(entry.name)) continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectSourceFiles(absolutePath, root, result);
      continue;
    }
    if (!entry.isFile() || entry.name.toLowerCase() === ".env" || entry.name.toLowerCase().startsWith(".env.")) continue;
    const stat = await lstat(absolutePath);
    if (!stat.isFile()) continue;
    if (result.files.length >= maxUploadFiles) throw new Error(`Local deploys are limited to ${maxUploadFiles.toLocaleString()} files.`);
    result.totalBytes += stat.size;
    if (result.totalBytes > maxUploadBytes) throw new Error("Local deploys are limited to 100 MiB of source files.");
    const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
    result.files.push({ path: relativePath, content: await readFile(absolutePath) });
  }
  return result;
}

async function uploadLocalProject(config: CliConfig, projectId: string, directoryArgument?: string) {
  const directory = await realpath(path.resolve(directoryArgument ?? process.cwd()));
  const stat = await lstat(directory);
  if (!stat.isDirectory()) throw new Error("The deployment path must be a directory.");
  const upload = await collectSourceFiles(directory, directory);
  if (!upload.files.length) throw new Error("No deployable source files were found in this directory.");
  const form = new FormData();
  for (const file of upload.files) {
    form.append(`file:${file.path}`, new Blob([new Uint8Array(file.content)]), "source");
  }
  const result = await request<{ deployment: { id: string; status: string } }>(
    config,
    `/projects/${encodeURIComponent(projectId)}/deployments/upload`,
    { method: "POST", body: form }
  );
  console.log(`Uploaded ${upload.files.length} files (${(upload.totalBytes / 1024 / 1024).toFixed(2)} MiB).`);
  console.log(`Deployment ${result.deployment.id} queued (${result.deployment.status}).`);
}

async function main(args: string[]) {
  const [command, value, directory] = args;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    showHelp();
    return;
  }
  if (command === "login") {
    const token = value?.trim();
    if (!token?.startsWith("mv_")) throw new Error("Provide the CLI token generated in the dashboard.");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(configFile, JSON.stringify({ token, apiUrl }, null, 2), { mode: 0o600 });
    console.log("CLI token saved locally.");
    return;
  }
  if (command === "logout") {
    await rm(configFile, { force: true });
    console.log("CLI credentials removed.");
    return;
  }
  const config = await loadConfig();
  if (command === "projects") {
    const result = await request<{ projects: Array<{ id: string; name: string; slug: string; repoFullName: string }> }>(config, "/projects");
    for (const project of result.projects) console.log(`${project.name}\t${project.id}\t${project.repoFullName}\t${project.slug}`);
    return;
  }
  if (command === "deploy") {
    if (!value) throw new Error("Usage: minivercel deploy <project-id>");
    await uploadLocalProject(config, value, directory);
    return;
  }
  throw new Error(`Unknown command "${command}". Run minivercel --help for usage.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((cause: unknown) => {
    console.error(cause instanceof Error ? cause.message : "CLI command failed.");
    process.exitCode = 1;
  });
}
