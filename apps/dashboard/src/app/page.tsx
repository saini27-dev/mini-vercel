"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

const api = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api/v1";
const deployProtocol = process.env.NEXT_PUBLIC_DEPLOY_PROTOCOL === "https" ? "https" : "http";
type User = { id: string; username: string; avatarUrl: string | null };
type Project = { id: string; name: string; slug: string; repoProvider: "github" | "gitlab"; repoFullName: string; branch: string; activeDeploymentId: string | null; framework: string; deploymentMode: "static" | "ssr"; workspaceId: string | null; workspaceRole: string | null; canManageSettings: boolean };
type Deployment = { id: string; status: string; commitSha: string; commitMessage: string | null; url: string | null; createdAt: string; isPreview: boolean; prNumber: string | null; previewState: string };
type Repository = { fullName: string; defaultBranch: string; private: boolean };
type Workspace = { id: string; name: string; slug: string; role: "owner" | "member" };
type Analytics = {
  totals: { requests: number; bytes: number; errors: number };
  statusCodes: { "2xx": number; "3xx": number; "4xx": number; "5xx": number };
  topPaths: Array<{ path: string; requests: number }>;
};

function csrfToken() {
  return document.cookie.split("; ").find((cookie) => cookie.startsWith("mini_csrf="))?.split("=")[1] ?? "";
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${api}${path}`, {
    ...init,
    credentials: "include",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.method && init.method !== "GET" ? { "X-CSRF-Token": csrfToken() } : {}),
      ...init?.headers
    }
  });
  const body = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? "Request failed.");
  return body;
}

export default function Home() {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [repoProvider, setRepoProvider] = useState<"github" | "gitlab">("github");
  const [selectedRepo, setSelectedRepo] = useState("");
  const [gitlabRepo, setGitlabRepo] = useState("");
  const [gitlabBranch, setGitlabBranch] = useState("main");
  const [name, setName] = useState("");
  const [selectedWorkspace, setSelectedWorkspace] = useState("");
  const [deploymentMode, setDeploymentMode] = useState<"static" | "ssr">("static");
  const [framework, setFramework] = useState("Other");
  const [activeDeployment, setActiveDeployment] = useState<string | null>(null);
  const [settingsProject, setSettingsProject] = useState<Project | null>(null);
  const [teamsOpen, setTeamsOpen] = useState(false);
  const [cliOpen, setCliOpen] = useState(false);
  const [logs, setLogs] = useState("");
  const me = useQuery({ queryKey: ["me"], queryFn: () => request<{ user: User | null }>("/me"), retry: false });
  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: () => request<{ projects: Project[] }>("/projects"),
    enabled: Boolean(me.data?.user),
    refetchInterval: 10_000
  });
  const workspacesQuery = useQuery({
    queryKey: ["workspaces"],
    queryFn: () => request<{ workspaces: Workspace[] }>("/workspaces"),
    enabled: Boolean(me.data?.user)
  });
  const repos = useQuery({
    queryKey: ["repos"],
    queryFn: () => request<{ repos: Repository[] }>("/repos"),
    enabled: creating && repoProvider === "github" && Boolean(me.data?.user)
  });
  const deploymentsQuery = useQuery({
    queryKey: ["deployments", activeDeployment],
    queryFn: () => request<{ deployments: Deployment[] }>(`/projects/${activeDeployment}/deployments`),
    enabled: Boolean(activeDeployment),
    refetchInterval: 3000
  });
  const deployment = deploymentsQuery.data?.deployments?.[0];
  const handleProjectDeleted = (projectId: string) => {
    queryClient.setQueryData<{ projects: Project[] }>(["projects"], (current) =>
      current ? { projects: current.projects.filter((project) => project.id !== projectId) } : current
    );
    queryClient.removeQueries({ predicate: (query) => query.queryKey.some((key) => key === projectId) });
    if (activeDeployment === projectId) setActiveDeployment(null);
    if (settingsProject?.id === projectId) setSettingsProject(null);
  };
  const createProject = useMutation({
    mutationFn: () => {
      const repo = repos.data?.repos.find((item) => item.fullName === selectedRepo);
      const repoFullName = repoProvider === "github" ? repo?.fullName : gitlabRepo.trim();
      const branch = repoProvider === "github" ? repo?.defaultBranch : gitlabBranch.trim();
      if (!repoFullName || !branch) throw new Error("Select or enter a repository and branch.");
      return request<{ project: Project }>("/projects", {
        method: "POST",
        body: JSON.stringify({
          name: name || repoFullName.split("/").pop() || "project",
          repoProvider,
          repoFullName,
          branch,
          workspaceId: selectedWorkspace || undefined,
          framework: deploymentMode === "ssr" ? "Next.js" : framework,
          deploymentMode
        })
      });
    },
    onSuccess: () => {
      setCreating(false);
      setName("");
      setRepoProvider("github");
      setSelectedRepo("");
      setGitlabRepo("");
      setGitlabBranch("main");
      setSelectedWorkspace("");
      setDeploymentMode("static");
      setFramework("Other");
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
    }
  });
  const logout = useMutation({
    mutationFn: () => request("/auth/logout", { method: "POST", body: "{}" }),
    onSuccess: () => {
      queryClient.setQueryData(["me"], { user: null });
      setActiveDeployment(null);
      setCreating(false);
      setSettingsProject(null);
      setTeamsOpen(false);
      setCliOpen(false);
      setLogs("");
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== "me" });
    }
  });
  const errorMessage = useMemo(() => {
    if (me.error) return me.error.message;
    if (projectsQuery.error) return projectsQuery.error.message;
    if (createProject.error) return createProject.error.message;
    if (logout.error) return logout.error.message;
    return null;
  }, [createProject.error, logout.error, me.error, projectsQuery.error]);

  const deploymentId = deployment?.id;
  useEffect(() => {
    if (!activeDeployment || !deploymentId) return;
    const events = new EventSource(`${api}/deployments/${deploymentId}/logs`, { withCredentials: true });
    events.addEventListener("log", (event) => {
      const item = JSON.parse((event as MessageEvent<string>).data) as { line: string };
      setLogs((current) => `${current}${item.line}`);
    });
    events.addEventListener("status", (event) => {
      const item = JSON.parse((event as MessageEvent<string>).data) as { status: string; runtime?: boolean };
      if (["failed", "canceled"].includes(item.status) || (item.status === "ready" && item.runtime !== true)) {
        events.close();
      }
      if (["ready", "failed", "canceled"].includes(item.status)) {
        void queryClient.invalidateQueries({ queryKey: ["deployments", activeDeployment] });
        void queryClient.invalidateQueries({ queryKey: ["projects"] });
      }
    });
    return () => events.close();
  }, [activeDeployment, deploymentId, queryClient]);

  if (me.isPending) return <main className="shell"><p className="subtle">Loading Mini Vercel…</p></main>;
  if (!me.data?.user) {
    return <main className="shell">
      <header className="topbar"><div className="brand"><span className="mark">▲</span> mini vercel</div><span className="eyebrow">Self-hosted deploys</span></header>
      <section>
        <p className="eyebrow" style={{ marginTop: 64 }}>Ship from GitHub or GitLab</p>
        <h1>Your code, live in a minute.</h1>
        <p className="subtle" style={{ maxWidth: 520 }}>Connect a repository, build it in an isolated container, and publish every deploy to its own URL.</p>
        {errorMessage && <div className="notice error">{errorMessage}</div>}
        <a className="button primary auth-cta" href={`${api}/auth/github`}>Continue with GitHub</a>
        <p className="subtle" style={{ fontSize: 12, marginTop: 20 }}>Configure GitHub OAuth in your local .env file to enable sign-in.</p>
      </section>
    </main>;
  }

  return <main className="shell">
    <header className="topbar">
      <div className="brand"><span className="mark">▲</span> mini vercel</div>
      <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
        <span className="subtle">@{me.data.user.username}</span>
        <button className="button" onClick={() => setTeamsOpen(true)}>Teams</button>
        <button className="button" onClick={() => setCliOpen(true)}>CLI token</button>
        <button className="button" onClick={() => logout.mutate()} disabled={logout.isPending}>Sign out</button>
      </div>
    </header>
    <p className="eyebrow" style={{ marginTop: 42 }}>Workspace</p>
    <h1>Projects</h1>
    <p className="subtle">Connect a GitHub or GitLab repository and deploy your site. Track production health, previews, logs, and traffic from each project.</p>
    {errorMessage && <div className="notice error">{errorMessage}</div>}
    <div className="toolbar">
      <button className="button primary" onClick={() => setCreating(true)}>＋ New project</button>
      <span className="subtle">{projectsQuery.data?.projects.length ?? 0} projects</span>
    </div>
    {projectsQuery.isPending ? <p className="subtle">Loading projects…</p> : projectsQuery.data?.projects.length ? projectsQuery.data.projects.map((project) => (
      <ProjectCard
        key={project.id}
        project={project}
        onDeployments={() => { setActiveDeployment(project.id); setLogs(""); }}
        onSettings={() => setSettingsProject(project)}
        onDeleted={() => handleProjectDeleted(project.id)}
      />
    )) : <section className="card empty"><div className="mark" style={{ margin: "0 auto 18px" }}>↗</div><strong>No projects yet</strong><p className="subtle">Import your first repository to get started.</p><button className="button primary" onClick={() => setCreating(true)}>Import a repository</button></section>}

    {creating && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setCreating(false); }}>
      <section className="modal">
        <p className="eyebrow">New project</p><h2 style={{ marginTop: 8 }}>Import a repository</h2>
        <label className="field">Git provider
          <select value={repoProvider} onChange={(event) => {
            setRepoProvider(event.target.value as "github" | "gitlab");
            setSelectedRepo("");
          }}>
            <option value="github">GitHub</option>
            <option value="gitlab">GitLab</option>
          </select>
        </label>
        {repoProvider === "github" && repos.isPending ? <p className="subtle">Loading GitHub repositories…</p> : <>
          {repoProvider === "github" ? <label className="field">Repository
            <select value={selectedRepo} onChange={(event) => { setSelectedRepo(event.target.value); setName(event.target.value.split("/").pop() ?? ""); }}>
              <option value="">Select a repository</option>
              {repos.data?.repos.map((repo) => <option key={repo.fullName} value={repo.fullName}>{repo.fullName}{repo.private ? " · private" : ""}</option>)}
            </select>
          </label> : <>
            <label className="field">GitLab project path<input value={gitlabRepo} onChange={(event) => { setGitlabRepo(event.target.value); setName(event.target.value.split("/").pop() ?? ""); }} placeholder="group/subgroup/project" /></label>
            <label className="field">Branch<input value={gitlabBranch} onChange={(event) => setGitlabBranch(event.target.value)} placeholder="main" /></label>
            <p className="subtle">Public GitLab projects work without a token. Set GITLAB_TOKEN for private repositories.</p>
          </>}
          <label className="field">Project name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="my-app" /></label>
          <label className="field">Workspace
            <select value={selectedWorkspace} onChange={(event) => setSelectedWorkspace(event.target.value)}>
              <option value="">Personal</option>
              {workspacesQuery.data?.workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name} · {workspace.role}</option>)}
            </select>
          </label>
          <label className="field">Deploy as
            <select value={deploymentMode} onChange={(event) => {
              const mode = event.target.value as "static" | "ssr";
              setDeploymentMode(mode);
              if (mode === "ssr") setFramework("Next.js");
            }}>
              <option value="static">Static site</option>
              <option value="ssr">Next.js SSR container</option>
            </select>
          </label>
          {deploymentMode === "static" && <label className="field">Framework
            <select value={framework} onChange={(event) => setFramework(event.target.value)}>
              <option>Other</option><option>Vite</option><option>Next.js</option>
            </select>
          </label>}
          {deploymentMode === "ssr" && <p className="subtle">SSR mode only works with a repository that depends on Next.js and includes a Next.js production build. Deploy Vite and other frontend apps as static sites.</p>}
          <p className="subtle">On import, Mini Vercel detects Vite as Static and Next.js as SSR from the repository root package.json. The selected values are used if the framework cannot be identified.</p>
          {createProject.error && <div className="notice error">{createProject.error.message}</div>}
          <div className="actions"><button className="button" onClick={() => setCreating(false)}>Cancel</button><button className="button primary" disabled={repoProvider === "github" ? !selectedRepo || createProject.isPending : !gitlabRepo.trim() || createProject.isPending} onClick={() => createProject.mutate()}>{createProject.isPending ? "Creating…" : "Create project"}</button></div>
        </>}
        {repos.error && <div className="notice error">{repos.error.message}</div>}
      </section>
    </div>}
    {activeDeployment && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setActiveDeployment(null); }}>
      <section className="modal" style={{ width: "min(760px, 100%)" }}>
        <div className="project-head"><div><p className="eyebrow">Deployments</p><h2 style={{ margin: "8px 0" }}>{projectsQuery.data?.projects.find((item) => item.id === activeDeployment)?.name}</h2></div><button className="button" onClick={() => setActiveDeployment(null)}>Close</button></div>
        {deploymentsQuery.data?.deployments.map((item) => <div key={item.id} className="project" style={{ padding: 12, marginTop: 12 }}>
          <div className="project-head"><div className="project-badges"><span className="pill">{item.status}</span>{item.isPreview && <span className="pill preview">Preview · {projectPreviewLabel(item.prNumber)}</span>}{item.isPreview && item.previewState === "sleeping" && <span className="pill sleeping">Sleeping</span>}</div><DeploymentActions projectId={activeDeployment} deployment={item} /></div>
          <p className="repo">{item.commitSha.slice(0, 7)} · {item.commitMessage ?? "Deployment"} · {new Date(item.createdAt).toLocaleString()}</p>
          {item.url && <a className="subtle" href={publicDeploymentUrl(item.url)} target="_blank" rel="noreferrer">{publicDeploymentUrl(item.url)}</a>}
        </div>)}
        {deployment && <pre className="log-window">{logs || "Waiting for build output…"}</pre>}
      </section>
    </div>}
    {settingsProject && <ProjectSettings project={settingsProject} onClose={() => setSettingsProject(null)} />}
    {teamsOpen && <TeamsPanel onClose={() => setTeamsOpen(false)} />}
    {cliOpen && <CliTokenPanel onClose={() => setCliOpen(false)} />}
  </main>;
}

function ProjectCard({ project, onDeployments, onSettings, onDeleted }: { project: Project; onDeployments: () => void; onSettings: () => void; onDeleted: () => void }) {
  const client = useQueryClient();
  const [showAnalytics, setShowAnalytics] = useState(false);
  const [showWebhookSetup, setShowWebhookSetup] = useState(false);
  const remove = useMutation({
    mutationFn: () => request(`/projects/${project.id}`, { method: "DELETE" }),
    onSuccess: () => {
      onDeleted();
      void client.invalidateQueries({ queryKey: ["projects"] });
    }
  });
  const deploy = useMutation({
    mutationFn: () => request<{ deployment: Deployment }>(`/projects/${project.id}/deployments`, { method: "POST", body: "{}" }),
    onSuccess: () => { onDeployments(); void client.invalidateQueries({ queryKey: ["deployments", project.id] }); }
  });
  const analytics = useQuery({
    queryKey: ["analytics", project.id],
    queryFn: () => request<Analytics>(`/projects/${project.id}/analytics?days=30`),
    enabled: showAnalytics
  });
  const activeDeploymentQuery = useQuery({
    queryKey: ["deployment", project.activeDeploymentId],
    queryFn: () => request<{ deployment: Deployment }>(`/deployments/${project.activeDeploymentId}`),
    enabled: Boolean(project.activeDeploymentId)
  });
  const activeDeployment = activeDeploymentQuery.data?.deployment;
  const domainsQuery = useQuery({
    queryKey: ["domains", project.id],
    queryFn: () => request<{ domains: Array<{ hostname: string; verified: boolean }> }>(`/projects/${project.id}/domains`)
  });
  const verifiedDomain = domainsQuery.data?.domains.find((item) => item.verified)?.hostname;
  const visitSiteUrl = verifiedDomain
    ? `https://${verifiedDomain}`
    : `${deployProtocol}://${project.slug}.${process.env.NEXT_PUBLIC_DEPLOY_DOMAIN ?? "127-0-0-1.sslip.io"}${deployProtocol === "https" ? "" : process.env.NEXT_PUBLIC_DEPLOY_PORT ? `:${process.env.NEXT_PUBLIC_DEPLOY_PORT}` : ""}`;
  const activeSiteUrl = activeDeployment?.status === "ready" && activeDeployment.url
    ? publicDeploymentUrl(activeDeployment.url)
    : visitSiteUrl;
  const webhookEndpoint = `${api}/webhooks/${project.repoProvider}`;
  const deleteProject = () => {
    if (window.confirm(`Delete "${project.name}" and its deployment history? This cannot be undone.`)) {
      remove.mutate();
    }
  };
  return <article className="card project">
    <div className="project-head"><div><div className="project-name">{project.name}</div><div className="repo">{project.repoFullName} · {project.branch}</div></div><div className="project-badges"><span className="pill provider">{project.repoProvider}</span><span className="pill">{project.deploymentMode === "ssr" ? "Next.js SSR" : "Static site"}</span></div></div>
    <div className="production-summary">
      <div><span className="summary-label">Production</span><span className={`status-dot ${activeDeployment?.status === "ready" ? "ready" : ""}`} />{activeDeploymentQuery.isPending ? "Checking…" : activeDeployment ? activeDeployment.status : "No deployment yet"}</div>
      {activeDeployment?.url && <a className="subtle" href={activeSiteUrl} target="_blank" rel="noreferrer">Live deployment ↗</a>}
      {!activeDeployment?.url && activeDeployment?.status === "ready" && <a className="subtle" href={visitSiteUrl} target="_blank" rel="noreferrer">Visit production ↗</a>}
    </div>
    <div className="actions"><button className="button primary" disabled={deploy.isPending || remove.isPending} onClick={() => deploy.mutate()}>{deploy.isPending ? "Queueing…" : "Deploy"}</button><button className="button" onClick={onDeployments}>Deployments &amp; live logs</button><button className="button" onClick={() => setShowAnalytics((current) => !current)}>{showAnalytics ? "Hide analytics" : "Traffic analytics · 30 days"}</button><button className="button" onClick={() => setShowWebhookSetup((current) => !current)}>{showWebhookSetup ? "Hide webhook setup" : "Auto-deploy webhook"}</button>{project.canManageSettings && <><button className="button" onClick={onSettings}>Settings</button><button className="button" disabled={remove.isPending} onClick={deleteProject}>{remove.isPending ? "Deleting…" : "Delete project"}</button></>}{activeDeployment?.status === "ready" ? <a className="button" href={activeSiteUrl} target="_blank" rel="noreferrer">Visit site ↗</a> : <button className="button" disabled>Visit site ↗</button>}</div>
    {deploy.error && <div className="notice error">{deploy.error.message}</div>}
    {remove.error && <div className="notice error">{remove.error.message}</div>}
    {showWebhookSetup && <div className="feature-panel">
      <strong>Push and {project.repoProvider === "github" ? "pull request" : "merge request"} auto-deploy</strong>
      <p className="subtle">Add this URL as a repository webhook. Use the {project.repoProvider === "github" ? "GITHUB_WEBHOOK_SECRET" : "GITLAB_WEBHOOK_SECRET"} configured on your API server. Select push and {project.repoProvider === "github" ? "pull request" : "merge request"} events.</p>
      <code className="webhook-url">{webhookEndpoint}</code>
    </div>}
    {showAnalytics && <div className="metrics-grid" aria-live="polite">
      {analytics.isPending ? <p className="subtle">Loading traffic analytics…</p> : analytics.error ? <p className="notice error">{analytics.error.message}</p> : analytics.data && <>
        <div className="metric"><strong>{analytics.data.totals.requests.toLocaleString()}</strong><span>Requests · 30 days</span></div>
        <div className="metric"><strong>{(analytics.data.totals.bytes / 1024 / 1024).toFixed(2)} MiB</strong><span>Bandwidth</span></div>
        <div className="metric"><strong>{analytics.data.totals.errors.toLocaleString()}</strong><span>Errors</span></div>
        <div className="metric"><strong>{analytics.data.statusCodes["2xx"].toLocaleString()}</strong><span>Successful requests</span></div>
        <div className="metric-detail">Status: {Object.entries(analytics.data.statusCodes).map(([code, count]) => `${code} ${count.toLocaleString()}`).join(" · ")}</div>
        {analytics.data.topPaths.length > 0 && <div className="metric-detail">Top paths: {analytics.data.topPaths.map((item) => `${item.path} (${item.requests.toLocaleString()})`).join(" · ")}</div>}
      </>}
    </div>}
  </article>;
}

