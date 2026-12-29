// Worker del portal STAR: pide una contraseña única y después sirve los
// archivos estáticos de public/. Todo pedido pasa primero por acá
// (assets.run_worker_first en wrangler.jsonc), salvo /assets/*, que es
// público porque lo usa la pantalla de acceso.
//
// Administración: /admin?clave=<clave> deja una cookie de admin (30 días).
// Solo el admin ve /admin y puede resolver o borrar comentarios.

const COOKIE = "star_session";
const SESSION_DAYS = 7;
const ADMIN_COOKIE = "star_admin";
const ADMIN_DAYS = 30;
const PUBLIC_PREFIXES = ["/assets/"];
// Cada escenario es la misma app (public/visita.html); el código va en la URL.
const SCENARIO_PATH = /^\/escenarios\/[\w-]+\/?$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/login") {
      if (request.method === "POST") return login(request, env, url);
      if (await isAuthenticated(request, env)) return redirect(url, "/");
      return env.ASSETS.fetch(new Request(new URL("/login", url), request));
    }

    if (pathname === "/salir") {
      return redirect(url, "/login", `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    }

    if (PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
      return env.ASSETS.fetch(request);
    }

    const admin = await isAdmin(request, env);
    if (pathname === "/admin" || pathname.startsWith("/admin/") || pathname.startsWith("/admin.")) {
      return adminRoute(request, env, url, admin);
    }

    if (!admin && !(await isAuthenticated(request, env))) {
      if (pathname.startsWith("/api/")) return json({ error: "Sesión vencida: volvé a ingresar." }, 401);
      const next = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname + url.search)}`;
      return redirect(url, `/login${next}`);
    }

    if (pathname.startsWith("/api/")) return api(request, env, url, admin);

    const asset = SCENARIO_PATH.test(pathname) ? new Request(new URL("/visita", url), request) : request;
    const response = await env.ASSETS.fetch(asset);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Robots-Tag", "noindex, nofollow");
    return new Response(response.body, { status: response.status, headers });
  },
};

// ── Comentarios de los testers (D1) ─────────────────────────
// GET    /api/comentarios[?escenario=R1]   lista, más nuevos primero
// POST   /api/comentarios                  { escenario, nombre, comentario, vista }
// PATCH  /api/comentarios/:id              { estado: "abierto" | "resuelto" }
async function api(request, env, url, admin) {
  const { pathname } = url;
  if (pathname === "/api/notas" || pathname.startsWith("/api/notas/")) {
    return admin ? notesApi(request, env, url) : json({ error: "No encontrado." }, 404);
  }
  if (pathname === "/api/comentarios" && request.method === "GET") {
    const escenario = url.searchParams.get("escenario");
    const query = escenario
      ? env.DB.prepare("SELECT * FROM comentarios WHERE escenario = ?1 ORDER BY creado DESC, id DESC LIMIT 200").bind(escenario)
      : env.DB.prepare("SELECT * FROM comentarios ORDER BY creado DESC, id DESC LIMIT 1000");
    const { results } = await query.all();
    return json({ comentarios: results });
  }

  if (pathname === "/api/comentarios" && request.method === "POST") {
    const body = await readJson(request);
    if (!body) return json({ error: "No se pudo leer el comentario." }, 400);
    const escenario = String(body.escenario || "").trim();
    const nombre = String(body.nombre || "").trim();
    const comentario = String(body.comentario || "").trim();
    const vista = body.vista === "desktop" ? "desktop" : "mobile";
    if (!/^[\w-]{1,12}$/.test(escenario)) return json({ error: "Pantalla desconocida." }, 400);
    if (!nombre || nombre.length > 80) return json({ error: "Escribí tu nombre (hasta 80 caracteres)." }, 400);
    if (!comentario || comentario.length > 2000) return json({ error: "Escribí el comentario (hasta 2000 caracteres)." }, 400);
    const row = await env.DB.prepare(
      "INSERT INTO comentarios (escenario, nombre, comentario, vista) VALUES (?1, ?2, ?3, ?4) RETURNING *"
    )
      .bind(escenario, nombre, comentario, vista)
      .first();
    return json({ comentario: row }, 201);
  }

  const byId = pathname.match(/^\/api\/comentarios\/(\d+)$/);
  if (byId && !admin) return json({ error: "Solo el administrador puede modificar comentarios." }, 403);
  if (byId && request.method === "DELETE") {
    const row = await env.DB.prepare("DELETE FROM comentarios WHERE id = ?1 RETURNING id").bind(Number(byId[1])).first();
    return row ? json({ borrado: row.id }) : json({ error: "El comentario no existe." }, 404);
  }
  if (byId && request.method === "PATCH") {
    const body = await readJson(request);
    if (!body || !["abierto", "resuelto"].includes(body.estado)) return json({ error: "Estado inválido." }, 400);
    const row = await env.DB.prepare(
      "UPDATE comentarios SET estado = ?1, resuelto = CASE WHEN ?1 = 'resuelto' THEN strftime('%Y-%m-%dT%H:%M:%SZ', 'now') ELSE NULL END WHERE id = ?2 RETURNING *"
    )
      .bind(body.estado, Number(byId[1]))
      .first();
    return row ? json({ comentario: row }) : json({ error: "El comentario no existe." }, 404);
  }

  return json({ error: "No encontrado." }, 404);
}

