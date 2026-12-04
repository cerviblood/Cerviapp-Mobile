import { EmailMessage } from "cloudflare:email";
/**
 * Cervi Store — Worker de pagos (Mercado Pago Checkout Pro)
 *
 * Rutas:
 *   GET  /comprar?items=id:cant,id:cant   Formulario de datos del comprador
 *   POST /comprar                         Crea la preferencia y manda al cliente a Mercado Pago
 *   GET  /gracias                         Página de vuelta después del pago
 *   POST /webhook                         Aviso de Mercado Pago (pago aprobado, etc.)
 *   GET  /estado?pedido=..&t=..           Estado del pedido en JSON (lo usa la página de gracias)
 *   GET  /mis-compras                     El cliente ve sus compras y sus keys (email + n° de pedido)
 *   GET  /pedidos?key=TU_CLAVE            Panel con tus pedidos (solo vos)
 *   GET  /puntos                          Puntos del canal: login con Kick, ranking y canjes
 *   GET  /ranking.json                    Top 10 de chatters (lo usa la pestaña Stream de la tienda)
 *   GET  /api/recompensas                 Costos y stock de las recompensas (para la tienda)
 *   GET  /api/yo                          Quién está conectado y sus puntos (solo desde tu dominio)
 *   GET  /pedidos/canjes?key=TU_CLAVE     Tus canjes pendientes + costos de las recompensas
 *
 * Configuración en Cloudflare (Settings del Worker):
 *   - Binding KV:  ORDERS            (namespace "cervi-pedidos")
 *   - Secret:      MP_ACCESS_TOKEN   (Access Token de producción de Mercado Pago)
 *   - Secret:      ADMIN_KEY         (contraseña de respaldo; lo normal es entrar con tu Kick, ver OWNER_KICK)
 *   - Service binding: KEYS_SVC      (apunta al Worker "cervi-keys")
 *   - Secret:      KEYS_ADMIN_TOKEN  (el mismo valor que ADMIN_TOKEN de cervi-keys)
 *   - Variable:    DOWNLOAD_URL      (link de descarga de CerviApp; se muestra solo después del pago)
 *   - Variable:    KICK_CLIENT_ID    (ID del cliente de tu app de Kick)
 *   - Secret:      KICK_CLIENT_SECRET (Secreto del cliente de tu app de Kick)
 *   - Secret:      KICKLET_TOKEN     (token de API de Kicklet)
 *   - Variables (TRANSFERENCIA, opcional): TRANSFER_ALIAS, TRANSFER_CBU, TRANSFER_TITULAR,
 *                  y TRANSFER_BANCO. Si no hay alias
 *                  ni CBU cargados, la opción de transferencia no aparece.
 *
 *   - PayPal (opcional, pagos desde otros países en USD): secretos PAYPAL_CLIENT_ID y PAYPAL_SECRET.
 *   - Mails a clientes (opcional): secreto RESEND_API_KEY + Cron Trigger "0 * * * *".
 *     Variable opcional RECORDATORIO_CUPON = un cupón para regalar en el mail de compra sin terminar.
 *   - Cupones y opiniones: se manejan desde el panel (/pedidos?ver=cupones y /pedidos?ver=opiniones).
 *
 * Cuando se aprueba un pago de un producto con license: true, este Worker
 * le pide a cervi-keys una key nueva (POST /admin/nueva) y la guarda en el pedido.
 *
 * Los precios salen SIEMPRE de este catálogo, nunca de la página,
 * así nadie puede cambiar un precio desde el navegador.
 */

const STORE_NAME = "Cervi Store";
const WHATSAPP = "5491122431117";

const CATALOG = {
  // keys: qué licencias entrega cada producto. "pc" abre solo la app de PC; "movil" solo la del celular.
  // (antes no se mandaba el tipo y TODAS salían de PC: comprabas la de celular y te llegaba una key de PC)
  // CerviApp PC = solo la key de PC. El combo (PC + Mobile) trae una key de cada una.
  "cerviapp":             { name: "CerviApp para PC",                    price: 8000,  usd: 7, digital: true, license: true, keys: ["pc"], dl: "env", dlText: "Instalalo en tu PC y activalo con tu key" },
  "cerviapp-combo":       { name: "Combo CerviApp PC + Mobile (Android)", price: 10000, usd: 9, digital: true, license: true, keys: ["pc", "movil"], dl: "env", dlText: "Una key para tu PC y otra para tu celular Android" },
  "cerviapp-mobile":      { name: "CerviApp Mobile · Controles para celular (Android)", price: 8000,  usd: 7, digital: true, license: true, keys: ["movil"], dl: "https://github.com/cerviblood/Cerviapp-Mobile", dlText: "Instalala en tu Android y activala con tu key" },
  "guia-kick":            { name: "De cero a cobrar en Kick · Guía en PDF", price: 18900, usd: 15, digital: true, archivo: "De cero a cobrar en Kick.pdf", dlText: "La guía en PDF más CerviClip de regalo" },
  "airpods-pro-2":        { name: "Auriculares inalámbricos Pro · USB-C", price: 29999, digital: false, kg: 0.2 },
  "cable-usbc-lightning": { name: "Cable USB-C a Lightning (1 m)",       price: 8000,  digital: false, kg: 0.1 },
  "cable-usbc-usbc":      { name: "Cable USB-C a USB-C trenzado (1 m)",  price: 8000,  digital: false, kg: 0.1 },
  "cargador-usbc-20w":    { name: "Cargador USB-C 20 W",                 price: 25000, digital: false, kg: 0.15 },
  "parlante-go4-pro":     { name: "Parlante GO4PRO",                     price: 25000, digital: false, kg: 0.5 },
  "kit-carga-lightning":  { name: "Kit Carga Rápida · Cable Lightning",  price: 29999, digital: false, kg: 0.25 },
  "kit-carga-usbc":       { name: "Kit Carga Rápida · Cable USB-C",      price: 29999, digital: false, kg: 0.25 },
  "conjunto-bn-s":        { name: "Conjunto Swansea City · Joma · Talle S", price: 32000, digital: false, kg: 0.4 },
  "conjunto-bn-m":        { name: "Conjunto Swansea City · Joma · Talle M", price: 32000, digital: false, kg: 0.4 },
  "conjunto-bn-l":        { name: "Conjunto Swansea City · Joma · Talle L", price: 32000, digital: false, kg: 0.4 },
  "battery-pack":         { name: "Battery Pack magnético (MagSafe)",   price: 20000, digital: false, kg: 0.2 },
  "kit-audio":            { name: "Kit Audio · Auriculares Pro + Parlante GO4PRO", price: 49999, digital: false, kg: 0.7 },
};

// Stock inicial de la tienda. Se usa solo la primera vez: después vive en KV
// (se descuenta solo con cada venta y lo podés cambiar en /pedidos/canjes).
const DEFAULT_STOCK = {"conjunto-bn-s": 40, "conjunto-bn-m": 33, "conjunto-bn-l": 24, "kit-carga-lightning": 31, "kit-carga-usbc": 39, "kit-audio": 35, "airpods-pro-2": 17, "cable-usbc-lightning": 39, "cable-usbc-usbc": 19, "cargador-usbc-20w": 35, "parlante-go4-pro": 25, "battery-pack": 25, "mini-aspiradora": 19, "sopladora-turbo": 27};

// Envíos (precios fijos, los cambiás acá):
//  - CABA y Provincia de Buenos Aires: $5.000
//  - Resto del país: $12.000
//  - Gratis si la compra supera ENVIO_GRATIS_DESDE
//  - Retiro gratis en punto de encuentro (zona Buenos Aires)
const ZONA_BA = ["CABA", "Buenos Aires"];
// CerviApp: "OTRO MÉTODO DE PAGO" (sub en Kick + ticket en Discord), con botón para verlo en inglés
const OTRO_PAGO_HTML = `<style>.otropago{margin:16px 0 4px;padding:14px 16px;border-radius:14px;border:1px solid rgba(83,252,24,.35);background:linear-gradient(135deg,rgba(83,252,24,.08),rgba(255,255,255,.02));text-align:left;font-size:13.5px;line-height:1.5}.otropago .oph{display:flex;align-items:center;gap:10px;justify-content:space-between;margin-bottom:6px}.otropago .oph b{font-weight:800;letter-spacing:.08em;font-size:12.5px;color:#7dff57}.otropago .optr{flex:none;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.06);color:inherit;border-radius:999px;padding:3px 10px;font-size:11.5px;font-weight:700;cursor:pointer}.otropago ol{margin:6px 0 0;padding-left:20px}.otropago li{margin:2px 0}.otropago a{color:#7dff57;font-weight:700}.otropago .en{display:none}.otropago.ing .en{display:block}.otropago.ing .es{display:none}.otropago .op-k{display:inline-flex;gap:8px;flex-wrap:wrap;margin-top:8px}.otropago .op-k a{text-decoration:none;padding:6px 12px;border-radius:9px;background:rgba(83,252,24,.14);border:1px solid rgba(83,252,24,.35)}</style><div class="otropago"><div class="es"><div class="oph"><b>OTRO MÉTODO DE PAGO</b><button type="button" class="optr" onclick="this.closest('.otropago').classList.toggle('ing')">English</button></div>¿No podés pagar con Mercado Pago o transferencia, o sos de otro país? También podés conseguir CerviApp <b>tirando una sub en mi canal de Kick</b> (Kick acepta todos los métodos de pago).<ol><li>Tirá una sub en <a href="https://kick.com/cerviyb" target="_blank" rel="noopener">kick.com/cerviyb</a>.</li><li>Entrá a mi <a href="https://discord.gg/YhcwZaJams" target="_blank" rel="noopener">servidor de Discord</a>.</li><li>Abrí un ticket y mandá la captura de la sub (decinos si la querés para PC o para celular).</li><li>Te damos tu CerviApp por ahí.</li></ol><div class="op-k"><a href="https://kick.com/cerviyb" target="_blank" rel="noopener">Kick</a><a href="https://discord.gg/YhcwZaJams" target="_blank" rel="noopener">Discord</a></div></div><div class="en"><div class="oph"><b>OTHER PAYMENT METHOD</b><button type="button" class="optr" onclick="this.closest('.otropago').classList.toggle('ing')">Español</button></div>Can't pay with Mercado Pago or bank transfer, or are you outside Argentina? You can also get CerviApp <b>by subscribing to my Kick channel</b> (Kick accepts every payment method).<ol><li>Subscribe at <a href="https://kick.com/cerviyb" target="_blank" rel="noopener">kick.com/cerviyb</a>.</li><li>Join my <a href="https://discord.gg/YhcwZaJams" target="_blank" rel="noopener">Discord server</a>.</li><li>Open a ticket and send a screenshot of your sub (tell us if you want it for PC or for your phone).</li><li>We'll give you CerviApp there.</li></ol><div class="op-k"><a href="https://kick.com/cerviyb" target="_blank" rel="noopener">Kick</a><a href="https://discord.gg/YhcwZaJams" target="_blank" rel="noopener">Discord</a></div></div></div>`;
const ENVIO_BA = 5000;
const ENVIO_RESTO = 12000;
const ENVIO_GRATIS_DESDE = 50000;
function envioPrice(provincia, subtotal) {
  if (subtotal >= ENVIO_GRATIS_DESDE) return 0;
  return ZONA_BA.includes(provincia) ? ENVIO_BA : ENVIO_RESTO;
}
const METODOS = {
  envio: "Envío a domicilio (Correo Argentino)",
  retiro: "Retiro gratis en punto de encuentro (zona Buenos Aires)",
};

// ---------------- TRANSFERENCIA BANCARIA (a pedido) ----------------
// El cliente elige "Transferencia", ve tu alias/CBU y el monto, y te manda el comprobante por
// WhatsApp. Vos lo confirmás en el panel de ventas (/pedidos) con "Confirmar transferencia" y
// ahí se descuenta el stock, se genera la key y te llega el mail de venta, igual que con Mercado Pago.
const TRANSFER_HORAS = 48; // tiempo que tiene el cliente para transferir (es un aviso, no se cancela solo)
function transferCfg(env) {
  env = env || {};
  const alias = String(env.TRANSFER_ALIAS || "").trim(), cbu = String(env.TRANSFER_CBU || "").replace(/\s/g, "");
  if (!alias && !cbu) return null;
  return { alias, cbu, titular: String(env.TRANSFER_TITULAR || "").trim(), banco: String(env.TRANSFER_BANCO || "").trim(),
    desc: 0 }; // sin descuento: la transferencia vale lo mismo que Mercado Pago (a pedido)
}
const esTransfer = (o) => o && o.pago === "transferencia";

// Precio de lanzamiento: hasta esta fecha se muestra en el pago cuánto va a salir después.
// Pasada la fecha no se muestra nada (los precios nuevos los cambiás vos en CATALOG y en la página).
const LANZAMIENTO = { hasta: "2026-12-10T00:00:00-03:00", despues: { "cerviapp": 10000, "cerviapp-mobile": 10000, "cerviapp-combo": 12000 } };
function launchHtml(items) {
  const fin = new Date(LANZAMIENTO.hasta).getTime();
  if (!(fin > Date.now())) return "";
  const rows = items.filter((i) => LANZAMIENTO.despues[i.id] > (i.listPrice || i.price));
  if (!rows.length) return "";
  const prox = rows.map((i) => `${esc(String(i.name).split(" · ")[0].replace(/ \(.*\)$/, ""))} pasa a <b>${money(LANZAMIENTO.despues[i.id])}</b>`).join(" · ");
  return `<div class="launch"><div class="launch-h"><span>Precio de lanzamiento</span><b id="cd" data-end="${fin}"></b></div><p>Desde el 10 de diciembre: ${prox}.</p></div>
  <style>.launch{margin-top:14px;padding-top:14px;border-top:1px solid var(--l)}.launch-h{display:flex;justify-content:space-between;align-items:baseline;gap:4px 10px;flex-wrap:wrap}.launch-h span{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--a2)}.launch-h b{font-size:14px;font-weight:600;color:var(--t);font-variant-numeric:tabular-nums}.launch p{margin:6px 0 0;font-size:13px;line-height:1.5;color:var(--m)}.launch p b{color:var(--t);font-weight:600}.norefund{color:var(--f)}.norefund a{color:var(--m)}</style>
  <script>(function(){var el=document.getElementById("cd");if(!el)return;var end=+el.dataset.end;function t(){var ms=end-Date.now();if(ms<=0){el.closest(".launch").remove();return;}var d=Math.floor(ms/864e5),h=Math.floor(ms%864e5/36e5),m=Math.floor(ms%36e5/6e4),s=Math.floor(ms%6e4/1e3);el.textContent="Termina en "+d+"d "+String(h).padStart(2,"0")+":"+String(m).padStart(2,"0")+":"+String(s).padStart(2,"0");}t();setInterval(t,1000);})();</script>`;
}

const PROVINCIAS = ["Buenos Aires","CABA","Catamarca","Chaco","Chubut","Córdoba","Corrientes","Entre Ríos","Formosa","Jujuy","La Pampa","La Rioja","Mendoza","Misiones","Neuquén","Río Negro","Salta","San Juan","San Luis","Santa Cruz","Santa Fe","Santiago del Estero","Tierra del Fuego","Tucumán"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/comprar") await loadServices(env);
      if (path === "/comprar" && request.method === "GET") return checkoutForm(url, {}, {}, env);
      if (path === "/comprar" && request.method === "POST") return createPreference(request, env, url);
      if (path === "/gracias") return thanks(url, env);
      if (path === "/webhook") { ctx.waitUntil(handleWebhook(request, env, url)); return new Response("ok"); }
      if (path === "/estado") return orderStatus(url, env);
      if (path === "/mis-compras") return myPurchases(request, env, url);
      if (path === "/pedidos") return ordersPanel(request, env, url);
      if (path === "/diagnostico") return diagnostics(request, env, url);
      if (path === "/puntos") return pointsPage(request, env, url);
      if (path === "/ranking.json") return rankingJson();
      if (path === "/api/yo") return apiMe(request, env);
      if (path === "/api/recompensas") return apiRewards(env);
      if (path === "/api/stock" && request.method === "POST") { const t = await request.text(); ctx.waitUntil(recordVisit(request, env, t)); return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }); }
      if (path === "/api/stock") return apiStock(env, url);
      if (path === "/puntos/canjear" && request.method === "POST") return redeem(request, env, url);
      if (path === "/kick/login") return kickLogin(env, url);
      if (path === "/kick/callback") return kickCallback(env, url);
      if (path === "/kick/logout") return kickLogout(request, env);
      if (path === "/pedidos/canjes") return canjesPanel(request, env, url);
      if (path === "/comprobante" && request.method === "POST") return uploadReceipt(request, env, url, ctx);
      if (path === "/pedidos/comprobante") return viewReceipt(request, env, url);
      // (cervistore.com solo le pasa al Worker algunas rutas, como /mis-compras/…; /descargar-movil queda por si se agrega)
      if (path === "/api/video-app.mp4") return videoApp(request, env);
      if (path === "/descargar-guia" || path === "/mis-compras/descargar-guia") return descargarGuia(env, url);
      if (path === "/descargar-movil" || path === "/mis-compras/descargar-movil") return descargarMovil();
      if (path === "/cron-prueba") { if (!(await isAdmin(request, env, url))) return denied(url); await runCron(env); return page("Mails", `<h1>Listo</h1><p class="muted">Se revisaron los recordatorios y los pedidos de opinión pendientes.</p>`); }
      if (path === "/") return Response.redirect(url.origin + "/comprar", 302);
      return page("No encontrado", `<h1>Página no encontrada</h1><p class="muted">Volvé a la tienda para seguir comprando.</p>`, 404);
    } catch (err) {
      console.error(err);
      return page("Error", `<h1>Algo salió mal</h1><p class="muted">No pudimos procesar tu pedido. Probá de nuevo en unos minutos o escribinos por WhatsApp.</p>${waBtn("Hola! Tuve un problema al pagar en la tienda.")}`, 500);
    }
  },
  // Cron Trigger (Settings → Triggers → Cron Triggers: 0 * * * *): recordatorios y pedidos de opinión.
  async scheduled(event, env, ctx) { ctx.waitUntil(runCron(env)); },
};

/* ---------------- carrito ---------------- */

// Servicios: se leen de tu página (cervistore.com), así los podés editar desde el editor
// sin tocar este código. Solo se cobran los que tienen "Cobro automático", precio fijo y precio > 0.
let SVC = { at: 0, map: {} };
async function loadServices(env) {
  if (Date.now() - SVC.at < 5 * 60 * 1000) return SVC.map;
  const origin = String(env.SITE_ORIGIN || "https://cervistore.com").split(",")[0].trim();
  try {
    const r = await fetch(origin + "/", { cf: { cacheTtl: 120 } });
    const html = await r.text();
    const m = html.match(/<script type="application\/json" id="store-data">([\s\S]*?)<\/script>/);
    const data = JSON.parse(m[1]);
    const map = {};
    for (const v of (data.store && data.store.services) || []) {
      const price = Math.round(Number(v.price) || 0);
      if (!/^srv-[a-z0-9-]{1,40}$/.test(String(v.id || "")) || !v.pay || v.from || price <= 0 || price > 5000000) continue;
      map[v.id] = { name: String(v.t || "Servicio").slice(0, 80) + (v.unit ? " (" + String(v.unit).slice(0, 20) + ")" : ""), price, digital: true, service: true };
    }
    SVC = { at: Date.now(), map };
  } catch (e) { console.error("servicios", e && e.message); SVC.at = Date.now() - 4 * 60 * 1000; }
  return SVC.map;
}
function parseItems(raw) {
  const items = [];
  for (const part of String(raw || "").split(",")) {
    const [id, q] = part.split(":");
    const p = CATALOG[(id || "").trim()] || SVC.map[(id || "").trim()];
    if (!p) continue;
    const qty = p.digital ? 1 : Math.min(20, Math.max(1, parseInt(q, 10) || 1));
    const prev = items.find((i) => i.id === id.trim());
    if (prev) prev.qty = p.digital ? 1 : Math.min(20, prev.qty + qty);
    else items.push({ id: id.trim(), qty, ...p });
  }
  return items;
}
const itemsParam = (items) => items.map((i) => `${i.id}:${i.qty}`).join(",");
const totalOf = (items) => items.reduce((s, i) => s + i.price * i.qty, 0);
const money = (n) => "$ " + Number(n).toLocaleString("es-AR", { maximumFractionDigits: 0 });

/* ---------------- 1) formulario ---------------- */

async function checkoutForm(url, errors = {}, values = {}, env = {}) {
  const baseItems = parseItems(url.searchParams.get("items") || values.items);
  if (!baseItems.length) {
    return page("Tu carrito está vacío", `<h1>Tu carrito está vacío</h1><p class="muted">Elegí algún producto en la tienda para continuar.</p>`);
  }
  const cupIn = values.cupon != null ? values.cupon : (url.searchParams.get("cupon") || "");
  const cup = await applyCoupon(env, cupIn, baseItems);
  if (cup.error && !errors.cupon) errors = { ...errors, cupon: cup.error };
  const items = cup.items, listTotal = totalOf(baseItems);
  const needsShipping = items.some((i) => !i.digital);
  const tcfg = transferCfg(env);
  const ppOk = !!paypalCfg(env) && items.every((i) => Number(i.usd) > 0);
  const totalUsd = ppOk ? usdOf(items) : 0;
  const subsOk = !!tcfg && items.length === 1 && items[0].id === "guia-kick";
  const porSubs = subsOk && values.pago === "subs";
  const porTransfer = !!tcfg && (values.pago === "transfer" || porSubs);
  const porPaypal = ppOk && values.pago === "paypal";
  const v = (k) => esc(values[k] || "");
  const err = (k) => (errors[k] ? `<span class="err">${esc(errors[k])}</span>` : "");
  const field = (k, label, attrs = "") => `<label class="f"><span>${label}</span><input name="${k}" id="${k}" value="${v(k)}" ${attrs}>${err(k)}</label>`;

  const body = `
  <div class="grid">
    <form method="post" action="/comprar" class="card" id="buy" novalidate>
      <input type="hidden" name="items" value="${esc(itemsParam(items))}">
      <span class="eyebrow">Paso 1 de 2</span>
      <h1>Tus datos</h1>
      <p class="muted">Los usamos para ${needsShipping ? "enviarte el pedido y " : ""}mandarte la confirmación de tu compra.</p>
      ${errors._ ? `<div class="alert">${esc(errors._)}</div>` : ""}
      <div class="row">
        ${field("nombre", "Nombre y apellido", 'autocomplete="name" required')}
      </div>
      <div class="row two">
        ${field("email", "Email", 'type="email" autocomplete="email" required')}
        ${field("telefono", "WhatsApp", 'type="tel" autocomplete="tel" placeholder="11 2345 6789" required')}
      </div>
      ${needsShipping ? `
      <h2>Envío</h2>
      <div class="row">${field("direccion", "Calle, número, piso y depto", 'autocomplete="street-address" required')}</div>
      <div class="row three">
        ${field("ciudad", "Ciudad / Localidad", 'autocomplete="address-level2" required')}
        <label class="f"><span>Provincia</span><select name="provincia" id="provincia" required>
          <option value="">Elegí…</option>
          ${PROVINCIAS.map((p) => `<option${values.provincia === p ? " selected" : ""}>${p}</option>`).join("")}
        </select>${err("provincia")}</label>
        ${field("cp", "Código postal", 'inputmode="numeric" autocomplete="postal-code" required')}
      </div>
      <div class="f"><span>¿Cómo te lo mandamos?</span>
        <label class="opt"><input type="radio" name="metodo" value="envio"${values.metodo !== "retiro" ? " checked" : ""}> <b>Envío a domicilio</b> · <span id="precio-envio">elegí tu provincia</span></label>
        <label class="opt"><input type="radio" name="metodo" value="retiro"${values.metodo === "retiro" ? " checked" : ""}> <b>Retiro gratis</b> en punto de encuentro (zona Buenos Aires)</label>
        <p class="fine" id="retiro-aviso"${values.metodo === "retiro" ? "" : " hidden"}>Si elegís retiro, después de pagar escribinos por <a href="https://wa.me/${WHATSAPP}" target="_blank" rel="noopener">WhatsApp</a> para coordinar el día, la hora y el punto de encuentro.</p>
        <small class="muted">Envío gratis en compras desde ${money(ENVIO_GRATIS_DESDE)}.</small>
      </div>
      <label class="f"><span>Notas para el envío (opcional)</span><input name="notas" id="notas" value="${v("notas")}" maxlength="200"></label>
      ` : ""}
      ${tcfg || ppOk ? `<h2>¿Cómo pagás?</h2>
      <div class="f pagos" style="margin-top:0">
        <label class="opt pay"><input type="radio" name="pago" value="mp"${porTransfer || porPaypal ? "" : " checked"}> <span><b>Mercado Pago</b><small>Tarjeta, débito o dinero en cuenta · en pesos</small></span><em>${money(totalOf(items))}</em></label>
        ${tcfg ? `<label class="opt pay"><input type="radio" name="pago" value="transfer"${porTransfer && !porSubs ? " checked" : ""}> <span><b>Transferencia bancaria</b><small>Desde cualquier banco o billetera de Argentina${tcfg.desc ? ` · <b style="color:var(--ok)">${tcfg.desc}% OFF</b>` : ""}</small></span><em>${money(totalOf(items))}</em></label>` : ""}
        ${ppOk ? `<label class="opt pay"><input type="radio" name="pago" value="paypal"${porPaypal ? " checked" : ""}> <span><b>PayPal · desde otros países</b><small>Tarjeta internacional o saldo de PayPal · en dólares</small></span><em>${usdTxt(totalUsd)}</em></label>` : ""}
        ${subsOk ? `<label class="opt pay"><input type="radio" name="pago" value="subs"${porSubs ? " checked" : ""}> <span><b>3 subs en mi canal de Kick</b><small>En vez de plata: regalás 3 subs en kick.com/cerviyb, o te suscribís 3 meses</small></span><em>3 subs</em></label>` : ""}
      </div>` : ""}
      <p class="fine norefund">Al ser un producto digital con entrega instantánea, no hay reembolsos una vez enviada la key. Si tenés dudas antes de pagar, <a href="https://wa.me/${WHATSAPP}" target="_blank" rel="noopener">escribinos</a>.</p>
      <button class="btn" type="submit" id="pagar">Ir a pagar ${money(totalOf(items))} →</button>
      <p class="fine" id="pago-fine">Vas a pagar en la página segura de Mercado Pago: tarjeta, débito o dinero en cuenta.</p>
      ${items.some((i) => i.license) ? OTRO_PAGO_HTML : ""}
    </form>
    <aside class="card sum">
      <span class="eyebrow">Tu pedido</span>
      ${items.map((i) => `<div class="li"><span><b>${esc(i.name)}</b><small>${i.qty} × ${money(i.listPrice || i.price)}</small></span><b>${money((i.listPrice || i.price) * i.qty)}</b></div>`).join("")}
      ${cup.desc ? `<div class="li"><span><b>Cupón ${esc(cup.code)}</b><small>${esc(couponLabel(cup.coupon))}</small></span><b style="color:var(--ok)">− ${money(cup.desc)}</b></div>` : ""}
      <div class="cup">
        <div class="cup-row"><input name="cupon" id="cupon" form="buy" value="${esc(cup.code || normCode(cupIn))}" placeholder="¿Tenés un cupón?" autocomplete="off" maxlength="24" aria-label="Cupón de descuento"><button class="btn ghost sm" type="submit" form="buy" name="accion" value="cupon" style="margin:0">Aplicar</button></div>
        ${errors.cupon ? `<span class="err">${esc(errors.cupon)}</span>` : cup.desc ? `<span class="okc">✓ Cupón aplicado: ahorrás ${money(cup.desc)}</span>` : ""}
      </div>
      ${needsShipping ? `<div class="li"><span><b>Envío</b><small id="envio-det">Elegí provincia y método</small></span><b id="envio-monto">—</b></div>` : ""}
      ${tcfg && tcfg.desc ? `<div class="li" id="desc-row" hidden><span><b>Descuento por transferencia</b><small>${tcfg.desc}% sobre los productos</small></span><b id="desc-monto" style="color:var(--ok)"></b></div>` : ""}
      <div class="tot"><span>A pagar</span><b id="total-final">${money(totalOf(items))}</b></div>
      ${launchHtml(items)}
      <p class="fine" id="pp-note" hidden>En PayPal el precio es un poco más alto porque PayPal cobra una comisión por cada pago internacional.</p>
    </aside>
  </div>
  <style>.pagos .opt.pay{display:grid;grid-template-columns:auto 1fr auto;gap:12px;align-items:center;padding:14px 16px;margin-top:8px;border-radius:14px;background:var(--bg2);box-shadow:inset 0 0 0 1px var(--l2);cursor:pointer;transition:box-shadow .2s}.pagos .opt.pay:has(input:checked){box-shadow:inset 0 0 0 2px var(--a);background:var(--as)}.pagos .opt.pay small{display:block;color:var(--m);font-size:13px}.pagos .opt.pay em{font-style:normal;font-weight:600;white-space:nowrap}
  .cup{margin:14px 0 4px}.cup-row{display:flex;gap:8px}.cup-row input{flex:1;text-transform:uppercase;font-family:"Geist Mono",monospace;font-size:14px;padding:10px 14px;border-radius:999px}.cup .err,.cup .okc{display:block;margin-top:8px;font-size:13px}.okc{color:var(--ok)}</style>
  <script>(function(){
    var SHIP=${needsShipping ? 1 : 0}, BA=${JSON.stringify(ZONA_BA)}, P1=${ENVIO_BA}, P2=${ENVIO_RESTO}, FREE=${ENVIO_GRATIS_DESDE}, SUB=${totalOf(items)}, DESC=${tcfg ? tcfg.desc : 0}, USD=${JSON.stringify(ppOk ? usdTxt(totalUsd) : "")};
    function m(n){return "$ "+Number(n).toLocaleString("es-AR");}
    function $(id){return document.getElementById(id);}
    function price(p){return SUB>=FREE?0:(BA.indexOf(p)>=0?P1:P2);}
    function up(){
      var e=0;
      if(SHIP){var p=$("provincia").value, ret=(document.querySelector('input[name=metodo]:checked')||{}).value==="retiro";
        var c=p?price(p):0; e=ret?0:c;
        var av=$("retiro-aviso"); if(av) av.hidden=!ret;
        ["direccion","cp"].forEach(function(id){var el=$(id);if(el)el.required=!ret;});
        $("precio-envio").textContent=SUB>=FREE?"¡gratis!":(p?m(c):"elegí tu provincia");
        $("envio-det").textContent=ret?"Retiro en punto de encuentro":(p?"A domicilio en "+p:"Elegí provincia y método");
        $("envio-monto").textContent=ret||(p&&!c)?"Gratis":(p?m(c):"—");}
      var pg=(document.querySelector('input[name=pago]:checked')||{}).value, sb=pg==="subs", tr=pg==="transfer", pp=pg==="paypal";
      var d=tr?Math.round(SUB*DESC/100):0;
      if($("desc-row")){$("desc-row").hidden=!d;$("desc-monto").textContent="− "+m(d);}
      $("total-final").textContent=pp?USD:m(SUB-d+e);
      $("pp-note").hidden=!pp;
      $("pagar").textContent=sb?"Continuar con los 3 subs →":pp?"Pagar "+USD+" con PayPal →":(tr?"Continuar con la transferencia ":"Ir a pagar ")+m(SUB-d+e)+" →";
      $("pago-fine").textContent=sb?"En el siguiente paso te decimos cómo mandar los 3 subs. Apenas los veo, te llega la guía.":pp?"Vas a pagar en PayPal con tarjeta internacional o tu saldo. Apenas se aprueba, ves tu key acá.":tr?"En el siguiente paso te mostramos el alias/CBU y el monto exacto. Después nos mandás el comprobante por WhatsApp.":"Vas a pagar en la página segura de Mercado Pago: tarjeta, débito o dinero en cuenta.";
    }
    if(SHIP){$("provincia").addEventListener("change",up);
      document.querySelectorAll('input[name=metodo]').forEach(function(r){r.addEventListener("change",up);});}
    document.querySelectorAll('input[name=pago]').forEach(function(r){r.addEventListener("change",up);});
    up();})();</script>`;
  return page("Finalizar compra", body, Object.keys(errors).length ? 400 : 200);
}