function publicDeploymentUrl(value: string) {
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();
  if (deployProtocol !== "https" || hostname === "localhost" || hostname === "127.0.0.1" ||
    hostname.endsWith(".localhost") || hostname.endsWith(".127-0-0-1.sslip.io")) return value;
  url.protocol = "https:";
  url.port = "";
  return url.toString();
}

function projectPreviewLabel(prNumber: string | null) {
  return prNumber ? `#${prNumber}` : "deployment";
}

function DeploymentActions({ projectId, deployment }: { projectId: string; deployment: Deployment }) {
  const client = useQueryClient();
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["deployments", projectId] });
    void client.invalidateQueries({ queryKey: ["projects"] });
  };
  const rollback = useMutation({
    mutationFn: () => request(`/projects/${projectId}/rollback`, {
      method: "POST",
      body: JSON.stringify({ deploymentId: deployment.id })
    }),
    onSuccess: refresh
  });
  const cancel = useMutation({
    mutationFn: () => request(`/deployments/${deployment.id}/cancel`, { method: "POST", body: "{}" }),
    onSuccess: refresh
  });
  return <div className="actions" style={{ margin: 0 }}>
    {deployment.status === "ready" && <button className="button" disabled={rollback.isPending} onClick={() => rollback.mutate()}>{rollback.isPending ? "Rolling back…" : "Rollback"}</button>}
    {["queued", "building"].includes(deployment.status) && <button className="button" disabled={cancel.isPending} onClick={() => cancel.mutate()}>{cancel.isPending ? "Canceling…" : "Cancel build"}</button>}
    {(rollback.error || cancel.error) && <span className="subtle">{rollback.error?.message ?? cancel.error?.message}</span>}
  </div>;
}