// ── Notas de reuniones (solo admin): una nota por fecha ─────
// GET    /api/notas                lista (fecha, título, resumen), más recientes primero
// GET    /api/notas/AAAA-MM-DD     la nota de ese día (vacía si no existe)
// PUT    /api/notas/AAAA-MM-DD     { titulo, contenido }; si ambos quedan vacíos, se borra
// DELETE /api/notas/AAAA-MM-DD
async function notesApi(request, env, url) {
  if (url.pathname === "/api/notas" && request.method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT fecha, titulo, substr(contenido, 1, 140) AS resumen, actualizado FROM notas ORDER BY fecha DESC LIMIT 500"
    ).all();
    return json({ notas: results });
  }

  const match = url.pathname.match(/^\/api\/notas\/(\d{4}-\d{2}-\d{2})$/);
  if (!match) return json({ error: "Fecha inválida." }, 400);
  const fecha = match[1];

  if (request.method === "GET") {
    const nota = await env.DB.prepare("SELECT * FROM notas WHERE fecha = ?1").bind(fecha).first();
    return json({ nota: nota || { fecha, titulo: "", contenido: "", actualizado: null } });
  }

  if (request.method === "PUT") {
    const body = await readJson(request);
    if (!body) return json({ error: "No se pudo leer la nota." }, 400);
    const titulo = String(body.titulo || "").trim().slice(0, 200);
    const contenido = String(body.contenido || "").slice(0, 50000);
    if (!titulo && !contenido.trim()) {
      await env.DB.prepare("DELETE FROM notas WHERE fecha = ?1").bind(fecha).run();
      return json({ nota: { fecha, titulo: "", contenido: "", actualizado: null } });
    }
    const nota = await env.DB.prepare(
      "INSERT INTO notas (fecha, titulo, contenido) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT(fecha) DO UPDATE SET titulo = excluded.titulo, contenido = excluded.contenido, " +
        "actualizado = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') RETURNING *"
    )
      .bind(fecha, titulo, contenido)
      .first();
    return json({ nota });
  }

  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM notas WHERE fecha = ?1").bind(fecha).run();
    return json({ borrada: fecha });
  }

  return json({ error: "No encontrado." }, 404);
}

// ── Administración ─────────────────────────────────────────
async function adminRoute(request, env, url, admin) {
  const clave = url.searchParams.get("clave");
  if (url.pathname === "/admin" && clave) {
    if (!(await adminTokenMatches(clave, env))) return notFound();
    const cookie = `${ADMIN_COOKIE}=${await createToken("admin", ADMIN_DAYS, env.CLAVE_DE_ADMINISTRACION, env)}; Path=/; Max-Age=${ADMIN_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
    return redirect(url, "/admin", cookie);
  }
  if (!admin) return notFound();
  if (url.pathname === "/admin/salir") {
    return redirect(url, "/", `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  }
  const response = await env.ASSETS.fetch(new Request(new URL("/admin", url), request));
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  return new Response(response.body, { status: response.status, headers });
}

async function adminTokenMatches(clave, env) {
  return Boolean(env.CLAVE_DE_ADMINISTRACION) && sameText(clave, env.CLAVE_DE_ADMINISTRACION);
}

async function isAdmin(request, env) {
  return validToken(readCookie(request, ADMIN_COOKIE), "admin", env.CLAVE_DE_ADMINISTRACION, env);
}

function notFound() {
  return new Response("No encontrado", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function login(request, env, url) {
  const form = await request.formData();
  const password = String(form.get("password") || "");
  const next = safeNext(String(form.get("next") || "/"));

  if (!(await passwordMatches(password, env))) {
    const query = new URLSearchParams({ error: "1" });
    if (next !== "/") query.set("next", next);
    return redirect(url, `/login?${query}`);
  }

  const token = await createToken("sesion", SESSION_DAYS, env.CLAVE_PARA_ENTRAR, env);
  const cookie = `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
  return redirect(url, next, cookie);
}

async function passwordMatches(password, env) {
  return Boolean(env.CLAVE_PARA_ENTRAR) && sameText(password, env.CLAVE_PARA_ENTRAR);
}

async function isAuthenticated(request, env) {
  return validToken(readCookie(request, COOKIE), "sesion", env.CLAVE_PARA_ENTRAR, env);
}

// ── Sesiones firmadas ──────────────────────────────────────
// Los tres valores son secretos del Worker en Cloudflare: nunca van en el repo.
//   FIRMA_DE_SESION          firma las cookies (valor al azar)
//   CLAVE_PARA_ENTRAR        contraseña de los testers
//   CLAVE_DE_ADMINISTRACION  clave del link /admin?clave=…
// La cookie es "<vencimiento>.<firma>". La clave vigente entra en la firma: al
// cambiarla caen las sesiones abiertas. Si falta un secreto, nadie entra.
async function sign(kind, expires, clave, env) {
  if (!env.FIRMA_DE_SESION || !clave) return null;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.FIRMA_DE_SESION), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`star:v2:${kind}:${expires}:${await sha256(clave)}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function createToken(kind, days, clave, env) {
  const expires = Date.now() + days * 86400 * 1000;
  const signature = await sign(kind, expires, clave, env);
  if (!signature) throw new Error("Faltan los secretos de acceso en Cloudflare");
  return `${expires}.${signature}`;
}

async function validToken(token, kind, clave, env) {
  const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(token || "");
  if (!match || Number(match[1]) < Date.now()) return false;
  const expected = await sign(kind, match[1], clave, env);
  return Boolean(expected) && timingSafeEqual(match[2], expected);
}

function readCookie(request, name) {
  const match = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? match[1] : "";
}

async function sameText(a, b) {
  return timingSafeEqual(await sha256(a), await sha256(b));
}

function safeNext(next) {
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/login") ? next : "/";
}

function redirect(url, location, cookie) {
  const headers = new Headers({ Location: new URL(location, url).toString(), "Cache-Control": "no-store" });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.byteLength !== right.byteLength) return false;
  return crypto.subtle.timingSafeEqual(left, right);
}
