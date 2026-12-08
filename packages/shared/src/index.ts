import { z } from "zod";

export const projectSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, numbers, and single hyphens.");

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(80),
  repoProvider: z.enum(["github", "gitlab"]).default("github"),
  repoFullName: z.string().regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/),
  workspaceId: z.string().uuid().optional(),
  branch: z.string().trim().min(1).max(255).default("main"),
  buildCommand: z.string().trim().min(1).max(500).default("npm run build"),
  outputDir: z.string().trim().min(1).max(255).default("dist"),
  framework: z.string().trim().max(80).default("Other"),
  deploymentMode: z.enum(["static", "ssr"]).default("static")
});

export const updateProjectSchema = createProjectSchema.partial();

export const deploymentStatusSchema = z.enum([
  "queued",
  "building",
  "uploading",
  "ready",
  "failed",
  "canceled"
]);

export const envVarSchema = z.object({
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128),
  value: z.string().max(16_384).regex(/^[^\r\n]*$/, "Environment values must be single-line."),
  target: z.enum(["production", "preview"]).default("production")
});

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type DeploymentStatus = z.infer<typeof deploymentStatusSchema>;
