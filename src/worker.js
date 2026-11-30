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

  if (request.method === "PATCH" && /^\/api\/account\/listings\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({error:"سجّل الدخول أولاً."},401);
    const listingId=parts[3], body=await request.json().catch(()=>null);
    const description=String(body?.description??"").trim();
    const price=body?.asking_price==null||body.asking_price===""?null:Number(body.asking_price);
    const currency=body?.currency||"EGP", category=body?.category||"other";
    if(description.length>1500) return json({error:"الوصف يجب ألا يتجاوز 1500 حرف."},400);
    if(price!==null&&(!Number.isFinite(price)||price<0)) return json({error:"السعر غير صالح."},400);
    if(!["EGP","USD"].includes(currency)) return json({error:"العملة غير صالحة."},400);
    if(!["brand","business","technology","other"].includes(category)) return json({error:"التصنيف غير صالح."},400);
    const [listing]=await sql`SELECT l.id,l.status,a.status AS ad_status,a.payment_status FROM public.domain_listings l
      LEFT JOIN public.ad_requests a ON a.listing_id=l.id
      WHERE l.id=${listingId}::uuid AND lower(l.seller_email)=lower(${identity.email})`;
    if(!listing) return json({error:"الدومين غير موجود ضمن عروض حسابك."},404);
    const [updated]=await sql`UPDATE public.domain_listings SET description=${description},asking_price=${price},currency=${currency},category=${category},updated_at=now()
      WHERE id=${listingId}::uuid RETURNING id,domain_name,description,asking_price,currency,category,status,updated_at`;
    return json({listing:updated,message:"تم تحديث بيانات العرض. حالة الإعلان الممول ومدة الحملة لم تتغير."});
  }

  // Account owners may remove an expired sponsored-ad request without deleting the domain listing.
  if (request.method === "DELETE" && /^\/api\/account\/ad-requests\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({error:"سجّل الدخول أولاً."},401);
    const adId=parts[3];
    const [ad]=await sql`SELECT id,status,ends_at FROM public.ad_requests WHERE id=${adId}::uuid AND lower(user_email)=lower(${identity.email})`;
    if(!ad) return json({error:"الإعلان غير موجود ضمن حسابك."},404);
    const ended=ad.status==="expired" || ad.status==="cancelled" || ad.status==="rejected" || (ad.ends_at && new Date(ad.ends_at).getTime()<=Date.now());
    if(!ended) return json({error:"يمكن حذف الإعلان بعد انتهاء مدته أو إلغائه من الإدارة فقط."},409);
    await sql`DELETE FROM public.ad_requests WHERE id=${adId}::uuid AND lower(user_email)=lower(${identity.email})`;
    return json({success:true,message:"تم حذف سجل الإعلان المنتهي، والدومين ما زال موجودًا في حسابك."});
  }

  // Hide a user's domain and stop its campaign while preserving inquiries and message history.
  if (request.method === "DELETE" && /^\/api\/account\/listings\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({error:"سجّل الدخول أولاً."},401);
    const listingId=parts[3];
    const [listing]=await sql`SELECT id,status FROM public.domain_listings WHERE id=${listingId}::uuid AND lower(seller_email)=lower(${identity.email})`;
    if(!listing) return json({error:"الدومين غير موجود ضمن عروض حسابك."},404);
    if(listing.status==="sold") return json({error:"هذا الدومين مسجل كمباع ولا يمكن طلب إعلان جديد له."},409);
    await sql`UPDATE public.domain_listings SET status='rejected',featured=false,updated_at=now() WHERE id=${listingId}::uuid AND lower(seller_email)=lower(${identity.email})`;
    await sql`UPDATE public.ad_requests SET status=CASE WHEN status='expired' THEN status ELSE 'cancelled' END,updated_at=now() WHERE listing_id=${listingId}::uuid AND lower(user_email)=lower(${identity.email})`;
    return json({success:true,message:"تم إخفاء الدومين وإيقاف الإعلان. احتفظنا بالاستفسارات والمحادثات السابقة."});
  }

  // Private account records: only the signed-in user's own listings and enquiries.
  if (request.method === "GET" && url.pathname === "/api/account/listings") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows = await sql`SELECT l.id,l.domain_name,l.description,l.asking_price,l.currency,l.category,l.status,l.created_at,a.id AS ad_request_id,a.status AS ad_status,a.payment_status AS ad_payment_status
      FROM public.domain_listings l LEFT JOIN LATERAL (
        SELECT id,status,payment_status FROM public.ad_requests WHERE listing_id=l.id ORDER BY created_at DESC,id DESC LIMIT 1
      ) a ON true
      WHERE lower(l.seller_email)=lower(${identity.email}) ORDER BY l.created_at DESC LIMIT 100`;
    return json({ listings: rows });
  }
  if (request.method === "GET" && url.pathname === "/api/account/inquiries") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows = await sql`SELECT i.id, i.listing_id, l.domain_name, i.message, i.status, i.created_at
      FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id
      WHERE lower(i.buyer_email)=lower(${identity.email}) AND lower(i.buyer_email)<>lower(l.seller_email)
      ORDER BY i.created_at DESC LIMIT 100`;
    return json({ inquiries: rows });
  }

  if (request.method === "POST" && /^\/api\/account\/listings\/[^/]+\/ad-request$/.test(url.pathname)) {
    if (!identity) return json({error:"سجّل الدخول أولاً."},401);
    const listingId=parts[3], body=await request.json().catch(()=>null);
    const days=Number(body?.requested_days||7), budget=body?.requested_budget==null||body.requested_budget===""?null:Number(body.requested_budget);
    if(!Number.isInteger(days)||days<1||days>90||(budget!==null&&(!Number.isFinite(budget)||budget<0))) return json({error:"مدة الإعلان أو الميزانية غير صالحة."},400);
    const [listing]=await sql`SELECT id FROM public.domain_listings WHERE id=${listingId}::uuid AND lower(seller_email)=lower(${identity.email})`;
    if(!listing) return json({error:"الدومين غير موجود ضمن عروض حسابك."},404);
    const [existing]=await sql`SELECT id FROM public.ad_requests WHERE listing_id=${listingId}::uuid
      AND status NOT IN ('expired','cancelled','rejected') AND (ends_at IS NULL OR ends_at>now()) LIMIT 1`;
    if(existing) return json({error:"يوجد طلب إعلان ممول نشط أو قيد المراجعة لهذا الدومين بالفعل."},409);
    const [ad]=await sql`INSERT INTO public.ad_requests(listing_id,user_email,requested_days,requested_budget) VALUES (${listingId}::uuid,${identity.email},${days},${budget}) RETURNING id,status,requested_days`;
    return json({ad_request:ad,message:"تم إرسال طلب الإعلان الممول. لن يظهر الدومين في السوق قبل تأكيد الدفع والاعتماد."},201);
  }

  if (request.method === "POST" && /^\/api\/account\/ad-requests\/[^/]+\/republish$/.test(url.pathname)) {
    if (!identity) return json({error:"سجّل الدخول أولاً."},401);
    const adId=parts[3], body=await request.json().catch(()=>null);
    const days=Number(body?.requested_days||7);
    if(!Number.isInteger(days)||days<1||days>90) return json({error:"مدة الإعلان يجب أن تكون من يوم إلى 90 يومًا."},400);
    const [ad]=await sql`SELECT a.id,a.listing_id,a.status,a.ends_at,l.status AS listing_status FROM public.ad_requests a JOIN public.domain_listings l ON l.id=a.listing_id WHERE a.id=${adId}::uuid AND lower(a.user_email)=lower(${identity.email})`;
    if(!ad) return json({error:"الإعلان غير موجود ضمن حسابك."},404);
    if(ad.listing_status==="sold") return json({error:"هذا الدومين مباع بالفعل ولا يمكن إعادة الإعلان عنه."},409);
    const ended=ad.status==="expired" || ad.status==="cancelled" || ad.status==="rejected" || (ad.ends_at && new Date(ad.ends_at).getTime()<=Date.now());
    if(!ended) return json({error:"يمكن إعادة الإعلان بعد انتهاء الحملة فقط."},409);
    const [active]=await sql`SELECT id FROM public.ad_requests WHERE listing_id=${ad.listing_id}
      AND status NOT IN ('expired','cancelled','rejected') AND (ends_at IS NULL OR ends_at>now()) LIMIT 1`;
    if(active) return json({error:"يوجد بالفعل طلب حملة جديدة نشط أو قيد المراجعة لهذا الدومين."},409);
    const [updated]=await sql`INSERT INTO public.ad_requests(listing_id,user_email,requested_days,requested_budget)
      VALUES (${ad.listing_id},${identity.email},${days},NULL)
      RETURNING id,listing_id,status,payment_status,requested_days,created_at`;
    await sql`UPDATE public.domain_listings SET status='pending',featured=false,updated_at=now() WHERE id=${ad.listing_id} AND lower(seller_email)=lower(${identity.email})`;
    return json({ad_request:updated,message:"تم إنشاء حملة جديدة مستقلة مع الاحتفاظ بسجل الحملة السابقة. انتظر تحديد السعر ثم أكّد الدفع؛ لن يظهر الدومين قبل اعتماد الإعلان."},201);
  }

  // User's sponsored-ad requests and support inbox.
  if (request.method === "GET" && url.pathname === "/api/account/ad-requests") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows = await sql`SELECT a.id,a.listing_id,l.domain_name,l.status AS listing_status,a.requested_days,a.requested_budget,a.quoted_amount,a.currency,a.status,a.payment_status,a.admin_note,a.starts_at,a.ends_at,a.created_at,a.updated_at
      FROM public.ad_requests a JOIN public.domain_listings l ON l.id=a.listing_id
      WHERE lower(a.user_email)=lower(${identity.email}) ORDER BY a.created_at DESC LIMIT 100`;
    return json({ ad_requests: rows });
  }
  if (request.method === "POST" && url.pathname === "/api/support/conversations") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const body=await request.json().catch(()=>null);
    const subject=String(body?.subject||"").trim(), message=String(body?.message||"").trim();
    const category=["general","sponsored_ad","account","technical"].includes(body?.category)?body.category:"general";
    const adRequestId=body?.ad_request_id?String(body.ad_request_id):null;
    if(adRequestId&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(adRequestId)) return json({error:"معرّف طلب الإعلان غير صالح."},400);
    if(subject.length<1||subject.length>160||message.length<1||message.length>4000) return json({error:"اكتب عنوانًا ورسالة صحيحة."},400);
    if(adRequestId){
      const [ownedAd]=await sql`SELECT id FROM public.ad_requests WHERE id=${adRequestId}::uuid AND lower(user_email)=lower(${identity.email})`;
      if(!ownedAd) return json({error:"طلب الإعلان المرتبط غير موجود ضمن حسابك."},404);
    }
    const [thread]=await sql`INSERT INTO public.support_conversations(user_email,subject,category,related_ad_request_id)
      VALUES (${identity.email},${subject},${category},${adRequestId}::uuid) RETURNING id`;
    await sql`INSERT INTO public.support_messages(conversation_id,sender_email,sender_name,message)
      VALUES (${thread.id},${identity.email},${identity.name},${message})`;
    return json({conversation:{id:thread.id,subject,status:"open"}},201);
  }
  if (request.method === "GET" && url.pathname === "/api/support/conversations") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows=owner
      ? await sql`SELECT c.id,c.user_email,c.subject,c.category,c.status,c.created_at,c.updated_at,(SELECT message FROM public.support_messages m WHERE m.conversation_id=c.id ORDER BY created_at ASC LIMIT 1) AS opening_message FROM public.support_conversations c ORDER BY c.updated_at DESC LIMIT 200`
      : await sql`SELECT c.id,c.subject,c.category,c.status,c.created_at,c.updated_at,(SELECT message FROM public.support_messages m WHERE m.conversation_id=c.id ORDER BY created_at ASC LIMIT 1) AS opening_message FROM public.support_conversations c WHERE lower(c.user_email)=lower(${identity.email}) ORDER BY c.updated_at DESC LIMIT 100`;
    return json({ conversations: rows.map(({user_email,...row})=>({...row,participant:owner?"user":undefined})) });
  }
  if (request.method === "GET" && /^\/api\/support\/conversations\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const threadId=parts[3];
    const [thread]=await sql`SELECT id,user_email,subject,status FROM public.support_conversations WHERE id=${threadId}::uuid`;
    if(!thread||(!owner&&thread.user_email.toLowerCase()!==identity.email.toLowerCase())) return json({error:"المحادثة غير متاحة."},404);
    const rows=await sql`SELECT sender_email,sender_name,message,created_at FROM public.support_messages WHERE conversation_id=${threadId}::uuid ORDER BY created_at ASC`;
    return json({conversation:{id:thread.id,subject:thread.subject,status:thread.status},messages:rows.map(m=>({sender:m.sender_email.toLowerCase()===identity.email.toLowerCase()?"me":"other",sender_name:m.sender_name,message:m.message,created_at:m.created_at}))});
  }
  if (request.method === "POST" && /^\/api\/support\/conversations\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const threadId=parts[3], body=await request.json().catch(()=>null), message=String(body?.message||"").trim();
    if(!message||message.length>4000) return json({error:"اكتب رسالة من 1 إلى 4000 حرف."},400);
    const [thread]=await sql`SELECT id,user_email,status FROM public.support_conversations WHERE id=${threadId}::uuid`;
    if(!thread||(!owner&&thread.user_email.toLowerCase()!==identity.email.toLowerCase())) return json({error:"المحادثة غير متاحة."},404);
    if(thread.status==="closed"&&!owner) return json({error:"هذه المحادثة مغلقة."},409);
    await sql`INSERT INTO public.support_messages(conversation_id,sender_email,sender_name,message) VALUES (${threadId}::uuid,${identity.email},${identity.name},${message})`;
    await sql`UPDATE public.support_conversations SET status='answered',updated_at=now() WHERE id=${threadId}::uuid`;
    return json({success:true},201);
  }

  // Public marketplace catalogue: only approved listings are visible.
  if (request.method === "GET" && url.pathname === "/api/marketplace/listings") {
    const [storeSettings] = await sql`SELECT marketplace_enabled FROM public.store_settings WHERE id=1`;
    if (storeSettings && !storeSettings.marketplace_enabled) return json({ listings: [], marketplace_enabled: false, message: "السوق متوقف مؤقتًا للصيانة." });

    const term = (url.searchParams.get("q") || "").trim().slice(0, 80);
    const rows = term
      ? await sql`SELECT l.id, l.domain_name, l.description, l.asking_price, l.currency, l.category, l.featured, l.created_at, (lower(l.seller_email)=lower(${identity?.email || ""})) AS is_owner FROM public.domain_listings l WHERE l.status='active' AND EXISTS (SELECT 1 FROM public.ad_requests a WHERE a.listing_id=l.id AND a.status='approved' AND a.payment_status='confirmed' AND a.ends_at>now()) AND (l.domain_name ILIKE ${"%" + term + "%"} OR l.description ILIKE ${"%" + term + "%"}) ORDER BY l.featured DESC, l.created_at DESC LIMIT 60`
      : await sql`SELECT l.id, l.domain_name, l.description, l.asking_price, l.currency, l.category, l.featured, l.created_at, (lower(l.seller_email)=lower(${identity?.email || ""})) AS is_owner FROM public.domain_listings l WHERE l.status='active' AND EXISTS (SELECT 1 FROM public.ad_requests a WHERE a.listing_id=l.id AND a.status='approved' AND a.payment_status='confirmed' AND a.ends_at>now()) ORDER BY l.featured DESC, l.created_at DESC LIMIT 60`;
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
    const requestedDays = Number(body?.requested_days || 7);
    const requestedBudget = body?.requested_budget == null || body.requested_budget === "" ? null : Number(body.requested_budget);
    const category = body?.category || "brand";
    if (!validDomain || String(body?.description || "").length > 1500 || (price !== null && (!Number.isFinite(price) || price < 0)) || !["USD","EGP"].includes(body?.currency || "USD") || !["brand","business","technology","other"].includes(category) || !Number.isInteger(requestedDays) || requestedDays < 1 || requestedDays > 90 || (requestedBudget !== null && (!Number.isFinite(requestedBudget) || requestedBudget < 0))) {
      return json({ error: "راجع اسم الدومين والوصف والسعر والتصنيف وبيانات الإعلان." }, 400);
    }
    try {
      const [listing] = await sql`INSERT INTO public.domain_listings (domain_name, normalized_domain, description, asking_price, currency, category, seller_email, seller_name, status)
        VALUES (${domain}, ${domain}, ${String(body.description || "").trim()}, ${price}, ${body.currency || "USD"}, ${category}, ${identity.email}, ${identity.name}, 'pending')
        RETURNING id, domain_name, status, created_at`;
      const [adRequest] = await sql`INSERT INTO public.ad_requests (listing_id,user_email,requested_days,requested_budget)
        VALUES (${listing.id},${identity.email},${requestedDays},${requestedBudget}) RETURNING id,status,requested_days`;
      return json({ listing, ad_request: adRequest, message: "تم استلام طلب الإعلان الممول. لن يظهر الدومين في السوق قبل مراجعة الإدارة وتأكيد الدفع." }, 201);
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
    const [listing] = await sql`SELECT id,seller_email FROM public.domain_listings WHERE id=${listingId}::uuid AND status='active'`;
    if (!listing) return json({ error: "العرض غير متاح." }, 404);
    if (String(listing.seller_email).toLowerCase() === identity.email.toLowerCase()) return json({ error: "لا يمكنك إرسال استفسار على إعلانك. يمكن للمشترين الآخرين التواصل معك." }, 403);
    const [inquiry] = await sql`INSERT INTO public.domain_inquiries (listing_id, buyer_email, buyer_name, message) VALUES (${listingId}::uuid, ${identity.email}, ${identity.name}, ${message}) RETURNING id, created_at`;
    return json({ inquiry, message: "تم إرسال استفسارك." }, 201);
  }

  // In-site marketplace conversations. Buyers, sellers, and the owner can access only authorized threads.
  if (request.method === "GET" && url.pathname === "/api/messages/inquiries") {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const rows = owner
      ? await sql`SELECT i.id AS inquiry_id, i.listing_id, l.domain_name, i.buyer_email, i.buyer_name, l.seller_email, l.seller_name, i.message AS opening_message, i.created_at FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id ORDER BY i.created_at DESC LIMIT 200`
      : await sql`SELECT i.id AS inquiry_id, i.listing_id, l.domain_name, i.buyer_email, i.buyer_name, l.seller_email, l.seller_name, i.message AS opening_message, i.created_at FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id WHERE (lower(i.buyer_email)=lower(${identity.email}) OR lower(l.seller_email)=lower(${identity.email})) AND lower(i.buyer_email)<>lower(l.seller_email) ORDER BY i.created_at DESC LIMIT 100`;
    const conversations = rows.map(row => ({
      inquiry_id: row.inquiry_id,
      listing_id: row.listing_id,
      domain_name: row.domain_name,
      participant_role: row.buyer_email.toLowerCase() === identity.email.toLowerCase() ? "buyer" : row.seller_email.toLowerCase() === identity.email.toLowerCase() ? "seller" : "admin",
      created_at: row.created_at
    }));
    return json({ conversations });
  }
  if (request.method === "GET" && /^\/api\/messages\/[^/]+$/.test(url.pathname)) {
    if (!identity) return json({ error: "سجّل الدخول أولاً." }, 401);
    const inquiryId = parts[2];
    const [thread] = await sql`SELECT i.id, i.buyer_email, l.seller_email FROM public.domain_inquiries i JOIN public.domain_listings l ON l.id=i.listing_id WHERE i.id=${inquiryId}::uuid`;
    if (!thread || (!owner && (thread.buyer_email.toLowerCase() === thread.seller_email.toLowerCase() || (thread.buyer_email.toLowerCase() !== identity.email.toLowerCase() && thread.seller_email.toLowerCase() !== identity.email.toLowerCase())))) return json({ error: "المحادثة غير متاحة." }, 404);
    const replies = await sql`SELECT id, sender_email, sender_name, recipient_email, message, created_at FROM public.domain_messages WHERE inquiry_id=${inquiryId}::uuid ORDER BY created_at ASC`;
    const [opening] = await sql`SELECT buyer_email AS sender_email, buyer_name AS sender_name, (SELECT seller_email FROM public.domain_listings WHERE id=listing_id) AS recipient_email, message, created_at FROM public.domain_inquiries WHERE id=${inquiryId}::uuid`;
    const safeMessages = [{ ...opening, id: "opening" }, ...replies].map(message => ({
      id: message.id,
      sender: message.sender_email.toLowerCase() === identity.email.toLowerCase() ? "me" : "other",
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
    if (!thread || (!owner && (thread.buyer_email.toLowerCase() === thread.seller_email.toLowerCase() || (thread.buyer_email.toLowerCase() !== identity.email.toLowerCase() && thread.seller_email.toLowerCase() !== identity.email.toLowerCase())))) return json({ error: "المحادثة غير متاحة." }, 404);
    const recipient = identity.email.toLowerCase() === thread.buyer_email.toLowerCase() ? thread.seller_email : thread.buyer_email;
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
      WHERE lower(u.email)<>lower(${env.ZOZ_OWNER_EMAIL || ""})
        AND (${term}='' OR u.name ILIKE ${pattern} OR u.email ILIKE ${pattern})
      ORDER BY u."createdAt" DESC LIMIT 200`;
    return json({ users: rows, read_only: true });
  }

  if (request.method === "POST" && /^\/api\/admin\/users\/[^/]+\/message$/.test(url.pathname)) {
    const userId=parts[3], body=await request.json().catch(()=>null);
    const subject=String(body?.subject||"رسالة من إدارة ZOZ").trim().slice(0,160);
    const message=String(body?.message||"").trim();
    if(!message||message.length>4000) return json({error:"اكتب رسالة من 1 إلى 4000 حرف."},400);
    const [target]=await sql`SELECT id,email,name FROM neon_auth."user" WHERE id=${userId}::uuid`;
    if(!target||isOwnerEmail(target.email,env)) return json({error:"الحساب غير متاح للمراسلة."},404);
    const [thread]=await sql`INSERT INTO public.support_conversations(user_email,subject,category) VALUES (${target.email},${subject},"account") RETURNING id`;
    await sql`INSERT INTO public.support_messages(conversation_id,sender_email,sender_name,message) VALUES (${thread.id},${owner.email},"إدارة ZOZ",${message})`;
    return json({conversation:{id:thread.id}},201);
  }
  if (request.method === "DELETE" && /^\/api\/admin\/users\/[^/]+$/.test(url.pathname)) {
    const userId=parts[3];
    const [target]=await sql`SELECT id,email,role FROM neon_auth."user" WHERE id=${userId}::uuid`;
    if(!target) return json({error:"الحساب غير موجود."},404);
    if(isOwnerEmail(target.email,env)||target.role==="admin") return json({error:"لا يمكن حذف حساب المالك أو حساب إداري."},403);
    const result=await sql`WITH target AS MATERIALIZED (
        SELECT id,email,'deleted+'||id::text||'@deleted.invalid' AS anon_email FROM neon_auth."user" WHERE id=${userId}::uuid
      ), listings AS (
        UPDATE public.domain_listings l SET seller_email=t.anon_email,seller_name='حساب محذوف',status='rejected',updated_at=now()
        FROM target t WHERE lower(l.seller_email)=lower(t.email) RETURNING l.id
      ), inquiries AS (
        UPDATE public.domain_inquiries i SET buyer_email=t.anon_email,buyer_name='حساب محذوف'
        FROM target t WHERE lower(i.buyer_email)=lower(t.email) RETURNING i.id
      ), messages AS (
        UPDATE public.domain_messages m SET
          sender_email=CASE WHEN lower(m.sender_email)=lower(t.email) THEN t.anon_email ELSE m.sender_email END,
          sender_name=CASE WHEN lower(m.sender_email)=lower(t.email) THEN 'حساب محذوف' ELSE m.sender_name END,
          recipient_email=CASE WHEN lower(m.recipient_email)=lower(t.email) THEN t.anon_email ELSE m.recipient_email END
        FROM target t WHERE lower(m.sender_email)=lower(t.email) OR lower(m.recipient_email)=lower(t.email) RETURNING m.id
      ), ads AS (
        UPDATE public.ad_requests a SET user_email=t.anon_email,status='cancelled',updated_at=now()
        FROM target t WHERE lower(a.user_email)=lower(t.email) RETURNING a.id
      ), support AS (
        UPDATE public.support_conversations s SET user_email=t.anon_email,status='closed',updated_at=now()
        FROM target t WHERE lower(s.user_email)=lower(t.email) RETURNING s.id
      ), support_messages AS (
        UPDATE public.support_messages m SET sender_email=t.anon_email,sender_name='حساب محذوف'
        FROM target t WHERE lower(m.sender_email)=lower(t.email) RETURNING m.id
      ), deleted AS (
        DELETE FROM neon_auth."user" u USING target t WHERE u.id=t.id RETURNING u.id
      )
      SELECT id::text FROM deleted`;
    if(!result.length) return json({error:"تعذر حذف الحساب."},500);
    await sql`INSERT INTO public.admin_audit_log(actor_email,action,entity_type,entity_id,details) VALUES (${owner.email},'delete','user',${userId},'{"personal_data_anonymized":true}'::jsonb)`;
    return json({success:true,personal_data_anonymized:true});
  }
  if (request.method === "PATCH" && /^\/api\/admin\/users\/[^/]+$/.test(url.pathname)) {
    const userId=parts[3], body=await request.json().catch(()=>null);
    const action=body?.action;
    const [target]=await sql`SELECT id::text AS id,email,role FROM neon_auth."user" WHERE id=${userId}::uuid`;
    if(!target) return json({error:"الحساب غير موجود."},404);
    if(isOwnerEmail(target.email,env)||target.role==="admin") return json({error:"لا يمكن تعطيل أو تعديل حساب المالك أو حساب إداري."},403);
    if(!["suspend","ban","activate"].includes(action)) return json({error:"إجراء الحساب غير صالح."},400);
    if(action==="activate") {
      await sql`UPDATE neon_auth."user" SET banned=false,"banReason"=NULL,"banExpires"=NULL,"updatedAt"=now() WHERE id=${userId}::uuid`;
    } else {
      const reason=String(body?.reason|| (action==="ban"?"تم إيقاف الحساب بواسطة الإدارة.":"تم تعطيل الحساب مؤقتًا بواسطة الإدارة.")).trim().slice(0,500);
      const expires=action==="suspend"?new Date(Date.now()+7*24*60*60*1000):null;
      await sql`UPDATE neon_auth."user" SET banned=true,"banReason"=${reason},"banExpires"=${expires},"updatedAt"=now() WHERE id=${userId}::uuid`;
      await sql`DELETE FROM neon_auth."session" WHERE "userId"=${userId}::uuid`;
    }
    await sql`INSERT INTO public.admin_audit_log(actor_email,action,entity_type,entity_id,details)
      VALUES (${owner.email},${action},'user',${userId},${JSON.stringify({action,email_masked:target.email.slice(0,1)+"•••"})}::jsonb)`;
    return json({success:true,action});
  }
  if (request.method === "POST" && /^\/api\/admin\/ad-requests\/[^/]+\/republish$/.test(url.pathname)) {
    const adId=parts[3];
    const [ad]=await sql`SELECT a.id,a.listing_id,a.status,a.ends_at,l.status AS listing_status FROM public.ad_requests a JOIN public.domain_listings l ON l.id=a.listing_id WHERE a.id=${adId}::uuid`;
    if(!ad) return json({error:"الإعلان غير موجود."},404);
    if(ad.listing_status==="sold") return json({error:"هذا الدومين مباع بالفعل ولا يمكن إعادة الإعلان عنه."},409);
    const ended=ad.status==="expired" || ad.status==="cancelled" || ad.status==="rejected" || (ad.ends_at && new Date(ad.ends_at).getTime()<=Date.now());
    if(!ended) return json({error:"يمكن إعادة الإعلان بعد انتهاء الحملة فقط."},409);
    const [active]=await sql`SELECT id FROM public.ad_requests WHERE listing_id=${ad.listing_id}
      AND status NOT IN ('expired','cancelled','rejected') AND (ends_at IS NULL OR ends_at>now()) LIMIT 1`;
    if(active) return json({error:"يوجد بالفعل طلب حملة جديدة نشط أو قيد المراجعة لهذا الدومين."},409);
    const [updated]=await sql`INSERT INTO public.ad_requests(listing_id,user_email,requested_days,requested_budget)
      SELECT listing_id,user_email,requested_days,NULL FROM public.ad_requests WHERE id=${adId}::uuid
      RETURNING id,listing_id,status,payment_status,requested_days,created_at`;
    await sql`UPDATE public.domain_listings SET status='pending',featured=false,updated_at=now() WHERE id=${ad.listing_id}`;
    await sql`INSERT INTO public.admin_audit_log(actor_email,action,entity_type,entity_id,details) VALUES (${owner.email},'republish','ad_request',${updated.id},${JSON.stringify({payment_required:true,previous_campaign_id:adId})}::jsonb)`;
    return json({ad_request:updated,message:"تم إنشاء حملة جديدة مستقلة مع الاحتفاظ بالحملة السابقة. لن يُنشر الدومين قبل تحديد السعر وتأكيد الدفع والاعتماد."},201);
  }
  if (request.method === "DELETE" && /^\/api\/admin\/ad-requests\/[^/]+$/.test(url.pathname)) {
    const adId=parts[3];
    const [ad]=await sql`SELECT id,status,ends_at FROM public.ad_requests WHERE id=${adId}::uuid`;
    if(!ad) return json({error:"الإعلان غير موجود."},404);
    const ended=ad.status==="expired" || ad.status==="cancelled" || ad.status==="rejected" || (ad.ends_at && new Date(ad.ends_at).getTime()<=Date.now());
    if(!ended) return json({error:"لا يمكن حذف إعلان ما زال نشطًا أو قيد المراجعة."},409);
    await sql`DELETE FROM public.ad_requests WHERE id=${adId}::uuid`;
    await sql`INSERT INTO public.admin_audit_log(actor_email,action,entity_type,entity_id,details) VALUES (${owner.email},'delete','ad_request',${adId},'{"permanent":true}'::jsonb)`;
    return json({success:true,message:"تم حذف سجل الإعلان نهائيًا، مع الاحتفاظ بالدومين والاستفسارات والمحادثات."});
  }
  if (request.method === "GET" && url.pathname === "/api/admin/ad-requests") {
    const rows=await sql`SELECT a.id,a.listing_id,a.user_email,l.domain_name,a.requested_days,a.requested_budget,a.quoted_amount,a.currency,a.status,a.payment_status,a.admin_note,a.starts_at,a.ends_at,a.created_at
      FROM public.ad_requests a JOIN public.domain_listings l ON l.id=a.listing_id ORDER BY a.created_at DESC LIMIT 200`;
    return json({ad_requests:rows});
  }
  if (request.method === "PATCH" && /^\/api\/admin\/ad-requests\/[^/]+$/.test(url.pathname)) {
    const requestId=parts[3], body=await request.json().catch(()=>null);
    const [current]=await sql`SELECT id,listing_id,status,payment_status,ends_at FROM public.ad_requests WHERE id=${requestId}::uuid`;
    if(!current) return json({error:"طلب الإعلان غير موجود."},404);
    const currentEnded=current.status==="expired"||current.status==="cancelled"||current.status==="rejected"||(current.ends_at&&new Date(current.ends_at).getTime()<=Date.now());
    if(currentEnded) return json({error:"هذا الإعلان منتهٍ أو ملغي. استخدم إجراء إعادة الإعلان لإنشاء حملة جديدة تتطلب تأكيد دفع جديد."},409);
    const [currentListing]=await sql`SELECT status FROM public.domain_listings WHERE id=${current.listing_id}`;
    if(!currentListing) return json({error:"الدومين المرتبط بالإعلان غير موجود."},404);
    if(currentListing.status==="sold" && body?.status==="approved") return json({error:"الدومين مباع بالفعل؛ لا يمكن اعتماد حملة جديدة له أو إعادته إلى السوق."},409);
    const amount=body?.quoted_amount==null||body.quoted_amount===""?null:Number(body.quoted_amount);
    const currency=body?.currency||"EGP", status=body?.status;
    if(amount!==null&&(!Number.isFinite(amount)||amount<0)) return json({error:"قيمة السعر غير صحيحة."},400);
    if(!["pending_review","quoted","payment_review","paid","approved","rejected","cancelled","expired"].includes(status)) return json({error:"حالة الطلب غير صحيحة."},400);
    if(!["EGP","USD"].includes(currency)) return json({error:"العملة غير صحيحة."},400);
    const paymentStatus=body?.payment_status||current.payment_status;
    if(!["unpaid","reported","confirmed","rejected"].includes(paymentStatus)) return json({error:"حالة الدفع غير صحيحة."},400);
    if(status==="approved"&&(paymentStatus!=="confirmed"||!amount)) return json({error:"لا يمكن اعتماد الإعلان قبل تحديد السعر وتأكيد الدفع."},409);
    const note=String(body?.admin_note||"").slice(0,1000);
    const [updated]=await sql`UPDATE public.ad_requests SET quoted_amount=${amount},currency=${currency},status=${status},payment_status=${paymentStatus},admin_note=${note},updated_at=now(),
      starts_at=CASE WHEN ${status}='approved' THEN COALESCE(starts_at,now()) ELSE starts_at END,
      ends_at=CASE WHEN ${status}='approved' THEN COALESCE(ends_at,now()+make_interval(days=>requested_days)) ELSE ends_at END
      WHERE id=${requestId}::uuid RETURNING id,status,payment_status,quoted_amount,currency,admin_note,starts_at,ends_at`;
    if(status==="approved") await sql`UPDATE public.domain_listings SET status='active',featured=true,updated_at=now() WHERE id=${current.listing_id}`;
    if(["rejected","cancelled"].includes(status)) await sql`UPDATE public.domain_listings SET status='rejected',updated_at=now() WHERE id=${current.listing_id} AND status<>'sold'`;
    await sql`INSERT INTO public.admin_audit_log(actor_email,action,entity_type,entity_id,details) VALUES (${owner.email},'moderate','ad_request',${requestId},${JSON.stringify({status,payment_status:paymentStatus,quoted_amount:amount})}::jsonb)`;
    return json({ad_request:updated});
  }
  if (request.method === "GET" && url.pathname === "/api/admin/support/conversations") {
    const rows=await sql`SELECT c.id,c.user_email,c.subject,c.category,c.status,c.created_at,c.updated_at,(SELECT message FROM public.support_messages m WHERE m.conversation_id=c.id ORDER BY created_at ASC LIMIT 1) AS opening_message FROM public.support_conversations c ORDER BY c.updated_at DESC LIMIT 200`;
    return json({conversations:rows});
  }
  // Owner moderation for the domain marketplace.
  if (request.method === "GET" && url.pathname === "/api/marketplace/admin/listings") {
    const rows = await sql`SELECT id, domain_name, description, asking_price, currency, status, featured, created_at FROM public.domain_listings ORDER BY created_at DESC LIMIT 200`;
    return json({ listings: rows });
  }
  if (request.method === "PATCH" && /^\/api\/marketplace\/admin\/listings\/[^/]+$/.test(url.pathname)) {
    const body = await request.json().catch(() => null);
    if (!["active","rejected","reserved","sold"].includes(body?.status)) return json({ error: "حالة غير صالحة." }, 400);
    if (body.status === "active") {
      const [currentListing] = await sql`SELECT status FROM public.domain_listings WHERE id=${parts[4]}::uuid`;
      if (currentListing?.status === "sold") return json({error:"الدومين مسجل كمباع ولا يمكن إعادته إلى السوق بهذه العملية."},409);
      const [ad] = await sql`SELECT id FROM public.ad_requests WHERE listing_id=${parts[4]}::uuid AND status='approved' AND payment_status='confirmed' AND (ends_at IS NULL OR ends_at>now())`;
      if (!ad) return json({error:"لا يمكن نشر الدومين قبل اعتماد الإعلان الممول وتأكيد الدفع."},409);
    }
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

    // Temporary Cloudflare preview hosts are aliases of the canonical production
    // Worker. Proxy every method to production so auth cookies and API requests
    // are handled by the same trusted origin without adding ephemeral hosts to
    // Neon Auth's trusted_origins list.
    if (/^[a-f0-9]{8,}-zoz\.waelmo1012\.workers\.dev$/i.test(url.hostname)) {
      const destination = new URL(url.pathname + url.search, "https://zoz.waelmo1012.workers.dev");
      const headers = new Headers(request.headers);
      headers.set("origin", "https://zoz.waelmo1012.workers.dev");
      if (headers.has("referer")) {
        const referer = new URL(headers.get("referer"));
        referer.host = "zoz.waelmo1012.workers.dev";
        referer.protocol = "https:";
        headers.set("referer", referer.toString());
      }
      headers.delete("host");
      headers.delete("x-forwarded-host");
      headers.delete("x-forwarded-proto");
      const init = { method: request.method, headers, redirect: "manual" };
      if (request.method !== "GET" && request.method !== "HEAD") {
        if (headers.get("content-type")?.includes("application/json")) {
          const body = await request.text();
          init.body = body.split(url.origin).join("https://zoz.waelmo1012.workers.dev");
          headers.delete("content-length");
        } else {
          init.body = request.body;
        }
      }
      try {
        return await fetch(destination, init);
      } catch (error) {
        console.error("ZOZ preview proxy error", error);
        return json({ error: "تعذر الاتصال بنسخة الإنتاج مؤقتًا." }, 502);
      }
    }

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