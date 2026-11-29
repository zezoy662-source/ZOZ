import { neon } from "@neondatabase/serverless";

// The owner identity is configured as a Cloudflare Secret, never committed to the public repository.
function isOwnerEmail(email, env) {
  return Boolean(email && env.ZOZ_OWNER_EMAIL &&
    String(email).trim().toLowerCase() === String(env.ZOZ_OWNER_EMAIL).trim().toLowerCase());
}
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});

async function getSessionUser(request, env) {
  const cookie = request.headers.get("cookie");
  if (!cookie || !env.NEON_AUTH_URL) return null;
  const sessionUrl = new URL("get-session", env.NEON_AUTH_URL.endsWith("/") ? env.NEON_AUTH_URL : env.NEON_AUTH_URL + "/");
  const response = await fetch(sessionUrl, { headers: { cookie, accept: "application/json", origin: new URL(request.url).origin }, redirect: "manual" });
  if (!response.ok) return null;
  const session = await response.json().catch(() => null);
  const email = session?.user?.email?.toLowerCase();
  if (!email) return null;
  return { email, name: session?.user?.name || session?.user?.displayName || "" };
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
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/api/store-settings") {
    if (!env.DATABASE_URL) return json({ store: { store_name: "ZOZ", tagline: "سوق الدومينات والهويات الرقمية", announcement: "", marketplace_enabled: true } });
    const sql = neon(env.DATABASE_URL);
    const [settings] = await sql`SELECT store_name, tagline, announcement, marketplace_enabled FROM public.store_settings WHERE id=1`;
    return json({ store: settings || { store_name: "ZOZ", tagline: "سوق الدومينات والهويات الرقمية", announcement: "", marketplace_enabled: true } });
  }

  // RDAP lookup is public and independent of Neon database/auth configuration.
  if (request.method === "GET" && url.pathname === "/api/domain-check") {
    const domain = (url.searchParams.get("domain") || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
    const valid = domain.length <= 253 && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain);
    if (!valid) return json({ error: "أدخل اسم دومين صحيحًا مثل example.com." }, 400);
    try {
      const rdap = await fetch("https://rdap.org/domain/" + encodeURIComponent(domain), { headers: { accept: "application/rdap+json, application/json" } });
      if (rdap.status === 404) return json({ domain, result: "not_found", message: "لم يظهر سجل للدومين في RDAP. قد يكون متاحًا، لكن يجب تأكيد ذلك لدى شركة تسجيل." });
      if (rdap.ok) return json({ domain, result: "registered", message: "الدومين مسجل حاليًا وفق سجل RDAP." });
      return json({ domain, result: "unknown", message: "تعذر تأكيد الحالة الآن. حاول لاحقًا أو تحقق لدى شركة تسجيل." }, 503);
    } catch {
      return json({ domain, result: "unknown", message: "خدمة الفحص غير متاحة مؤقتًا." }, 503);
    }
  }

  if (!env.DATABASE_URL || !env.NEON_AUTH_URL) return json({ error: "Server is not configured." }, 503);
  const sql = neon(env.DATABASE_URL);
  const parts = url.pathname.split("/").filter(Boolean);
  const identity = await getSessionUser(request, env);
  const owner = identity && isOwnerEmail(identity.email, env) ? identity : null;
  const id = parts[2];

  // Shared, privacy-safe session check for the public site and messages page.
  if (request.method === "GET" && url.pathname === "/api/session") {
    return json({ authenticated: Boolean(identity), owner: Boolean(owner) });
  }

  // Private account records: only the signed-in user's own listings and enquiries.
  if (request.method === "GET" && url.pathname === "/api/account/listings") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows = await sql`SELECT id, domain_name, asking_price, currency, status, created_at
      FROM public.domain_listings WHERE seller_email=${identity.email}
      ORDER BY created_at DESC LIMIT 100`;
    return json({ listings: rows });
  }
  if (request.method === "GET" && url.pathname === "/api/account/inquiries") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows = await sql`SELECT i.id, i.listing_id, l.domain_name, i.message, i.status, i.created_at
      FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id
      WHERE i.buyer_email=${identity.email}
      ORDER BY i.created_at DESC LIMIT 100`;
    return json({ inquiries: rows });
  }

  // Public marketplace catalogue: only approved listings are visible.
  if (request.method === "GET" && url.pathname === "/api/marketplace/listings") {
    const [storeSettings] = await sql`SELECT marketplace_enabled FROM public.store_settings WHERE id=1`;
    if (storeSettings && !storeSettings.marketplace_enabled) return json({ listings: [], marketplace_enabled: false, message: "السوق متوقف مؤقتًا للصيانة." });

    const term = (url.searchParams.get("q") || "").trim().slice(0, 80);
    const rows = term
      ? await sql`SELECT id, domain_name, description, asking_price, currency, category, featured, created_at FROM public.domain_listings WHERE status='active' AND (domain_name ILIKE ${"%" + term + "%"} OR description ILIKE ${"%" + term + "%"}) ORDER BY featured DESC, created_at DESC LIMIT 60`
      : await sql`SELECT id, domain_name, description, asking_price, currency, category, featured, created_at FROM public.domain_listings WHERE status='active' ORDER BY featured DESC, created_at DESC LIMIT 60`;
    return json({ listings: rows });
  }

  // Authenticated sellers submit listings for manual approval.
  if (request.method === "POST" && url.pathname === "/api/marketplace/listings") {
    const [storeSettings] = await sql`SELECT marketplace_enabled FROM public.store_settings WHERE id=1`;
    if (storeSettings && !storeSettings.marketplace_enabled) return json({ error: "إضافة الدومينات متوقفة مؤقتًا." }, 503);

    if (!identity) return json({ error: "سجّل الدخول أولاً لإضافة دومين." }, 401);
    const body = await request.json().catch(() => null);
    const domain = String(body?.domain_name || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
    const validDomain = domain.length <= 253 && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain);
    const price = body?.asking_price === "" || body?.asking_price == null ? null : Number(body.asking_price);
    if (!validDomain || String(body?.description || "").length > 1500 || (price !== null && (!Number.isFinite(price) || price < 0)) || !["USD","EGP"].includes(body?.currency || "USD")) {
      return json({ error: "راجع اسم الدومين والوصف والسعر." }, 400);
    }
    try {
      const [listing] = await sql`INSERT INTO public.domain_listings (domain_name, normalized_domain, description, asking_price, currency, category, seller_email, seller_name, status)
        VALUES (${domain}, ${domain}, ${String(body.description || "").trim()}, ${price}, ${body.currency || "USD"}, ${String(body.category || "brand").slice(0,40)}, ${identity.email}, ${identity.name}, 'pending')
        RETURNING id, domain_name, status, created_at`;
      return json({ listing, message: "تم استلام العرض وسيظهر بعد مراجعته." }, 201);
    } catch (error) {
      if (String(error?.message || "").includes("domain_listings_normalized_domain_key")) return json({ error: "هذا الدومين مُدرج بالفعل." }, 409);
      throw error;
    }
  }

  // Authenticated buyers send an enquiry; no payment is collected by ZOZ.
  if (request.method === "POST" && /^\/api\/marketplace\/listings\/[^/]+\/inquiries$/.test(url.pathname)) {
    const [storeSettings] = await sql`SELECT marketplace_enabled FROM public.store_settings WHERE id=1`;
    if (storeSettings && !storeSettings.marketplace_enabled) return json({ error: "إرسال الاستفسارات متوقف مؤقتًا." }, 503);
    if (!identity) return json({ error: "سجّل الدخول أولاً لإرسال استفسار." }, 401);
    const listingId = parts[3];
    const body = await request.json().catch(() => null);
    const message = String(body?.message || "").trim();
    if (!message || message.length > 1200) return json({ error: "اكتب رسالة من 1 إلى 1200 حرف." }, 400);
    const [listing] = await sql`SELECT id FROM public.domain_listings WHERE id=${listingId}::uuid AND status='active'`;
    if (!listing) return json({ error: "العرض غير متاح." }, 404);
    const [inquiry] = await sql`INSERT INTO public.domain_inquiries (listing_id, buyer_email, buyer_name, message) VALUES (${listingId}::uuid, ${identity.email}, ${identity.name}, ${message}) RETURNING id, created_at`;
    return json({ inquiry, message: "تم إرسال استفسارك." }, 201);
  }

  // In-site marketplace conversations. Buyers, sellers, and the owner can access only authorized threads.
  if (request.method === "GET" && url.pathname === "/api/messages/inquiries") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows = owner
      ? await sql`SELECT i.id AS inquiry_id, i.listing_id, l.domain_name, i.buyer_email, i.buyer_name, l.seller_email, l.seller_name, i.message AS opening_message, i.created_at FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id ORDER BY i.created_at DESC LIMIT 200`
      : await sql`SELECT i.id AS inquiry_id, i.listing_id, l.domain_name, i.buyer_email, i.buyer_name, l.seller_email, l.seller_name, i.message AS opening_message, i.created_at FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id WHERE i.buyer_email=${identity.email} OR l.seller_email=${identity.email} ORDER BY i.created_at DESC LIMIT 100`;
    const conversations = rows.map(row => ({
      inquiry_id: row.inquiry_id,
      listing_id: row.listing_id,
      domain_name: row.domain_name,
      participant_role: row.buyer_email === identity.email ? "buyer" : row.seller_email === identity.email ? "seller" : "admin",
      created_at: row.created_at
    }));
    return json({ conversations });
  }
  if (request.method === "GET" && /^\/api\/messages\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const inquiryId = parts[2];
    const [thread] = await sql`SELECT i.id, i.buyer_email, l.seller_email FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id WHERE i.id=${inquiryId}::uuid`;
    if (!thread || (!owner && thread.buyer_email !== identity.email && thread.seller_email !== identity.email)) return json({ error: "المحادثة غير متاحة." }, 404);
    const replies = await sql`SELECT id, sender_email, sender_name, recipient_email, message, created_at FROM public.domain_messages WHERE inquiry_id=${inquiryId}::uuid ORDER BY created_at ASC`;
    const [opening] = await sql`SELECT buyer_email AS sender_email, buyer_name AS sender_name, (SELECT seller_email FROM public.domain_listings WHERE id=listing_id) AS recipient_email, message, created_at FROM public.domain_inquiries WHERE id=${inquiryId}::uuid`;
    const safeMessages = [{ ...opening, id: "opening" }, ...replies].map(message => ({
      id: message.id,
      sender: message.sender_email === identity.email ? "me" : "other",
      message: message.message,
      created_at: message.created_at
    }));
    return json({ messages: safeMessages });
  }
  if (request.method === "POST" && /^\/api\/messages\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const inquiryId = parts[2];
    const body = await request.json().catch(() => null);
    const message = String(body?.message || "").trim();
    if (!message || message.length > 4000) return json({ error: "اكتب رسالة من 1 إلى 4000 حرف." }, 400);
    const [thread] = await sql`SELECT i.buyer_email, l.seller_email FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id WHERE i.id=${inquiryId}::uuid`;
    if (!thread || (!owner && thread.buyer_email !== identity.email && thread.seller_email !== identity.email)) return json({ error: "المحادثة غير متاحة." }, 404);
    const recipient = identity.email === thread.buyer_email ? thread.seller_email : thread.buyer_email;
    const [saved] = await sql`INSERT INTO public.domain_messages (inquiry_id, sender_email, sender_name, recipient_email, message) VALUES (${inquiryId}::uuid, ${identity.email}, ${identity.name}, ${recipient}, ${message}) RETURNING id, sender_email, sender_name, recipient_email, message, created_at`;
    return json({ message: { id: saved.id, message: saved.message, created_at: saved.created_at } }, 201);
  }

  // Server-verified owner session gate for the admin UI. Never trust client-side session state.
  if (request.method === "GET" && url.pathname === "/api/admin/session") {
    if (!owner) return json({ error: "غير مصرح بدخول لوحة الإدارة." }, 403);
    return json({ authenticated: true });
  }

  if (!owner) return json({ error: "Unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/api/admin/store-settings") {
    const [settings] = await sql`SELECT store_name, tagline, support_email, announcement, marketplace_enabled, updated_at FROM public.store_settings WHERE id=1`;
    return json({ store: settings });
  }
  if (request.method === "PATCH" && url.pathname === "/api/admin/store-settings") {
    const body = await request.json().catch(() => null);
    const valid = body && typeof body.store_name === "string" && body.store_name.trim().length >= 1 && body.store_name.trim().length <= 80 &&
      typeof body.tagline === "string" && body.tagline.length <= 180 &&
      typeof body.support_email === "string" && body.support_email.length <= 254 &&
      (body.support_email === "" || /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(body.support_email)) &&
      typeof body.announcement === "string" && body.announcement.length <= 500 &&
      typeof body.marketplace_enabled === "boolean";
    if (!valid) return json({ error: "راجع البيانات المدخلة؛ يوجد حقل غير صالح أو أطول من المسموح." }, 400);
    const [settings] = await sql`UPDATE public.store_settings SET store_name=${body.store_name.trim()}, tagline=${body.tagline.trim()}, support_email=${body.support_email.trim()}, announcement=${body.announcement.trim()}, marketplace_enabled=${body.marketplace_enabled}, updated_at=now(), updated_by=${owner.email} WHERE id=1 RETURNING store_name, tagline, support_email, announcement, marketplace_enabled, updated_at`;
    await sql`INSERT INTO public.admin_audit_log (actor_email, action, entity_type, details) VALUES (${owner.email}, 'update', 'store_settings', ${JSON.stringify({store_name:settings.store_name,marketplace_enabled:settings.marketplace_enabled})}::jsonb)`;
    return json({ store: settings });
  }

  if (request.method === "GET" && url.pathname === "/api/admin/overview") {
    const [users, pending, active, inquiries] = await Promise.all([
      sql`SELECT count(*)::int AS count FROM neon_auth."user"`,
      sql`SELECT count(*)::int AS count FROM public.domain_listings WHERE status='pending'`,
      sql`SELECT count(*)::int AS count FROM public.domain_listings WHERE status='active'`,
      sql`SELECT count(*)::int AS count FROM public.domain_inquiries`
    ]);
    return json({ stats: {
      users: users[0]?.count || 0,
      pending_listings: pending[0]?.count || 0,
      active_listings: active[0]?.count || 0,
      inquiries: inquiries[0]?.count || 0
    }});
  }
  if (request.method === "GET" && url.pathname === "/api/admin/users") {
    const term = (url.searchParams.get("q") || "").trim().slice(0, 120);
    const pattern = "%" + term + "%";
    const rows = await sql`SELECT
      u.id::text AS id,
      u.name,
      CASE WHEN position('@' in u.email)>1
        THEN left(u.email,1)||'•••'||substring(u.email from position('@' in u.email))
        ELSE '•••' END AS email_masked,
      u."emailVerified" AS email_verified,
      COALESCE(u.banned,false) AS banned,
      u.role,
      u."createdAt" AS created_at,
      (SELECT count(*)::int FROM public.domain_listings l WHERE lower(l.seller_email)=lower(u.email)) AS listings_count,
      (SELECT count(*)::int FROM public.domain_inquiries i WHERE lower(i.buyer_email)=lower(u.email)) AS inquiries_count
      FROM neon_auth."user" u
      WHERE (${term}='' OR u.name ILIKE ${pattern} OR u.email ILIKE ${pattern})
      ORDER BY u."createdAt" DESC LIMIT 200`;
    return json({ users: rows, read_only: true });
  }

  // Owner moderation for the domain marketplace.
  if (request.method === "GET" && url.pathname === "/api/marketplace/admin/listings") {
    const rows = await sql`SELECT id, domain_name, description, asking_price, currency, status, featured, created_at FROM public.domain_listings ORDER BY created_at DESC LIMIT 200`;
    return json({ listings: rows });
  }
  if (request.method === "PATCH" && /^\/api\/marketplace\/admin\/listings\/[^/]+$/.test(url.pathname)) {
    const body = await request.json().catch(() => null);
    if (!["active","rejected","reserved","sold"].includes(body?.status)) return json({ error: "حالة غير صالحة." }, 400);
    const [listing] = await sql`UPDATE public.domain_listings SET status=${body.status}, updated_at=now() WHERE id=${parts[4]}::uuid RETURNING id, domain_name, status, featured`;
    if (!listing) return json({ error: "العرض غير موجود." }, 404);
    await sql`INSERT INTO public.admin_audit_log (actor_email, action, entity_type, entity_id, details) VALUES (${owner.email}, 'moderate', 'domain_listing', ${parts[4]}, ${JSON.stringify({domain:listing.domain_name,status:listing.status,featured:listing.featured})}::jsonb)`;
    return json({ listing });
  }
  if (request.method === "PATCH" && /^\/api\/marketplace\/admin\/listings\/[^/]+\/featured$/.test(url.pathname)) {
    const body = await request.json().catch(() => null);
    if (typeof body?.featured !== "boolean") return json({ error: "قيمة التمييز غير صالحة." }, 400);
    const [listing] = await sql`UPDATE public.domain_listings SET featured=${body.featured}, updated_at=now() WHERE id=${parts[4]}::uuid RETURNING id, domain_name, status, featured`;
    if (!listing) return json({ error: "العرض غير موجود." }, 404);
    await sql`INSERT INTO public.admin_audit_log (actor_email, action, entity_type, entity_id, details) VALUES (${owner.email}, 'feature', 'domain_listing', ${parts[4]}, ${JSON.stringify({domain:listing.domain_name,featured:listing.featured})}::jsonb)`;
    return json({ listing });
  }
  if (request.method === "GET" && url.pathname === "/api/marketplace/admin/inquiries") {
    const rows = await sql`SELECT i.id, i.listing_id, l.domain_name, i.message, i.status, i.created_at FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id ORDER BY i.created_at DESC LIMIT 200`;
    return json({ inquiries: rows });
  }
  if (request.method === "PATCH" && /^\/api\/marketplace\/admin\/inquiries\/[^/]+$/.test(url.pathname)) {
    const body = await request.json().catch(() => null);
    if (!["new","contacted","closed"].includes(body?.status)) return json({ error: "حالة الاستفسار غير صالحة." }, 400);
    const [inquiry] = await sql`UPDATE public.domain_inquiries SET status=${body.status} WHERE id=${parts[4]}::uuid RETURNING id, status`;
    if (!inquiry) return json({ error: "الاستفسار غير موجود." }, 404);
    await sql`INSERT INTO public.admin_audit_log (actor_email, action, entity_type, entity_id, details) VALUES (${owner.email}, 'moderate', 'domain_inquiry', ${parts[4]}, ${JSON.stringify({status:inquiry.status})}::jsonb)`;
    return json({ inquiry });
  }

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
    const rows = await sql`SELECT id, action, entity_type, entity_id, details, created_at FROM public.admin_audit_log ORDER BY created_at DESC LIMIT 100`;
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