/* ---------------- 2) crear preferencia ---------------- */

async function createPreference(request, env, url) {
  const form = await request.formData();
  const values = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v).trim().slice(0, 200)]));
  const baseItems = parseItems(values.items);
  if (!baseItems.length) return checkoutForm(url, {}, values, env);
  values.cupon = normCode(values.cupon);
  if (values.accion === "cupon") return checkoutForm(url, values.cupon ? {} : { cupon: "Escribí el código del cupón." }, values, env);
  const cup = await applyCoupon(env, values.cupon, baseItems);
  if (cup.error) return checkoutForm(url, { cupon: cup.error + " Sacalo o probá con otro." }, values, env);
  const items = cup.items;
  const needsShipping = items.some((i) => !i.digital);

  const errors = {};
  if (values.nombre.length < 3) errors.nombre = "Escribí tu nombre y apellido.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email || "")) errors.email = "Revisá el email.";
  if ((values.telefono || "").replace(/\D/g, "").length < 8) errors.telefono = "Revisá el número.";
  if (needsShipping && !METODOS[values.metodo]) values.metodo = "envio";
  const retiro = values.metodo === "retiro";
  if (needsShipping) {
    if (!retiro && (values.direccion || "").length < 5) errors.direccion = "Completá la dirección.";
    if ((values.ciudad || "").length < 2) errors.ciudad = "Completá la ciudad.";
    if (!PROVINCIAS.includes(values.provincia)) errors.provincia = "Elegí la provincia.";
    if (!retiro && !/^[A-Za-z]?\d{4}[A-Za-z]{0,3}$/.test((values.cp || "").replace(/\s/g, ""))) errors.cp = "Revisá el código postal.";
  }
  if (Object.keys(errors).length) return checkoutForm(url, errors, values, env);

  // Stock: no dejamos pagar más unidades de las que hay.
  const stock = await getStock(env);
  for (const i of items) {
    if (i.digital) continue;
    const left = Number(stock[i.id]) || 0;
    if (i.qty > left) return checkoutForm(url, { _: left ? `De ${i.name} quedan ${left}. Ajustá la cantidad.` : `${i.name} está sin stock.` }, values, env);
  }
  const envioCosto = needsShipping && !retiro ? envioPrice(values.provincia, totalOf(items)) : 0;

  const tcfg = transferCfg(env);
  const porSubs = !!tcfg && values.pago === "subs" && items.length === 1 && items[0].id === "guia-kick";
  const porTransfer = !!tcfg && (values.pago === "transfer" || porSubs);
  const porPaypal = !porTransfer && values.pago === "paypal" && !!paypalCfg(env) && items.every((i) => Number(i.usd) > 0);
  const descuento = porTransfer && !porSubs ? Math.round(totalOf(items) * tcfg.desc / 100) : 0;

  const orderId = "CS-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  const order = {
    id: orderId,
    createdAt: new Date().toISOString(),
    status: "pendiente",
    items: items.map(({ id, name, price, qty, digital, license, service, usd, listPrice }) => ({ id, name, price, qty, digital, license: !!license, service: !!service, usd: usd || 0, listPrice: listPrice || price })),
    token: randToken(),
    total: totalOf(items) - descuento + envioCosto,
    pago: porTransfer ? "transferencia" : porPaypal ? "paypal" : "mercadopago",
    descuento: (descuento || 0) + (cup.desc || 0),
    cupon: cup.desc ? cup.code : "",
    buyer: { nombre: values.nombre, email: values.email, telefono: values.telefono },
    envio: needsShipping ? { metodo: METODOS[values.metodo], costo: envioCosto, direccion: values.direccion, ciudad: values.ciudad, provincia: values.provincia, cp: values.cp, notas: values.notas || "" } : null,
  };

  if (porSubs) order.subs = 3;

  // Transferencia (y subs de Kick): se guarda el pedido y se muestran las instrucciones, sin pasar por Mercado Pago.
  if (porTransfer) {
    order.venceAt = new Date(Date.now() + TRANSFER_HORAS * 3600000).toISOString();
    await env.ORDERS.put("order:" + orderId, JSON.stringify(order));
    try { await avisarTransferMail(env, order); } catch (e) { console.error("aviso transfer", e && e.message); }
    return Response.redirect(`${url.origin}/gracias?pedido=${orderId}&t=${order.token}`, 303);
  }

  // PayPal: pedido en dólares, se cobra cuando el cliente vuelve a /gracias.
  if (porPaypal) {
    order.moneda = "USD"; order.totalUsd = usdOf(items);
    try {
      const pp = await ppCreateOrder(env, order, url);
      order.ppId = pp.id;
      await env.ORDERS.put("order:" + orderId, JSON.stringify(order));
      await env.ORDERS.put("pend:" + orderId, order.createdAt, { expirationTtl: 5 * 86400 });
      return Response.redirect(pp.href, 303);
    } catch (e) {
      console.error("PayPal", e && e.message);
      return checkoutForm(url, { _: "No pudimos conectar con PayPal. Probá de nuevo en un momento o elegí otro medio de pago." }, values, env);
    }
  }

  const pref = {
    items: items.map((i) => ({ id: i.id, title: i.name, quantity: i.qty, unit_price: i.price, currency_id: "ARS" }))
      .concat(envioCosto ? [{ id: "envio", title: "Envío a domicilio · " + values.provincia, quantity: 1, unit_price: envioCosto, currency_id: "ARS" }] : []),
    payer: { name: values.nombre, email: values.email },
    external_reference: orderId,
    back_urls: {
      success: `${url.origin}/gracias?pedido=${orderId}&t=${order.token}`,
      pending: `${url.origin}/gracias?pedido=${orderId}&t=${order.token}`,
      failure: `${url.origin}/gracias?pedido=${orderId}&t=${order.token}&error=1`,
    },
    auto_return: "approved",
    notification_url: `${url.origin}/webhook`,
    statement_descriptor: "CERVISTORE",
  };

  const res = await fetch("https://api.mercadopago.com/checkout/preferences", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`, "Content-Type": "application/json", "X-Idempotency-Key": orderId },
    body: JSON.stringify(pref),
  });
  if (!res.ok) {
    console.error("MP preference error", res.status, await res.text());
    return checkoutForm(url, { _: "No pudimos conectar con Mercado Pago. Probá de nuevo en un momento." }, values, env);
  }
  const data = await res.json();
  order.preferenceId = data.id;
  await env.ORDERS.put("order:" + orderId, JSON.stringify(order));
  await env.ORDERS.put("pend:" + orderId, order.createdAt, { expirationTtl: 5 * 86400 });
  return Response.redirect(data.init_point, 303);
}

/* ---------------- 3) webhook + confirmación de pagos ---------------- */

async function handleWebhook(request, env, url) {
  let paymentId = url.searchParams.get("data.id") || (url.searchParams.get("topic") === "payment" ? url.searchParams.get("id") : null);
  if (!paymentId && request.method === "POST") {
    try {
      const body = await request.json();
      if (body && (body.type === "payment" || body.topic === "payment") && body.data && body.data.id) paymentId = String(body.data.id);
    } catch (_) {}
  }
  if (paymentId) await processPayment(env, paymentId);
}

// Consulta el pago directo a Mercado Pago (la única fuente confiable),
// actualiza el pedido y, si está pagado, genera las keys que falten.
async function processPayment(env, paymentId, expectedOrderId) {
  if (!/^\d+$/.test(String(paymentId || ""))) return null;
  const res = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
    headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
  });
  if (!res.ok) return null;
  const pay = await res.json();
  if (expectedOrderId && pay.external_reference !== expectedOrderId) return null;
  const key = "order:" + pay.external_reference;
  const raw = await env.ORDERS.get(key);
  if (!raw) return null;
  const order = JSON.parse(raw);

  const map = { approved: "pagado", authorized: "pendiente", pending: "pendiente", in_process: "pendiente", in_mediation: "revisar", rejected: "rechazado", cancelled: "cancelado", refunded: "reembolsado", charged_back: "contracargo" };
  const newStatus = map[pay.status] || pay.status;
  if (!(order.status === "enviado" && newStatus === "pagado")) {
    if (newStatus === "pagado" && Math.round(pay.transaction_amount) < Math.round(order.total)) {
      order.status = "revisar";
      order.nota = "El monto pagado no coincide con el total del pedido.";
    } else {
      order.status = newStatus;
    }
  }
  order.paymentId = String(pay.id);
  order.paidAt = pay.date_approved || order.paidAt || null;
  order.metodo = pay.payment_method_id || "";
  await env.ORDERS.put(key, JSON.stringify(order));
  if (order.status === "pagado") await onPaid(env, order);
  return order;
}

// Genera (una sola vez) las keys de los productos con licencia.
// CerviApp (PC) = 1 key de PC + 1 key de celular. CerviApp Mobile = 1 key de celular.
function tiposDe(item) {
  const c = CATALOG[item.id] || {};
  if (Array.isArray(c.keys) && c.keys.length) return c.keys;
  // producto sin "keys" (por las dudas): se adivina por el nombre
  return /mobile|movil|móvil|celular|android/i.test(String(item.id || "") + " " + String(item.name || "")) ? ["movil"] : ["pc", "movil"];
}
function keysQueTocan(order) {
  const out = [];
  for (const i of order.items.filter((x) => x.license)) for (let n = 0; n < i.qty; n++) for (const t of tiposDe(i)) out.push({ item: i, tipo: t });
  return out;
}
async function ensureKeys(env, order) {
  const queue = keysQueTocan(order), need = queue.length;
  order.keys = order.keys || [];
  if (order.keys.length >= need) return order;
  if (!env.KEYS_SVC || !env.KEYS_ADMIN_TOKEN) { order.keyError = "Falta configurar KEYS_SVC o KEYS_ADMIN_TOKEN."; await saveOrder(env, order); return order; }

  // Releemos justo antes, por si otro aviso de Mercado Pago ya generó la key.
  const fresh = JSON.parse((await env.ORDERS.get("order:" + order.id)) || "null");
  if (fresh && fresh.keys && fresh.keys.length >= need) { Object.assign(order, fresh); return order; }

  while (order.keys.length < need) {
    const q = queue[order.keys.length], it = q.item, tipo = q.tipo;
    const c = CATALOG[it.id] || {};
    try {
      const r = await env.KEYS_SVC.fetch("https://cervi-keys/admin/nueva", {
        method: "POST",
        headers: { "x-admin-token": env.KEYS_ADMIN_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ tipo, nota: `Web ${order.id} · ${order.buyer.nombre || ""} · ${order.buyer.email}`.slice(0, 120) }),
      });
      const data = await r.json();
      if (!data.ok || !data.key) throw new Error(data.motivo || "sin key");
      const dl = tipo === "movil"
        ? (/^https:\/\//.test(env.DOWNLOAD_URL_MOVIL || "") ? env.DOWNLOAD_URL_MOVIL : (c.dl && c.dl !== "env" ? c.dl : "https://github.com/cerviblood/Cerviapp-Mobile"))
        : (env.DOWNLOAD_URL || "");
      order.keys.push({ key: data.key, tipo, producto: tipo === "movil" ? "CerviApp Mobile (celular Android)" : "CerviApp para PC", dl, dlText: tipo === "movil" ? "Instalala en tu Android y activala con esta key" : "Instalalo en tu PC y activalo con esta key", creada: new Date().toISOString() });
      delete order.keyError;
    } catch (e) {
      order.keyError = "No se pudo generar la key: " + (e && e.message || e);
      break;
    }
  }
  await saveOrder(env, order);
  if (order.keys.length >= need && need > 0 && !order.keysMailed) {
    try { await mailKeys(env, order); order.keysMailed = new Date().toISOString(); await saveOrder(env, order); }
    catch (e) { console.error("mail keys", e && e.message); }
  }
  return order;
}
// Guía de instalación que ve el comprador después de pagar (y en Mis compras).
// Los nombres de archivo salen de github.com/cerviblood/cerviapp/releases (cambia el número de versión, no el nombre).
function guideSteps(tipo) {
  if (tipo === "movil") return [{ t: "Android", steps: [
    ["Descargá la app desde el celular", "Tocá <b>Descargar</b> en tu key de CerviApp Mobile. Se baja un archivo que termina en <b>.apk</b> (por ejemplo <span class='mono'>CerviApp-movil_5.apk</span>)."],
    ["Instalala", "Abrí el archivo desde las notificaciones o desde Descargas. Si el celu dice que no permite instalar apps de este origen, tocá <b>Configuración</b>, activá <b>Permitir de esta fuente</b> para tu navegador y volvé a tocar <b>Instalar</b>."],
    ["Activala", "Abrí CerviApp, pegá tu key y listo. Si ya tenías una versión anterior, se instala encima sin perder nada."]] }];
  return [
    { t: "Windows", steps: [
      ["Descargá el instalador", "Tocá <b>Descargar</b> en tu key de PC. En la página que se abre bajá el archivo que dice <b>CerviApp-Setup</b> y termina en <b>.exe</b> (por ejemplo <span class='mono'>CerviApp-Setup-1.9.39.exe</span>). Solo si tu PC es muy vieja (32 bits) usá el que dice <b>Windows-32bits</b>."],
      ["Instalala", "Abrí el .exe. Si aparece \"Windows protegió tu PC\", tocá <b>Más información</b> y después <b>Ejecutar de todas formas</b>."],
      ["Activala", "Abrí CerviApp, pegá tu key y listo. Se actualiza sola."]] },
    { t: "Mac", steps: [
      ["Descargá", "Bajá el archivo que dice <b>CerviApp-Mac</b> y termina en <b>.dmg</b>."],
      ["Instalala", "Abrí el .dmg y arrastrá CerviApp a la carpeta <b>Aplicaciones</b>. La primera vez abrila con clic derecho → <b>Abrir</b>."],
      ["Activala", "Pegá tu key y listo."]] },
    { t: "Linux", steps: [
      ["Descargá", "Bajá el archivo que dice <b>CerviApp-Linux</b> y termina en <b>.AppImage</b>."],
      ["Abrila", "Clic derecho → Propiedades → Permisos → marcá <b>Permitir ejecutar como programa</b>, y abrila con doble clic."],
      ["Activala", "Pegá tu key y listo."]] },
  ];
}
function installGuide(order) {
  const tipos = [...new Set(keysQueTocan(order).map((q) => q.tipo))];
  const blocks = tipos.flatMap((t) => guideSteps(t));
  if (!blocks.length) return "";
  const pc = tipos.includes("pc");
  return `<div class="card guide" style="margin-top:16px;text-align:left">
    <h2 style="margin:0 0 4px">Cómo instalarla</h2>
    <p class="muted" style="margin:0 0 6px;font-size:14px">Elegí tu sistema y seguí los pasos. Te lo mandamos también por mail.</p>
    ${blocks.map((b, i) => `<details${i === 0 ? " open" : ""}><summary>${b.t}</summary><ol>${b.steps.map((s) => `<li><b>${s[0]}</b><span>${s[1]}</span></li>`).join("")}</ol></details>`).join("")}
    ${pc ? `<p class="fine">Los archivos que terminan en <b>.blockmap</b> o <b>.yml</b> no los bajes: son para las actualizaciones automáticas.</p>` : ""}
    <p class="fine">Cada key es para 1 equipo y queda asociada al primero donde la actives. ¿Te trabaste en algún paso? <a href="https://wa.me/${WHATSAPP}?text=${encodeURIComponent("Hola! Necesito ayuda para instalar CerviApp (pedido " + order.id + ").")}" target="_blank" rel="noopener">Escribinos por WhatsApp</a> y te ayudamos hasta que quede andando.</p>
    <style>.guide details{border-top:1px solid var(--l);padding:4px 0}.guide summary{cursor:pointer;list-style:none;padding:12px 0;font-weight:600;font-size:16px;display:flex;justify-content:space-between}.guide summary::after{content:"+";color:var(--m)}.guide details[open] summary::after{content:"−"}.guide summary::-webkit-details-marker{display:none}.guide ol{list-style:none;margin:0 0 12px;padding:0;display:grid;gap:12px;counter-reset:g}.guide li{counter-increment:g;display:grid;grid-template-columns:28px 1fr;gap:4px 12px;font-size:14.5px;line-height:1.5}.guide li::before{content:counter(g);grid-row:span 2;width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:13px;color:var(--ai);background:var(--a)}.guide li span{color:var(--m)}.guide li span b{color:var(--t)}</style>
  </div>`;
}
function guideMail(order) {
  const tipos = [...new Set(keysQueTocan(order).map((q) => q.tipo))];
  return tipos.flatMap((t) => guideSteps(t)).map((b) => `<div style="margin:18px 0 0"><div style="font-size:15px;font-weight:bold;color:#F5F5F7;margin-bottom:8px">${b.t}</div>${b.steps.map((s, i) => `<div style="font-size:14px;line-height:1.55;color:#A1A1AA;margin:0 0 8px"><b style="color:#F5F5F7">${i + 1}. ${s[0]}.</b> ${s[1].replace(/<span class='mono'>/g, "").replace(/<\/span>/g, "").replace(/<b>/g, '<b style="color:#F5F5F7">')}</div>`).join("")}</div>`).join("");
}
// Le manda al comprador sus keys y los links de descarga (una sola vez por pedido). Usa Resend.
async function mailKeys(env, o) {
  if (!env.RESEND_API_KEY || !o.buyer || !o.buyer.email) return;
  const nombre = escM(String(o.buyer.nombre || "").split(" ")[0]);
  const keys = (o.keys || []).map((k) => `<div style="margin:0 0 14px;padding:16px;border-radius:16px;background:#0D0D10;border:1px solid #232328">
    <div style="font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#A1A1AA">Tu key de ${escM(k.producto)}</div>
    <div style="margin:8px 0 0;font:bold 20px/1.3 'Courier New',monospace;color:#8CC8FF;word-break:break-all">${escM(k.key)}</div>
    ${/^https:\/\//.test(k.dl || "") ? `<a href="${escM(k.dl)}" style="display:inline-block;margin-top:12px;padding:10px 18px;border-radius:999px;background:#5AB0FF;color:#03101F;font-weight:bold;text-decoration:none;font-size:14px">Descargar</a>` : ""}
    ${k.dlText ? `<div style="margin-top:8px;font-size:13px;color:#73737D">${escM(k.dlText)}</div>` : ""}</div>`).join("");
  const link = `${SITE_HOME}/mis-compras?pedido=${encodeURIComponent(o.id)}&t=${encodeURIComponent(o.token)}`;
  const html = mailShell(`${nombre ? nombre + ", a" : "A"}cá está tu CerviApp`,
    `<p style="margin:0 0 18px;font-size:15px;line-height:1.55;color:#A1A1AA">Gracias por tu compra (pedido <b style="color:#F5F5F7">${escM(o.id)}</b>). Guardá este mail: acá tenés tu key y la descarga.</p>${keys}
    <div style="margin:22px 0 0;font-size:18px;font-weight:bold;color:#F5F5F7">Cómo instalarla</div>${guideMail(o)}
    <p style="margin:14px 0 0;font-size:13px;color:#73737D">Los archivos .blockmap o .yml no los bajes: son para las actualizaciones automáticas.</p>
    ${mailBtn(link, "Ver mi compra")}
    <p style="margin:18px 0 0;font-size:13px;color:#73737D">¿Algún problema para instalarla? Respondé este mail o escribinos por WhatsApp.</p>`, o);
  await sendMail(env, o.buyer.email, "Tu key de CerviApp", html);
}
// ---------------- AVISO POR MAIL DE CADA VENTA (a pedido) ----------------
// Usa "Email Routing" de Cloudflare: te manda un mail a TU casilla (la verificada) cada vez que se
// aprueba un pago. Hace falta:
//   - binding "Send email" llamado AVISO_MAIL (con tu mail como destino)
//   - variable AVISO_MAIL_PARA = tu mail (el mismo del binding)
//   - variable AVISO_MAIL_DE  = una dirección de tu dominio, ej: ventas@cervistore.com (opcional)
// Si no está configurado, no hace nada. Se manda UNA sola vez por pedido.
function b64utf8(t) { const b = new TextEncoder().encode(String(t)); let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
function plata(n) { try { return "$" + Math.round(Number(n) || 0).toLocaleString("es-AR"); } catch (e) { return "$" + n; } }
function escM(t) { return String(t == null ? "" : t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
async function avisarVentaMail(env, order) {
  if (!env.AVISO_MAIL || !env.AVISO_MAIL_PARA) return;
  const fresh = JSON.parse((await env.ORDERS.get("order:" + order.id)) || "null") || order;
  if (fresh.avisoMail) return;
  fresh.avisoMail = new Date().toISOString(); order.avisoMail = fresh.avisoMail;
  await env.ORDERS.put("order:" + fresh.id, JSON.stringify(fresh));
  const o = fresh, b = o.buyer || {}, e = o.envio;
  const prods = o.items.map((i) => `${i.qty} × ${i.name}`).join(", ");
  const asunto = `🛒 Nueva venta ${o.moneda === "USD" ? usdTxt(o.totalUsd) : plata(o.total)} — ${prods}`.slice(0, 150);
  const fila = (k, v) => v ? `<tr><td style="padding:6px 12px;color:#8391b1;white-space:nowrap">${k}</td><td style="padding:6px 12px;color:#e7ecf5"><b>${v}</b></td></tr>` : "";
  const tel = String(b.telefono || "").replace(/\D/g, "");
  const wa = tel ? `https://wa.me/${tel.replace(/^(?!54)/, "549")}` : "";
  const html = `<div style="font-family:Arial,sans-serif;background:#0b1020;padding:20px;color:#e7ecf5">
<h2 style="margin:0 0 6px">🛒 Nueva venta en Cervi Store</h2>
<div style="color:#8391b1;margin-bottom:14px">Pedido ${escM(o.id)} · ${escM(new Date(o.paidAt || Date.now()).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour12: false }))} hs</div>
<table style="border-collapse:collapse;background:#121a30;border-radius:10px">
${fila("Productos", o.items.map((i) => `${i.qty} × ${escM(i.name)} (${plata(i.price * i.qty)})`).join("<br>"))}
${fila("Total cobrado", o.moneda === "USD" ? escM(usdTxt(o.totalUsd)) + " (PayPal)" : plata(o.total))}
${o.cupon ? fila("Cupón", escM(o.cupon)) : ""}
${fila("Método de pago", escM(({ account_money: "Dinero en cuenta de Mercado Pago", visa: "Visa", master: "Mastercard", amex: "American Express", debvisa: "Visa débito", debmaster: "Mastercard débito", maestro: "Maestro", naranja: "Naranja", cabal: "Cabal", rapipago: "Rapipago", pagofacil: "Pago Fácil", transferencia: "Transferencia bancaria", paypal: "PayPal" })[o.metodo] || o.metodo || ""))}
${fila("ID de pago (MP)", escM(o.paymentId || ""))}
${o.descuento ? fila("Descuento", plata(o.descuento)) : ""}
${fila("Comprador", escM(b.nombre))}
${fila("Mail", escM(b.email))}
${fila("Teléfono", escM(b.telefono) + (wa ? ` · <a style="color:#5b8cff" href="${wa}">WhatsApp</a>` : ""))}
${e ? fila("Entrega", escM(e.metodo)) : fila("Entrega", "Digital (descarga + key)")}
${e && e.direccion ? fila("Dirección", escM([e.direccion, e.ciudad, e.provincia, e.cp].filter(Boolean).join(", "))) : ""}
${e && e.costo ? fila("Envío", plata(e.costo)) : ""}
${e && e.notas ? fila("Notas", escM(e.notas)) : ""}
${(o.keys || []).length ? fila("Keys entregadas", o.keys.map((k) => `${escM(k.key)} <span style="color:#8391b1">(${k.tipo === "movil" ? "celular" : "PC"})</span>`).join("<br>")) : ""}
${o.keyError ? fila("⚠️ Error de key", escM(o.keyError)) : ""}
</table></div>`;
  await mandarMail(env, asunto, html, o.id);
}
async function mandarMail(env, asunto, html, id, adjunto) {
  const de = env.AVISO_MAIL_DE || "ventas@cervistore.com";
  const raw = [
    `From: Cervi Store <${de}>`,
    `To: <${env.AVISO_MAIL_PARA}>`,
    `Subject: =?UTF-8?B?${b64utf8(asunto)}?=`,
    `Message-ID: <${id}.${Date.now()}@${de.split("@")[1] || "cervistore.com"}>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
  ];
  if (adjunto) {
    const bnd = "cs" + randToken().slice(0, 24);
    let bin = ""; const u8 = new Uint8Array(adjunto.data);
    for (let k = 0; k < u8.length; k += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
    raw.push(`Content-Type: multipart/mixed; boundary="${bnd}"`, "", `--${bnd}`,
      "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64utf8(html).replace(/.{1,76}/g, "$&\r\n"),
      `--${bnd}`, `Content-Type: ${adjunto.tipo}; name="${adjunto.nombre}"`, "Content-Transfer-Encoding: base64", `Content-Disposition: attachment; filename="${adjunto.nombre}"`, "",
      btoa(bin).replace(/.{1,76}/g, "$&\r\n"), `--${bnd}--`, "");
  } else {
    raw.push("Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64utf8(html).replace(/.{1,76}/g, "$&\r\n"));
  }
  const rawStr = raw.join("\r\n");
  await env.AVISO_MAIL.send(new EmailMessage(de, env.AVISO_MAIL_PARA, rawStr));
}
// Aviso: el cliente adjuntó el comprobante (va adjunto al mail, para revisarlo desde el celu).
async function avisarComprobanteMail(env, o, buf, tipo, origin) {
  if (!env.AVISO_MAIL || !env.AVISO_MAIL_PARA) return;
  const b = o.buyer || {};
  const prods = o.items.map((i) => `${i.qty} × ${i.name}`).join(", ");
  const panel = (origin || "") + "/pedidos";
  const html = `<div style="font-family:Arial,sans-serif;background:#0b1020;padding:20px;color:#e7ecf5">
<h2 style="margin:0 0 6px">📎 Comprobante de transferencia</h2>
<div style="color:#8391b1;margin-bottom:14px">Pedido ${escM(o.id)} · ${escM(prods)}</div>
<p style="margin:0 0 6px">Tiene que haberte llegado: <b>${plata(o.total)}</b></p>
<p style="margin:0 0 6px">Comprador: <b>${escM(b.nombre)}</b> · ${escM(b.email)} · ${escM(b.telefono)}</p>
<p style="margin:12px 0 0;color:#8391b1">El comprobante va adjunto. <b>Fijate que la plata esté en tu cuenta</b> (un comprobante se puede falsificar) y después tocá <b>Confirmar transferencia recibida</b> en el panel de ventas${panel.startsWith("http") ? ` (<a style="color:#5b8cff" href="${escM(panel)}">abrir panel</a>)` : ""}.</p></div>`;
  const adj = buf.byteLength <= 4.5 * 1024 * 1024 ? { data: buf, tipo, nombre: `comprobante-${o.id}.${COMP_TIPOS[tipo] || "bin"}` } : null;
  await mandarMail(env, `📎 Comprobante ${plata(o.total)} — pedido ${o.id}`, html, o.id + ".c" + (o.comprobantes || 1), adj);
}
// Aviso de pedido NUEVO por transferencia (todavía sin pagar): para que estés atento al comprobante.
async function avisarTransferMail(env, o) {
  if (!env.AVISO_MAIL || !env.AVISO_MAIL_PARA) return;
  const b = o.buyer || {};
  const prods = o.items.map((i) => `${i.qty} × ${i.name}`).join(", ");
  const html = `<div style="font-family:Arial,sans-serif;background:#0b1020;padding:20px;color:#e7ecf5">
<h2 style="margin:0 0 6px">${o.subs ? `Pedido por ${o.subs} subs en Kick — esperando los subs` : "🏦 Pedido por transferencia — esperando el pago"}</h2>
<div style="color:#8391b1;margin-bottom:14px">Pedido ${escM(o.id)} · ${escM(prods)}</div>
<p style="margin:0 0 6px">Total a recibir: <b>${plata(o.total)}</b>${o.descuento ? ` (con ${plata(o.descuento)} de descuento)` : ""}</p>
<p style="margin:0 0 6px">Comprador: <b>${escM(b.nombre)}</b> · ${escM(b.email)} · ${escM(b.telefono)}</p>
<p style="margin:12px 0 0;color:#8391b1">Cuando ${o.subs ? "veas los subs en tu canal" : "te llegue la plata"}, entrá al panel de ventas y tocá <b>${o.subs ? "Confirmar subs recibidos" : "Confirmar transferencia"}</b>: ahí se entrega la key / se descuenta el stock.</p></div>`;
  await mandarMail(env, (o.subs ? `${o.subs} subs en Kick pendientes — ${prods}` : `🏦 Transferencia pendiente ${plata(o.total)} — ${prods}`).slice(0, 150), html, o.id + ".t");
}
const saveOrder = (env, o) => env.ORDERS.put("order:" + o.id, JSON.stringify(o));
function randToken() {
  const b = new Uint8Array(18); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function loadOrder(env, id) {
  if (!/^CS-[A-Z0-9]{8}$/.test(String(id || ""))) return null;
  const raw = await env.ORDERS.get("order:" + id);
  return raw ? JSON.parse(raw) : null;
}
// Lo que el cliente puede ver de su pedido (sin datos internos).
function publicOrder(o, env) {
  return {
    id: o.id, status: o.status, total: o.total, createdAt: o.createdAt, pago: o.pago || "mercadopago", subs: o.subs || 0,
    items: o.items.map((i) => ({ name: i.name, qty: i.qty, digital: i.digital, license: !!i.license })),
    keys: o.status === "pagado" || o.status === "enviado" ? (o.keys || []) : [],
    keyPending: (o.status === "pagado" || o.status === "enviado") && o.items.some((i) => i.license) && !(o.keys || []).length,
    download: (o.status === "pagado" || o.status === "enviado") && !(o.keys || []).some((k) => k.dl) && o.items.some((i) => i.license) && env && /^https:\/\//.test(env.DOWNLOAD_URL || "") ? env.DOWNLOAD_URL : "",
    guia: guiaLink(o),
  };
}

/* ---------------- 4) gracias + estado + mis compras ---------------- */

async function orderStatus(url, env) {
  let order = await loadOrder(env, url.searchParams.get("pedido"));
  if (!order || order.token !== url.searchParams.get("t")) return new Response(JSON.stringify({ ok: false }), { status: 404, headers: { "content-type": "application/json" } });
  // Si ya está pagado pero la key no se pudo crear, reintentamos.
  if (order.status === "pendiente" && order.pago === "paypal") { try { order = await ppCapture(env, order); } catch (e) { console.error("PayPal capture", e && e.message); } }
  if (order.status === "pagado" && order.items.some((i) => i.license) && !(order.keys || []).length) order = await ensureKeys(env, order);
  return new Response(JSON.stringify({ ok: true, order: publicOrder(order, env) }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

async function thanks(url, env) {
  const id = url.searchParams.get("pedido") || "";
  const t = url.searchParams.get("t") || "";
  const failed = url.searchParams.get("error") === "1" || url.searchParams.get("status") === "rejected";
  let order = await loadOrder(env, id);
  if (order && order.token !== t) order = null;
  if (failed) {
    return page("El pago no se completó", `<div class="center"><div class="badge bad">✕</div><h1>El pago no se completó</h1><p class="muted">No se hizo ningún cobro. Podés volver a intentarlo o escribirnos si necesitás ayuda.</p>${waBtn(`Hola! Tuve un problema pagando el pedido ${id}.`)}</div>`);
  }
  // Mercado Pago nos devuelve el payment_id: lo confirmamos al toque sin esperar el aviso.
  const pid = url.searchParams.get("payment_id") || url.searchParams.get("collection_id");
  if (order && order.status === "pendiente" && pid && order.pago !== "paypal") order = (await processPayment(env, pid, order.id)) || order;
  if (order && order.status === "pendiente" && order.pago === "paypal") { try { order = await ppCapture(env, order); } catch (e) { console.error("PayPal capture", e && e.message); } }
  if (!order) {
    return page("¡Gracias por tu compra!", `<div class="center"><div class="badge">✓</div><h1>¡Gracias por tu compra!</h1><p class="muted">Si tenés alguna duda sobre tu pedido, escribinos.</p>${waBtn("Hola! Hice una compra en la tienda.")}</div>`);
  }
  const hasLicense = order.items.some((i) => i.license);
  const hasPhysical = order.items.some((i) => !i.digital);
  const pub = publicOrder(order, env);
  const tPend = esTransfer(order) && order.status === "pendiente";
  return page("¡Gracias por tu compra!", `<div class="center">
    <div class="badge" id="badge">${order.status === "pagado" || order.status === "enviado" ? "✓" : "…"}</div>
    ${pixelBuy(order)}
    <h1 id="title">${order.status === "pagado" || order.status === "enviado" ? "¡Gracias por tu compra!" : tPend ? "Último paso: hacé la transferencia" : "Confirmando tu pago…"}</h1>
    <p class="muted">Tu número de pedido es <b class="mono">${esc(order.id)}</b>. Guardalo por si necesitás consultarnos.</p>
    ${tPend ? `<div id="tbox">${transferBox(order, env)}</div>` : ""}
    ${hasLicense || pub.guia ? `<div id="keys" class="keys">${keysHtml(pub)}</div>` : ""}
    ${hasLicense ? installGuide(order) : ""}
    <div class="steps">
      ${hasPhysical && order.envio && order.envio.metodo === METODOS.retiro ? `<div><b>Retiro en punto de encuentro</b><span>Escribinos por WhatsApp para coordinar el día, la hora y el lugar de retiro (zona Buenos Aires).</span></div>` : ""}
      ${hasPhysical && !(order.envio && order.envio.metodo === METODOS.retiro) ? `<div><b>Envío</b><span>Despachamos dentro de las 48 h hábiles. Te escribimos por WhatsApp con el seguimiento.</span></div>` : ""}
      ${order.items.some((i) => i.service) ? `<div><b>Tu servicio</b><span>Escribinos por WhatsApp con tu número de pedido y arrancamos: te pedimos lo que necesitamos y coordinamos la entrega.</span></div>` : ""}

      <div><b>Tus compras</b><span>Podés volver a ver tu pedido${hasLicense ? " y tu key" : ""} cuando quieras en <a href="/mis-compras?pedido=${esc(order.id)}&t=${esc(order.token)}">Mis compras</a>.</span></div>
      ${order.status === "pagado" || order.status === "enviado" ? `<div><b>¿Qué te pareció?</b><span>Cuando la pruebes, <a href="/mis-compras?pedido=${esc(order.id)}&t=${esc(order.token)}#opinion">dejá tu opinión</a>: ayuda a otros a decidirse.</span></div>` : ""}
    </div>
    ${tPend ? "" : order.envio && order.envio.metodo === METODOS.retiro ? `<a class="btn wa" href="https://wa.me/${WHATSAPP}?text=${encodeURIComponent(`Hola! Hice el pedido ${order.id} en ${STORE_NAME} (${order.buyer.nombre}) y elegí retiro en punto de encuentro. ¿Cuándo y dónde lo puedo retirar?`)}" target="_blank" rel="noopener">Coordinar el retiro por WhatsApp</a><p class="fine">Tocá el botón y mandanos el mensaje: ahí arreglamos día, hora y lugar.</p>` : waBtn(`Hola! Hice el pedido ${order.id} en ${STORE_NAME}.`)}
  </div>
  ${order.status === "pendiente" || pub.keyPending ? `<script>
  (function(){
    var n = 0, u = "/estado?pedido=${esc(order.id)}&t=${esc(order.token)}", MAX = ${tPend ? 240 : 40}, WAIT = ${tPend ? 15000 : 3000};
    function tick(){
      n++;
      fetch(u, {cache:"no-store"}).then(function(r){ return r.json(); }).then(function(d){
        if (!d.ok) return;
        var o = d.order, ok = o.status === "pagado" || o.status === "enviado";
        if (ok) { document.getElementById("badge").textContent = "✓"; document.getElementById("title").textContent = "¡Gracias por tu compra!"; var tb = document.getElementById("tbox"); if (tb) tb.remove(); }
        var k = document.getElementById("keys"); if (k) k.innerHTML = KEYS(o);
        if ((!ok || o.keyPending) && n < MAX) setTimeout(tick, WAIT);
      }).catch(function(){ if (n < MAX) setTimeout(tick, WAIT); });
    }
    ${keysJs()}
    setTimeout(tick, 2000);
  })();
  </script>` : ""}
  ${copyScript()}`);
}

// Caja con los datos para transferir (página de gracias y Mis compras, mientras está pendiente).
// Pago con subs de Kick: en vez de plata, el comprador manda subs al canal y cerviyb los confirma a mano.
function subsBox(order) {
  const msg = `Hola! Mandé los ${order.subs} subs en Kick por el pedido ${order.id} (${order.buyer.nombre}). Mi usuario de Kick es: `;
  return `<div class="card" style="text-align:left;margin-top:22px">
    <span class="eyebrow">Cómo mandar los subs</span>
    <p class="fine" style="font-size:15px">1) Entrá a <a href="https://kick.com/cerviyb" target="_blank" rel="noopener">kick.com/cerviyb</a>. 2) Regalá <b>${order.subs} subs</b> en el canal, o suscribite y mantené la suscripción ${order.subs} meses. 3) Avisame por WhatsApp con tu usuario de Kick.</p>
    <p class="fine">Los subs los reviso a mano. Apenas los veo te confirmo el pedido y la guía te llega por mail y acá mismo.</p>
    <a class="btn wa" style="margin-top:12px" href="https://wa.me/${WHATSAPP}?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener">Avisar por WhatsApp</a>
  </div>`;
}
function transferBox(order, env) {
  if (order.subs) return subsBox(order);
  const c = transferCfg(env) || {};
  const fila = (label, val, copy) => val ? `<div class="li" style="align-items:center"><span><small>${label}</small><b class="mono" style="font-size:17px;word-break:break-all">${esc(val)}</b></span>${copy ? `<button type="button" class="btn sm ghost" style="margin-top:0" data-copy="${esc(copy)}">Copiar</button>` : ""}</div>` : "";
  const msg = `Hola! Hice la transferencia del pedido ${order.id} por ${money(order.total)} (${order.buyer.nombre}). Te mando el comprobante.`;
  const vence = order.venceAt ? new Date(order.venceAt).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "";
  return `<div class="card" style="text-align:left;margin-top:22px">
    <span class="eyebrow">Datos para transferir</span>
    ${fila("Monto exacto", money(order.total), String(Math.round(order.total)))}
    ${fila("Alias", c.alias, c.alias)}
    ${fila("CBU / CVU", c.cbu, c.cbu)}
    ${fila("Titular", c.titular, "")}
    ${fila("Banco / billetera", c.banco, "")}
    ${order.descuento ? `<p class="fine">Ya tiene aplicado el descuento por transferencia (${money(order.descuento)}).</p>` : ""}
    <p class="fine">1) Transferí el monto exacto desde cualquier banco o billetera. 2) Adjuntá el comprobante acá abajo (es opcional, pero así te entregamos más rápido) o mandalo por WhatsApp. 3) Apenas lo acreditamos, ${order.items.some((i) => i.license) ? "tu key aparece en esta página y en Mis compras" : "te confirmamos el pedido por WhatsApp"}.${vence ? ` Tenés tiempo hasta el ${esc(vence)} hs.` : ""}</p>
    ${receiptForm(order)}
    <a class="btn wa" style="margin-top:12px" href="https://wa.me/${WHATSAPP}?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener">Mandar el comprobante por WhatsApp</a>
  </div>`;
}

/* ---------------- comprobante de transferencia (opcional) ----------------
 * Ya transferiste → adjuntás la foto/captura o el PDF del comprobante. Se guarda en KV (ORDERS),
 * al dueño le llega por mail (adjunto) y lo ve en el panel con "Ver comprobante".
 * Las fotos se achican en el navegador antes de subir. Máx. 6 MB. */
const COMP_MAX = 6 * 1024 * 1024;
const COMP_TIPOS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };
function receiptForm(order) {
  const ya = order.comprobanteAt;
  return `<div class="comp" id="comp">
    <div class="comp-ok"${ya ? "" : " hidden"}><b>✓ Comprobante recibido</b><span>Lo estamos revisando. Apenas se acredite, ${order.items.some((i) => i.license) ? "tu key aparece en esta página" : "te confirmamos el pedido"}.</span></div>
    <form method="post" action="/comprobante" enctype="multipart/form-data" id="comp-form">
      <input type="hidden" name="pedido" value="${esc(order.id)}"><input type="hidden" name="t" value="${esc(order.token)}">
      <label class="comp-drop"><input type="file" name="archivo" id="comp-file" accept="image/*,application/pdf" required>
        <span class="comp-ic">📎</span><span><b id="comp-lbl">${ya ? "Cambiar el comprobante" : "Ya transferí: adjuntar comprobante"}</b><small>Foto, captura o PDF · opcional</small></span></label>
      <button class="btn sm" type="submit" id="comp-btn" hidden>Enviar comprobante</button>
      <p class="fine" id="comp-msg" hidden></p>
    </form>
  </div>
  <script>(function(){
    var f=document.getElementById("comp-form"), inp=document.getElementById("comp-file"), btn=document.getElementById("comp-btn"), msg=document.getElementById("comp-msg");
    function say(t,bad){msg.hidden=false;msg.textContent=t;msg.style.color=bad?"var(--bad)":"";}
    function shrink(file){return new Promise(function(ok){
      if(String(file.type).indexOf("image/")!==0||file.type==="image/gif"){ok(file);return;}
      var img=new Image(), u=URL.createObjectURL(file);
      img.onload=function(){var M=1800, w=img.naturalWidth, h=img.naturalHeight, k=Math.min(1,M/Math.max(w,h));
        var c=document.createElement("canvas");c.width=Math.round(w*k);c.height=Math.round(h*k);c.getContext("2d").drawImage(img,0,0,c.width,c.height);
        URL.revokeObjectURL(u);c.toBlob(function(b){ok(b&&b.size<file.size?new File([b],"comprobante.jpg",{type:"image/jpeg"}):file);},"image/jpeg",0.85);};
      img.onerror=function(){URL.revokeObjectURL(u);ok(file);};img.src=u;});}
    function send(){var file=inp.files&&inp.files[0]; if(!file) return;
      document.getElementById("comp-lbl").textContent=file.name; say("Subiendo…");
      shrink(file).then(function(fl){
        if(fl.size>${COMP_MAX}){say("El archivo es muy pesado (máx. 6 MB). Probá con una captura.",true);return;}
        var d=new FormData(f); d.set("archivo",fl,fl.name||"comprobante");
        return fetch("/comprobante",{method:"POST",body:d,headers:{accept:"application/json"}}).then(function(r){return r.json();}).then(function(j){
          if(!j.ok){say(j.error||"No se pudo subir. Probá de nuevo o mandalo por WhatsApp.",true);return;}
          msg.hidden=true; document.querySelector("#comp .comp-ok").hidden=false; document.getElementById("comp-lbl").textContent="Cambiar el comprobante"; inp.value="";
        });
      }).catch(function(){say("No se pudo subir. Probá de nuevo o mandalo por WhatsApp.",true);});}
    inp.addEventListener("change",send);
    f.addEventListener("submit",function(e){e.preventDefault();send();});
  })();</script>`;
}
function sniffType(b) {
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return "image/png";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "application/pdf";
  return "";
}
async function uploadReceipt(request, env, url, ctx) {
  const json = /json/.test(request.headers.get("accept") || "");
  const out = (ok, error, back) => json
    ? new Response(JSON.stringify(ok ? { ok: true } : { ok: false, error }), { status: ok ? 200 : 400, headers: { "content-type": "application/json", "cache-control": "no-store" } })
    : ok ? Response.redirect(back, 303) : page("Comprobante", `<div class="center"><h1>No se pudo subir</h1><p class="muted">${esc(error)}</p>${waBtn("Hola! Te mando el comprobante de mi transferencia.")}</div>`, 400);
  if (!mismoSitio(request, env, url)) return out(false, "Origen no válido.");
  if (Number(request.headers.get("content-length") || 0) > COMP_MAX + 200000) return out(false, "El archivo es muy pesado (máx. 6 MB). Probá con una captura.");
  let form; try { form = await request.formData(); } catch (e) { return out(false, "No se pudo leer el archivo."); }
  const order = await loadOrder(env, String(form.get("pedido") || ""));
  if (!order || order.token !== String(form.get("t") || "")) return out(false, "No encontramos ese pedido.");
  const back = `${url.origin}/gracias?pedido=${order.id}&t=${order.token}`;
  if (!esTransfer(order)) return out(false, "Este pedido no es por transferencia.");
  if (order.status !== "pendiente") return out(true, "", back); // ya confirmado: no hace falta
  if ((order.comprobantes || 0) >= 5) return out(false, "Ya subiste varios comprobantes. Si hace falta, mandalo por WhatsApp.");
  const file = form.get("archivo");
  if (!file || typeof file === "string" || !file.size) return out(false, "Elegí el archivo del comprobante.");
  if (file.size > COMP_MAX) return out(false, "El archivo es muy pesado (máx. 6 MB). Probá con una captura.");
  const buf = await file.arrayBuffer();
  const tipo = sniffType(new Uint8Array(buf.slice(0, 16)));
  if (!tipo) return out(false, "Tiene que ser una foto (JPG, PNG, WEBP) o un PDF.");
  await env.ORDERS.put("comp:" + order.id, buf, { metadata: { tipo, at: new Date().toISOString() } });
  order.comprobanteAt = new Date().toISOString();
  order.comprobanteTipo = tipo;
  order.comprobantes = (order.comprobantes || 0) + 1;
  await saveOrder(env, order);
  const aviso = avisarComprobanteMail(env, order, buf, tipo, url.origin).catch((e) => console.error("aviso comprobante", e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(aviso); else await aviso;
  return out(true, "", back);
}
async function viewReceipt(request, env, url) {
  if (!(await isAdmin(request, env, url))) return denied(url);
  const id = String(url.searchParams.get("id") || "");
  if (!/^CS-[A-Z0-9]{8}$/.test(id)) return page("Comprobante", `<h1>Pedido no válido</h1>`, 404);
  const r = await env.ORDERS.getWithMetadata("comp:" + id, { type: "arrayBuffer" });
  if (!r || !r.value) return page("Comprobante", `<div class="center"><h1>Sin comprobante</h1><p class="muted">Este pedido no tiene comprobante adjunto.</p></div>`, 404);
  const tipo = (r.metadata && COMP_TIPOS[r.metadata.tipo]) ? r.metadata.tipo : "application/octet-stream";
  return new Response(r.value, { headers: { "Content-Type": tipo, "Content-Disposition": `inline; filename="comprobante-${id}.${COMP_TIPOS[tipo] || "bin"}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}

