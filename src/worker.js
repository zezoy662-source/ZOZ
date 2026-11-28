import { neon } from "@neondatabase/serverless";

const OWNER_EMAIL = "waelmo1012@gmail.com";
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});

async function getOwnerSession(request, env) {
  const cookie = request.headers.get("cookie");
  if (!cookie || !env.NEON_AUTH_URL) return null;
  const sessionUrl = new URL("get-session", env.NEON_AUTH_URL.endsWith("/") ? env.NEON_AUTH_URL : env.NEON_AUTH_URL + "/");
  const response = await fetch(sessionUrl, {
    headers: { cookie, accept: "application/json" },
    redirect: "manual"
  });
  if (!response.ok) return null;
  const session = await response.json().catch(() => null);
  const email = session?.user?.email?.toLowerCase();
  if (!email || email !== OWNER_EMAIL) return null;
  return { email };
}

function validProject(body) {
  return body && typeof body.name === "string" && body.name.trim().length > 0 &&
    body.name.length <= 120 &&
    typeof (body.description ?? "") === "string" && (body.description ?? "").length <= 2000 &&
    typeof (body.url ?? "") === "string" && (body.url ?? "").length <= 500 &&
    ["website", "product", "domain", "other"].includes(body.category ?? "website") &&
    ["active", "development", "paused", "archived"].includes(body.status ?? "active");
}

async function proxyAuth(request, env) {
  if (!env.NEON_AUTH_URL) return json({ error: "Authentication is not configured." }, 503);
  const base = env.NEON_AUTH_URL.endsWith("/") ? env.NEON_AUTH_URL : env.NEON_AUTH_URL + "/";
  const upstreamUrl = new URL(request.url);
  const suffix = upstreamUrl.pathname.replace(/^\/auth\/?/, "");
  const target = new URL(suffix + upstreamUrl.search, base);
  const headers = new Headers(request.headers);
  // Do not forward the public Worker hostname as x-forwarded-host.
  // Neon Managed Auth validates its upstream hostname and rejects this proxy header.
  headers.delete("host");
  headers.delete("x-forwarded-host");
  headers.delete("x-forwarded-proto");
  const init = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  const upstream = await fetch(target, init);
  const responseHeaders = new Headers(upstream.headers);
  const cookies = upstream.headers.getSetCookie?.() || [];
  responseHeaders.delete("set-cookie");
  for (const cookie of cookies) {
    const rewritten = cookie
      .replace(/;\s*Domain=[^;]+/ig, "")
      .replace(/;\s*Path=[^;]+/ig, "; Path=/");
    responseHeaders.append("set-cookie", /;\s*Path=/i.test(rewritten) ? rewritten : rewritten + "; Path=/");
  }
  responseHeaders.delete("access-control-allow-origin");
  responseHeaders.delete("access-control-allow-credentials");
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}

async function api(request, env) {
  if (!env.DATABASE_URL || !env.NEON_AUTH_URL) return json({ error: "Server is not configured." }, 503);
  const owner = await getOwnerSession(request, env);
  if (!owner) return json({ error: "Unauthorized" }, 401);

  const sql = neon(env.DATABASE_URL);
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const id = parts[2];

  if (request.method === "GET" && parts[1] === "projects" && !id) {
    const rows = await sql`SELECT id, name, description, url, category, status, sort_order, created_at, updated_at FROM public.projects ORDER BY sort_order ASC, created_at DESC`;
    return json({ projects: rows });
  }

  if (request.method === "POST" && parts[1] === "projects" && !id) {
    const body = await request.json().catch(() => null);
    if (!validProject(body)) return json({ error: "Invalid project data." }, 400);
    const [project] = await sql`
      INSERT INTO public.projects (name, description, url, category, status)
      VALUES (${body.name.trim()}, ${body.description ?? ""}, ${body.url ?? ""}, ${body.category ?? "website"}, ${body.status ?? "active"})
      RETURNING id, name, description, url, category, status, sort_order, created_at, updated_at
    `;
    await sql`INSERT INTO public.admin_audit_log (actor_email, action, entity_type, entity_id, details)
      VALUES (${owner.email}, 'create', 'project', ${project.id}, ${JSON.stringify({ name: project.name })}::jsonb)`;
    return json({ project }, 201);
  }

  if (request.method === "PATCH" && parts[1] === "projects" && id) {
    const body = await request.json().catch(() => null);
    if (!validProject(body)) return json({ error: "Invalid project data." }, 400);
    const [project] = await sql`
      UPDATE public.projects SET name=${body.name.trim()}, description=${body.description ?? ""},
      url=${body.url ?? ""}, category=${body.category ?? "website"},
      status=${body.status ?? "active"}, updated_at=now()
      WHERE id=${id}::uuid
      RETURNING id, name, description, url, category, status, sort_order, created_at, updated_at
    `;
    if (!project) return json({ error: "Project not found." }, 404);
    await sql`INSERT INTO public.admin_audit_log (actor_email, action, entity_type, entity_id, details)
      VALUES (${owner.email}, 'update', 'project', ${id}, ${JSON.stringify({ name: project.name })}::jsonb)`;
    return json({ project });
  }

  if (request.method === "DELETE" && parts[1] === "projects" && id) {
    const [project] = await sql`DELETE FROM public.projects WHERE id=${id}::uuid RETURNING id, name`;
    if (!project) return json({ error: "Project not found." }, 404);
    await sql`INSERT INTO public.admin_audit_log (actor_email, action, entity_type, entity_id, details)
      VALUES (${owner.email}, 'delete', 'project', ${id}, ${JSON.stringify({ name: project.name })}::jsonb)`;
    return json({ success: true });
  }

  if (request.method === "GET" && parts[1] === "audit") {
    const rows = await sql`SELECT id, actor_email, action, entity_type, entity_id, details, created_at FROM public.admin_audit_log ORDER BY created_at DESC LIMIT 100`;
    return json({ events: rows });
  }
  return json({ error: "Not found." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/auth" || url.pathname.startsWith("/auth/")) {
      try { return await proxyAuth(request, env); }
      catch (error) {
        console.error("ZOZ Auth proxy error", error);
        return json({ error: "Authentication service unavailable." }, 502);
      }
    }
    if (url.pathname.startsWith("/api/")) {
      if (!["GET", "POST", "PATCH", "DELETE"].includes(request.method)) {
        return json({ error: "Method not allowed." }, 405);
      }
      try { return await api(request, env); }
      catch (error) {
        console.error("ZOZ API error", error);
        return json({ error: "A server error occurred." }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};