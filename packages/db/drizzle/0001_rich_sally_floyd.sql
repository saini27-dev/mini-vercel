DROP INDEX "domains_hostname_idx";--> statement-breakpoint
DROP INDEX "deployments_project_created_idx";--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_active_deployment_id_deployments_id_fk" FOREIGN KEY ("active_deployment_id") REFERENCES "public"."deployments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deployments_project_created_idx" ON "deployments" USING btree ("project_id","created_at" DESC NULLS LAST);