// CerviApp Mobile: link que SIEMPRE baja directo el APK más nuevo (lee version-movil.json del GitHub y
// redirige al archivo .apk). Así el cliente no ve la carpeta con los dos archivos y no se confunde.
const MOVIL_REPO = "https://github.com/cerviblood/Cerviapp-Mobile";
async function descargarMovil() {
  let apk = "";
  try {
    const r = await fetch("https://raw.githubusercontent.com/cerviblood/Cerviapp-Mobile/main/version-movil.json", { cf: { cacheTtl: 300, cacheEverything: true } });
    if (r.ok) apk = String((await r.json()).apk || "").replace(/[^\w.\-]/g, "");
  } catch (e) {}
  return Response.redirect(/\.apk$/i.test(apk) ? `${MOVIL_REPO}/raw/main/${apk}` : MOVIL_REPO, 302);
}
const esMovil = (k) => k && (k.tipo === "movil" || /mobile|celular/i.test(String(k.producto || "")));
const DL_MOVIL_TXT = "Se baja el archivo .apk (es el único que necesitás). Abrilo en tu celular Android para instalar y activá con tu key.";
function keysHtml(o) {
  const GUIA_C = guiaCard(o.guia || guiaLink(o));
  if (GUIA_C && !(o.keys && o.keys.length)) return GUIA_C;
  if (o.keys && o.keys.length) {
    return o.keys.map((k) => { const mv = esMovil(k), dl = mv ? "/mis-compras/descargar-movil" : k.dl;
      return `<div class="keycard"><span class="eyebrow">Tu key de ${esc(k.producto)}</span><code class="key" id="k-${esc(k.key)}">${esc(k.key)}</code><button type="button" class="btn sm" data-copy="${esc(k.key)}">Copiar key</button></div>${mv || /^https:\/\//.test(k.dl || "") ? `<a class="dlcard" href="${esc(dl)}" target="_blank" rel="noopener"><span class="dli">↓</span><span><b>Descargar ${esc(String(k.producto).split(" · ")[0].replace(/ \(.*\)$/, ""))}${mv ? " (.apk)" : ""}</b><small>${esc(mv ? DL_MOVIL_TXT : (k.dlText || "Activala con tu key"))}</small></span></a>` : ""}`; }).join("") + dlHtml(o);
  }
  if (o.status === "pagado" || o.status === "enviado") return `<div class="keycard wait"><span class="spin"></span><span>Generando tu key…</span></div>`;
  if (o.status === "pendiente") return `<div class="keycard wait"><span class="spin"></span><span>${o.subs ? "Esperando que confirmemos tus subs. Apenas los vea, te llega la guía." : o.pago === "transferencia" ? "Esperando que confirmemos tu transferencia. Tu key aparece acá apenas la acreditemos." : o.pago === "paypal" ? "Esperando la confirmación de PayPal. Tu key aparece acá apenas se apruebe el pago." : "Esperando la confirmación de Mercado Pago. Tu key aparece acá apenas se apruebe el pago."}</span></div>`;
  return `<div class="keycard wait"><span>El pago figura como <b>${esc(o.status)}</b>. Si ya pagaste, escribinos.</span></div>`;
}
/* ---------------- guía en PDF ----------------
   El archivo vive en R2 (bucket cervi-archivos, binding ARCHIVOS) y no es público.
   Se entrega solo con el número de pedido + el token del comprador, y solo si el pedido está pagado. */
