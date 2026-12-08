import {
  boolean,
  index,
  integer,
  type AnyPgColumn,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  uniqueIndex
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  githubId: text("github_id").notNull().unique(),
  username: text("username").notNull(),
  avatarUrl: text("avatar_url"),
  accessTokenEncrypted: text("access_token_encrypted").notNull(),
  accessTokenIv: text("access_token_iv").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
});

export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
}, (table) => [index("sessions_user_id_idx").on(table.userId)]);

export const workspaces = pgTable("workspaces", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  ownerId: uuid("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
});

export const workspaceMembers = pgTable("workspace_members", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("member"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => [
  uniqueIndex("workspace_members_workspace_user_unique").on(table.workspaceId, table.userId),
  index("workspace_members_user_idx").on(table.userId)
]);

export const workspaceInvites = pgTable("workspace_invites", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  githubId: text("github_id").notNull(),
  role: text("role").notNull().default("member"),
  invitedBy: uuid("invited_by").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true })
}, (table) => [
  uniqueIndex("workspace_invites_workspace_github_unique").on(table.workspaceId, table.githubId),
  index("workspace_invites_github_idx").on(table.githubId)
]);

export const cliTokens = pgTable("cli_tokens", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull().default("CLI"),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true })
}, (table) => [index("cli_tokens_user_idx").on(table.userId)]);

export const projects = pgTable("projects", {
  id: uuid("id").defaultRandom().primaryKey(),
  ownerId: uuid("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  repoProvider: text("repo_provider").notNull().default("github"),
  repoFullName: text("repo_full_name").notNull(),
  branch: text("branch").notNull().default("main"),
  buildCommand: text("build_command").notNull().default("npm run build"),
  outputDir: text("output_dir").notNull().default("dist"),
  framework: text("framework").notNull().default("Other"),
  deploymentMode: text("deployment_mode").notNull().default("static"),
  activeDeploymentId: uuid("active_deployment_id").references((): AnyPgColumn => deployments.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => [
  uniqueIndex("projects_slug_unique").on(table.slug),
  index("projects_owner_id_idx").on(table.ownerId)
]);

export const deployments = pgTable("deployments", {
  id: uuid("id").defaultRandom().primaryKey(),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  commitSha: text("commit_sha").notNull(),
  commitMessage: text("commit_message"),
  sourceRepoFullName: text("source_repo_full_name"),
  sourceArchivePrefix: text("source_archive_prefix"),
  branch: text("branch").notNull(),
  status: text("status").notNull().default("queued"),
  isPreview: boolean("is_preview").notNull().default(false),
  previewState: text("preview_state").notNull().default("open"),
  prNumber: text("pr_number"),
  url: text("url"),
  artifactPath: text("artifact_path"),
  runtimeContainerId: text("runtime_container_id"),
  runtimePort: integer("runtime_port"),
  runtimePath: text("runtime_path"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => [
  index("deployments_project_created_idx").on(table.projectId, table.createdAt.desc()),
  index("deployments_status_idx").on(table.status)
]);

export const envVars = pgTable("env_vars", {
  id: uuid("id").defaultRandom().primaryKey(),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  valueEncrypted: text("value_encrypted").notNull(),
  iv: text("iv").notNull(),
  target: text("target").notNull().default("production")
}, (table) => [uniqueIndex("env_vars_project_key_target_unique").on(table.projectId, table.key, table.target)]);

export const domains = pgTable("domains", {
  id: uuid("id").defaultRandom().primaryKey(),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  hostname: text("hostname").notNull().unique(),
  verificationToken: text("verification_token").notNull(),
  verified: boolean("verified").notNull().default(false),
  sslStatus: text("ssl_status").notNull().default("pending")
});

export const webhookEvents = pgTable("webhook_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  deliveryId: text("delivery_id").notNull().unique(),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true })
});