function ProjectSettings({ project, onClose }: { project: Project; onClose: () => void }) {
  const client = useQueryClient();
  const [framework, setFramework] = useState(project.framework);
  const [deploymentMode, setDeploymentMode] = useState(project.deploymentMode);
  const [hostname, setHostname] = useState("");
  const [envKey, setEnvKey] = useState("");
  const [envValue, setEnvValue] = useState("");
  const [target, setTarget] = useState<"production" | "preview">("production");
  const domainsQuery = useQuery({
    queryKey: ["domains", project.id],
    queryFn: () => request<{ domains: Array<{ id: string; hostname: string; verificationToken: string; verified: boolean; sslStatus: string }> }>(`/projects/${project.id}/domains`)
  });
  const envQuery = useQuery({
    queryKey: ["env", project.id],
    queryFn: () => request<{ env: Array<{ id: string; key: string; target: string }> }>(`/projects/${project.id}/env`)
  });
  const updateBuildSettings = useMutation({
    mutationFn: () => request(`/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({ framework, deploymentMode })
    }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    }
  });
  const addDomain = useMutation({
    mutationFn: () => request(`/projects/${project.id}/domains`, { method: "POST", body: JSON.stringify({ hostname }) }),
    onSuccess: () => { setHostname(""); void client.invalidateQueries({ queryKey: ["domains", project.id] }); }
  });
  const verifyDomain = useMutation({
    mutationFn: (id: string) => request(`/projects/${project.id}/domains/${id}/verify`, { method: "POST", body: "{}" }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ["domains", project.id] }); }
  });
  const removeDomain = useMutation({
    mutationFn: (id: string) => request(`/projects/${project.id}/domains/${id}`, { method: "DELETE" }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ["domains", project.id] }); }
  });
  const saveEnv = useMutation({
    mutationFn: () => request(`/projects/${project.id}/env`, { method: "PUT", body: JSON.stringify({ key: envKey, value: envValue, target }) }),
    onSuccess: () => { setEnvKey(""); setEnvValue(""); void client.invalidateQueries({ queryKey: ["env", project.id] }); }
  });
  const removeEnv = useMutation({
    mutationFn: (item: { key: string; target: string }) => request(`/projects/${project.id}/env/${encodeURIComponent(item.key)}?target=${encodeURIComponent(item.target)}`, { method: "DELETE" }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ["env", project.id] }); }
  });
  const errorMessage = addDomain.error?.message ?? verifyDomain.error?.message ?? removeDomain.error?.message ?? saveEnv.error?.message ?? removeEnv.error?.message;
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal" style={{ width: "min(760px, 100%)", maxHeight: "90vh", overflow: "auto" }}>
      <div className="project-head"><div><p className="eyebrow">Project settings</p><h2 style={{ margin: "8px 0" }}>{project.name}</h2></div><button className="button" onClick={onClose}>Close</button></div>
      {errorMessage && <div className="notice error">{errorMessage}</div>}
      <h3>Build and deployment</h3>
      <label className="field">Deployment mode
        <select value={deploymentMode} onChange={(event) => setDeploymentMode(event.target.value as "static" | "ssr")}>
          <option value="static">Static site</option>
          <option value="ssr">Next.js SSR</option>
        </select>
      </label>
      <label className="field">Framework
        <select value={framework} onChange={(event) => setFramework(event.target.value)}>
          <option>Other</option><option>Vite</option><option>Next.js</option>
        </select>
      </label>
      <p className="subtle">Use Next.js SSR only for a Next.js app. Vite apps should use Static site and publish their build output.</p>
      {updateBuildSettings.error && <div className="notice error">{updateBuildSettings.error.message}</div>}
      <button className="button primary" disabled={updateBuildSettings.isPending || (deploymentMode === "ssr" && framework !== "Next.js")} onClick={() => updateBuildSettings.mutate()}>
        {updateBuildSettings.isPending ? "Saving…" : "Save build settings"}
      </button>
      <h3>Environment variables</h3>
      <form className="actions" onSubmit={(event) => { event.preventDefault(); saveEnv.mutate(); }}>
        <input aria-label="Variable key" placeholder="API_KEY" value={envKey} onChange={(event) => setEnvKey(event.target.value)} />
        <input aria-label="Variable value" placeholder="Secret value" value={envValue} onChange={(event) => setEnvValue(event.target.value)} />
        <select aria-label="Variable target" value={target} onChange={(event) => setTarget(event.target.value as "production" | "preview")}><option value="production">Production</option><option value="preview">Preview</option></select>
        <button className="button primary" disabled={saveEnv.isPending || !envKey || !envValue}>{saveEnv.isPending ? "Saving…" : "Save variable"}</button>
      </form>
      {envQuery.data?.env.map((item) => <div key={item.id} className="project-head repo" style={{ padding: "8px 0" }}><span>{item.key} · {item.target}</span><button className="button" onClick={() => removeEnv.mutate(item)}>Remove</button></div>)}

      <h3 style={{ marginTop: 28 }}>Custom domains</h3>
      <form className="actions" onSubmit={(event) => { event.preventDefault(); addDomain.mutate(); }}>
        <input aria-label="Custom domain" placeholder="www.example.com" value={hostname} onChange={(event) => setHostname(event.target.value)} />
        <button className="button primary" disabled={addDomain.isPending || !hostname}>{addDomain.isPending ? "Adding…" : "Add domain"}</button>
      </form>
      {domainsQuery.data?.domains.map((item) => <div key={item.id} className="project" style={{ padding: 12, marginTop: 8 }}>
        <div className="project-head"><span>{item.hostname} · {item.verified ? `Verified / TLS ${item.sslStatus}` : "Awaiting DNS verification"}</span><div className="actions" style={{ margin: 0 }}>
          {!item.verified && <button className="button" onClick={() => verifyDomain.mutate(item.id)}>Verify DNS</button>}
          <button className="button" onClick={() => removeDomain.mutate(item.id)}>Remove</button>
        </div></div>
        {!item.verified && <p className="repo">Add TXT record <code>_mini-vercel.{item.hostname}</code> with value <code>{item.verificationToken}</code>, then verify. Point the domain to this server and enable Caddy for automatic TLS.</p>}
      </div>)}
      <p className="subtle" style={{ fontSize: 12 }}>Environment values are write-only. Preview secrets are not injected into builds from forked pull requests.</p>
    </section>
  </div>;
}

function CliTokenPanel({ onClose }: { onClose: () => void }) {
  const client = useQueryClient();
  const [token, setToken] = useState("");
  const tokens = useQuery({
    queryKey: ["cli-tokens"],
    queryFn: () => request<{ tokens: Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }> }>("/auth/cli-tokens")
  });
  const create = useMutation({
    mutationFn: () => request<{ token: string }>("/auth/cli-tokens", { method: "POST", body: JSON.stringify({ name: "Mini Vercel CLI" }) }),
    onSuccess: (result) => { setToken(result.token); void client.invalidateQueries({ queryKey: ["cli-tokens"] }); }
  });
  const remove = useMutation({
    mutationFn: (id: string) => request(`/auth/cli-tokens/${id}`, { method: "DELETE" }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ["cli-tokens"] }); }
  });
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal">
      <div className="project-head"><div><p className="eyebrow">CLI access</p><h2 style={{ margin: "8px 0" }}>Personal tokens</h2></div><button className="button" onClick={onClose}>Close</button></div>
      <p className="subtle">Generate a token, then save it with <code>bun apps/cli/src/index.ts login &lt;token&gt;</code>. The raw token is shown only once.</p>
      {token && <pre className="log-window">{token}</pre>}
      <button className="button primary" disabled={create.isPending} onClick={() => create.mutate()}>{create.isPending ? "Generating…" : "Generate token"}</button>
      {tokens.data?.tokens.map((item) => <div key={item.id} className="project-head repo" style={{ padding: "10px 0" }}><span>{item.name} · last used {item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleString() : "never"}</span><button className="button" onClick={() => remove.mutate(item.id)}>Revoke</button></div>)}
      {(create.error || remove.error) && <div className="notice error">{create.error?.message ?? remove.error?.message}</div>}
    </section>
  </div>;
}

function TeamsPanel({ onClose }: { onClose: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const workspacesQuery = useQuery({
    queryKey: ["workspaces"],
    queryFn: () => request<{ workspaces: Workspace[] }>("/workspaces")
  });
  const invitesQuery = useQuery({
    queryKey: ["workspace-invites"],
    queryFn: () => request<{ invites: Array<{ id: string; workspaceName: string; role: string }> }>("/me/invites")
  });
  const selected = workspacesQuery.data?.workspaces.find((item) => item.id === workspaceId);
  const membersQuery = useQuery({
    queryKey: ["workspace-members", workspaceId],
    queryFn: () => request<{ members: Array<{ userId: string; username: string; role: string }> }>(`/workspaces/${workspaceId}/members`),
    enabled: Boolean(workspaceId)
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["workspaces"] });
    void client.invalidateQueries({ queryKey: ["workspace-invites"] });
    void client.invalidateQueries({ queryKey: ["workspace-members", workspaceId] });
  };
  const create = useMutation({
    mutationFn: () => request("/workspaces", { method: "POST", body: JSON.stringify({ name }) }),
    onSuccess: () => { setName(""); refresh(); }
  });
  const invite = useMutation({
    mutationFn: () => request(`/workspaces/${workspaceId}/invites`, { method: "POST", body: JSON.stringify({ username }) }),
    onSuccess: () => { setUsername(""); refresh(); }
  });
  const accept = useMutation({
    mutationFn: (id: string) => request(`/invites/${id}/accept`, { method: "POST", body: "{}" }),
    onSuccess: refresh
  });
  const remove = useMutation({
    mutationFn: (userId: string) => request(`/workspaces/${workspaceId}/members/${userId}`, { method: "DELETE" }),
    onSuccess: refresh
  });
  const errors = [create.error, invite.error, accept.error, remove.error].filter(Boolean) as Error[];
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal" style={{ width: "min(700px, 100%)", maxHeight: "90vh", overflow: "auto" }}>
      <div className="project-head"><div><p className="eyebrow">Teams</p><h2 style={{ margin: "8px 0" }}>Workspaces and roles</h2></div><button className="button" onClick={onClose}>Close</button></div>
      {invitesQuery.data?.invites.map((item) => <div key={item.id} className="notice">Invite to {item.workspaceName} ({item.role}) <button className="button" onClick={() => accept.mutate(item.id)}>Accept</button></div>)}
      <form className="actions" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
        <input aria-label="New workspace name" placeholder="Workspace name" value={name} onChange={(event) => setName(event.target.value)} />
        <button className="button primary" disabled={create.isPending || !name}>{create.isPending ? "Creating…" : "Create workspace"}</button>
      </form>
      <label className="field">Workspace
        <select value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)}>
          <option value="">Select a workspace</option>
          {workspacesQuery.data?.workspaces.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.role}</option>)}
        </select>
      </label>
      {selected?.role === "owner" && <form className="actions" onSubmit={(event) => { event.preventDefault(); invite.mutate(); }}>
        <input aria-label="GitHub username to invite" placeholder="GitHub username" value={username} onChange={(event) => setUsername(event.target.value)} />
        <button className="button" disabled={invite.isPending || !username}>{invite.isPending ? "Inviting…" : "Invite member"}</button>
      </form>}
      {membersQuery.data?.members.map((member) => <div key={member.userId} className="project-head repo" style={{ padding: "8px 0" }}><span>@{member.username} · {member.role}</span>{selected?.role === "owner" && member.role !== "owner" && <button className="button" onClick={() => remove.mutate(member.userId)}>Remove</button>}</div>)}
      {errors.map((error) => <div key={error.message} className="notice error">{error.message}</div>)}
    </section>
  </div>;
}