const GUIA_ID = "guia-kick", GUIA_FILE = "De cero a cobrar en Kick.pdf";
const tieneGuia = (o) => !!(o && (o.items || []).some((i) => i.id === GUIA_ID));
const guiaPaga = (o) => tieneGuia(o) && (o.status === "pagado" || o.status === "enviado");
const guiaLink = (o) => (guiaPaga(o) && o.token ? "/mis-compras/descargar-guia?pedido=" + encodeURIComponent(o.id) + "&t=" + encodeURIComponent(o.token) : "");
// Video de la app: vive en R2, no adentro del HTML, para que la página cargue liviana.
async function videoApp(request, env) {
  if (!env.ARCHIVOS) return new Response("", { status: 404 });
  const pide = request.headers.get("range");
  const obj = await env.ARCHIVOS.get("video-app.mp4", pide ? { range: request.headers } : undefined);
  if (!obj) return new Response("", { status: 404 });
  const h = { "content-type": "video/mp4", "cache-control": "public, max-age=31536000, immutable", "accept-ranges": "bytes" };
  if (obj.range && typeof obj.range.offset === "number") {
    const ini = obj.range.offset, len = obj.range.length == null ? obj.size - ini : obj.range.length;
    h["content-range"] = `bytes ${ini}-${ini + len - 1}/${obj.size}`;
    return new Response(obj.body, { status: 206, headers: h });
  }
  return new Response(obj.body, { headers: h });
}
async function descargarGuia(env, url) {
  const txt = (s, code) => new Response(s, { status: code, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  const id = (url.searchParams.get("pedido") || "").trim(), t = (url.searchParams.get("t") || "").trim();
  const o = id ? await loadOrder(env, id) : null;
  if (!o || !t || o.token !== t || !guiaPaga(o)) return txt("No encontramos una compra paga de la guía con esos datos. Si ya pagaste, escribinos y te la mandamos.", 403);
  if (!env.ARCHIVOS) return txt("La descarga no está disponible en este momento. Escribinos y te pasamos la guía.", 503);
  const obj = await env.ARCHIVOS.get(GUIA_FILE);
  if (!obj) return txt("No encontramos el archivo. Escribinos y te lo pasamos.", 404);
  return new Response(obj.body, { headers: {
    "content-type": "application/pdf",
    "content-disposition": 'attachment; filename="De cero a cobrar en Kick.pdf"',
    "cache-control": "no-store" } });
}
function guiaCard(link) {
  return link ? '<a class="dlcard" href="' + esc(link) + '"><span class="dli">↓</span><span><b>Descargar la guía (PDF)</b><small>De cero a cobrar en Kick · 10 páginas</small></span></a>' : "";
}
// Mail con la guía (los pedidos sin key no pasan por mailKeys).
async function mailGuia(env, o) {
  if (!env.RESEND_API_KEY || !o.buyer || !o.buyer.email) return;
  const nombre = escM(String(o.buyer.nombre || "").split(" ")[0]);
  const link = SITE_HOME + "/mis-compras?pedido=" + encodeURIComponent(o.id) + "&t=" + encodeURIComponent(o.token);
  const html = mailShell((nombre ? nombre + ", a" : "A") + "cá está tu guía",
    '<p style="margin:0 0 18px;font-size:15px;line-height:1.55;color:#A1A1AA">Gracias por tu compra (pedido <b style="color:#F5F5F7">' + escM(o.id) + '</b>). Guardá este mail: desde acá bajás la guía cuando quieras.</p>' +
    '<div style="margin:0 0 14px;padding:16px;border-radius:16px;background:#0D0D10;border:1px solid #232328">' +
    '<div style="font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#A1A1AA">Tu guía</div>' +
    '<div style="margin:8px 0 0;font-size:17px;font-weight:bold;color:#F5F5F7">De cero a cobrar en Kick</div>' +
    '<div style="margin-top:8px;font-size:13px;color:#73737D">Adentro está el link del video y el de CerviClip, mi programa de clips.</div></div>' +
    mailBtn(link, "Ver mi compra y bajar la guía") +
    '<p style="margin:18px 0 0;font-size:13px;color:#73737D">¿Te quedaron dudas? Respondé este mail o escribime por Discord a cerviyb.</p>', o);
  await sendMail(env, o.buyer.email, "Tu guía: De cero a cobrar en Kick", html);
}

function dlHtml(o) {
  return guiaCard(o.guia || guiaLink(o)) + (o.download ? `<a class="dlcard" href="${esc(o.download)}" target="_blank" rel="noopener"><span class="dli">↓</span><span><b>Descargar CerviApp</b><small>Instalalo en tu PC y activalo con tu key</small></span></a>` : "");
}
// Misma plantilla, en el navegador, para cuando se actualiza sola.
function keysJs() {
  return `function E(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
    function KEYS(o){
      var GUIA = o.guia ? '<a class="dlcard" href="'+E(o.guia)+'"><span class="dli">↓</span><span><b>Descargar la guía (PDF)</b><small>De cero a cobrar en Kick · 10 páginas</small></span></a>' : "";
      if (o.guia && !(o.keys && o.keys.length)) return GUIA;
      if (o.keys && o.keys.length) return GUIA + o.keys.map(function(k){ var mv=k.tipo==="movil"||/mobile|celular/i.test(String(k.producto||"")), dl=mv?"/mis-compras/descargar-movil":k.dl; return '<div class="keycard"><span class="eyebrow">Tu key de '+E(k.producto)+'</span><code class="key">'+E(k.key)+'</code><button type="button" class="btn sm" data-copy="'+E(k.key)+'">Copiar key</button></div>'+((mv||/^https:\\/\\//.test(k.dl||""))?'<a class="dlcard" href="'+E(dl)+'" target="_blank" rel="noopener"><span class="dli">↓</span><span><b>Descargar '+E(String(k.producto).split(" · ")[0].replace(/ \\(.*\\)$/,""))+(mv?" (.apk)":"")+'</b><small>'+E(mv?${JSON.stringify(DL_MOVIL_TXT)}:(k.dlText||"Activala con tu key"))+'</small></span></a>':""); }).join("") + (o.download ? '<a class="dlcard" href="'+E(o.download)+'" target="_blank" rel="noopener"><span class="dli">↓</span><span><b>Descargar CerviApp</b><small>Instalalo en tu PC y activalo con tu key</small></span></a>' : "");
      if (o.status==="pagado"||o.status==="enviado") return '<div class="keycard wait"><span class="spin"></span><span>Generando tu key…</span></div>';
      if (o.status==="pendiente") return '<div class="keycard wait"><span class="spin"></span><span>'+(o.subs?"Esperando que confirmemos tus subs. Apenas los vea, te llega la guía.":o.pago==="transferencia"?"Esperando que confirmemos tu transferencia. Tu key aparece acá apenas la acreditemos.":o.pago==="paypal"?"Esperando la confirmación de PayPal. Tu key aparece acá apenas se apruebe el pago.":"Esperando la confirmación de Mercado Pago. Tu key aparece acá apenas se apruebe el pago.")+'</span></div>';
      return '<div class="keycard wait"><span>El pago figura como <b>'+E(o.status)+'</b>. Si ya pagaste, escribinos.</span></div>';
    }`;
}
function copyScript() {
  return `<script>document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;var t=b.getAttribute("data-copy");function done(){var o=b.textContent;b.textContent="¡Copiada!";setTimeout(function(){b.textContent=o;},1500);}
  if(navigator.clipboard){navigator.clipboard.writeText(t).then(done,function(){});}else{var r=document.createRange();var c=b.previousElementSibling;r.selectNodeContents(c);var s=getSelection();s.removeAllRanges();s.addRange(r);}});</script>`;
}

async function myPurchases(request, env, url) {
  let id = "", email = "", order = null, error = "", opMsg = null;
  if (url.searchParams.get("baja")) {
    const o = await loadOrder(env, String(url.searchParams.get("baja")).toUpperCase());
    if (o && o.token === url.searchParams.get("t")) {
      await env.ORDERS.put("nomail:" + String(o.buyer.email || "").toLowerCase(), new Date().toISOString());
      return page("Listo", `<div class="center"><div class="badge">✓</div><h1>Listo, no te mandamos más mails</h1><p class="muted">Tus compras y tus keys siguen disponibles en <a href="/mis-compras">Mis compras</a>.</p></div>`);
    }
    return page("Mis compras", `<div class="center"><h1>Link no válido</h1><p class="muted">Escribinos por WhatsApp y te damos de baja.</p></div>`, 404);
  }
  if (request.method === "POST") {
    const f = await request.formData();
    if (f.get("accion") === "opinion") {
      const o = await loadOrder(env, String(f.get("pedido") || "").toUpperCase());
      if (!o || o.token !== String(f.get("t") || "")) return page("Mis compras", `<div class="center"><h1>No encontramos tu pedido</h1></div>`, 404);
      if (!(o.status === "pagado" || o.status === "enviado")) opMsg = { ok: false, t: "Podés opinar cuando el pago esté aprobado." };
      else { const err = await saveReview(env, o, f); opMsg = err ? { ok: false, t: err } : { ok: true, t: "¡Gracias! Tu opinión ya se ve en la tienda." }; }
      order = o; id = o.id;
    } else {
    id = String(f.get("pedido") || "").trim().toUpperCase();
    email = String(f.get("email") || "").trim().toLowerCase();
    const o = await loadOrder(env, id);
    if (o && o.buyer.email.toLowerCase() === email) order = o;
    else error = "No encontramos un pedido con ese número y ese email. Revisá los datos.";
    }
  } else if (url.searchParams.get("pedido")) {
    id = String(url.searchParams.get("pedido")).toUpperCase();
    const o = await loadOrder(env, id);
    if (o && o.token === url.searchParams.get("t")) order = o;
  }
  if (order && order.status === "pagado" && order.items.some((i) => i.license) && !(order.keys || []).length) order = await ensureKeys(env, order);

  if (!order) {
    return page("Mis compras", `<div class="narrow">
      <span class="eyebrow">Mis compras</span><h1>Buscá tu pedido</h1>
      <p class="muted">Poné el email con el que compraste y tu número de pedido (empieza con CS-). Lo tenés en la página de confirmación y en el comprobante de Mercado Pago.</p>
      <form method="post" action="/mis-compras" class="card" style="margin-top:20px">
        ${error ? `<div class="alert" style="margin-top:0">${esc(error)}</div>` : ""}
        <label class="f"><span>Email</span><input name="email" type="email" required value="${esc(email)}" autocomplete="email"></label>
        <label class="f"><span>Número de pedido</span><input name="pedido" required placeholder="CS-XXXXXXXX" value="${esc(id)}" autocapitalize="characters" class="mono"></label>
        <button class="btn" type="submit">Ver mi compra</button>
      </form></div>`);
  }
  const pub = publicOrder(order, env);
  const labels = { pagado: "Pagado", enviado: "Enviado", pendiente: order.subs ? "Esperando los subs" : esTransfer(order) ? "Esperando transferencia" : "Pago pendiente", rechazado: "Pago rechazado", cancelado: "Cancelado", reembolsado: "Reembolsado", revisar: "En revisión", contracargo: "En disputa" };
  return page("Mis compras", `<div class="narrow">
    <span class="eyebrow">Mis compras</span><h1>Pedido <span class="mono">${esc(order.id)}</span></h1>
    <p class="muted">${new Date(order.createdAt).toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "numeric", month: "long", year: "numeric" })} · <span class="pill ${esc(order.status)}">${esc(labels[order.status] || order.status)}</span></p>
    ${esTransfer(order) && order.status === "pendiente" ? transferBox(order, env) : ""}
    ${order.items.some((i) => i.license) || pub.guia ? `<div class="keys">${keysHtml(pub)}</div>` : ""}
    ${order.items.some((i) => i.license) ? installGuide(order) : ""}
    <div class="card" style="margin-top:16px">
      ${order.items.map((i) => order.moneda === "USD" ? `<div class="li"><span><b>${esc(i.name)}</b><small>${i.qty} × ${usdTxt(i.usd)}</small></span><b>${usdTxt(round2(i.usd * i.qty))}</b></div>` : `<div class="li"><span><b>${esc(i.name)}</b><small>${i.qty} × ${money(i.listPrice || i.price)}</small></span><b>${money((i.listPrice || i.price) * i.qty)}</b></div>`).join("")}
      ${order.descuento && order.moneda !== "USD" ? `<div class="li"><span><b>${order.cupon ? "Cupón " + esc(order.cupon) : "Descuento"}</b></span><b style="color:var(--ok)">− ${money(order.descuento)}</b></div>` : ""}
      <div class="tot"><span>Total</span><b>${order.moneda === "USD" ? usdTxt(order.totalUsd) : money(order.total)}</b></div>
      ${order.envio ? `<p class="fine">Envío a ${esc(order.envio.direccion)}, ${esc(order.envio.ciudad)}, ${esc(order.envio.provincia)}. ${order.status === "enviado" ? "Ya lo despachamos: te pasamos el seguimiento por WhatsApp." : "Te avisamos por WhatsApp cuando lo despachemos."}</p>` : ""}
    </div>
    ${order.items.some((i) => i.license) ? `<p class="fine">Para activar CerviApp, abrila y pegá tu key. Queda asociada a la primera PC donde la actives; si cambiás de computadora, escribinos.</p>` : ""}
    ${order.status === "pagado" || order.status === "enviado" ? reviewForm(order, JSON.parse((await env.ORDERS.get("rev:" + order.id)) || "null"), opMsg) : ""}
    <div style="margin-top:20px;display:flex;gap:10px;flex-wrap:wrap">${waBtn(`Hola! Tengo una consulta sobre mi pedido ${order.id}.`)}<a class="btn ghost" href="/mis-compras">Buscar otro pedido</a></div>
  </div>${copyScript()}${opMsg ? `<script>document.getElementById("opinion").scrollIntoView();</script>` : ""}`);
}

/* ---------------- acceso de dueño ---------------- */

// Entrás a los paneles de dos formas: con tu cuenta de Kick conectada en /puntos
// (la que figura en OWNER_KICK) o, como respaldo, con ?key=ADMIN_KEY.
const OWNER_KICK = ["cerviyb"];
const isOwner = (s) => !!(s && s.owner === true);
// Se decide al conectar con Kick: además del nombre, se fija el ID interno de la cuenta
// la primera vez, así aunque alguien use ese nombre en el futuro, no entra.
async function ownerCheck(env, name, kickId) {
  if (!OWNER_KICK.includes(String(name).toLowerCase()) || !kickId) return false;
  const saved = await env.ORDERS.get("cfg:ownerKickId");
  if (!saved) { await env.ORDERS.put("cfg:ownerKickId", kickId); return true; }
  return saved === kickId;
}
async function isAdmin(request, env, url) {
  if (request.method === "POST" && !mismoSitio(request, env, url)) return false;
  if (env.ADMIN_KEY && url.searchParams.get("key") === env.ADMIN_KEY) return true;
  return isOwner(await getSession(request, env));
}
// CerviApp: ARREGLO "toco Cancelar pedido / Confirmar transferencia y me sale Acceso restringido". Las páginas
// mandaban "Referrer-Policy: no-referrer" y con eso Chrome manda "Origin: null" en los formularios: el panel lo
// tomaba como un pedido de otro sitio y lo rechazaba (pasaba con TODOS los botones del panel). Ahora se aceptan
// tu dominio (con o sin www), el del Worker, y "null" solo si el navegador confirma que viene de la misma página.
function mismoSitio(request, env, url) {
  const o = request.headers.get("origin");
  if (!o) return true;
  if (o === "null") return /^(same-origin|same-site|none)$/.test(request.headers.get("sec-fetch-site") || "");
  const ok = [url.origin].concat(String(env.SITE_ORIGIN || "https://cervistore.com,https://www.cervistore.com").split(",").map((x) => x.trim()));
  return ok.includes(o);
}
// Se pueden eliminar del panel solo los pedidos que NO se cobraron (cancelados, rechazados, pendientes, etc.)
const BORRABLE = (o) => !["pagado", "enviado", "revisar", "contracargo", "reembolsado"].includes(o.status);
const keyQ = (url) => url.searchParams.get("key") ? "?key=" + encodeURIComponent(url.searchParams.get("key")) : "";
function denied(url) {
  return page("Acceso restringido", `<div class="center"><h1>Acceso restringido</h1><p class="muted">Esta página es solo para el dueño de la tienda. Si sos vos, conectá tu cuenta de Kick.</p><a class="btn kickbtn" href="/kick/login?next=${encodeURIComponent(url.pathname)}">Conectar con Kick</a></div>`, 401);
}

/* ======================================================================
 * CUPONES · PAYPAL · MAILS (recordatorio de carrito y pedido de opinión) · OPINIONES
 * ==================================================================== */

/* ---------------- cupones ----------------
 * Se guardan en el KV (cfg:cupones) y se crean/editan desde el panel: /pedidos?ver=cupones
 * Tipos: "pct" (porcentaje), "monto" ($ menos por unidad) o "precio" (precio final por producto). */
// Cupones que se cargan solos la primera vez (no pisan los que ya existen con el mismo código).
// Para sumar más desde acá: agregalos a la lista y cambiá CUPONES_SEED_VER.
const CUPONES_SEED_VER = "2026-11-19";
const CUPONES_SEED = ["OPTIMONO", "CERVIAPP2026", "GOLAZO", "HINCHADA", "ESTADIO3D"].map((code) => ({
  code, type: "precio", prices: { "cerviapp": 6500, "cerviapp-mobile": 6500, "cerviapp-combo": 8500 },
  active: true, from: "", until: "", max: 3, used: 0, note: "Cargado de fábrica", createdAt: "2026-11-19T12:00:00.000Z",
}));
async function getCoupons(env) {
  let all = {};
  try { all = JSON.parse((await env.ORDERS.get("cfg:cupones")) || "{}") || {}; } catch (e) { all = {}; }
  try {
    if ((await env.ORDERS.get("cfg:cupones-seed")) !== CUPONES_SEED_VER) {
      for (const c of CUPONES_SEED) if (!all[c.code]) all[c.code] = { ...c };
      await env.ORDERS.put("cfg:cupones", JSON.stringify(all));
      await env.ORDERS.put("cfg:cupones-seed", CUPONES_SEED_VER);
    }
  } catch (e) { console.error("cupones seed", e && e.message); }
  return all;
}
const saveCoupons = (env, c) => env.ORDERS.put("cfg:cupones", JSON.stringify(c));
const normCode = (c) => String(c || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 24);
function couponProblem(c) {
  if (!c) return "no existe";
  if (!c.active) return "no está activo";
  const today = arDay();
  if (c.from && today < c.from) return "todavía no se puede usar";
  if (c.until && today > c.until) return "ya venció";
  if (c.max && (Number(c.used) || 0) >= Number(c.max)) return "ya se agotó";
  return "";
}
// Precio por unidad de un producto con el cupón (en pesos).
function couponUnit(c, id, price) {
  if (!c) return price;
  if (Array.isArray(c.items) && c.items.length && !c.items.includes(id)) return price;
  let p = price;
  if (c.type === "pct") p = price * (1 - Math.min(95, Math.max(1, Number(c.value) || 0)) / 100);
  else if (c.type === "monto") p = price - (Number(c.value) || 0);
  else if (c.type === "precio") { const v = c.prices && Number(c.prices[id]); if (!v) return price; p = v; }
  return Math.max(1, Math.min(price, Math.round(p)));
}
const round2 = (n) => Math.round(n * 100) / 100;
// En dólares con cupón se redondea a dólares enteros (más prolijo para el cliente).
const usdCup = (usd, u, price) => Math.max(1, Math.round(usd * (u / price)));
async function applyCoupon(env, code, items) {
  code = normCode(code);
  if (!code) return { code: "", items, desc: 0 };
  const c = (await getCoupons(env))[code];
  const why = couponProblem(c);
  if (why) return { code, error: `El cupón ${code} ${why}.`, items, desc: 0 };
  let desc = 0;
  const out = items.map((i) => {
    const u = couponUnit(c, i.id, i.price);
    desc += (i.price - u) * i.qty;
    const usd = i.usd ? (u < i.price ? usdCup(i.usd, u, i.price) : i.usd) : i.usd;
    return { ...i, listPrice: i.price, listUsd: i.usd, price: u, usd };
  });
  if (!desc) return { code, error: `El cupón ${code} no sirve para estos productos.`, items, desc: 0 };
  return { code, coupon: c, items: out, desc };
}
function couponLabel(c) {
  if (!c) return "";
  if (c.type === "pct") return `${Number(c.value) || 0}% OFF`;
  if (c.type === "monto") return `${money(Number(c.value) || 0)} menos`;
  return "Precio especial";
}
async function couponUsed(env, order) {
  if (!order.cupon || order.cuponContado) return;
  order.cuponContado = true;
  await saveOrder(env, order);
  const all = await getCoupons(env), c = all[order.cupon];
  if (c) { c.used = (Number(c.used) || 0) + 1; await saveCoupons(env, all); }
}
// Lo que ve la tienda cuando alguien entra con ?cupon=CODIGO (precios finales con el cupón).
async function couponPublic(env, code) {
  code = normCode(code);
  if (!code) return null;
  const c = (await getCoupons(env))[code];
  const why = couponProblem(c);
  if (why) return { code, ok: false, msg: `El cupón ${code} ${why}.` };
  const prices = {};
  for (const [id, p] of Object.entries(CATALOG)) {
    const u = couponUnit(c, id, p.price);
    if (u < p.price) prices[id] = { ars: u, usd: p.usd ? usdCup(p.usd, u, p.price) : null };
  }
  return { code, ok: Object.keys(prices).length > 0, label: couponLabel(c), until: c.until || "", prices, msg: Object.keys(prices).length ? "" : `El cupón ${code} no sirve para estos productos.` };
}

/* ---------------- PayPal (pagos desde otros países, en dólares) ----------------
 * Hace falta en Cloudflare: secreto PAYPAL_CLIENT_ID y secreto PAYPAL_SECRET (de tu app de
 * PayPal Business → Developer → Apps & Credentials → Live). Opcional: variable PAYPAL_ENV = sandbox
 * para probar. Si no están, la opción PayPal no aparece. Los precios en USD están en CATALOG (usd). */
const PAYPAL_ON = false; // PayPal apagado a pedido. Para volver a usarlo: true + secretos PAYPAL_CLIENT_ID y PAYPAL_SECRET.
function paypalCfg(env) {
  if (!PAYPAL_ON) return null;
  const id = String((env && env.PAYPAL_CLIENT_ID) || "").trim(), sec = String((env && env.PAYPAL_SECRET) || "").trim();
  if (!id || !sec) return null;
  return { id, sec, base: String(env.PAYPAL_ENV || "").toLowerCase() === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com" };
}
const usdOf = (items) => round2(items.reduce((s, i) => s + (Number(i.usd) || 0) * i.qty, 0));
const usdTxt = (n) => "USD " + (Number(n) % 1 ? Number(n).toFixed(2) : String(Number(n)));
async function ppToken(cfg) {
  const r = await fetch(cfg.base + "/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(cfg.id + ":" + cfg.sec), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw new Error("PayPal no aceptó las credenciales (" + r.status + ")");
  return (await r.json()).access_token;
}
async function ppCreateOrder(env, order, url) {
  const cfg = paypalCfg(env); if (!cfg) throw new Error("PayPal no está configurado");
  const tok = await ppToken(cfg);
  const back = `${url.origin}/gracias?pedido=${order.id}&t=${order.token}`;
  const body = {
    intent: "CAPTURE",
    purchase_units: [{
      reference_id: order.id, custom_id: order.id, invoice_id: order.id, description: `${STORE_NAME} · pedido ${order.id}`.slice(0, 127),
      amount: { currency_code: "USD", value: order.totalUsd.toFixed(2), breakdown: { item_total: { currency_code: "USD", value: order.totalUsd.toFixed(2) } } },
      items: order.items.map((i) => ({ name: String(i.name).slice(0, 127), quantity: String(i.qty), unit_amount: { currency_code: "USD", value: Number(i.usd).toFixed(2) }, category: "DIGITAL_GOODS" })),
    }],
    payment_source: { paypal: { experience_context: { brand_name: STORE_NAME, shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW", return_url: back + "&pp=1", cancel_url: back + "&error=1" } } },
  };
  const r = await fetch(cfg.base + "/v2/checkout/orders", {
    method: "POST",
    headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json", "PayPal-Request-Id": order.id },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("PayPal " + r.status + " " + JSON.stringify(d).slice(0, 300));
  const link = (d.links || []).find((l) => l.rel === "payer-action" || l.rel === "approve");
  if (!link) throw new Error("PayPal no devolvió el link de pago");
  return { id: d.id, href: link.href };
}
// Cobra (captura) el pago cuando el cliente vuelve de PayPal. Solo se marca pagado si PayPal lo confirma.
async function ppCapture(env, order) {
  const cfg = paypalCfg(env);
  if (!cfg || !order.ppId || order.status !== "pendiente") return order;
  if (order.ppTry && Date.now() - Date.parse(order.ppTry) < 15000) return order;
  order.ppTry = new Date().toISOString();
  await saveOrder(env, order);
  const tok = await ppToken(cfg);
  let r = await fetch(`${cfg.base}/v2/checkout/orders/${encodeURIComponent(order.ppId)}/capture`, {
    method: "POST",
    headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json", Prefer: "return=representation", "PayPal-Request-Id": order.id + "-cap" },
  });
  let d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const issue = ((d.details || [])[0] || {}).issue || "";
    if (issue === "ORDER_NOT_APPROVED" || issue === "PAYER_ACTION_REQUIRED") return order; // todavía no pagó
    if (issue === "ORDER_ALREADY_CAPTURED") {
      r = await fetch(`${cfg.base}/v2/checkout/orders/${encodeURIComponent(order.ppId)}`, { headers: { Authorization: "Bearer " + tok } });
      d = await r.json().catch(() => ({}));
    } else { console.error("PayPal capture", r.status, JSON.stringify(d).slice(0, 300)); return order; }
  }
  const pu = (d.purchase_units || [])[0] || {};
  const cap = ((pu.payments || {}).captures || [])[0];
  if (!cap) return order;
  const amt = Number((cap.amount || {}).value) || 0, cur = (cap.amount || {}).currency_code;
  order.paymentId = cap.id;
  order.metodo = "paypal";
  if (cap.status === "COMPLETED") {
    if (cur !== "USD" || amt + 0.001 < order.totalUsd) { order.status = "revisar"; order.nota = "PayPal: el monto cobrado no coincide con el pedido."; }
    else { order.status = "pagado"; order.paidAt = cap.create_time || new Date().toISOString(); }
  } else if (cap.status === "PENDING") {
    order.nota = "PayPal dejó el pago en revisión. Se acredita solo cuando PayPal lo libere (podés verlo en tu cuenta de PayPal).";
  } else if (cap.status === "DECLINED" || cap.status === "FAILED") { order.status = "rechazado"; }
  await saveOrder(env, order);
  if (order.status === "pagado") await onPaid(env, order);
  return order;
}

/* ---------------- lo que pasa cuando un pedido se cobra (cualquier medio de pago) ---------------- */
async function onPaid(env, order) {
  await takeStock(env, order);
  await ensureKeys(env, order);
  if (tieneGuia(order) && !order.guiaMailed) {
    try { await mailGuia(env, order); order.guiaMailed = new Date().toISOString(); await saveOrder(env, order); }
    catch (e) { console.error("mail guia", e && e.message); }
  }
  try { await avisarVentaMail(env, order); } catch (e) { console.error("aviso mail", e && e.message); }
  try { await couponUsed(env, order); } catch (e) { console.error("cupón", e && e.message); }
  try {
    await env.ORDERS.delete("pend:" + order.id);
    const em = String((order.buyer && order.buyer.email) || "").toLowerCase();
    if (em) await env.ORDERS.put("buyer:" + em, JSON.stringify({ last: order.paidAt || new Date().toISOString(), id: order.id }));
    if (!order.askQueued) {
      order.askQueued = true; await saveOrder(env, order);
      await env.ORDERS.put("ask:" + order.id, String(Date.now()), { expirationTtl: 20 * 86400 });
    }
  } catch (e) { console.error("post-venta", e && e.message); }
}

/* ---------------- mails a clientes (Resend) ----------------
 * Hace falta: secreto RESEND_API_KEY (resend.com, gratis hasta 3.000 mails por mes) con tu dominio
 * cervistore.com verificado en Resend. Opcional: variable MAIL_DE = "Cervi Store <hola@cervistore.com>".
 * Y un Cron Trigger en el Worker (Settings → Triggers → Cron: 0 * * * *) para que se manden solos.
 *   - Recordatorio: a quien completó sus datos para pagar y no pagó, 1 día después (una sola vez).
 *   - Pedido de opinión: a quien compró, 3 días después.
 * Cada mail trae un link para darse de baja. */
const RECORDATORIO_HORAS = 2;
function pixelBuy(o) { const ids = JSON.stringify(o.items.map((i) => i.id)); return `<script>(function(){var k="cvbuy_${o.id}",u="/estado?pedido=${encodeURIComponent(o.id)}&t=${encodeURIComponent(o.token)}",n=0;function fire(){try{if(localStorage.getItem(k))return;localStorage.setItem(k,"1")}catch(e){}if(window.fbq)fbq("track","Purchase",{value:${Number(o.total) || 0},currency:"ARS",content_ids:${ids},content_type:"product"},{eventID:"${o.id}"})}function chk(){fetch(u,{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var s=d&&d.order&&d.order.status;if(s==="pagado"||s==="enviado")fire();else if(++n<120)setTimeout(chk,5000)}).catch(function(){if(++n<120)setTimeout(chk,5000)})}chk()})();</script>`; }
const OPINION_DIAS = 3;
async function sendMail(env, to, subject, html) {
  if (!env.RESEND_API_KEY) throw new Error("Falta RESEND_API_KEY");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.MAIL_DE || `${STORE_NAME} <hola@cervistore.com>`, to: [to], subject, html, reply_to: env.AVISO_MAIL_PARA || undefined }),
  });
  if (!r.ok) throw new Error("Resend " + r.status + " " + (await r.text()).slice(0, 200));
}
function mailShell(title, inner, o) {
  const baja = `${SITE_HOME}/mis-compras?baja=${encodeURIComponent(o.id)}&t=${encodeURIComponent(o.token)}`;
  return `<!doctype html><html><body style="margin:0;background:#09090B;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#F5F5F7">
<div style="max-width:520px;margin:0 auto;background:#131316;border-radius:22px;padding:28px 24px;border:1px solid #232328">
<div style="font-size:14px;color:#A1A1AA;margin-bottom:18px"><b style="color:#F5F5F7">${STORE_NAME}</b></div>
<h1 style="margin:0 0 14px;font-size:24px;line-height:1.2;color:#F5F5F7">${title}</h1>${inner}</div>
<p style="max-width:520px;margin:16px auto 0;font-size:12px;line-height:1.5;color:#73737D;text-align:center">Te escribimos porque usaste tu mail en ${STORE_NAME}. Si no querés recibir más mails como este, <a href="${baja}" style="color:#A1A1AA">date de baja acá</a>.</p></body></html>`;
}
const mailBtn = (href, txt) => `<a href="${href}" style="display:inline-block;margin-top:20px;padding:14px 24px;border-radius:999px;background:#5AB0FF;color:#03101F;font-weight:bold;text-decoration:none;font-size:15px">${txt}</a>`;
async function mailRecordatorio(env, o) {
  const items = o.items.map((i) => `<div style="padding:10px 0;border-top:1px solid #232328;font-size:15px"><b>${escM(i.name)}</b><span style="float:right;color:#A1A1AA">${plata(i.price * i.qty)}</span></div>`).join("");
  const cup = normCode(o.cupon || env.RECORDATORIO_CUPON || "");
  let extra = "";
  if (cup) { const c = (await getCoupons(env))[cup]; if (!couponProblem(c)) extra = `<p style="margin:16px 0 0;padding:12px 14px;border-radius:12px;background:rgba(90,176,255,.1);color:#8CC8FF;font-size:14px">Para que te decidas: usá el cupón <b>${escM(cup)}</b> (${escM(couponLabel(c))}).</p>`; }
  const link = `${SITE_HOME}/comprar?items=${encodeURIComponent(itemsParam(o.items))}${cup ? "&cupon=" + encodeURIComponent(cup) : ""}`;
  const nombre = escM(String(o.buyer.nombre || "").split(" ")[0]);
  const html = mailShell(`${nombre ? nombre + ", t" : "T"}e quedó tu compra sin terminar`,
    `<p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:#A1A1AA">Vimos que empezaste a comprar en ${STORE_NAME} pero el pago no se completó. Te dejamos todo listo para que lo termines en un minuto.</p>${items}${extra}${mailBtn(link, "Terminar mi compra")}
    <p style="margin:18px 0 0;font-size:13px;color:#73737D">¿Tuviste algún problema para pagar? Respondé este mail o escribinos por WhatsApp y te ayudamos.</p>`, o);
  await sendMail(env, o.buyer.email, "Te quedó tu compra sin terminar", html);
}
async function mailOpinion(env, o) {
  const link = `${SITE_HOME}/mis-compras?pedido=${encodeURIComponent(o.id)}&t=${encodeURIComponent(o.token)}#opinion`;
  const nombre = escM(String(o.buyer.nombre || "").split(" ")[0]);
  const prod = escM(o.items.map((i) => String(i.name).split(" · ")[0]).join(" y "));
  const html = mailShell(`${nombre ? nombre + ", ¿q" : "¿Q"}ué te pareció?`,
    `<p style="margin:0;font-size:15px;line-height:1.55;color:#A1A1AA">Hace unos días compraste <b style="color:#F5F5F7">${prod}</b>. ¿Nos contás cómo te fue? Podés dejar solo las estrellas, es un segundo. Tu opinión aparece en la tienda con la marca de compra verificada y ayuda a otros a decidirse. Te lleva 30 segundos.</p>${mailBtn(link, "Dejar mi opinión")}`, o);
  await sendMail(env, o.buyer.email, "¿Qué te pareció tu compra?", html);
}
async function runCron(env) {
  if (!env.RESEND_API_KEY) return;
  const now = Date.now();
  let sent = 0;
  // 1) recordatorio de compra sin terminar
  const pend = await env.ORDERS.list({ prefix: "pend:" });
  for (const k of pend.keys) {
    if (sent >= 25) break;
    const o = await loadOrder(env, k.name.slice(5));
    const age = o ? now - Date.parse(o.createdAt) : 0;
    if (!o || o.status !== "pendiente" || o.recordatorio || age > 4 * 86400000) { await env.ORDERS.delete(k.name); continue; }
    if (esTransfer(o)) { await env.ORDERS.delete(k.name); continue; }
    if (age < RECORDATORIO_HORAS * 3600000) continue;
    const em = String(o.buyer.email || "").toLowerCase();
    const yaCompro = JSON.parse((await env.ORDERS.get("buyer:" + em)) || "null");
    if ((await env.ORDERS.get("nomail:" + em)) || (await env.ORDERS.get("rec:" + em)) || (yaCompro && yaCompro.last >= o.createdAt)) { await env.ORDERS.delete(k.name); continue; }
    try {
      await mailRecordatorio(env, o); sent++;
      o.recordatorio = new Date().toISOString(); await saveOrder(env, o);
      await env.ORDERS.put("rec:" + em, "1", { expirationTtl: 5 * 86400 });
    } catch (e) { console.error("recordatorio", e && e.message); }
    await env.ORDERS.delete(k.name);
  }
  // 2) pedido de opinión, unos días después de la compra
  const ask = await env.ORDERS.list({ prefix: "ask:" });
  for (const k of ask.keys) {
    if (sent >= 40) break;
    const o = await loadOrder(env, k.name.slice(4));
    if (!o || !(o.status === "pagado" || o.status === "enviado")) { await env.ORDERS.delete(k.name); continue; }
    const t0 = Date.parse(o.paidAt || o.createdAt);
    if (now - t0 < OPINION_DIAS * 86400000) continue;
    const em = String(o.buyer.email || "").toLowerCase();
    if (!(await env.ORDERS.get("nomail:" + em)) && !(await env.ORDERS.get("rev:" + o.id))) {
      try { await mailOpinion(env, o); sent++; } catch (e) { console.error("pedido opinión", e && e.message); }
    }
    await env.ORDERS.delete(k.name);
  }
}

/* ---------------- opiniones (solo de compradores) ----------------
 * El cliente la deja desde "Mis compras" (con su pedido pagado). Se publica sola con la marca
 * "Compra verificada"; desde el panel (/pedidos?ver=opiniones) podés ocultar o borrar las que no van. */
async function rebuildReviews(env) {
  const keys = [];
  let cursor;
  do { const r = await env.ORDERS.list({ prefix: "rev:", cursor }); keys.push(...r.keys); cursor = r.list_complete ? null : r.cursor; } while (cursor);
  const all = [];
  for (let i = 0; i < keys.length; i += 80) {
    const vals = await Promise.all(keys.slice(i, i + 80).map((k) => env.ORDERS.get(k.name)));
    for (const v of vals) if (v) { try { all.push(JSON.parse(v)); } catch (e) {} }
  }
  const vis = all.filter((r) => !r.hidden).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const avg = vis.length ? Math.round((vis.reduce((s, r) => s + r.stars, 0) / vis.length) * 10) / 10 : 0;
  const pub = { avg, count: vis.length, list: vis.slice(0, 30).map((r) => ({ s: r.stars, t: r.text, n: r.name, p: r.prod, d: String(r.createdAt).slice(0, 10) })) };
  await env.ORDERS.put("cfg:opiniones", JSON.stringify(pub));
  return all;
}
async function publicReviews(env) {
  try { return JSON.parse((await env.ORDERS.get("cfg:opiniones")) || "null"); } catch (e) { return null; }
}
const reviewName = (n) => { const p = String(n || "").trim().split(/\s+/); return p[0] ? (p[0].charAt(0).toUpperCase() + p[0].slice(1).toLowerCase()).slice(0, 20) + (p[1] ? " " + p[1].charAt(0).toUpperCase() + "." : "") : "Cliente"; };
async function saveReview(env, order, form) {
  const stars = Math.round(Number(form.get("estrellas")) || 0);
  const text = String(form.get("texto") || "").replace(/\s+/g, " ").trim().slice(0, 500);
  if (stars < 1 || stars > 5) return "Elegí de 1 a 5 estrellas.";
  if (text && text.length < 4) return "Si dejás un comentario, escribí al menos unas palabras (o dejalo vacío y mandá solo las estrellas).";
  const prev = JSON.parse((await env.ORDERS.get("rev:" + order.id)) || "null");
  const r = {
    id: order.id, stars, text,
    name: reviewName(String(form.get("nombre") || "").trim() || order.buyer.nombre),
    prod: order.items.map((i) => String(i.name).split(" · ")[0].replace(/ \(.*\)$/, "")).join(" + ").slice(0, 80),
    createdAt: prev ? prev.createdAt : new Date().toISOString(), editedAt: prev ? new Date().toISOString() : undefined,
    hidden: prev ? !!prev.hidden : false,
  };
  await env.ORDERS.put("rev:" + order.id, JSON.stringify(r));
  await rebuildReviews(env);
  return "";
}
function reviewForm(order, rev, msg) {
  const st = rev ? rev.stars : 5;
  return `<div class="card" id="opinion" style="margin-top:16px">
    <h2 style="margin:0 0 4px">${rev ? "Tu opinión" : "¿Qué te pareció?"}</h2>
    <p class="muted" style="margin:0 0 6px;font-size:14px">${rev ? "Gracias por contarnos. La podés cambiar cuando quieras." : "Se publica en la tienda con tu nombre y la marca de compra verificada."}</p>
    ${msg ? `<div class="${msg.ok ? "okmsg" : "alert"}">${esc(msg.t)}</div>` : ""}
    <form method="post" action="/mis-compras">
      <input type="hidden" name="accion" value="opinion"><input type="hidden" name="pedido" value="${esc(order.id)}"><input type="hidden" name="t" value="${esc(order.token)}">
      <div class="stars" role="radiogroup" aria-label="Puntaje">${[5, 4, 3, 2, 1].map((n) => `<input type="radio" name="estrellas" id="st${n}" value="${n}"${n === st ? " checked" : ""}><label for="st${n}" title="${n} estrella${n > 1 ? "s" : ""}">★</label>`).join("")}</div>
      <label class="f"><span>Tu comentario (opcional)</span><textarea name="texto" rows="4" maxlength="500" placeholder="Podés dejar solo las estrellas, o contar qué es lo que más te gustó.">${esc(rev ? rev.text : "")}</textarea></label>
      <label class="f"><span>Nombre que se muestra</span><input name="nombre" maxlength="40" value="${esc(rev ? rev.name : reviewName(order.buyer.nombre))}"></label>
      <button class="btn" type="submit">${rev ? "Guardar cambios" : "Publicar mi opinión"}</button>
    </form>
    <style>.stars{display:flex;flex-direction:row-reverse;justify-content:flex-end;gap:4px;margin:14px 0 4px}.stars input{position:absolute;opacity:0;width:1px;height:1px}.stars label{font-size:34px;line-height:1;color:var(--s3);cursor:pointer;transition:color .15s,transform .15s var(--ease)}.stars label:hover,.stars label:hover ~ label,.stars input:checked ~ label{color:#FFD66B}.stars label:active{transform:scale(.9)}.stars input:focus-visible + label{outline:2px solid var(--a);outline-offset:2px;border-radius:6px}textarea{resize:vertical;min-height:110px}</style>
  </div>`;
}

/* ---------------- paneles: cupones y opiniones ---------------- */
async function couponsView(url, env, list, msg) {
  const all = await getCoupons(env);
  const paid = list.filter((o) => (o.status === "pagado" || o.status === "enviado") && o.cupon);
  const stats = {};
  for (const o of paid) { const s = stats[o.cupon] = stats[o.cupon] || { n: 0, m: 0, d: 0 }; s.n++; s.m += Number(o.total) || 0; s.d += Number(o.descuento) || 0; }
  const apps = Object.entries(CATALOG).filter(([, p]) => p.license);
  const edit = normCode(url.searchParams.get("editar") || "");
  const c = all[edit] || null;
  const k = url.searchParams.get("key");
  const kh = k ? `<input type="hidden" name="key" value="${esc(k)}">` : "";
  const kq = k ? "&key=" + encodeURIComponent(k) : "";
  const tipo = c ? c.type : "precio";
  const rows = Object.values(all).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map((x) => {
    const why = couponProblem(x), s = stats[x.code] || { n: 0, m: 0, d: 0 };
    const det = x.type === "precio" ? apps.filter(([id]) => x.prices && x.prices[id]).map(([id, p]) => `${esc(p.name.split(" · ")[0].replace(/ \(.*\)$/, ""))}: <b>${money(x.prices[id])}</b> <s class="muted">${money(p.price)}</s>`).join("<br>") : esc(couponLabel(x)) + (x.items && x.items.length ? " · solo " + x.items.map((id) => esc((CATALOG[id] || {}).name || id).split(" · ")[0]).join(", ") : " · todos los productos");
    return `<div class="card order"><div class="oh"><b class="mono" style="font-size:18px">${esc(x.code)}</b><span class="pill ${why ? "cancelado" : "pagado"}">${why ? esc(why.charAt(0).toUpperCase() + why.slice(1)) : "Activo"}</span>
      <span class="muted" style="font-size:13px">${x.until ? "Hasta el " + esc(fechaLarga(x.until)) : "Sin vencimiento"} · ${nfmt(x.used || 0)}${x.max ? " / " + nfmt(x.max) : ""} usos</span>
      <span class="right" style="font-size:14px">${nfmt(s.n)} venta${s.n === 1 ? "" : "s"} · ${money(s.m)}</span></div>
      <div class="ob" style="grid-template-columns:1.4fr 1fr"><div>${det}${x.note ? `<br><span class="muted">${esc(x.note)}</span>` : ""}</div>
      <div class="acts" style="justify-content:flex-end"><a class="btn sm ghost" style="margin:0" href="/pedidos?ver=cupones&editar=${encodeURIComponent(x.code)}${kq}#form">Editar</a>
        <form method="post"><input type="hidden" name="action" value="cupon-toggle"><input type="hidden" name="code" value="${esc(x.code)}"><button class="btn sm ghost" style="margin:0">${x.active ? "Pausar" : "Activar"}</button></form>
        <form method="post" onsubmit="return confirm('¿Borrar el cupón ${esc(x.code)}?')"><input type="hidden" name="action" value="cupon-del"><input type="hidden" name="code" value="${esc(x.code)}"><button class="btn sm ghost" style="margin:0;color:var(--bad)">Borrar</button></form></div></div>
      <div class="fine">Link para compartir: <b class="mono">cervistore.com/?cupon=${esc(x.code)}</b> <button type="button" class="pill" style="border:0;cursor:pointer" data-copy="https://cervistore.com/?cupon=${esc(x.code)}">Copiar</button></div></div>`;
  }).join("");
  const priceInputs = apps.map(([id, p]) => `<label class="f"><span>${esc(p.name.split(" · ")[0].replace(/ \(.*\)$/, ""))} <span class="muted">(hoy ${money(p.price)})</span></span><input name="p_${esc(id)}" inputmode="numeric" placeholder="Sin descuento" value="${c && c.prices && c.prices[id] ? esc(c.prices[id]) : ""}"></label>`).join("");
  const itemChecks = apps.map(([id, p]) => `<label class="opt"><input type="checkbox" name="items" value="${esc(id)}"${c && c.items && c.items.includes(id) ? " checked" : ""}> ${esc(p.name.split(" · ")[0].replace(/ \(.*\)$/, ""))}</label>`).join("");
  const body = adminHead(url, env, "cupones", "Cupones", "Creá códigos de descuento para mostrar en el stream o en redes.") + `
${msg ? `<div class="${msg.ok ? "okmsg" : "alert"}">${esc(msg.t)}</div>` : ""}
<div class="cols" style="margin-top:0;align-items:start">
  <div>${rows || `<div class="card order empty">Todavía no creaste ningún cupón. Armá el primero con el formulario.</div>`}</div>
  <form class="box" method="post" id="form">${kh}<input type="hidden" name="action" value="cupon-save"><input type="hidden" name="orig" value="${esc(c ? c.code : "")}">
    <h2>${c ? "Editar cupón " + esc(c.code) : "Nuevo cupón"}</h2><p class="muted">Los clientes lo escriben al pagar, o entran con el link y ya les aparece aplicado.</p>
    <label class="f"><span>Código</span><input name="code" required maxlength="24" placeholder="STREAM" value="${esc(c ? c.code : "")}" style="text-transform:uppercase" class="mono"></label>
    <div class="f"><span>Tipo de descuento</span>
      <label class="opt"><input type="radio" name="type" value="precio"${tipo === "precio" ? " checked" : ""}> Precio final por producto (ej. de $ 8.000 a $ 6.500)</label>
      <label class="opt"><input type="radio" name="type" value="pct"${tipo === "pct" ? " checked" : ""}> Porcentaje de descuento</label>
      <label class="opt"><input type="radio" name="type" value="monto"${tipo === "monto" ? " checked" : ""}> Pesos menos por producto</label></div>
    <div data-t="precio">${priceInputs}<p class="fine" style="margin-top:6px">Dejá vacío el producto que no querés que tenga descuento. En PayPal se descuenta en la misma proporción.</p></div>
    <div data-t="pct monto"><label class="f"><span id="vlbl">Descuento</span><input name="value" inputmode="numeric" value="${c && c.type !== "precio" ? esc(c.value) : ""}" placeholder="20"></label>
      <div class="f"><span>Sirve para</span>${itemChecks}<small class="muted">Si no marcás ninguno, sirve para todos.</small></div></div>
    <div class="row two"><label class="f"><span>Válido desde (opcional)</span><input type="date" name="from" value="${esc(c ? c.from || "" : "")}"></label><label class="f"><span>Hasta (opcional)</span><input type="date" name="until" value="${esc(c ? c.until || "" : "")}"></label></div>
    <label class="f"><span>Límite de usos (opcional)</span><input name="max" inputmode="numeric" placeholder="Sin límite" value="${esc(c && c.max ? c.max : "")}"></label>
    <label class="f"><span>Nota para vos (opcional)</span><input name="note" maxlength="80" placeholder="Ej. stream del viernes" value="${esc(c ? c.note || "" : "")}"></label>
    <label class="opt"><input type="checkbox" name="active" value="1"${!c || c.active ? " checked" : ""}> Activo</label>
    <button class="btn" type="submit">${c ? "Guardar cambios" : "Crear cupón"}</button>
    ${c ? `<a class="btn ghost" style="width:100%;margin-top:8px" href="/pedidos?ver=cupones${kq}">Cancelar</a>` : ""}
  </form>
</div>
<script>(function(){var f=document.getElementById("form");function up(){var t=(f.querySelector("input[name=type]:checked")||{}).value;[].forEach.call(f.querySelectorAll("[data-t]"),function(b){b.hidden=b.dataset.t.split(" ").indexOf(t)<0;});var l=document.getElementById("vlbl");if(l)l.textContent=t==="pct"?"Porcentaje (ej. 20 = 20% OFF)":"Pesos menos por producto (ej. 1500)";}
[].forEach.call(f.querySelectorAll("input[name=type]"),function(r){r.addEventListener("change",up);});up();})();</script>${copyScript()}`;
  return page("Cupones", body, 200, true);
}
async function couponsPost(env, form) {
  const all = await getCoupons(env);
  const act = String(form.get("action")), code = normCode(form.get("code"));
  if (act === "cupon-del") { delete all[code]; await saveCoupons(env, all); return { ok: true, t: `Borraste el cupón ${code}.` }; }
  if (act === "cupon-toggle") { if (all[code]) { all[code].active = !all[code].active; await saveCoupons(env, all); return { ok: true, t: `El cupón ${code} ${all[code].active ? "está activo" : "quedó pausado"}.` }; } return null; }
  if (!code || code.length < 3) return { ok: false, t: "El código tiene que tener al menos 3 letras o números." };
  const type = ["precio", "pct", "monto"].includes(String(form.get("type"))) ? String(form.get("type")) : "precio";
  const orig = normCode(form.get("orig"));
  if (code !== orig && all[code]) return { ok: false, t: `Ya existe un cupón ${code}.` };
  const prev = all[orig] || {};
  const c = { code, type, active: form.get("active") === "1", from: /^\d{4}-\d{2}-\d{2}$/.test(String(form.get("from"))) ? String(form.get("from")) : "", until: /^\d{4}-\d{2}-\d{2}$/.test(String(form.get("until"))) ? String(form.get("until")) : "",
    max: Math.max(0, parseInt(String(form.get("max") || "").replace(/\D/g, ""), 10) || 0), note: String(form.get("note") || "").slice(0, 80), used: prev.used || 0, createdAt: prev.createdAt || new Date().toISOString() };
  if (type === "precio") {
    c.prices = {};
    for (const [id, p] of Object.entries(CATALOG)) { const v = parseInt(String(form.get("p_" + id) || "").replace(/\D/g, ""), 10); if (v > 0 && v < p.price) c.prices[id] = v; }
    if (!Object.keys(c.prices).length) return { ok: false, t: "Poné el precio con descuento de al menos un producto (tiene que ser menor al precio normal)." };
  } else {
    c.value = parseInt(String(form.get("value") || "").replace(/\D/g, ""), 10) || 0;
    if (type === "pct" && (c.value < 1 || c.value > 90)) return { ok: false, t: "El porcentaje tiene que ser entre 1 y 90." };
    if (type === "monto" && c.value < 1) return { ok: false, t: "Poné cuántos pesos se descuentan." };
    c.items = form.getAll("items").map(String).filter((id) => CATALOG[id]);
  }
  if (orig && orig !== code) delete all[orig];
  all[code] = c;
  await saveCoupons(env, all);
  return { ok: true, t: `Listo, el cupón ${code} quedó ${orig ? "actualizado" : "creado"}.` };
}
async function reviewsView(url, env, msg) {
  const all = await rebuildReviews(env);
  all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const vis = all.filter((r) => !r.hidden), avg = vis.length ? (vis.reduce((s, r) => s + r.stars, 0) / vis.length).toFixed(1) : "—";
  const stars = (n) => `<span style="color:#FFD66B;letter-spacing:2px">${"★".repeat(n)}</span><span style="color:var(--s3);letter-spacing:2px">${"★".repeat(5 - n)}</span>`;
  const body = adminHead(url, env, "opiniones", "Opiniones", "Las dejan solo los que compraron, desde Mis compras. Se publican solas; acá podés ocultar las que no van.") + `
${msg ? `<div class="${msg.ok ? "okmsg" : "alert"}">${esc(msg.t)}</div>` : ""}
<div class="kpis"><div class="kpi hl"><small>Puntaje promedio</small><b>${avg}${vis.length ? " ★" : ""}</b><span>${vis.length} publicada${vis.length === 1 ? "" : "s"}</span></div>
<div class="kpi"><small>Ocultas</small><b>${all.length - vis.length}</b><span>No se ven en la tienda</span></div>
<div class="kpi"><small>5 estrellas</small><b>${vis.filter((r) => r.stars === 5).length}</b><span>De ${vis.length}</span></div>
<div class="kpi"><small>Pedido automático</small><b>${env.RESEND_API_KEY ? "Activo" : "Apagado"}</b><span>${env.RESEND_API_KEY ? `Mail a los ${OPINION_DIAS} días de comprar` : "Falta RESEND_API_KEY"}</span></div></div>
<div style="margin-top:16px">${all.map((r) => `<div class="card order"${r.hidden ? ' style="opacity:.55"' : ""}><div class="oh">${stars(r.stars)}<b>${esc(r.name)}</b><span class="muted" style="font-size:13px">${esc(r.prod)} · ${esc(fechaLarga(String(r.createdAt).slice(0, 10)))} · pedido <span class="mono">${esc(r.id)}</span></span>${r.hidden ? `<span class="pill cancelado">Oculta</span>` : `<span class="pill pagado">Publicada</span>`}
  <span class="right acts"><form method="post"><input type="hidden" name="action" value="op-toggle"><input type="hidden" name="id" value="${esc(r.id)}"><button class="btn sm ghost" style="margin:0">${r.hidden ? "Mostrar" : "Ocultar"}</button></form>
  <form method="post" onsubmit="return confirm('¿Borrar esta opinión?')"><input type="hidden" name="action" value="op-del"><input type="hidden" name="id" value="${esc(r.id)}"><button class="btn sm ghost" style="margin:0;color:var(--bad)">Borrar</button></form></span></div>
  <p style="margin:12px 0 0">${esc(r.text)}</p></div>`).join("") || `<div class="card order empty">Todavía no hay opiniones. ${env.RESEND_API_KEY ? "Les va a llegar un mail a los compradores pidiéndoles la suya." : "Activá los mails (RESEND_API_KEY) para pedírselas a los compradores automáticamente."}</div>`}</div>`;
  return page("Opiniones", body, 200, true);
}
async function reviewsPost(env, form) {
  const id = String(form.get("id") || ""), act = String(form.get("action"));
  const raw = await env.ORDERS.get("rev:" + id); if (!raw) return null;
  if (act === "op-del") { await env.ORDERS.delete("rev:" + id); await rebuildReviews(env); return { ok: true, t: "Borraste la opinión." }; }
  const r = JSON.parse(raw); r.hidden = !r.hidden;
  await env.ORDERS.put("rev:" + id, JSON.stringify(r)); await rebuildReviews(env);
  return { ok: true, t: r.hidden ? "La opinión quedó oculta." : "La opinión se ve en la tienda." };
}

/* ---------------- 5) panel de ventas + estadísticas ---------------- */

// Lee todos los pedidos EN PARALELO (antes se leían de a uno y el panel tardaba mucho).
async function loadAllOrders(env) {
  const keys = [];
  let cursor;
  do {
    const r = await env.ORDERS.list({ prefix: "order:", cursor });
    keys.push(...r.keys);
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  const out = [];
  for (let i = 0; i < keys.length; i += 80) {
    const vals = await Promise.all(keys.slice(i, i + 80).map((k) => env.ORDERS.get(k.name)));
    for (const v of vals) if (v) { try { out.push(JSON.parse(v)); } catch (e) {} }
  }
  return out;
}

// Fechas en hora de Argentina
const arDate = (d) => new Date(new Date(d).getTime() - 3 * 3600000);
const arDay = (d = Date.now()) => arDate(d).toISOString().slice(0, 10);
const lastDays = (n) => { const out = []; for (let i = n - 1; i >= 0; i--) out.push(arDay(Date.now() - i * 86400000)); return out; };
const dayLabel = (k) => { const [y, m, d] = k.split("-"); return `${Number(d)}/${Number(m)}`; };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

const ADMIN_CSS = `<style>
.adm-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap}
.adm-head h1{margin:0}.adm-head p{margin:8px 0 0}
.adm-nav{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:4px;margin:26px 0 28px;padding:4px;border-radius:999px;background:rgba(19,19,22,.86);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);box-shadow:inset 0 0 0 1px var(--l);width:fit-content;max-width:100%;overflow-x:auto;scrollbar-width:none}
.adm-nav::-webkit-scrollbar{display:none}
.adm-nav a{flex:none;padding:9px 16px;border-radius:999px;font-size:14px;font-weight:600;color:var(--m);text-decoration:none;transition:color .2s,background-color .2s}
.adm-nav a:hover{color:var(--t)}.adm-nav a.on{background:var(--t);color:var(--bg)}
.adm-nav .sep{width:1px;height:20px;background:var(--l2);margin:0 6px;flex:none}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
@media(max-width:820px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
.kpi{background:var(--s);border-radius:20px;padding:20px;box-shadow:inset 0 0 0 1px var(--l);min-width:0}
.kpi small{display:block;color:var(--m);font-size:13px;font-weight:500}
.kpi b{display:block;font-size:clamp(24px,3vw,32px);font-weight:600;letter-spacing:-.035em;margin:8px 0 2px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kpi span{color:var(--m);font-size:13px}
@media(max-width:520px){.kpi{padding:16px}.kpi b{font-size:21px;letter-spacing:-.03em}}
.kpi.hl{background:radial-gradient(120% 100% at 0% 0%,rgba(90,176,255,.16),transparent 60%),var(--s);box-shadow:inset 0 0 0 1px rgba(90,176,255,.28)}
.box{background:var(--s);border-radius:var(--r);padding:22px;box-shadow:inset 0 0 0 1px var(--l);min-width:0}
.box h2{margin:0 0 4px;font-size:17px}.box > p.muted{margin:0 0 16px;font-size:13px}
.cols{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:12px;margin-top:12px}
.cols.eq{grid-template-columns:repeat(2,minmax(0,1fr))}
@media(max-width:820px){.cols,.cols.eq{grid-template-columns:minmax(0,1fr)}}
.chart{margin-top:12px}
.bars{position:relative;display:flex;align-items:flex-end;gap:3px;height:180px;padding-top:8px;border-bottom:1px solid var(--l2)}
.bars .gl{position:absolute;left:0;right:0;border-top:1px dashed var(--l);pointer-events:none}
.bars .gl span{position:absolute;left:0;top:-18px;font-size:11px;color:var(--f);font-variant-numeric:tabular-nums}
.bar{position:relative;flex:1;height:100%;display:flex;align-items:flex-end;cursor:default}
.bar i{display:block;width:100%;min-height:2px;border-radius:4px 4px 1px 1px;background:var(--a);opacity:.85;transform-origin:bottom;transition:opacity .15s}
.bar.zero i{background:var(--s3);opacity:1}
.bar.today i{opacity:1;background:var(--a2)}
.bar:hover i{opacity:1}
.bar .tip{position:absolute;bottom:calc(100% + 6px);left:50%;transform:translate(-50%,4px);opacity:0;pointer-events:none;white-space:nowrap;padding:8px 10px;border-radius:10px;background:var(--s3);box-shadow:0 10px 30px -10px rgba(0,0,0,.8),inset 0 0 0 1px var(--l2);font-size:12px;line-height:1.35;z-index:3;transition:opacity .15s,transform .15s}
.bar .tip b{display:block;font-size:14px;font-variant-numeric:tabular-nums}
.bar:hover .tip{opacity:1;transform:translate(-50%,0)}
.bar:first-child .tip,.bar:nth-child(2) .tip,.bar:nth-child(3) .tip{left:0;transform:translate(0,4px)}.bar:first-child:hover .tip,.bar:nth-child(2):hover .tip,.bar:nth-child(3):hover .tip{transform:none}
.bar:last-child .tip,.bar:nth-last-child(2) .tip{left:auto;right:0;transform:translate(0,4px)}.bar:last-child:hover .tip,.bar:nth-last-child(2):hover .tip{transform:none}
.xl{display:flex;justify-content:space-between;margin-top:8px;font-size:11px;color:var(--f);font-variant-numeric:tabular-nums}
@media (prefers-reduced-motion:no-preference){.bar i{animation:grow .7s var(--ease) both;animation-delay:calc(var(--i) * 14ms)}@keyframes grow{from{transform:scaleY(0)}}}
.hb{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 14px;align-items:center;padding:9px 0;border-top:1px solid var(--l);font-size:14px}
.hb:first-of-type{border-top:0}
.hb > span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hb > b{font-weight:600;font-variant-numeric:tabular-nums;text-align:right}
.hb > b small{color:var(--m);font-weight:500;margin-left:6px}
.hb > i{grid-column:1/-1;height:4px;border-radius:4px;background:var(--s3);overflow:hidden}
.hb > i em{display:block;height:100%;border-radius:4px;background:var(--a)}
.kv{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:11px 0;border-top:1px solid var(--l);font-size:14px}.kv:first-of-type{border-top:0}
.kv b{font-variant-numeric:tabular-nums;font-size:15px}.kv.warn b{color:var(--warn)}.kv.bad b{color:var(--bad)}
.kv .dotw{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:8px;background:var(--f);vertical-align:1px}.kv.warn .dotw{background:var(--warn)}.kv.bad .dotw{background:var(--bad)}
.funnel{display:grid;gap:10px}
.fn{display:grid;grid-template-columns:minmax(0,170px) minmax(0,1fr) auto;gap:14px;align-items:center;font-size:14px}
@media(max-width:560px){.fn{grid-template-columns:minmax(0,1fr) auto}.fn > i{grid-column:1/-1;grid-row:2}}
.fn > i{height:28px;border-radius:8px;background:var(--bg2);overflow:hidden;box-shadow:inset 0 0 0 1px var(--l)}
.fn > i em{display:block;height:100%;border-radius:8px;background:linear-gradient(90deg,rgba(90,176,255,.55),var(--a))}
.fn b{font-variant-numeric:tabular-nums;text-align:right;min-width:92px}.fn b small{color:var(--m);font-weight:500;margin-left:6px}
.tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:36px 0 4px}
.ft{font:600 14px Geist,sans-serif;color:var(--m);background:transparent;border:0;border-radius:999px;padding:9px 14px;cursor:pointer;box-shadow:inset 0 0 0 1px var(--l2);transition:color .2s,background-color .2s}
.ft:hover{color:var(--t)}.ft .n{margin-left:6px;font-variant-numeric:tabular-nums;opacity:.7}.ft.on{background:var(--t);color:var(--bg);box-shadow:none}
.srch{flex:1;min-width:220px;margin-left:auto;border-radius:999px;padding:11px 18px;background:var(--s)}
.none{display:none}
.range{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 20px}
.range a.ft{display:inline-flex;text-decoration:none}
.rcustom{display:flex;align-items:center;gap:8px;margin:0 0 0 auto;padding:4px 4px 4px 14px;border-radius:999px;background:var(--s);box-shadow:inset 0 0 0 1px var(--l)}
.rcustom.on{box-shadow:inset 0 0 0 1px rgba(90,176,255,.5)}
.rcustom label{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--m)}
.rcustom input{width:auto;padding:7px 10px;border-radius:999px;font-size:13px;color-scheme:dark}
@media(max-width:760px){.rcustom{margin:4px 0 0;width:100%;flex-wrap:wrap;border-radius:18px;padding:10px}.rcustom label{flex:1 1 130px}.rcustom input{flex:1}}
.order .oh b.mono{font-size:14px}
.oh .del{margin:0}.oh .del button{width:32px;height:32px;border:0;border-radius:50%;cursor:pointer;font:600 13px Geist,sans-serif;color:var(--m);background:transparent;box-shadow:inset 0 0 0 1px var(--l2);transition:background-color .2s,color .2s}
.oh .del button:hover{color:#fff;background:rgba(255,122,122,.85);box-shadow:none}
.acts{display:flex;gap:8px;flex-wrap:wrap}.acts form{margin:0}
.empty{padding:28px;text-align:center;color:var(--m)}
.note{margin-top:22px;font-size:13px;color:var(--f)}
</style>`;

function adminHead(url, env, active, title, sub) {
  const k = keyQ(url), k2 = k ? "&" + k.slice(1) : "";
  const tab = (href, label, id) => `<a href="${href}"${active === id ? ' class="on" aria-current="page"' : ""}>${label}</a>`;
  return ADMIN_CSS + `<div class="adm-head"><div><h1>${esc(title)}</h1>${sub ? `<p class="muted">${sub}</p>` : ""}</div>
    <a class="btn ghost sm" style="margin:0" href="${esc(SITE_HOME)}" target="_blank" rel="noopener">Ver la tienda ↗</a></div>
    <nav class="adm-nav" aria-label="Panel">${tab("/pedidos" + k, "Ventas", "ventas")}${tab("/pedidos?ver=estadisticas" + k2, "Estadísticas", "stats")}${tab("/pedidos?ver=cupones" + k2, "Cupones", "cupones")}${tab("/pedidos?ver=opiniones" + k2, "Opiniones", "opiniones")}${tab("/pedidos/canjes" + k, "Canjes y stock", "canjes")}${tab("/diagnostico" + k, "Diagnóstico", "diag")}<span class="sep"></span><a href="/kick/logout">Salir</a></nav>`;
}

// Gráfico de barras (una sola serie): días en X, valor en Y, con tooltip.
function barChart(items, fmt, tipExtra) {
  const max = Math.max(1, ...items.map((b) => b.v));
  const nice = (() => { const p = Math.pow(10, Math.floor(Math.log10(max))); const m = max / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; })();
  const bars = items.map((b, i) => {
    const h = Math.round((b.v / nice) * 1000) / 10;
    return `<div class="bar${b.v ? "" : " zero"}${b.today ? " today" : ""}" style="--i:${i}"><i style="height:${b.v ? Math.max(h, 2) : 1}%"></i><span class="tip">${esc(b.tip)}<b>${fmt(b.v)}</b>${tipExtra ? tipExtra(b) : ""}</span></div>`;
  }).join("");
  const mid = items[Math.floor((items.length - 1) / 2)];
  return `<div class="chart"><div class="bars"><span class="gl" style="bottom:100%"><span>${fmt(nice)}</span></span><span class="gl" style="bottom:50%"><span>${fmt(nice / 2)}</span></span>${bars}</div>
    <div class="xl"><span>${esc(items[0].label)}</span>${items.length > 2 ? `<span>${esc(mid.label)}</span>` : ""}<span>${esc(items[items.length - 1].today ? "Hoy" : items[items.length - 1].label)}</span></div></div>`;
}
// ---- períodos del panel (hora de Argentina) ----
const MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const MESES_L = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const dParse = (k) => Date.parse(k + "T12:00:00Z");
const dKey = (t) => new Date(t).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((dParse(b) - dParse(a)) / 86400000);
const addDays = (k, n) => dKey(dParse(k) + n * 86400000);
function daysBetween(a, b) { const out = []; for (let k = a; k <= b && out.length < 400; k = addDays(k, 1)) out.push(k); return out; }
function monthsBetween(a, b) { const out = []; let [y, m] = a.slice(0, 7).split("-").map(Number); const end = b.slice(0, 7); for (let i = 0; i < 240; i++) { const k = `${y}-${String(m).padStart(2, "0")}`; out.push(k); if (k >= end) break; m++; if (m > 12) { m = 1; y++; } } return out; }
const monthLabel = (k) => { const [y, m] = k.split("-").map(Number); return `${MESES[m - 1]} ${String(y).slice(2)}`; };
const fechaLarga = (k) => { const [y, m, d] = k.split("-").map(Number); return `${d} de ${MESES_L[m - 1]}${y !== Number(arDay().slice(0, 4)) ? " de " + y : ""}`; };
function pickRange(url, list) {
  const today = arDay(), q = url.searchParams;
  const valid = (k) => /^\d{4}-\d{2}-\d{2}$/.test(k || "") && !isNaN(dParse(k));
  let r = q.get("rango") || "", from, to, label;
  if (valid(q.get("desde")) || valid(q.get("hasta"))) {
    from = valid(q.get("desde")) ? q.get("desde") : (valid(q.get("hasta")) ? q.get("hasta") : today);
    to = valid(q.get("hasta")) ? q.get("hasta") : today;
    if (to < from) [from, to] = [to, from];
    r = "custom";
    label = from === to ? fechaLarga(from) : `del ${fechaLarga(from)} al ${fechaLarga(to)}`;
  } else {
    if (!["hoy", "ayer", "7d", "30d", "mes", "mesant", "todo"].includes(r)) r = "30d";
    if (r === "hoy") { from = to = today; label = "Hoy"; }
    else if (r === "ayer") { from = to = addDays(today, -1); label = "Ayer"; }
    else if (r === "7d") { from = addDays(today, -6); to = today; label = "Últimos 7 días"; }
    else if (r === "30d") { from = addDays(today, -29); to = today; label = "Últimos 30 días"; }
    else if (r === "mes") { from = today.slice(0, 8) + "01"; to = today; label = "Este mes"; }
    else if (r === "mesant") { const first = today.slice(0, 8) + "01"; to = addDays(first, -1); from = to.slice(0, 8) + "01"; label = MESES_L[Number(to.slice(5, 7)) - 1].replace(/^./, (c) => c.toUpperCase()); }
    else { const first = list.length ? arDay(list[list.length - 1].createdAt) : today; from = first < today ? first : today; to = today; label = "Desde el primer pedido"; }
  }
  let prev = null, prevLabel = "";
  if (r !== "todo") {
    if (r === "mes" || r === "mesant") {
      const pTo = addDays(from, -1), pFrom = pTo.slice(0, 8) + "01";
      prev = { from: pFrom, to: r === "mes" ? addDays(pFrom, Math.min(dayDiff(from, to), dayDiff(pFrom, pTo))) : pTo };
      prevLabel = r === "mes" ? "el mes pasado a esta altura" : MESES_L[Number(pTo.slice(5, 7)) - 1];
    } else {
      const n = dayDiff(from, to) + 1;
      prev = { from: addDays(from, -n), to: addDays(from, -1) };
      prevLabel = r === "hoy" ? "ayer" : r === "ayer" ? "anteayer" : n === 1 ? "el día anterior" : `los ${n} días anteriores`;
    }
  }
  return { key: r, from, to, label, prev, prevLabel };
}
function rangeBar(url, RG) {
  const k = url.searchParams.get("key");
  const kq = k ? "&key=" + encodeURIComponent(k) : "";
  const opt = [["hoy", "Hoy"], ["ayer", "Ayer"], ["7d", "7 días"], ["30d", "30 días"], ["mes", "Este mes"], ["mesant", "Mes pasado"], ["todo", "Todo"]];
  return `<div class="range">${opt.map(([v, t]) => `<a class="ft${RG.key === v ? " on" : ""}" href="/pedidos?rango=${v}${kq}">${t}</a>`).join("")}
    <form class="rcustom${RG.key === "custom" ? " on" : ""}" method="get" action="/pedidos">${k ? `<input type="hidden" name="key" value="${esc(k)}">` : ""}
      <label><span>Desde</span><input type="date" name="desde" value="${esc(RG.from)}" max="${arDay()}" required></label>
      <label><span>Hasta</span><input type="date" name="hasta" value="${esc(RG.to)}" max="${arDay()}" required></label>
      <button class="ft on" type="submit">Ver</button></form></div>`;
}
function hbars(rows, fmtv, total) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return rows.map(([label, v, extra]) => `<div class="hb"><span>${esc(label)}</span><b>${fmtv(v)}${total ? `<small>${pct(v, total)}%</small>` : ""}${extra || ""}</b><i><em style="width:${Math.max(2, Math.round((v / max) * 100))}%"></em></i></div>`).join("");
}

async function ordersPanel(request, env, url) {
  if (!(await isAdmin(request, env, url))) return denied(url);
  if (request.method === "POST") {
    const form = await request.formData();
    const act0 = String(form.get("action") || "");
    if (act0.startsWith("cupon-")) { const m = await couponsPost(env, form); return couponsView(url, env, await loadAllOrders(env), m); }
    if (act0.startsWith("op-")) { const m = await reviewsPost(env, form); return reviewsView(url, env, m); }
    const id = String(form.get("id") || "");
    const raw = await env.ORDERS.get("order:" + id);
    if (raw) {
      const o = JSON.parse(raw);
      if (form.get("action") === "key") { if (o.status === "pagado" || o.status === "enviado") await ensureKeys(env, o); }
      else if (form.get("action") === "transfer-ok") {
        if (esTransfer(o) && (o.status === "pendiente" || o.status === "cancelado")) {
          o.status = "pagado"; o.paidAt = new Date().toISOString(); o.metodo = "transferencia";
          await saveOrder(env, o);
          await onPaid(env, o);
        }
      }
      else if (form.get("action") === "transfer-cancel") {
        if (esTransfer(o) && o.status === "pendiente") { o.status = "cancelado"; await saveOrder(env, o); }
      }
      else if (form.get("action") === "borrar") {
        // eliminar del panel (solo pedidos SIN cobrar: las ventas cobradas no se borran nunca)
        if (BORRABLE(o)) { await env.ORDERS.delete("order:" + id); try { await env.ORDERS.delete("comp:" + id); } catch (e) {} }
      }
      else { o.status = String(form.get("status") || o.status); await env.ORDERS.put("order:" + id, JSON.stringify(o)); }
    }
    const back = request.headers.get("referer") || "";
    return Response.redirect(back.startsWith(url.origin + "/pedidos") ? back : `${url.origin}/pedidos${keyQ(url)}`, 303);
  }
  const ver = url.searchParams.get("ver");
  const [list, statDocs] = await Promise.all([loadAllOrders(env), ver === "estadisticas" ? loadStats(env, 30) : null]);
  list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (ver === "estadisticas") return statsView(url, env, list, statDocs);
  if (ver === "cupones") return couponsView(url, env, list);
  if (ver === "opiniones") return reviewsView(url, env);

  const isPaid = (o) => o.status === "pagado" || o.status === "enviado";
  const paidAll = list.filter(isPaid);
  const sum = (arr) => arr.reduce((a, o) => a + (Number(o.total) || 0), 0);
  const RG = pickRange(url, list);
  const inR = (o) => { const k = arDay(o.createdAt); return k >= RG.from && k <= RG.to; };
  const paid = paidAll.filter(inR);
  const prevPaid = RG.prev ? paidAll.filter((o) => { const k = arDay(o.createdAt); return k >= RG.prev.from && k <= RG.prev.to; }) : null;
  const cobrado = sum(paid), ticket = paid.length ? Math.round(cobrado / paid.length) : 0;
  const delta = (() => {
    if (!prevPaid) return `<span>${RG.label}</span>`;
    const pv = sum(prevPaid);
    if (!pv && !cobrado) return `<span>Sin ventas en el período anterior</span>`;
    if (!pv) return `<span style="color:var(--ok)">Período anterior: $ 0</span>`;
    const ch = Math.round(((cobrado - pv) / pv) * 100);
    return `<span style="color:${ch >= 0 ? "var(--ok)" : "var(--bad)"}">${ch >= 0 ? "▲" : "▼"} ${Math.abs(ch)}% vs. ${esc(RG.prevLabel)}</span>`;
  })();
  const keysAll = paid.flatMap((o) => o.keys || []);
  const kPc = keysAll.filter((k) => k.tipo !== "movil").length, kMov = keysAll.filter((k) => k.tipo === "movil").length;
  const ventasLbl = ({ hoy: "Ventas hoy", ayer: "Ventas ayer", "7d": "Ventas últimos 7 días", "30d": "Ventas últimos 30 días", mes: "Ventas este mes", todo: "Ventas totales" })[RG.key] || (RG.key === "mesant" ? "Ventas de " + RG.label.toLowerCase() : RG.from === RG.to ? (RG.from === arDay() ? "Ventas hoy" : RG.from === addDays(arDay(), -1) ? "Ventas ayer" : "Ventas del " + RG.label) : "Ventas " + RG.label);
  const kpis = `<div class="kpi hl"><small>${esc(ventasLbl)}</small><b>${money(cobrado)}</b>${delta}</div>
    <div class="kpi"><small>Ventas</small><b>${nfmt(paid.length)}</b><span>${prevPaid ? `${nfmt(prevPaid.length)} en ${esc(RG.prevLabel)}` : esc(RG.label)}</span></div>
    <div class="kpi"><small>Ticket promedio</small><b>${money(ticket)}</b><span>Por venta</span></div>
    <div class="kpi"><small>Keys entregadas</small><b>${nfmt(keysAll.length)}</b><span>${kPc} PC · ${kMov} celular</span></div>`;
  // gráfico: por día si el período es corto, por mes si es largo
  const span = dayDiff(RG.from, RG.to) + 1;
  let buckets;
  if (span <= 62) {
    const by = {};
    for (const o of paid) { const k = arDay(o.createdAt); by[k] = by[k] || { m: 0, n: 0 }; by[k].m += Number(o.total) || 0; by[k].n++; }
    buckets = daysBetween(RG.from, RG.to).map((d) => ({ label: dayLabel(d), tip: d === arDay() ? "Hoy" : dayLabel(d), today: d === arDay(), v: (by[d] || {}).m || 0, n: (by[d] || {}).n || 0 }));
  } else {
    const by = {};
    for (const o of paid) { const k = arDay(o.createdAt).slice(0, 7); by[k] = by[k] || { m: 0, n: 0 }; by[k].m += Number(o.total) || 0; by[k].n++; }
    buckets = monthsBetween(RG.from, RG.to).map((m) => ({ label: monthLabel(m), tip: monthLabel(m), today: m === arDay().slice(0, 7), v: (by[m] || {}).m || 0, n: (by[m] || {}).n || 0 }));
  }
  const prods = {};
  for (const o of paid) for (const i of o.items) {
    const k = i.name || i.id;
    prods[k] = prods[k] || { n: 0, m: 0 };
    prods[k].n += Number(i.qty) || 0;
    prods[k].m += (Number(i.price) || 0) * (Number(i.qty) || 0);
  }
  const topProds = Object.entries(prods).sort((a, b) => b[1].m - a[1].m || b[1].n - a[1].n).slice(0, 8)
    .map(([k, v]) => [k, v.m, `<small>${v.n} u.</small>`]);
  const show = list.filter((o) => inR(o) && (o.status !== "pendiente" || Date.now() - Date.parse(o.createdAt) < (esTransfer(o) ? 7 : 1) * 86400000));
  const pendAll = list.filter((o) => o.status !== "pendiente" || Date.now() - Date.parse(o.createdAt) < (esTransfer(o) ? 7 : 1) * 86400000);
  const toShip = list.filter((o) => o.status === "pagado" && o.envio).length;
  const toConfirm = pendAll.filter((o) => esTransfer(o) && o.status === "pendiente").length;
  const errs = list.filter((o) => o.keyError && isPaid(o)).length;
  const count = (st) => show.filter((o) => o.status === st).length;
  const tabs = [["", "Todos", show.length], ["pagado", "Pagados", count("pagado")], ["enviado", "Enviados", count("enviado")], ["pendiente", "Pendientes", count("pendiente")], ["transfer", "Transferencias", toConfirm]]
    .map(([v, t, n]) => `<button type="button" class="ft${v ? "" : " on"}" data-f="${v}">${t}<span class="n">${n}</span></button>`).join("");
  const pill = (s, o) => `<span class="pill ${s}">${esc(s === "pendiente" && esTransfer(o) ? (o.subs ? "esperando los subs" : "esperando transferencia") : s.charAt(0).toUpperCase() + s.slice(1))}</span>`;
  const rows = show.map((o) => `<div class="card order" data-st="${esc(o.status)}" data-tr="${esTransfer(o) && o.status === "pendiente" ? 1 : 0}" data-q="${esc([o.id, o.buyer.nombre, o.buyer.email, o.buyer.telefono, ...o.items.map((i) => i.name), ...(o.keys || []).map((k) => k.key)].join(" ").toLowerCase())}">
      <div class="oh"><b class="mono">${esc(o.id)}</b>${pill(o.status, o)}${esTransfer(o) ? `<span class="pill">${o.subs ? o.subs + " subs en Kick" : "Transferencia"}</span>` : ""}${o.pago === "paypal" ? `<span class="pill enviado">PayPal · ${esc(usdTxt(o.totalUsd || 0))}</span>` : ""}${o.cupon ? `<span class="pill">Cupón ${esc(o.cupon)}</span>` : ""}${o.recordatorio ? `<span class="pill" title="Le mandamos el mail de compra sin terminar">Recordatorio enviado</span>` : ""}${o.comprobanteAt ? `<a class="pill pagado" style="text-decoration:none" href="/pedidos/comprobante?id=${esc(o.id)}${keyQ(url).replace("?", "&")}" target="_blank" rel="noopener">Ver comprobante</a>` : ""}<span class="muted" style="font-size:13px">${new Date(o.createdAt).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span><b class="right">${money(o.total)}</b>${BORRABLE(o) ? `<form method="post" class="del" onsubmit="return confirm('¿Estás seguro de que querés eliminar el pedido ${esc(o.id)}? No se puede deshacer.')"><input type="hidden" name="id" value="${esc(o.id)}"><input type="hidden" name="action" value="borrar"><button title="Eliminar pedido" aria-label="Eliminar pedido">✕</button></form>` : ""}</div>
      <div class="ob">
        <div>${o.items.map((i) => `${i.qty} × ${esc(i.name)}`).join("<br>")}</div>
        <div><b>${esc(o.buyer.nombre)}</b><br><span class="muted">${esc(o.buyer.email)}</span><br><a href="https://wa.me/${esc((o.buyer.telefono || "").replace(/\D/g, "").replace(/^(?!54)/, "549"))}" target="_blank">WhatsApp ${esc(o.buyer.telefono)}</a></div>
        <div>${o.envio ? `${esc(o.envio.direccion)}<br>${esc(o.envio.ciudad)}, ${esc(o.envio.provincia)} (${esc(o.envio.cp)})${o.envio.notas ? `<br><i>${esc(o.envio.notas)}</i>` : ""}` : "<span class='muted'>Producto digital</span>"}</div>
      </div>
      ${(o.keys || []).length ? `<div class="fine">Keys: ${o.keys.map((k) => `<b class="mono">${esc(k.key)}</b> <span class="muted">(${k.tipo === "movil" ? "celular" : "PC"})</span>`).join(" · ")}</div>` : ""}
      ${o.keyError ? `<div class="alert">${esc(o.keyError)}</div><form method="post"><input type="hidden" name="id" value="${esc(o.id)}"><input type="hidden" name="action" value="key"><button class="btn sm">Reintentar generar key</button></form>` : ""}
      ${o.nota ? `<div class="alert">${esc(o.nota)}</div>` : ""}
      ${esTransfer(o) && o.status === "pendiente" ? `<div class="fine">${o.subs ? `Tiene que mandar <b>${o.subs} subs</b> en tu canal de Kick` : `Tiene que transferir <b>${money(o.total)}</b>`}${o.descuento ? ` (con ${money(o.descuento)} de descuento)` : ""}.${o.venceAt && Date.parse(o.venceAt) < Date.now() ? ` <b style="color:var(--warn)">Venció el plazo de ${TRANSFER_HORAS} h.</b>` : ""} ${o.comprobanteAt ? ` <b style="color:var(--ok)">Adjuntó comprobante.</b>` : ""} Fijate que la plata esté en tu cuenta antes de confirmar.</div>
      <div class="acts"><form method="post" onsubmit="return confirm('${o.subs ? `¿Ya te llegaron los ${o.subs} subs de ` : `¿Ya te llegaron ${money(o.total)} de `}${esc(o.buyer.nombre).replace(/'/g, "")}? Se entrega el pedido.')"><input type="hidden" name="id" value="${esc(o.id)}"><input type="hidden" name="action" value="transfer-ok"><button class="btn sm">${o.subs ? "Confirmar subs recibidos" : "Confirmar transferencia recibida"}</button></form>
      <form method="post" onsubmit="return confirm('¿Cancelar este pedido?')"><input type="hidden" name="id" value="${esc(o.id)}"><input type="hidden" name="action" value="transfer-cancel"><button class="btn sm ghost">Cancelar pedido</button></form></div>` : ""}
      ${o.status === "pagado" && o.envio ? `<form method="post"><input type="hidden" name="id" value="${esc(o.id)}"><input type="hidden" name="status" value="enviado"><button class="btn sm">Marcar como enviado</button></form>` : ""}
    </div>`).join("");
  const attend = toConfirm + toShip + errs;
  const body = adminHead(url, env, "ventas", "Ventas", attend ? `Tenés <b style="color:var(--warn)">${attend} cosa${attend === 1 ? "" : "s"} para atender</b>.` : "Todo al día.") + `
${rangeBar(url, RG)}
<div class="kpis">${kpis}</div>
<div class="cols">
  <div class="box"><h2>Ventas · ${esc(RG.label)}</h2><p class="muted">Lo cobrado ${span <= 62 ? "por día" : "por mes"}. Pasá el mouse por las barras.</p>
    ${barChart(buckets, (v) => v >= 1000 ? "$ " + Math.round(v / 1000) + "k" : money(v), (b) => `<span class="muted">${b.n} venta${b.n === 1 ? "" : "s"}</span>`)}</div>
  <div class="box"><h2>Para atender</h2><p class="muted">De todos tus pedidos, sin importar la fecha.</p>
    <div class="kv${toConfirm ? " warn" : ""}"><span><span class="dotw"></span>Transferencias por confirmar</span><b>${toConfirm}</b></div>
    <div class="kv${toShip ? " warn" : ""}"><span><span class="dotw"></span>Pagados para enviar</span><b>${toShip}</b></div>
    <div class="kv${errs ? " bad" : ""}"><span><span class="dotw"></span>Keys con error</span><b>${errs}</b></div>
    <div class="kv"><span><span class="dotw"></span>Ventas cobradas en total</span><b>${nfmt(paidAll.length)}</b></div>
    <div class="kv"><span><span class="dotw"></span>Cobrado en total</span><b>${money(sum(paidAll))}</b></div>
  </div>
</div>
<div class="box" style="margin-top:12px"><h2>Lo que más se vendió</h2><p class="muted">Por plata cobrada · ${esc(RG.label)}.</p>${topProds.length ? hbars(topProds, money) : `<p class="muted" style="margin:0">No hay ventas cobradas en este período.</p>`}</div>
<h2 style="margin:40px 0 0">Pedidos · ${esc(RG.label)}</h2>
<div class="tools" style="margin-top:14px">${tabs}<input class="srch" id="q" type="search" placeholder="Buscar nombre, mail, pedido o key…" autocomplete="off" aria-label="Buscar pedidos"></div>
${rows || `<div class="card order empty">No hay pedidos en este período.</div>`}
<div class="card order empty none" id="none">No hay pedidos que coincidan.</div>
<p class="note">Solo vos ves esta página. Los pendientes de Mercado Pago de más de 1 día no se muestran (los de transferencia, 7 días).</p>
<script>
(function(){
  var f = "", q = document.getElementById("q"), cards = [].slice.call(document.querySelectorAll(".order[data-st]"));
  function run(){ var t = q.value.trim().toLowerCase(), n = 0;
    cards.forEach(function(c){ var ok = (!f || c.dataset.st === f || (f === "transfer" && c.dataset.tr === "1")) && (!t || c.dataset.q.indexOf(t) >= 0); c.style.display = ok ? "" : "none"; if (ok) n++; });
    document.getElementById("none").style.display = n || !cards.length ? "none" : "block"; }
  [].forEach.call(document.querySelectorAll(".ft"), function(b){ b.onclick = function(){ f = b.dataset.f; [].forEach.call(document.querySelectorAll(".ft"), function(x){ x.classList.toggle("on", x === b); }); run(); }; });
  q.oninput = run;
})();
</script>`;
  return page("Ventas", body, 200, true);
}

/* ---------- estadísticas de visitas ----------
 * La tienda manda un aviso chiquito (POST /api/stock) cuando alguien cierra o deja la página:
 * de dónde vino, si es celular o compu, qué productos abrió, si agregó al carrito y si fue a pagar.
 * Se guarda un resumen por día en el KV (stat:AAAA-MM-DD). Tope de escrituras por día para no gastar
 * el cupo del KV que también usan los pedidos. */
const STATS_MAX_DIA = 450;
const FUENTES = { google: "Google", instagram: "Instagram", tiktok: "TikTok", kick: "Kick", discord: "Discord", whatsapp: "WhatsApp", youtube: "YouTube", facebook: "Facebook", x: "X / Twitter", buscadores: "Otros buscadores", directo: "Directo o link guardado", otros: "Otras páginas" };
async function recordVisit(request, env, text) {
  try {
    const ua = request.headers.get("user-agent") || "";
    if (!ua || /bot|crawl|spider|slurp|preview|headless|lighthouse|facebookexternalhit|whatsapp\//i.test(ua)) return;
    if (!mismoSitio(request, env, new URL(request.url))) return;
    const b = JSON.parse(String(text || "{}").slice(0, 3000) || "{}");
    const key = "stat:" + arDay();
    const cur = JSON.parse((await env.ORDERS.get(key)) || "null") || { v: 0, u: 0, src: {}, dev: {}, p: {}, prod: 0, cart: 0, chk: 0, st: 0, w: 0 };
    if (cur.w >= STATS_MAX_DIA) return;
    cur.w++; cur.v++;
    if (b.n) cur.u++;
    const s = FUENTES[b.s] ? b.s : "otros";
    cur.src[s] = (cur.src[s] || 0) + 1;
    const d = b.d === "m" ? "m" : "d";
    cur.dev[d] = (cur.dev[d] || 0) + 1;
    const ps = Array.isArray(b.p) ? b.p.filter((x) => /^[a-z0-9:-]{1,48}$/i.test(String(x))).slice(0, 10) : [];
    for (const id of ps) if (cur.p[id] != null || Object.keys(cur.p).length < 80) cur.p[id] = (cur.p[id] || 0) + 1;
    if (ps.length) cur.prod++;
    if (b.c) cur.cart++;
    if (b.k) cur.chk++;
    if (b.st) cur.st++;
    await env.ORDERS.put(key, JSON.stringify(cur), { expirationTtl: 400 * 86400 });
  } catch (e) { console.error("visita", e && e.message); }
}
async function loadStats(env, n) {
  const days = lastDays(n);
  const vals = await Promise.all(days.map((d) => env.ORDERS.get("stat:" + d)));
  const out = {};
  days.forEach((d, i) => { try { out[d] = vals[i] ? JSON.parse(vals[i]) : null; } catch (e) { out[d] = null; } });
  return out;
}
function statsView(url, env, list, st) {
  const days = Object.keys(st);
  const z = (d) => st[d] || { v: 0, u: 0, src: {}, dev: {}, p: {}, prod: 0, cart: 0, chk: 0, st: 0 };
  const sumF = (ds, f) => ds.reduce((a, d) => a + (Number(z(d)[f]) || 0), 0);
  const today = arDay(), d7 = days.slice(-7);
  const paid = list.filter((o) => o.status === "pagado" || o.status === "enviado");
  const paid30 = paid.filter((o) => days.includes(arDay(o.createdAt)));
  const ordersByDay = {};
  for (const o of paid30) { const k = arDay(o.createdAt); ordersByDay[k] = (ordersByDay[k] || 0) + 1; }
  const v30 = sumF(days, "v"), u30 = sumF(days, "u");
  const conv = pct(paid30.length, u30 || v30);
  const merge = (f) => { const m = {}; for (const d of days) for (const [k, v] of Object.entries(z(d)[f] || {})) m[k] = (m[k] || 0) + v; return m; };
  const src = Object.entries(merge("src")).sort((a, b) => b[1] - a[1]).map(([k, v]) => [FUENTES[k] || k, v]);
  const dev = merge("dev"), devT = (dev.m || 0) + (dev.d || 0);
  const names = {};
  for (const [id, c] of Object.entries(CATALOG)) names[id] = c.name;
  const pv = Object.entries(merge("p")).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => [names[k] || (String(k).startsWith("svc:") ? "Servicio · " + k.slice(4).replace(/^srv-/, "") : k), v]);
  const hasData = v30 > 0;
  const kpi = (label, val, sub, hl) => `<div class="kpi${hl ? " hl" : ""}"><small>${label}</small><b>${val}</b><span>${sub}</span></div>`;
  const fn = [["Visitas", v30], ["Abrieron un producto", sumF(days, "prod")], ["Agregaron al carrito", sumF(days, "cart")], ["Fueron a pagar", sumF(days, "chk")], ["Compraron", paid30.length]];
  const fmax = Math.max(1, fn[0][1]);
  const body = adminHead(url, env, "stats", "Estadísticas", "Quién entra a la tienda, de dónde viene y qué mira. Últimos 30 días.") + `
${hasData ? "" : `<div class="okmsg" style="background:var(--as);color:var(--t)">Las estadísticas empiezan a contarse desde que subís esta versión de la página. En un rato vas a ver las primeras visitas acá.</div>`}
<div class="kpis">${kpi("Visitas hoy", nfmt(z(today).v), `${nfmt(z(today).u)} persona${z(today).u === 1 ? "" : "s"} distinta${z(today).u === 1 ? "" : "s"}`, true)}${kpi("Últimos 7 días", nfmt(sumF(d7, "v")), `${nfmt(sumF(d7, "u"))} personas distintas`)}${kpi("Últimos 30 días", nfmt(v30), `${nfmt(u30)} personas distintas`)}${kpi("Conversión", conv.toLocaleString("es-AR") + " %", `${paid30.length} compra${paid30.length === 1 ? "" : "s"} en 30 días`)}</div>
<div class="box" style="margin-top:12px"><h2>Visitas por día</h2><p class="muted">Cada vez que alguien abre la tienda. Pasá el mouse por las barras.</p>
  ${barChart(days.map((d) => ({ label: dayLabel(d), tip: d === today ? "Hoy" : dayLabel(d), today: d === today, v: z(d).v, d })), (v) => nfmt(Math.round(v)), (b) => `<span class="muted">${nfmt(z(b.d).u)} personas · ${ordersByDay[b.d] || 0} compra${(ordersByDay[b.d] || 0) === 1 ? "" : "s"}</span>`)}</div>
<div class="box" style="margin-top:12px"><h2>Del que entra al que compra</h2><p class="muted">Cuántas visitas llegan a cada paso en los últimos 30 días.</p>
  <div class="funnel">${fn.map(([l, v], i) => `<div class="fn"><span>${l}</span><i><em style="width:${Math.max(v ? 2 : 0, Math.round((v / fmax) * 100))}%"></em></i><b>${nfmt(v)}${i ? `<small>${pct(v, fn[0][1])}%</small>` : ""}</b></div>`).join("")}</div></div>
<div class="cols eq">
  <div class="box"><h2>De dónde vienen</h2><p class="muted">Desde qué página o red llegaron.</p>${src.length ? hbars(src, nfmt, v30) : `<p class="muted" style="margin:0">Sin datos todavía.</p>`}</div>
  <div class="box"><h2>Productos más vistos</h2><p class="muted">Veces que abrieron la ficha del producto.</p>${pv.length ? hbars(pv, nfmt) : `<p class="muted" style="margin:0">Sin datos todavía.</p>`}</div>
</div>
<div class="cols eq">
  <div class="box"><h2>Dispositivos</h2><p class="muted">Desde dónde entran.</p>${devT ? hbars([["Celular", dev.m || 0], ["Computadora", dev.d || 0]], nfmt, devT) : `<p class="muted" style="margin:0">Sin datos todavía.</p>`}</div>
  <div class="box"><h2>Pestaña Stream</h2><p class="muted">Visitas que entraron a la pestaña Stream.</p>${hbars([["Entraron a Stream", sumF(days, "st")], ["Solo vieron la tienda", Math.max(0, v30 - sumF(days, "st"))]], nfmt, v30 || 1)}</div>
</div>
<p class="note">No se cuentan robots ni las vistas previas de links. "Personas distintas" cuenta una vez por día a cada navegador.</p>`;
  return page("Estadísticas", body, 200, true);
}

/* ---------------- 6) diagnóstico ---------------- */

async function diagnostics(request, env, url) {
  if (!(await isAdmin(request, env, url))) return denied(url);
  const checks = [];
  // 1. Pedidos (KV)
  try { await env.ORDERS.get("diag"); checks.push(["Pedidos (KV ORDERS)", true, "Conectado"]); }
  catch (e) { checks.push(["Pedidos (KV ORDERS)", false, "Falta el binding ORDERS → cervi-pedidos"]); }
  // 2. Mercado Pago
  if (!env.MP_ACCESS_TOKEN) checks.push(["Mercado Pago", false, "Falta el secreto MP_ACCESS_TOKEN"]);
  else {
    try {
      const r = await fetch("https://api.mercadopago.com/users/me", { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` } });
      const d = await r.json();
      checks.push(["Mercado Pago", r.ok, r.ok ? `Conectado a la cuenta ${d.nickname || d.id}` : "El Access Token no es válido"]);
    } catch (e) { checks.push(["Mercado Pago", false, "No se pudo conectar"]); }
  }
  // 3. Servidor de keys
  if (!env.KEYS_SVC) checks.push(["Servidor de keys (cervi-keys)", false, "Falta el Service binding KEYS_SVC → cervi-keys"]);
  else if (!env.KEYS_ADMIN_TOKEN) checks.push(["Servidor de keys (cervi-keys)", false, "Falta el secreto KEYS_ADMIN_TOKEN"]);
  else {
    try {
      // "ver" de una key inexistente: no crea nada, solo prueba la conexión y la contraseña.
      const r = await env.KEYS_SVC.fetch("https://cervi-keys/admin/ver?key=CERVI-TEST-TEST-TEST", { headers: { "x-admin-token": env.KEYS_ADMIN_TOKEN } });
      if (r.status === 401) checks.push(["Servidor de keys (cervi-keys)", false, "Conecta, pero la contraseña no coincide: KEYS_ADMIN_TOKEN tiene que ser igual a ADMIN_TOKEN de cervi-keys"]);
      else checks.push(["Servidor de keys (cervi-keys)", r.ok, r.ok ? "Conectado y con la contraseña correcta" : "Respondió con error " + r.status]);
    } catch (e) { checks.push(["Servidor de keys (cervi-keys)", false, "No se pudo conectar: revisá el Service binding"]); }
  }
  // 4. Login con Kick
  const ppc = paypalCfg(env);
  if (!ppc) {}
  else { try { await ppToken(ppc); checks.push(["PayPal (otros países)", true, ppc.base.includes("sandbox") ? "Conectado en modo PRUEBA (sandbox)" : "Conectado: se cobra en dólares"]); } catch (e) { checks.push(["PayPal (otros países)", false, "Las credenciales no funcionan: revisá PAYPAL_CLIENT_ID y PAYPAL_SECRET (tienen que ser las de Live)"]); } }
  checks.push(["Mails a clientes (Resend)", !!env.RESEND_API_KEY, env.RESEND_API_KEY ? "Configurado: recordatorio de compra sin terminar y pedido de opinión (necesita el Cron Trigger)" : "Opcional: cargá el secreto RESEND_API_KEY para mandar recordatorios y pedir opiniones"]);
  checks.push(["Login con Kick", !!(env.KICK_CLIENT_ID && env.KICK_CLIENT_SECRET),
    !env.KICK_CLIENT_ID ? "Falta la variable KICK_CLIENT_ID" : !env.KICK_CLIENT_SECRET ? "Falta el secreto KICK_CLIENT_SECRET" : "Configurado (probalo en /puntos con “Conectar con Kick”)"]);
  // 5. Kicklet (puntos)
  let raw = "";
  if (!env.KICKLET_TOKEN) checks.push(["Puntos (Kicklet)", false, "Falta el secreto KICKLET_TOKEN"]);
  else {
    try {
      const test = url.searchParams.get("user") || "Cerviyb";
      const r = await kicklet(env, `/stats/${KICK_CHANNEL_ID}/points/${encodeURIComponent(test)}`);
      if (r.status === 401 || r.status === 403) checks.push(["Puntos (Kicklet)", false, "Kicklet rechazó el token: revisá KICKLET_TOKEN"]);
      else checks.push(["Puntos (Kicklet)", r.ok || r.status === 404, r.ok ? `Conectado · ${test} tiene ${nfmt(pickNumber(r.data, ["points", "value", "balance", "amount"]))} puntos` : r.status === 404 ? `Conectado · ${test} todavía no tiene puntos` : "Respondió con error " + r.status]);
      const rk = await fetch(`${KICKLET_API}/stats/public/${KICK_CHANNEL_ID}/viewer/ranking?page=1&pageSize=3&orderBy=points&order=desc`);
      raw = `Puntos de ${test} (${r.status}): ${typeof r.data === "string" ? r.data : JSON.stringify(r.data)}\n\nRanking (${rk.status}): ${(await rk.text()).slice(0, 800)}`;
    } catch (e) { checks.push(["Puntos (Kicklet)", false, "No se pudo conectar con Kicklet"]); }
  }
  const all = checks.every((c) => c[1]);
  return page("Diagnóstico", adminHead(url, env, "diag", "Diagnóstico", all ? "Todo conectado. La tienda está lista para cobrar y entregar keys." : "Hay algo para revisar.") + `<div>
    ${checks.map((c) => `<div class="card order"><div class="oh"><span class="pill ${c[1] ? "pagado" : "rechazado"}">${c[1] ? "OK" : "Revisar"}</span><b>${esc(c[0])}</b></div><p class="muted" style="margin:10px 0 0">${esc(c[2])}</p></div>`).join("")}
    ${raw ? `<h2>Respuesta de Kicklet</h2><pre class="raw">${esc(raw.slice(0, 1600))}</pre>` : ""}
  </div>`, 200, true);
}

/* ---------------- HTML ---------------- */

function waBtn(text) {
  return `<a class="btn ghost" href="https://wa.me/${WHATSAPP}?text=${encodeURIComponent(text)}" target="_blank" rel="noopener">Escribinos por WhatsApp</a>`;
}
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const LOGO = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCABgAGADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5hFKDxTRS84rsOcdmrtjpjXMZuJ38i1BwZCMlyP4VHc/oO9N0jT11C62yuY7eJfMmkHVUHp7k4A9zXSxaVNrn75ITBawDZGq5Koo7D19z3NdmFwrqu/Qxq1lBamV9ojtgFsYPIQcGRjmRvq3+GKoT3ju3zcn2q9qUP2SYw5BKnB9qyZOvUZJ5rqr/ALv3VoRS973mWraYu3zlvr6V1Gki7EflqIbu3kODb3KCRHP07H3BzXHQNluT09K9E+HFyG1KOFlUp6HvW+C5aj5ZmGKvDWJh+IfCDQQtfWFvJCg5ktWJby/dSeSvseR6muTr6h8RW1tPpY8q3jQqOMDpXzp4o0f+yNSdUB8lyWT29q58xwkaVp09mVhMQ6nuz3MoGjPFNWlrzLnaRUtNBpQfSsymdDpkYWxt7UcNdSebIfUDhR9Op/GvUpbmx0XwwkFqd8si84XpXlNrLu8l0ONqBcfSu2sLwXlgI2+8or6vL+WMLI8bGXcrnDarved3YFSTnPesmRTnvzXXa9aooLZAJ965eVQDXl46DUmd2GneKGW/DAV1vhi9GnahDOWwFIz9K5EfKcirMFwysMsayw1XkZpWp8yPcr/x1ZNZ+VADK5H4CvJ/FtxLqNyZWGAOgFWtKuRKuMjgc81FrsYUjBBJ64Nerio+1pXPPo/u6ljlVpaV0Ecjr12sRSHpXzZ6pAKcvWmiprO2e8uooIygaRtoLtgD6moRbL+liT5mx8g71oHV5rcFYTtPrVa0EtrZiNtpM37xFB+YDpznpnGRUN7b3Vnsa5tp4BISFMiEBvoe9ehSqzgkkzmlCMnqFxcy3DbpJC31qq9SNyKjZe9aTu9WONkQk84oUn6UOQOaW3gnu2KwRs5yB07noK5G7M2NCxujFg4JJ4AAzmh7tppwWJwDk/QV1HhrTNJ8N3Strd0RcPH5gT7oUegOc56HjGa5jVvs6l7i2IAuHbCAAbV4PQdM5/nXZOpOMEpM5oxjKTaRnM29ix6kk0lIKD0rzbnSRCnKxRgykgg5BHamVa02yfUr6C0jIVpXC7ieFHcn6DJrOKvsWTwXzTys12ss5K43rncvv7iuhtLZfEGjXNkiMJ7eA3UYOcMAeSvpx1HqK1/E2n6Hpdhb6fZmJQibpJVkVmkJ6ZA79yTxz6Vz3gjUo9H8a2EkjMLfcYpQxzlWUgivQSdOShJ3T0fzOZtTi5R6HNeZLbvtfORTmuCw5Naus28D/PAcKZniGfUfd/MHH4VTOnGHS1vmtJtjuYxLvBQOOqkdQcc4PaueXPBuN9DaLUkpWKtvEbqcR7wgwWZj2A5NdRpdzZaBcQTycpHH5rAclieij69zXNWIJkmK9fJbn04ra1qRltoY0KAOUXGPmPy/yp0JWTqdUKquZqBmajqNzrmsG9uixeeTdxxgZ4A9hVrX7aazuo4pQAhiDx46EEnJx25B681rWGmaVY3FmLkPdM2N6oe57L703x5oMWk6jFc2l0tzZXi+ZEdw3xn+JGHYgn+fpVypuMHKWrZCmnJJbI5gUH3oFDc1zGhFT0do3DKxVh0I7Uyp7a0uL2QR20Ekzn+FFJNRG/Qs6i712XVNHjLNbPN8u8IgV4UQEBeOufvZqLwp4dfxRq1mqBgiyb7h92CFBzwfU8AD1NY2l6Vd3t35Ue6FQdssrcLGD1yf6V3llBaaLrDP4YuXuTpJWcSTDCzOvLnHp1Ar06KlWac1ojjqtU01HdnKeL7SPT7mW0iLYWTcykYIYDn9SR+FQWsv2jTp4AB+9QSHP99PT6jP5VDqd6+rX97cykkuzHJ9SST+tQ2Nx9lt4ZD/AM9iMe2MH+dc85x9q2tmbQi1TS6jdDUNqAibo2FP0yM1a1+VhdC3GAUZdvtxiobNTb6x0Hy5zWnqttHcaxHKVIh2qz7Rk+h4/AfnShB+zcV3CUlzpvsVLNxO8aSzMuWCMQAxA9cd/Wn+JLp5rmGFjEwgiA3RsW3E8kknnP1q9JoaT3dvJY3CxeauW82MhYmJOM+3vWBfWc9hdy2tyuJo2IbByD7g9wfXvV1VOEeVr5kwcZO6IRRmikrlNSOuusdXh0fwqI7WHfLdSbbpyCBsAzjI55J4/wB2uRrb8MXcH2z7Deh3tbgFNqDJDdio9c1phpWnbuTVXu3Ow+GpGp2l3b3s0cGnxyEsWH3mIJPPrtBAz3asLWNSjjbULiyjEcM7mOMK2SBnP411jWI8K/D65sAwW7vLlUlXuwPzYB9hsB964TWNOlsYtOjJJjnJkP8AdznGM/hXqVHOnRUXv/mccOWdRtbGP80SOpzuzj8a0J7BGngsUO0RLtcn+/tLOfz4/Co7QJNqfmPjYn705/2f/wBVaj2LR6TJqT9UjAY55MkxYj/x1TXmwp3VztlKxl6Ype9gaUkbyYyf0/z9K6rStYu9JhXVrWKNrm3QxSh0DfL0JAPf/wCtXIzSEOhU/JDhQfUn/Jrq7C8W1ns7sqJLW9Hlzoezrwy+2Rg/ia6MLK14mNdX1FTxzc2djbg2UfmPceclwy87QPuA9CMnpW9rGueH/GGj3xuIbKxv/JUwnyz/AKwHkqw+7nuuMdelc94lgtT4buraznFxb6feB7eTGD5cgwRg9sgfiD61S0rw9APDbavqE67XcpFEG+Y46nA/rXT7So5ulJXVr+hjyQUVNOzuZ934burXTP7RWW2nt1IV/LkBZMkgEr1xkYzWRXb6DcQXmk3dv5VtBCrZ3eSGfGBv+bqMqcDnGTmuNuxEt1MsBzEHbYf9nPH6V59ekoJOOzOqnNyunuf/2Q==";
function page(title, body, status = 200, wide = false) {
  return new Response(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','1613457177488076');fbq('track','PageView');if(location.pathname==="/comprar")fbq("track","InitiateCheckout",{currency:"ARS"});</script>
<title>${esc(title)} · ${STORE_NAME}</title><meta name="robots" content="noindex"><meta name="theme-color" content="#09090B">
<link rel="icon" href="${LOGO}">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@500;600&display=swap">
<style>
:root{color-scheme:dark;--bg:#09090B;--bg2:#0D0D10;--s:#131316;--s2:#1A1A1E;--s3:#232328;--l:rgba(255,255,255,.07);--l2:rgba(255,255,255,.13);--t:#F5F5F7;--m:#A1A1AA;--f:#73737D;--a:#5AB0FF;--a2:#8CC8FF;--ai:#03101F;--as:rgba(90,176,255,.1);--ok:#4ADE80;--bad:#FF7A7A;--warn:#F5C451;--r:24px;--ease:cubic-bezier(.23,1,.32,1);accent-color:var(--a);scrollbar-color:var(--s3) var(--bg)}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:radial-gradient(50% 36% at 50% 0%,rgba(90,176,255,.10),transparent 72%),var(--bg);color:var(--t);font:16px/1.6 Geist,"Inter",system-ui,sans-serif;-webkit-font-smoothing:antialiased;min-height:100vh;caret-color:var(--a)}
::selection{background:var(--a);color:var(--ai)}:focus-visible{outline:2px solid var(--a);outline-offset:3px;border-radius:6px}
a{color:inherit;text-underline-offset:.2em}
.wrap{max-width:${wide ? 1180 : 980}px;margin:0 auto;padding:22px max(16px,env(safe-area-inset-right)) 72px max(16px,env(safe-area-inset-left))}
.top{display:flex;align-items:center;gap:12px;margin-bottom:40px;text-decoration:none;color:var(--t);width:fit-content}
.mark{width:38px;height:38px;border-radius:11px;flex:none;overflow:hidden;background:#05070d;box-shadow:inset 0 0 0 1px var(--l2)}.mark img{width:100%;height:100%;object-fit:cover;display:block}
.top b{font-size:15px;font-weight:600;letter-spacing:-.01em}.top small{display:block;font-size:12px;color:var(--f);font-weight:500;line-height:1.2}
h1{font-size:clamp(32px,4.6vw,48px);font-weight:600;letter-spacing:-.04em;line-height:1.02;margin:6px 0 12px;text-wrap:balance}h2{font-size:20px;font-weight:600;margin:36px 0 14px;letter-spacing:-.02em}
.muted{color:var(--m)}.fine{font-size:13px;color:var(--m);margin:12px 0 0}.mono{font-family:"Geist Mono",ui-monospace,monospace}
.eyebrow{display:block;font-size:13px;font-weight:500;color:var(--m)}
.grid{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:20px;align-items:start}@media(max-width:820px){.grid{grid-template-columns:1fr}.sum{order:-1}}
.card{background:var(--s);border-radius:var(--r);padding:28px;box-shadow:inset 0 0 0 1px var(--l)}
@media(max-width:520px){.card{padding:20px}}
.row{display:grid;gap:12px;margin-top:12px}.row.two{grid-template-columns:1fr 1fr}.row.three{grid-template-columns:1.2fr 1fr .8fr}@media(max-width:620px){.row.two,.row.three{grid-template-columns:1fr}}
.f{display:flex;flex-direction:column;gap:6px;margin-top:12px}.row .f{margin-top:0}.f span{font-size:13px;font-weight:600}
input,select,textarea{font:inherit;color:inherit;background:var(--bg2);border:1px solid var(--l2);border-radius:12px;padding:12px 14px;width:100%;transition:border-color .2s,box-shadow .2s}input:focus,select:focus,textarea:focus{outline:none;border-color:var(--a);box-shadow:0 0 0 3px rgba(90,176,255,.18)}
.err{color:var(--bad);font-size:12px}.alert{margin-top:14px;padding:12px 14px;border-radius:12px;background:rgba(255,122,122,.1);color:#FFB4B4;font-size:14px}
.btn{display:inline-flex;justify-content:center;align-items:center;gap:8px;width:100%;margin-top:24px;padding:15px 22px;border:0;border-radius:999px;font:600 16px/1 Geist,sans-serif;cursor:pointer;text-decoration:none;color:var(--ai);background:var(--a);transition:background-color .2s,transform .16s var(--ease),box-shadow .2s}
.btn:hover{background:var(--a2)}.btn:active{transform:scale(.97)}
.btn.wa{background:#22C35E;color:#fff}.btn.wa:hover{background:#2BD068}
.btn.ghost{background:transparent;color:var(--t);box-shadow:inset 0 0 0 1px var(--l2);width:auto}.btn.ghost:hover{background:rgba(255,255,255,.05)}.btn.sm{width:auto;margin-top:14px;padding:10px 16px;font-size:14px}
.li{display:flex;justify-content:space-between;gap:12px;padding:14px 0;border-bottom:1px solid var(--l)}.li > b{white-space:nowrap}.li small{display:block;color:var(--m);font-size:13px}
.opt{display:flex;gap:8px;align-items:center;padding:10px 0;font-weight:400}.opt input{width:auto}
.tot{display:flex;justify-content:space-between;padding-top:16px;font-size:18px}.tot b{font-size:24px;letter-spacing:-.03em}
.center{max-width:560px;margin:40px auto;text-align:center}.badge{width:72px;height:72px;margin:0 auto 14px;border-radius:50%;display:grid;place-items:center;font-size:30px;color:var(--ai);background:var(--a)}.badge.bad{background:var(--bad);color:#1A0707}
.steps{display:grid;gap:10px;margin:26px 0;text-align:left}.steps div{padding:16px 18px;border-radius:16px;background:var(--s);box-shadow:inset 0 0 0 1px var(--l)}.steps b{display:block}.steps span{color:var(--m);font-size:14px}
.order{margin-top:12px;padding:20px}.oh{display:flex;gap:10px 12px;align-items:center;flex-wrap:wrap}.oh .right{margin-left:auto;font-size:18px;font-variant-numeric:tabular-nums}
.ob{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:14px;font-size:14px}@media(max-width:760px){.ob{grid-template-columns:1fr}}.ob a{color:var(--a)}
.narrow{max-width:620px;margin:0 auto}.center a{color:var(--a)}
.keys{display:grid;gap:10px;margin:24px 0 0}
.keycard{display:flex;flex-direction:column;align-items:center;gap:12px;padding:24px;border-radius:20px;background:var(--as);box-shadow:inset 0 0 0 1px rgba(90,176,255,.3)}
.keycard.wait{flex-direction:row;justify-content:center;color:var(--m);font-size:14px;background:var(--s);box-shadow:inset 0 0 0 1px var(--l)}
.keycard .btn{margin-top:0}.keycard .eyebrow{color:var(--a)}
.key{font:600 clamp(18px,4vw,26px)/1.2 "Geist Mono",monospace;letter-spacing:.06em;color:var(--t);padding:12px 18px;border-radius:12px;background:rgba(0,0,0,.35);user-select:all;word-break:break-all}
.spin{width:16px;height:16px;flex:none;border-radius:50%;border:2px solid rgba(90,176,255,.25);border-top-color:var(--a);animation:sp .8s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}
.dlcard{display:flex;align-items:center;gap:14px;padding:16px 18px;border-radius:18px;text-decoration:none;color:var(--t);text-align:left;background:var(--s);box-shadow:inset 0 0 0 1px var(--l2);transition:box-shadow .2s}
.dlcard:hover{box-shadow:inset 0 0 0 1px var(--a)}
.dlcard b{display:block}.dlcard small{color:var(--m);font-size:13px}
.dli{width:44px;height:44px;flex:none;border-radius:14px;display:grid;place-items:center;font-size:20px;font-weight:700;color:var(--ai);background:var(--a)}
.pill{display:inline-flex;align-items:center;gap:6px;font:600 12px/1 Geist,sans-serif;padding:6px 10px;border-radius:999px;background:rgba(255,255,255,.06);color:var(--m);white-space:nowrap}
.pill.pagado{color:var(--ok);background:rgba(74,222,128,.12)}.pill.enviado{color:var(--a);background:var(--as)}.pill.pendiente{color:var(--warn);background:rgba(245,196,81,.1)}.pill.rechazado,.pill.cancelado,.pill.revisar,.pill.contracargo{color:var(--bad);background:rgba(255,122,122,.1)}
.okmsg{margin:14px 0;padding:12px 14px;border-radius:12px;background:rgba(74,222,128,.1);color:#A7F3C0;font-size:14px}
.raw{white-space:pre-wrap;word-break:break-all;font:12px/1.5 "Geist Mono",monospace;color:var(--m);background:var(--s);padding:16px;border-radius:14px;box-shadow:inset 0 0 0 1px var(--l)}
.pgrid{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:20px;margin-top:22px;align-items:stretch}@media(max-width:820px){.pgrid{grid-template-columns:1fr}}
.me-top{display:flex;align-items:center;gap:14px}.me-top b{display:block;font-size:20px;letter-spacing:-.02em}.me-top span{font-size:13px}.me-top a{color:var(--a)}
.av{width:56px;height:56px;flex:none;border-radius:50%;object-fit:cover;display:grid;place-items:center;font-weight:700;font-size:22px;color:var(--ai);background:var(--a)}
.me-stats{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:22px}.me-stats div{padding:16px;border-radius:16px;background:var(--bg2);box-shadow:inset 0 0 0 1px var(--l)}
.me-stats small{display:block;color:var(--m);font-size:13px}.me-stats b{font-size:clamp(24px,4vw,32px);letter-spacing:-.03em}
.guest b{font-size:20px;letter-spacing:-.02em}.guest p{margin:8px 0 0}
.kickbtn{background:#53FC18;color:#061a02}.kickbtn:hover{background:#6BFF35}
.podium{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;align-items:end;margin-top:18px}
.pd{position:relative;display:flex;flex-direction:column;align-items:center;gap:4px;min-width:0;text-align:center}
.pav{width:48px;height:48px;border-radius:50%;display:grid;place-items:center;font-weight:700;color:var(--ai);background:var(--a)}.p1 .pav{width:60px;height:60px;font-size:22px}
.pn{font-size:14px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pp{font-size:12px;color:var(--m)}
.pb{width:100%;margin-top:6px;border-radius:12px 12px 4px 4px;display:grid;place-items:center;background:linear-gradient(180deg,rgba(90,176,255,.2),rgba(90,176,255,.03))}
.p1 .pb{height:92px}.p2 .pb{height:66px}.p3 .pb{height:48px}.pb b{font-size:18px}.crown{color:#FFD66B;font-size:20px;line-height:1}
.rk{margin-top:14px}.rkr{display:grid;grid-template-columns:28px 1fr auto;gap:10px;padding:10px 0;border-top:1px solid var(--l);font-size:14px}.rkr span:first-child{color:var(--m)}
.rgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px}
.rw{display:flex;flex-direction:column;padding:22px;gap:6px}.rw.out{opacity:.55}.rw p{margin:0;font-size:14px;flex:1}
.spill{align-self:flex-start;font:600 11px/1 Geist,sans-serif;padding:6px 9px;border-radius:999px;color:var(--a);background:var(--as);margin-bottom:6px}.spill.inf{color:var(--m);background:rgba(255,255,255,.06)}.spill.o{color:var(--bad);background:rgba(255,122,122,.1)}
.rt{font-size:17px;letter-spacing:-.02em}
.rf{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:14px;padding-top:14px;border-top:1px solid var(--l)}.rf form{margin:0}
.cost{font-weight:600;color:var(--a);font-size:14px}
.rbtn{display:inline-block;border:0;border-radius:999px;padding:9px 14px;font:600 13px/1 Geist,sans-serif;text-decoration:none;cursor:pointer;color:var(--t);background:transparent;box-shadow:inset 0 0 0 1px var(--l2);white-space:nowrap}
.rbtn.go{color:var(--ai);background:var(--a);box-shadow:none}.rbtn.off{color:var(--m);cursor:default;box-shadow:inset 0 0 0 1px var(--l)}
.li > .pill{align-self:center}
.pgrid > .card{display:flex;flex-direction:column}.how{margin-top:auto;padding-top:24px;display:grid;gap:12px}.how > div{padding:12px 14px;border-radius:14px;background:var(--bg2);box-shadow:inset 0 0 0 1px var(--l)}.how > div > b{display:block;font-size:14px}.how > div > span{color:var(--m);font-size:13px}.how .btn{margin-top:4px;justify-self:start}
.rw.focus{box-shadow:inset 0 0 0 2px var(--a)}
.ownbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin:-16px 0 26px;padding:12px 16px;border-radius:14px;font-size:14px;background:var(--as);box-shadow:inset 0 0 0 1px rgba(90,176,255,.25)}.ownbar b{color:var(--a)}.ownbar a{color:var(--t)}
.ukey{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:0 0 14px;border-bottom:1px solid var(--l)}.ukey .key{font-size:16px}.ukey .btn{margin-top:0}
.comp [hidden]{display:none!important}.comp{margin-top:18px}.comp form{margin:0}.comp-drop{position:relative;display:flex;align-items:center;gap:14px;padding:16px 18px;border-radius:16px;cursor:pointer;background:var(--as);border:1px dashed rgba(90,176,255,.4);transition:background .2s}
.comp-drop:hover{background:rgba(90,176,255,.14)}.comp-drop input{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}.comp-drop b{display:block}.comp-drop small{color:var(--m);font-size:13px}
.comp-ic{width:44px;height:44px;flex:none;border-radius:14px;display:grid;place-items:center;font-size:20px;background:rgba(90,176,255,.14)}
.comp-ok{display:flex;flex-direction:column;gap:2px;margin-bottom:10px;padding:14px 16px;border-radius:14px;background:rgba(74,222,128,.1);color:#A7F3C0;font-size:14px}.comp-ok span{color:var(--m)}.comp-ok[hidden]{display:none}
.redit{display:grid;grid-template-columns:1.2fr .6fr .5fr 2fr;gap:8px;margin-top:8px;align-items:center}.redit input{padding:10px 12px;font-size:14px}@media(max-width:760px){.redit{grid-template-columns:1fr 1fr;padding-bottom:10px;border-bottom:1px solid var(--l)}.redit .rd{grid-column:1/-1}}
@media (prefers-reduced-motion:no-preference){.wrap > *{animation:pin .6s var(--ease) both}.wrap > *:nth-child(2){animation-delay:.04s}.wrap > *:nth-child(3){animation-delay:.08s}@keyframes pin{from{opacity:0;transform:translateY(10px)}}}
</style></head><body><div class="wrap"><a class="top" href="${esc(SITE_HOME)}"><span class="mark"><img src="${LOGO}" alt=""></span><span><b>${STORE_NAME}</b><small>Tienda virtual</small></span></a>${body}</div></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" } });
}
const SITE_HOME = "https://cervistore.com";

/* ======================================================================
 * 7) PUNTOS DEL CANAL — login con Kick + puntos de Kicklet + canjes
 *
 *   GET  /puntos                 Página de puntos (ranking, tus puntos, tienda de canjes)
 *   GET  /kick/login             Manda al login oficial de Kick
 *   GET  /kick/callback          Vuelta del login de Kick
 *   GET  /kick/logout            Cerrar sesión
 *   POST /puntos/canjear         Canjea una recompensa (descuenta puntos en Kicklet)
 *   GET  /pedidos/canjes?key=..  Tu panel: canjes pendientes + editar recompensas
 *
 * Configuración en Cloudflare:
 *   - Variable: KICK_CLIENT_ID      (ID del cliente de tu app de Kick)
 *   - Secret:   KICK_CLIENT_SECRET  (Secreto del cliente de tu app de Kick)
 *   - Secret:   KICKLET_TOKEN       (token de API de Kicklet)
 * ====================================================================== */

const KICK_CHANNEL_ID = "31545589";           // tu canal en Kicklet (Cerviyb)
const KICKLET_API = "https://kicklet.app/api";

// Recompensas por defecto. Los costos y el stock se editan desde tu panel
// (/pedidos/canjes) y quedan guardados; estos valores son solo el punto de partida.
const DEFAULT_REWARDS = [
  { id: "cancion",   t: "Pedí una canción",       c: 500, d: "Elegí el tema que suena en el stream." },
  { id: "vip",       t: "VIP del canal",          c: 10000, d: "Rol VIP en el chat de Kick." },
  { id: "sub",       t: "Sub de Kick por 1 mes",  c: 15000, d: "Te regalo una suscripción de un mes a mi canal de Kick." },
  { id: "hamburguesa", t: "Hamburguesa",          c: 30000, d: "Te invito una hamburguesa por delivery." },
  { id: "nitro",     t: "Nitro Boost de Discord", c: 20000, d: "Un mes de Discord Nitro para vos." },
  { id: "tsc",       t: "Entrá al equipo TSC",    c: 15000, d: "Jugá en mi equipo TSC de HaxBall." },
  { id: "plata",     t: "$ 10.000",               c: 25000, d: "Te transfiero $ 10.000 a tu cuenta." },
  { id: "conjunto",  t: "Conjunto Swansea City",  c: 60000, d: "Remera + short en tela microperforada premium. Elegís tu talle: S, M o L." },
  { id: "parlante",  t: "Parlante GO4PRO",        c: 40000, d: "Parlante Bluetooth portátil, igual al de la tienda." },
  { id: "airpods",   t: "AirPods Pro 2",          c: 40000, d: "Los mismos AirPods Pro 2 de la tienda, nuevos y en caja." },
  { id: "teclado",   t: "Teclado magnético",      c: 70000, d: "Teclado gamer con switches magnéticos." },
  { id: "cerviapp",  t: "CerviApp",               c: 45000, d: "Tu licencia de CerviApp para 1 PC, con CerviApp Mobile para Android incluida." },
];

const REWARDS_VER = "2"; // cambialo si querés volver a aplicar los costos de arriba sobre lo guardado
const REMOVED_REWARDS = ["sorpresa", "steam", "rapo", "ps5"];
async function getRewards(env) {
  let saved = JSON.parse((await env.ORDERS.get("cfg:rewards")) || "null");
  if ((await env.ORDERS.get("cfg:rewardsVer")) !== REWARDS_VER) {
    saved = (saved || []).filter((r) => !REMOVED_REWARDS.includes(r.id)).map((r) => { const d = DEFAULT_REWARDS.find((x) => x.id === r.id); return d ? { ...r, c: d.c } : r; });
    await env.ORDERS.put("cfg:rewards", JSON.stringify(saved));
    await env.ORDERS.put("cfg:rewardsVer", REWARDS_VER);
  }
  const map = new Map((saved || []).map((r) => [r.id, r]));
  const list = DEFAULT_REWARDS.map((r) => ({ c: 0, stock: "", ...r, ...(map.get(r.id) || {}) }));
  for (const r of saved || []) if (!DEFAULT_REWARDS.find((x) => x.id === r.id)) list.push(r);
  return list.filter((r) => !r.deleted);
}
async function getStock(env) {
  const saved = JSON.parse((await env.ORDERS.get("cfg:stock")) || "null");
  if (saved) return { ...DEFAULT_STOCK, ...saved };
  await env.ORDERS.put("cfg:stock", JSON.stringify(DEFAULT_STOCK));
  return { ...DEFAULT_STOCK };
}
async function takeStock(env, order) {
  const fresh = JSON.parse((await env.ORDERS.get("order:" + order.id)) || "null");
  if ((fresh && fresh.stockTaken) || order.stockTaken) return;
  const st = await getStock(env);
  for (const i of order.items) if (!i.digital && st[i.id] != null) st[i.id] = Math.max(0, (Number(st[i.id]) || 0) - i.qty);
  await env.ORDERS.put("cfg:stock", JSON.stringify(st));
  order.stockTaken = true;
  await saveOrder(env, order);
}
async function apiStock(env, url) {
  const code = url ? url.searchParams.get("cupon") : "";
  const [stock, reviews, cupon] = await Promise.all([getStock(env), publicReviews(env), code ? couponPublic(env, code) : null]);
  return new Response(JSON.stringify({ stock, reviews: reviews || { avg: 0, count: 0, list: [] }, cupon }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30", "Access-Control-Allow-Origin": "*" } });
}
const saveRewards = (env, list) => env.ORDERS.put("cfg:rewards", JSON.stringify(list));

/* ---------- sesiones ---------- */

function getCookie(request, name) {
  const m = (request.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : "";
}
async function getSession(request, env) {
  const sid = getCookie(request, "cs_sess");
  if (!/^[a-f0-9]{36}$/.test(sid)) return null;
  const raw = await env.ORDERS.get("sess:" + sid);
  return raw ? { sid, ...JSON.parse(raw) } : null;
}
function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* ---------- Kicklet ---------- */

async function kicklet(env, path, opts = {}) {
  const r = await fetch(KICKLET_API + path, {
    ...opts,
    headers: { Authorization: "APIToken " + env.KICKLET_TOKEN, "content-type": "application/json", ...(opts.headers || {}) },
  });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch (_) { data = text; }
  return { ok: r.ok, status: r.status, data };
}
// Kicklet puede devolver el número solo o un objeto: aceptamos las dos formas.
function pickNumber(d, keys) {
  if (typeof d === "number") return d;
  if (typeof d === "string" && /^-?\d+(\.\d+)?$/.test(d.trim())) return Number(d);
  if (d && typeof d === "object") {
    for (const k of keys) if (d[k] != null && !isNaN(Number(d[k]))) return Number(d[k]);
    for (const v of Object.values(d)) if (v && typeof v === "object") { const n = pickNumber(v, keys); if (n != null) return n; }
  }
  return null;
}
async function viewerPoints(env, name) {
  const r = await kicklet(env, `/stats/${KICK_CHANNEL_ID}/points/${encodeURIComponent(name)}`);
  if (!r.ok) return r.status === 404 ? 0 : null;
  return pickNumber(r.data, ["points", "value", "balance", "amount"]);
}
async function viewerRank(env, name) {
  const r = await kicklet(env, `/stats/${KICK_CHANNEL_ID}/viewer/${encodeURIComponent(name)}/stats`);
  return r.ok ? pickNumber(r.data, ["rank", "position", "place"]) : null;
}
async function publicRanking(size = 10) {
  try {
    const r = await fetch(`${KICKLET_API}/stats/public/${KICK_CHANNEL_ID}/viewer/ranking?page=1&pageSize=${size}&orderBy=points&order=desc`);
    if (!r.ok) return [];
    const d = await r.json();
    const arr = Array.isArray(d) ? d : (d.ranking || d.data || d.items || d.viewers || d.content || d.results || []);
    return arr.map((v) => ({
      name: String(v.viewerKickUsername || v.username || v.name || v.kickUsername || "—"),
      points: pickNumber(v, ["points"]) || 0,
    })).filter((v) => !BOTS.has(v.name.toLowerCase()) && v.name.toLowerCase() !== "cerviyb");
  } catch (_) { return []; }
}
// Bots del chat: no compiten en el ranking.
const BOTS = new Set(["botrix", "kicklet", "kickbot", "streamelements", "nightbot", "fossabot", "moobot"]);
/* ---------- datos para la tienda (pestaña Stream) ---------- */
// Orígenes que pueden leer "quién está conectado" (con la cookie de sesión).
function siteOrigin(request, env) {
  const o = request.headers.get("origin") || "";
  const allowed = String(env.SITE_ORIGIN || "https://cervistore.com,https://www.cervistore.com").split(",").map((x) => x.trim());
  return allowed.includes(o) ? o : "";
}
async function apiMe(request, env) {
  const o = siteOrigin(request, env);
  const h = { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Origin" };
  if (o) { h["Access-Control-Allow-Origin"] = o; h["Access-Control-Allow-Credentials"] = "true"; }
  const s = await getSession(request, env);
  if (!s) return new Response(JSON.stringify({ logged: false }), { headers: h });
  const pts = env.KICKLET_TOKEN ? await viewerPoints(env, s.name) : null;
  return new Response(JSON.stringify({ logged: true, name: s.name, pic: s.pic || "", points: pts, owner: isOwner(s) }), { headers: h });
}
async function apiRewards(env) {
  const list = (await getRewards(env)).map((r) => ({ id: r.id, t: r.t, c: Number(r.c) || 0, stock: r.stock }));
  return new Response(JSON.stringify({ rewards: list }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60", "Access-Control-Allow-Origin": "*" } });
}

// Top 10 público para mostrar en la tienda (pestaña Stream). Se cachea 2 minutos.
async function rankingJson() {
  const cache = caches.default, key = new Request("https://cache.cervi/ranking.json");
  let r = await cache.match(key);
  if (!r) {
    const top = (await publicRanking(30)).slice(0, 10);
    r = new Response(JSON.stringify({ top, at: new Date().toISOString() }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=120" } });
    if (top.length) await cache.put(key, r.clone());
  }
  const out = new Response(r.body, r);
  out.headers.set("Access-Control-Allow-Origin", "*");
  return out;
}
async function currencyName() {
  try {
    const r = await fetch(`${KICKLET_API}/stats/public/${KICK_CHANNEL_ID}/currency`);
    if (!r.ok) return "puntos";
    const t = await r.text();
    let d; try { d = JSON.parse(t); } catch (_) { d = t; }
    const n = typeof d === "string" ? d : (d.currency || d.name || d.value || "");
    const out = String(n || "puntos").slice(0, 30);
    return /^points?$/i.test(out.trim()) ? "puntos" : out;
  } catch (_) { return "puntos"; }
}

/* ---------- login con Kick (OAuth 2.1 + PKCE) ---------- */

async function kickLogin(env, url) {
  if (!env.KICK_CLIENT_ID) return page("Falta configurar", `<h1>Falta configurar el login</h1><p class="muted">Cargá KICK_CLIENT_ID y KICK_CLIENT_SECRET en Cloudflare.</p>`, 500);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const state = randToken();
  const nx = url.searchParams.get("next") || "";
  const next = /^\/(pedidos(\/canjes)?|diagnostico|puntos)$/.test(nx) || /^\/puntos\?r=[a-z0-9-]{1,40}$/.test(nx) ? nx : "/puntos?bienvenido=1";
  await env.ORDERS.put("oauth:" + state, JSON.stringify({ verifier, next }), { expirationTtl: 600 });
  const q = new URLSearchParams({
    client_id: env.KICK_CLIENT_ID, response_type: "code", redirect_uri: `${url.origin}/kick/callback`,
    scope: "user:read", state, code_challenge: challenge, code_challenge_method: "S256",
  });
  return Response.redirect("https://id.kick.com/oauth/authorize?" + q, 302);
}

async function kickCallback(env, url) {
  const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || "";
  const saved = /^[a-f0-9]{36}$/.test(state) ? JSON.parse((await env.ORDERS.get("oauth:" + state)) || "null") : null;
  if (!saved || !code) return page("No se pudo conectar", `<div class="center"><div class="badge bad">✕</div><h1>No se pudo conectar con Kick</h1><p class="muted">El inicio de sesión se canceló o venció. Probá de nuevo.</p><a class="btn" href="/kick/login">Conectar con Kick</a></div>`, 400);
  await env.ORDERS.delete("oauth:" + state);

  const tr = await fetch("https://id.kick.com/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: env.KICK_CLIENT_ID, client_secret: env.KICK_CLIENT_SECRET,
      redirect_uri: `${url.origin}/kick/callback`, code_verifier: saved.verifier, code,
    }),
  });
  const tok = await tr.json().catch(() => ({}));
  if (!tr.ok || !tok.access_token) {
    console.error("kick token", tr.status, JSON.stringify(tok));
    return page("No se pudo conectar", `<div class="center"><div class="badge bad">✕</div><h1>No se pudo conectar con Kick</h1><p class="muted">Kick no aceptó el inicio de sesión. Probá de nuevo en un momento.</p><a class="btn" href="/kick/login">Reintentar</a></div>`, 400);
  }
  const ur = await fetch("https://api.kick.com/public/v1/users", { headers: { Authorization: "Bearer " + tok.access_token } });
  const ud = await ur.json().catch(() => ({}));
  const u = (ud.data && ud.data[0]) || ud.data || ud;
  if (!u || !u.name) return page("No se pudo conectar", `<div class="center"><div class="badge bad">✕</div><h1>No pudimos leer tu cuenta de Kick</h1><a class="btn" href="/kick/login">Reintentar</a></div>`, 400);

  const sid = randToken();
  const sess = { name: String(u.name), kickId: String(u.user_id || ""), pic: /^https:\/\//.test(u.profile_picture || "") ? u.profile_picture : "", csrf: randToken() };
  sess.owner = await ownerCheck(env, sess.name, sess.kickId);
  await env.ORDERS.put("sess:" + sid, JSON.stringify(sess), { expirationTtl: 60 * 60 * 24 * 30 });
  return new Response(null, { status: 302, headers: {
    Location: saved.next || "/puntos?bienvenido=1",
    "Set-Cookie": `cs_sess=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
  } });
}

async function kickLogout(request, env) {
  const s = await getSession(request, env);
  if (s) await env.ORDERS.delete("sess:" + s.sid);
  return new Response(null, { status: 302, headers: { Location: "/puntos", "Set-Cookie": "cs_sess=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } });
}

/* ---------- página de puntos ---------- */

async function pointsPage(request, env, url) {
  const s = await getSession(request, env);
  const [rewards, full, cur] = await Promise.all([getRewards(env), publicRanking(100), currencyName()]);
  const ranking = full.slice(0, 20);
  const cl = cur.toLowerCase();
  let pts = null, rank = null, mine = [];
  if (s && env.KICKLET_TOKEN) {
    pts = await viewerPoints(env, s.name);
    const i = full.findIndex((v) => v.name.toLowerCase() === s.name.toLowerCase());
    rank = isOwner(s) ? "Dueño" : i >= 0 ? "#" + (i + 1) : full.length >= 90 ? "+100" : null;
    const lst = await env.ORDERS.list({ prefix: "ucanje:" + s.name.toLowerCase() + ":" });
    mine = (await Promise.all(lst.keys.slice(-20).map((k) => env.ORDERS.get(k.name)))).filter(Boolean).map((x) => JSON.parse(x)).reverse();
  }
  const msg = url.searchParams.get("ok") ? `<div class="okmsg">¡Canje realizado! Ya se descontaron tus ${esc(cl)}. Lo ves abajo en “Recompensas obtenidas”; si hay que coordinar la entrega, te escribimos por Kick.</div>`
    : url.searchParams.get("err") ? `<div class="alert">${esc({ saldo: `No te alcanzan los ${cl} para esa recompensa.`, stock: "Esa recompensa se quedó sin stock.", costo: "Esa recompensa todavía no se puede canjear.", kicklet: "No pudimos descontar los puntos. Probá de nuevo en un rato.", sesion: "Tu sesión venció. Volvé a conectar tu Kick.", espera: "Ya hay un canje en proceso. Esperá unos segundos." }[url.searchParams.get("err")] || "No se pudo completar el canje.")}</div>` : "";

  const top3 = ranking.slice(0, 3);
  const podium = top3.length ? `<div class="podium">${[1, 0, 2].filter((i) => top3[i]).map((i) => `<div class="pd p${i + 1}">${i === 0 ? '<span class="crown">♛</span>' : ""}<span class="pav">${esc(top3[i].name.charAt(0).toUpperCase())}</span><b class="pn">${esc(top3[i].name)}</b><span class="pp mono">${nfmt(top3[i].points)}</span><span class="pb"><b>${i + 1}°</b></span></div>`).join("")}</div>` : "";

  const me = s ? `<div class="card me">
      <div class="me-top">${s.pic ? `<img class="av" src="${esc(s.pic)}" alt="">` : `<span class="av">${esc(s.name.charAt(0).toUpperCase())}</span>`}
        <div><b>${esc(s.name)}</b><span class="muted">Conectado con Kick · <a href="/kick/logout">Salir</a></span></div></div>
      <div class="me-stats"><div><small>Tus ${esc(cl)}</small><b class="mono">${pts == null ? "—" : nfmt(pts)}</b></div><div><small>Puesto</small><b class="mono">${rank || "—"}</b></div></div>
      ${pts == null ? `<p class="fine">No pudimos leer tus ${esc(cl)} ahora. Si recién empezás a mirar el stream, todavía no tenés.</p>` : ""}
      ${howTo(cl)}
    </div>`
    : `<div class="card me guest"><b>Conectá tu cuenta de Kick</b><p class="muted">Mirá cuántos ${esc(cl)} tenés, en qué puesto estás y canjeá recompensas desde acá.</p><a class="btn kickbtn" href="/kick/login">Conectar con Kick</a><p class="fine">Usamos el inicio de sesión oficial de Kick. Nunca vemos tu contraseña.</p>${howTo(cl)}</div>`;

  const focus = String(url.searchParams.get("r") || "");
  const cards = rewards.map((r) => {
    const c = Number(r.c) || 0, has = String(r.stock).trim() !== "", n = Number(r.stock) || 0, out = has && n <= 0;
    let btn;
    if (!c) btn = `<span class="rbtn off">Costo a definir</span>`;
    else if (out) btn = `<span class="rbtn off">Sin stock</span>`;
    else if (!s) btn = `<a class="rbtn" href="/kick/login?next=${encodeURIComponent("/puntos?r=" + r.id)}">Conectate para canjear</a>`;
    else if (pts != null && pts < c) btn = `<span class="rbtn off">Te faltan ${nfmt(c - pts)}</span>`;
    else btn = `<form method="post" action="/puntos/canjear" onsubmit="return confirm('¿Canjear ${esc(r.t).replace(/'/g, "")} por ${nfmt(c)} ${esc(cl)}?')"><input type="hidden" name="r" value="${esc(r.id)}"><input type="hidden" name="csrf" value="${esc(s.csrf)}"><button class="rbtn go">Canjear</button></form>`;
    return `<div class="card rw${out ? " out" : ""}${focus === r.id ? " focus" : ""}" id="r-${esc(r.id)}"><span class="spill ${has ? (out ? "o" : "") : "inf"}">${has ? (out ? "Sin stock" : n + " restantes") : "∞ Ilimitado"}</span><b class="rt">${esc(r.t)}</b><p class="muted">${esc(r.d || "")}</p><div class="rf"><span class="cost mono">${c ? nfmt(c) + " " + esc(cl) : "—"}</span>${btn}</div></div>`;
  }).join("");

  return page("Puntos del canal", `
    ${isOwner(s) ? `<div class="ownbar"><b>Modo dueño</b><a href="/pedidos/canjes">Canjes y costos</a><a href="/pedidos">Pedidos de la tienda</a><a href="/diagnostico">Diagnóstico</a></div>` : ""}
    <span class="eyebrow">Puntos del canal</span><h1>Tus ${esc(cl)}, tu ranking y tus canjes</h1>
    ${msg}
    <div class="pgrid">${me}<div class="card" id="ranking"><span class="eyebrow">Ranking de chatters · Top 20</span>${podium || `<p class="muted">Todavía no hay ranking.</p>`}
      ${ranking.length > 3 ? `<div class="rk">${ranking.slice(3).map((v, i) => `<div class="rkr"><span class="mono">${i + 4}</span><b>${esc(v.name)}</b><span class="mono">${nfmt(v.points)}</span></div>`).join("")}</div>` : ""}</div></div>
    <h2>Tienda de canjes</h2>
    <div class="rgrid">${cards}</div>
    ${s ? `<h2>Recompensas obtenidas</h2>${mine.length ? `<div class="card">${mine.map((c) => `<div class="li"><span><b>${esc(c.t)}</b><small>${new Date(c.at).toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })} · ${nfmt(c.c)} ${esc(cl)}</small></span><span class="pill ${c.status === "entregado" ? "enviado" : "pendiente"}">${c.status === "entregado" ? "Entregado" : "Pendiente"}</span></div>${c.key ? `<div class="ukey"><span class="key">${esc(c.key)}</span><small class="muted">PC</small>${/^https:\/\//.test(env.DOWNLOAD_URL || "") ? `<a class="btn sm" href="${esc(env.DOWNLOAD_URL)}" target="_blank" rel="noopener">Descargar CerviApp</a>` : ""}</div>` : ""}${c.keyMovil ? `<div class="ukey"><span class="key">${esc(c.keyMovil)}</span><small class="muted">Celular</small><a class="btn sm" href="/mis-compras/descargar-movil" target="_blank" rel="noopener" title="${esc(DL_MOVIL_TXT)}">Descargar CerviApp Mobile (.apk)</a></div>` : ""}`).join("")}</div>` : `<div class="card"><p class="muted">Todavía no canjeaste nada.</p></div>`}` : ""}
    ${focus ? `<script>document.getElementById("r-${esc(focus).replace(/[^a-z0-9-]/g, "")}")?.scrollIntoView({block:"center"})</script>` : ""}
    <p class="fine" style="margin-top:28px">Los canjes son definitivos. Para ver tus ${esc(cl)} en el chat escribí <b class="mono">!points</b>.</p>
  `, 200, true);
}
function howTo(cl) {
  return `<div class="how"><span class="eyebrow">¿Cómo sumar ${esc(cl)}?</span>
    <div><b>Mirá el stream</b><span>Mientras estés viendo en vivo en kick.com/cerviyb, sumás solo.</span></div>
    <div><b>Participá en el chat</b><span>Chateando sumás más rápido.</span></div>
    <div><b>Consultá en el chat</b><span>Escribí <b class="mono">!points</b> y te dice cuántos tenés.</span></div>
    <a class="btn ghost sm" href="https://kick.com/cerviyb" target="_blank" rel="noopener">Ir al canal de Kick</a></div>`;
}
const nfmt = (n) => Number(n || 0).toLocaleString("es-AR");

/* ---------- canjear ---------- */

async function redeem(request, env, url) {
  if (!mismoSitio(request, env, url)) return new Response("Origen inválido", { status: 403 });
  const s = await getSession(request, env);
  if (!s) return Response.redirect(url.origin + "/puntos?err=sesion", 303);
  const f = await request.formData();
  if (String(f.get("csrf") || "") !== s.csrf) return Response.redirect(url.origin + "/puntos?err=sesion", 303);
  const list = await getRewards(env);
  const r = list.find((x) => x.id === String(f.get("r") || ""));
  const c = Number(r && r.c) || 0;
  if (!r || !c) return Response.redirect(url.origin + "/puntos?err=costo", 303);
  const has = String(r.stock).trim() !== "";
  if (has && (Number(r.stock) || 0) <= 0) return Response.redirect(url.origin + "/puntos?err=stock", 303);

  // Un canje por vez por usuario, para evitar dobles clics.
  const lockKey = "lock:" + s.name.toLowerCase();
  if (await env.ORDERS.get(lockKey)) return Response.redirect(url.origin + "/puntos?err=espera", 303);
  await env.ORDERS.put(lockKey, "1", { expirationTtl: 60 });
  try {
    const pts = await viewerPoints(env, s.name);
    if (pts == null) return Response.redirect(url.origin + "/puntos?err=kicklet", 303);
    if (pts < c) return Response.redirect(url.origin + "/puntos?err=saldo", 303);
    const rm = await kicklet(env, `/stats/${KICK_CHANNEL_ID}/points/${encodeURIComponent(s.name)}/remove/${c}`, { method: "PATCH" });
    if (!rm.ok) { console.error("kicklet remove", rm.status, JSON.stringify(rm.data)); return Response.redirect(url.origin + "/puntos?err=kicklet", 303); }

    const id = "CJ-" + randToken().slice(0, 8).toUpperCase();
    const canje = { id, rid: r.id, t: r.t, c, user: s.name, kickId: s.kickId, at: new Date().toISOString(), status: "pendiente" };
    // CerviApp: la key se genera sola, igual que en una compra.
    if (r.id === "cerviapp" && env.KEYS_SVC && env.KEYS_ADMIN_TOKEN) {
      try {
        const kr = await env.KEYS_SVC.fetch("https://cervi-keys/admin/nueva", {
          method: "POST", headers: { "x-admin-token": env.KEYS_ADMIN_TOKEN, "content-type": "application/json" },
          body: JSON.stringify({ tipo: "pc", nota: `Canje ${id} · Kick ${s.name}`.slice(0, 120) }),
        });
        const kd = await kr.json();
        if (kd.ok && kd.key) { canje.key = kd.key; canje.status = "entregado"; }
        // la de PC trae también la de celular (igual que en una compra)
        try {
          const km = await env.KEYS_SVC.fetch("https://cervi-keys/admin/nueva", {
            method: "POST", headers: { "x-admin-token": env.KEYS_ADMIN_TOKEN, "content-type": "application/json" },
            body: JSON.stringify({ tipo: "movil", nota: `Canje ${id} · Kick ${s.name}`.slice(0, 120) }),
          });
          const kmd = await km.json();
          if (kmd.ok && kmd.key) canje.keyMovil = kmd.key;
        } catch (_) {}
      } catch (e) { console.error("canje key", e && e.message); }
    }
    await env.ORDERS.put("canje:" + id, JSON.stringify(canje));
    await env.ORDERS.put("ucanje:" + s.name.toLowerCase() + ":" + Date.now(), JSON.stringify(canje));
    if (has) {
      const all = JSON.parse((await env.ORDERS.get("cfg:rewards")) || "[]");
      const i = all.findIndex((x) => x.id === r.id);
      if (i >= 0) all[i].stock = Math.max(0, (Number(all[i].stock) || 0) - 1); else all.push({ id: r.id, stock: Math.max(0, Number(r.stock) - 1) });
      await saveRewards(env, all);
    }
    // Aviso en el chat (si falla, el canje igual queda hecho).
    try { await kicklet(env, "/kick/message", { method: "POST", body: JSON.stringify({ message: `🎁 ${s.name} canjeó "${r.t}" por ${nfmt(c)} puntos. ¡Felicitaciones!` }) }); } catch (_) {}
    return Response.redirect(url.origin + "/puntos?ok=1", 303);
  } finally {
    await env.ORDERS.delete(lockKey);
  }
}

/* ---------- tu panel de canjes ---------- */

async function canjesPanel(request, env, url) {
  if (!(await isAdmin(request, env, url))) return denied(url);
  const back = `${url.origin}/pedidos/canjes${keyQ(url)}`;
  if (request.method === "POST") {
    const f = await request.formData();
    if (f.get("action") === "entregar") {
      const k = "canje:" + String(f.get("id") || "");
      const raw = await env.ORDERS.get(k);
      if (raw) {
        const c = JSON.parse(raw); c.status = "entregado"; await env.ORDERS.put(k, JSON.stringify(c));
        const ul = await env.ORDERS.list({ prefix: "ucanje:" + c.user.toLowerCase() + ":" });
        for (const x of ul.keys) { const v = JSON.parse((await env.ORDERS.get(x.name)) || "null"); if (v && v.id === c.id) { v.status = "entregado"; await env.ORDERS.put(x.name, JSON.stringify(v)); } }
      }
    }
    if (f.get("action") === "recompensas") {
      const list = await getRewards(env);
      const out = list.map((r) => ({ id: r.id, t: String(f.get("t_" + r.id) || r.t).slice(0, 60), d: String(f.get("d_" + r.id) ?? r.d).slice(0, 160), c: Math.max(0, Math.round(Number(f.get("c_" + r.id)) || 0)), stock: String(f.get("s_" + r.id) || "").trim() === "" ? "" : Math.max(0, Math.round(Number(f.get("s_" + r.id)) || 0)) }));
      await saveRewards(env, out);
    }
    if (f.get("action") === "stock") {
      const st = await getStock(env);
      for (const id of Object.keys(st)) { const v = String(f.get("st_" + id) ?? "").trim(); if (v !== "") st[id] = Math.max(0, Math.round(Number(v) || 0)); }
      await env.ORDERS.put("cfg:stock", JSON.stringify(st));
    }
    return Response.redirect(back, 303);
  }
  const stockNow = await getStock(env);
  const lst = await env.ORDERS.list({ prefix: "canje:" });
  const canjes = (await Promise.all(lst.keys.map((k) => env.ORDERS.get(k.name)))).filter(Boolean).map((x) => JSON.parse(x)).sort((a, b) => b.at.localeCompare(a.at));
  const rewards = await getRewards(env);
  return page("Canjes y stock", adminHead(url, env, "canjes", "Canjes y stock", `${canjes.filter((c) => c.status !== "entregado").length} canjes pendientes de entregar.`) + `
    ${canjes.map((c) => `<div class="card order"><div class="oh"><b class="mono">${esc(c.id)}</b><span class="pill ${c.status === "entregado" ? "enviado" : "pendiente"}">${esc(c.status)}</span><span class="muted">${new Date(c.at).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}</span><b class="right">${nfmt(c.c)} pts</b></div>
      <div class="ob"><div><b>${esc(c.t)}</b>${c.key ? `<br><span class="mono muted">${esc(c.key)}</span>` : ""}${c.keyMovil ? `<br><span class="mono muted">${esc(c.keyMovil)} (celular)</span>` : ""}</div><div><a href="https://kick.com/${esc(c.user)}" target="_blank">${esc(c.user)}</a> en Kick</div><div>${c.status !== "entregado" ? `<form method="post"><input type="hidden" name="action" value="entregar"><input type="hidden" name="id" value="${esc(c.id)}"><button class="btn sm">Marcar como entregado</button></form>` : ""}</div></div></div>`).join("") || `<div class="card"><p class="muted">Todavía no hay canjes.</p></div>`}
    <h2>Recompensas</h2><p class="muted">Costo en puntos (0 = no se puede canjear) y stock (vacío = ilimitado).</p>
    <form method="post" class="card"><input type="hidden" name="action" value="recompensas">
      ${rewards.map((r) => `<div class="redit"><input name="t_${esc(r.id)}" value="${esc(r.t)}" aria-label="Nombre"><input name="c_${esc(r.id)}" type="number" min="0" value="${esc(r.c)}" aria-label="Costo" placeholder="Costo"><input name="s_${esc(r.id)}" type="number" min="0" value="${esc(r.stock)}" aria-label="Stock" placeholder="∞"><input name="d_${esc(r.id)}" value="${esc(r.d || "")}" aria-label="Descripción" class="rd"></div>`).join("")}
      <button class="btn">Guardar recompensas</button></form>
    <h2>Stock de la tienda</h2><p class="muted">Se descuenta solo con cada venta pagada. Cambialo acá cuando repongas.</p>
    <form method="post" class="card"><input type="hidden" name="action" value="stock">
      ${Object.keys(stockNow).map((id) => `<div class="redit"><span>${esc((CATALOG[id] || {}).name || id)}</span><input name="st_${esc(id)}" type="number" min="0" value="${esc(stockNow[id])}" aria-label="Stock"></div>`).join("")}
      <button class="btn">Guardar stock</button></form>`, 200, true);
}
