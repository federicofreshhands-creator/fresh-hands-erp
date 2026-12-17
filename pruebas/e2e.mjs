// Prueba de punta a punta del ERP de Fresh Hands contra el Supabase local.
import { chromium } from '/opt/node-tools/node_modules/playwright/index.mjs';
import { execSync } from 'node:child_process';

const APP = process.env.APP || 'http://127.0.0.1:8080/';
const SB_URL = 'http://127.0.0.1:54321';
const SB_KEY = 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH';
const DB = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const sql = (q) => execSync(`psql ${DB} -At -c "${q.replace(/"/g, '\\"')}"`).toString().trim();

const resultados = [];
const errores = [];
async function paso(nombre, fn) {
  const t = Date.now();
  try { await fn(); resultados.push(['OK ', nombre, Date.now() - t]); console.log('OK  ', nombre); }
  catch (e) { resultados.push(['FALLA', nombre, Date.now() - t, e.message]); console.log('FALLA', nombre, '\n   ', e.message.split('\n')[0]); }
}
const esperar = (ms) => new Promise(r => setTimeout(r, ms));
async function hasta(fn, ms = 8000, msg = 'condición') {
  const fin = Date.now() + ms; let ult;
  while (Date.now() < fin) { try { ult = await fn(); if (ult) return ult; } catch (e) { ult = e; } await esperar(150); }
  throw new Error('Tiempo agotado esperando ' + msg + (ult instanceof Error ? ': ' + ult.message : ''));
}
function assert(c, m) { if (!c) throw new Error(m); }

sql('truncate public.fh_registros; truncate public.fh_miembros; delete from auth.users;');

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
async function nuevoContexto(nombre, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ...opts });
  const page = await ctx.newPage();
  page.on('pageerror', e => errores.push(`[${nombre}] pageerror: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_INTERNET_DISCONNECTED|Failed to load resource|WebSocket/i.test(m.text())) errores.push(`[${nombre}] console: ${m.text()}`); });
  page.on('dialog', d => d.accept());
  return { ctx, page };
}

const A = await nuevoContexto('Fede');
const B = await nuevoContexto('Socio');
const pa = A.page, pb = B.page;
let invitacion = '';

await paso('Primera vez: pide conectar la base', async () => {
  await pa.goto(APP);
  await pa.waitForSelector('#n-url', { timeout: 10000 });
});

await paso('Rechaza la clave secreta si la pegan por error', async () => {
  await pa.fill('#n-url', SB_URL); await pa.fill('#n-key', 'sb_secret_noVaEnLaApp');
  await pa.click('#n-conectar');
  await hasta(async () => !(await pa.isHidden('#n-err')), 8000, 'error de clave');
});

await paso('Conecta con URL y clave correctas', async () => {
  await pa.fill('#n-key', SB_KEY);
  await pa.click('#n-conectar');
  await pa.waitForSelector('#n-email', { timeout: 10000 });
});

await paso('Fede crea su cuenta', async () => {
  await pa.click('[data-modo="crear"]');
  await pa.fill('#n-nombre', 'Fede');
  await pa.fill('#n-email', 'fede@test.com');
  await pa.fill('#n-clave', 'clave123');
  await pa.click('#n-enviar');
  await pa.waitForSelector('#n-reclamar', { timeout: 10000 });
});

await paso('Queda como administrador y entra', async () => {
  await pa.click('#n-reclamar');
  await pa.waitForSelector('#contenido .page-title', { timeout: 15000 });
  assert(await pa.isHidden('#nube-pantalla') || !(await pa.$('#nube-pantalla')), 'la pantalla de acceso sigue visible');
  assert(sql("select rol from fh_miembros where email='fede@test.com'") === 'admin', 'no es admin en la base');
});

await paso('Un segundo intento de reclamar admin falla en la base', async () => {
  const r = await pa.evaluate(async () => (await Nube.sb.rpc('fh_reclamar_admin', { p_nombre: 'x' })).error?.message || 'sin error');
  assert(r !== 'sin error', 'dejó reclamar dos veces');
});

await paso('Carga los datos de prueba', async () => {
  await pa.evaluate(() => App.ir('backup'));
  const btn = await hasta(() => pa.$('text=Cargar datos de prueba'), 5000, 'botón de datos de prueba');
  await btn.click();
  // puede abrir confirmación propia de la app
  const conf = await pa.$('.modal .btn-primary, .modal-footer .btn-primary');
  if (conf) await conf.click();
  await hasta(() => sql("select count(*) from fh_registros where coleccion='clientes'") === '3', 10000, 'clientes en la base');
  await hasta(() => sql("select count(*) from fh_registros where coleccion='listas_precios'") === '2', 5000, 'listas en la base');
});

await paso('Agrega al socio desde Usuarios', async () => {
  await pa.evaluate(() => App.ir('usuarios'));
  await pa.click('#us-nuevo');
  await pa.fill('#um-email', 'socio@test.com');
  await pa.fill('#um-nombre', 'Socio CABA');
  await pa.selectOption('#um-dep', { index: 1 });
  await pa.click('.modal-overlay.show .btn-primary, .modal .btn-primary');
  await hasta(() => sql("select count(*) from fh_miembros where email='socio@test.com'") === '1', 5000, 'socio en la base');
  invitacion = await pa.evaluate(() => Nube.linkInvitacion());
  assert(invitacion.includes('#conectar='), 'link de invitación raro: ' + invitacion);
});

await paso('Alguien no habilitado no ve datos', async () => {
  const { ctx, page } = await nuevoContexto('Intruso');
  await page.goto(invitacion);
  await page.waitForSelector('#n-email', { timeout: 10000 });
  await page.click('[data-modo="crear"]');
  await page.fill('#n-nombre', 'Intruso'); await page.fill('#n-email', 'intruso@test.com'); await page.fill('#n-clave', 'clave123');
  await page.click('#n-enviar');
  await page.waitForSelector('text=Falta que te habiliten', { timeout: 10000 });
  const r = await page.evaluate(async () => { const { data, error } = await Nube.sb.from('fh_registros').select('id'); return error ? 'error' : data.length; });
  assert(r === 0 || r === 'error', 'el intruso leyó ' + r + ' registros');
  const w = await page.evaluate(async () => (await Nube.sb.rpc('fh_aplicar', { p: { upserts: [{ c: 'clientes', id: 'x', data: { id: 'x' } }] } })).error ? 'bloqueado' : 'escribió');
  assert(w === 'bloqueado', 'el intruso pudo escribir');
  await ctx.close();
});

await paso('El socio entra con el link de invitación', async () => {
  await pb.goto(invitacion);
  await pb.waitForSelector('#n-email', { timeout: 10000 });
  await pb.click('[data-modo="crear"]');
  await pb.fill('#n-nombre', 'Socio'); await pb.fill('#n-email', 'socio@test.com'); await pb.fill('#n-clave', 'clave123');
  await pb.click('#n-enviar');
  await pb.waitForSelector('#contenido .page-title', { timeout: 15000 });
  const n = await pb.evaluate(() => DB.data.clientes.length);
  assert(n === 3, 'el socio ve ' + n + ' clientes');
});

await paso('El socio ve el stock de los dos depósitos', async () => {
  const s = await pb.evaluate(() => DB.data.stock.map(x => x.deposito + ':' + x.cantidad).sort().join(','));
  assert(/Buenos Aires:12000/.test(s) && /Rosario:8000/.test(s), 'stock: ' + s);
  await pb.evaluate(() => App.ir('stock'));
  await pb.waitForTimeout(300);
  const txt = await pb.textContent('#contenido');
  assert(/Buenos Aires/.test(txt), 'la página de stock no muestra Buenos Aires');
});

await paso('Un cliente nuevo de Fede le aparece al socio en vivo', async () => {
  console.log('    canal socio:', await pb.evaluate(() => Nube.canal && Nube.canal.state), ' canal Fede:', await pa.evaluate(() => Nube.canal && Nube.canal.state));
  await pa.evaluate(() => { DB.data.clientes.push({ id: DB.nuevoId('cliente'), nombre: 'Cliente en vivo', activo: true, creado_en: Utils.ahora() }); DB.guardar(); });
  await hasta(() => pb.evaluate(() => DB.data.clientes.some(c => c.nombre === 'Cliente en vivo')), 8000, 'cliente en el socio');
});

await paso('Movimientos de stock al mismo tiempo se suman bien', async () => {
  const prod = await pa.evaluate(() => DB.data.stock.find(s => s.deposito === 'Buenos Aires').producto_id);
  const antes = Number(sql(`select data->>'cantidad' from fh_registros where coleccion='stock' and id='${prod}|Buenos Aires'`));
  await Promise.all([
    pa.evaluate((p) => { for (let i = 0; i < 5; i++) Negocio.moverStock(p, 'Buenos Aires', 100, 'egreso', 'Prueba', 'A'); DB.guardar(); }, prod),
    pb.evaluate((p) => { for (let i = 0; i < 3; i++) Negocio.moverStock(p, 'Buenos Aires', 50, 'ingreso', 'Prueba', 'B'); DB.guardar(); }, prod),
  ]);
  const esperado = antes - 500 + 150;
  await hasta(() => Number(sql(`select data->>'cantidad' from fh_registros where coleccion='stock' and id='${prod}|Buenos Aires'`)) === esperado, 8000, 'stock final ' + esperado);
  await hasta(() => pa.evaluate((p) => DB.data.stock.find(s => s.producto_id == p && s.deposito === 'Buenos Aires').cantidad, prod).then(v => v === esperado), 8000, 'stock en Fede');
  await hasta(() => pb.evaluate((p) => DB.data.stock.find(s => s.producto_id == p && s.deposito === 'Buenos Aires').cantidad, prod).then(v => v === esperado), 8000, 'stock en el socio');
  const movs = Number(sql("select count(*) from fh_registros where coleccion='movimientos_stock'"));
  assert(movs >= 11, 'faltan movimientos: ' + movs);
});

await paso('Dos cotizaciones creadas a la vez no repiten número', async () => {
  const crear = (p) => p.evaluate(() => { const n = DB.siguienteNumero('cotizacion'); DB.data.cotizaciones.push({ id: DB.nuevoId('cotizacion'), numero: n, fecha: Utils.hoy(), cliente_id: DB.data.clientes[0].id, estado: 'Borrador', items: [], total: 0, creado_en: Utils.ahora() }); DB.guardar(); return n; });
  const [na, nb] = await Promise.all([crear(pa), crear(pb)]);
  console.log('    números tomados en cada celular:', na, nb);
  await hasta(() => { const n = sql("select data->>'numero' from fh_registros where coleccion='cotizaciones'").split('\n'); return n.length === 3 && new Set(n).size === 3; }, 8000, 'tres números distintos en la base');
  const enBase = sql("select string_agg(data->>'numero', ',' order by data->>'numero') from fh_registros where coleccion='cotizaciones'");
  await hasta(() => pa.evaluate(() => DB.data.cotizaciones.map(c => c.numero).sort().join(',')).then(v => v === enBase), 8000, 'Fede ve los números de la base');
  await hasta(() => pb.evaluate(() => DB.data.cotizaciones.map(c => c.numero).sort().join(',')).then(v => v === enBase), 8000, 'el socio ve los números de la base');
});

await paso('Cotización con lista elegida y precio tipeado a mano', async () => {
  await pa.evaluate(() => App.ir('cotizaciones'));
  await pa.waitForTimeout(200);
  await pa.evaluate(() => { const P = App.paginas.cotizaciones; P.editando = null; P.verId = null; App.ir('cotizaciones'); document.getElementById('btn-nueva-cot').click(); });
  await pa.waitForSelector('#d-lista', { timeout: 5000 });
  const listaRos = await pa.evaluate(() => String(DB.data.listas_precios.find(l => /Rosario/.test(l.nombre)).id));
  // cliente
  const selCliente = await pa.$('#d-cliente');
  if (selCliente) await pa.selectOption('#d-cliente', { index: 1 });
  await pa.selectOption('#d-lista', listaRos);
  await pa.evaluate(() => EditorDoc.agregarItem && EditorDoc.agregarItem());
  await pa.waitForTimeout(150);
  const prodTH = await pa.evaluate(() => String((DB.data.productos.find(p => (p.sku || '').toUpperCase() === 'TH') || DB.data.productos[0]).id));
  const filas = await pa.$$('[data-f="producto_id"]');
  const ult = filas[filas.length - 1];
  const idx = await ult.getAttribute('data-idx');
  await ult.selectOption(prodTH);
  const cant = await pa.$(`[data-idx="${idx}"][data-f="cantidad"]`);
  await cant.fill('30000'); await cant.dispatchEvent('change');
  await pa.waitForTimeout(150);
  const precioLista = await pa.inputValue(`[data-idx="${idx}"][data-f="precio_unitario"]`);
  assert(Number(precioLista) === 80, 'precio según lista Rosario para 30000 debería ser 80 y es ' + precioLista);
  const pin = await pa.$(`[data-idx="${idx}"][data-f="precio_unitario"]`);
  await pin.fill('77.5'); await pin.dispatchEvent('input'); await pin.dispatchEvent('change');
  await pa.waitForTimeout(150);
  const modo = await pa.textContent('#pm-' + idx);
  assert(/mano/i.test(modo), 'no marca el precio a mano: ' + modo);
  // cambiar la cantidad no pisa el precio manual
  const cant2 = await pa.$(`[data-idx="${idx}"][data-f="cantidad"]`);
  await cant2.fill('60000'); await cant2.dispatchEvent('change');
  await pa.waitForTimeout(150);
  assert(Number(await pa.inputValue(`[data-idx="${idx}"][data-f="precio_unitario"]`)) === 77.5, 'cambiar la cantidad pisó el precio a mano');
  // guardar
  await pa.click('#btn-guardar-doc');
  await hasta(() => sql(`select count(*) from fh_registros where coleccion='cotizaciones' and data->>'lista_id'='${listaRos}' and data->'items' @> '[{\"precio_unitario\":77.5,\"precio_manual\":true}]'`) === '1', 8000, 'cotización guardada con precio a mano');
  await hasta(() => pb.evaluate(() => DB.data.cotizaciones.some(c => (c.items || []).some(i => i.precio_unitario === 77.5))), 8000, 'cotización en el socio');
});

await paso('Volver a la lista recalcula el precio', async () => {
  await pa.evaluate(() => { const P = App.paginas.cotizaciones; P.verId = null; P.editando = DB.data.cotizaciones.find(c => (c.items || []).some(i => i.precio_unitario === 77.5)); App.ir('cotizaciones'); });
  const btn = await hasta(() => pa.$('[data-relista]'), 4000, 'botón usar lista');
  await btn.click();
  await pa.waitForTimeout(150);
  const idx = await pa.evaluate(() => EditorDoc.items.findIndex(i => i.cantidad == 60000));
  const v = Number(await pa.inputValue(`[data-idx="${idx}"][data-f="precio_unitario"]`));
  assert(v === 75, 'con 60000 u. la lista Rosario da 75 y quedó ' + v);
  // vuelvo a poner el precio a mano y guardo para seguir el circuito
  const pin = await pa.$(`[data-idx="${idx}"][data-f="precio_unitario"]`);
  await pin.fill('77.5'); await pin.dispatchEvent('input');
  await pa.click('#btn-guardar-doc');
  await pa.waitForTimeout(300);
});

await paso('Lista MANUAL deja todo para tipear', async () => {
  await pa.evaluate(() => App.ir('cotizaciones'));
  await pa.waitForTimeout(200);
  await pa.evaluate(() => { const P = App.paginas.cotizaciones; P.editando = null; P.verId = null; App.ir('cotizaciones'); document.getElementById('btn-nueva-cot').click(); });
  await pa.waitForSelector('#d-lista');
  const opciones = await pa.$$eval('#d-lista option', os => os.map(o => o.value + '=' + o.textContent));
  assert(opciones.some(o => o.startsWith('__manual=')), 'no hay opción de precio libre: ' + opciones.join(' | '));
  await pa.selectOption('#d-lista', '__manual');
  await pa.evaluate(() => EditorDoc.agregarItem());
  await pa.waitForTimeout(100);
  const filas = await pa.$$('[data-f="producto_id"]');
  const idx = await filas[filas.length - 1].getAttribute('data-idx');
  await filas[filas.length - 1].selectOption({ index: 1 });
  await pa.waitForTimeout(100);
  const manual = await pa.evaluate((i) => EditorDoc.items[i].precio_manual, Number(idx));
  assert(manual === true, 'con precio libre el renglón no queda a mano');
  await pa.evaluate(() => { App.paginas.cotizaciones.editando = null; App.ir('cotizaciones'); });
});

await paso('Cotización → pedido → entrega → cobranza', async () => {
  const cotId = await pa.evaluate(() => DB.data.cotizaciones.find(c => (c.items || []).some(i => i.precio_unitario === 77.5)).id);
  await pa.evaluate((id) => App.paginas.cotizaciones._convertirAPedido(id), cotId);
  await pa.click('#modal.open .btn-primary');
  await hasta(() => sql("select count(*) from fh_registros where coleccion='pedidos'") === '1', 6000, 'pedido en la base');
  const ped = await pa.evaluate(() => DB.data.pedidos[0]);
  assert(ped.items[0].precio_unitario === 77.5, 'el pedido no conservó el precio a mano');
  await hasta(() => pb.evaluate(() => DB.data.pedidos.length === 1), 8000, 'pedido en el socio');
  // entrega parcial de 10000 desde Buenos Aires, la hace el socio
  const stockAntes = await pb.evaluate((pid) => DB.data.stock.find(s => s.producto_id == pid && s.deposito === 'Buenos Aires').cantidad, ped.items[0].producto_id);
  await pb.evaluate((id) => { App.ir('entregas'); App.paginas.entregas.abrirNueva(id); }, ped.id);
  await pb.waitForSelector('#e-dep');
  await pb.waitForTimeout(150);
  await pb.selectOption('#e-dep', 'Buenos Aires');
  await pb.fill('[data-item]', '10000');
  await pb.click('#modal.open .btn-primary');
  await hasta(() => sql("select count(*) from fh_registros where coleccion='entregas'") === '1', 6000, 'entrega en la base');
  await hasta(() => pa.evaluate((pid) => DB.data.stock.find(s => s.producto_id == pid && s.deposito === 'Buenos Aires').cantidad, ped.items[0].producto_id).then(v => v === stockAntes - 10000), 8000, 'stock descontado en Fede');
  // cobranza la registra Fede
  await pa.evaluate((id) => { App.ir('cobranzas'); App.paginas.cobranzas.abrirNueva({ pedido_id: id }); }, ped.id);
  await pa.waitForSelector('#c-importe');
  await pa.fill('#c-importe', '100000');
  await pa.click('#modal.open .btn-primary');
  await hasta(() => sql("select count(*) from fh_registros where coleccion='cobranzas'") === '1', 6000, 'cobranza en la base');
  await hasta(() => pb.evaluate(() => DB.data.cobranzas.length === 1), 8000, 'cobranza en el socio');
});

await paso('Sin conexión: guarda y sube al volver', async () => {
  await A.ctx.setOffline(true);
  await pa.evaluate(() => { DB.data.clientes.push({ id: DB.nuevoId('cliente'), nombre: 'Cliente sin señal', activo: true, creado_en: Utils.ahora() }); DB.guardar(); });
  await esperar(1500);
  assert(sql("select count(*) from fh_registros where coleccion='clientes' and data->>'nombre'='Cliente sin señal'") === '0', 'subió estando sin conexión?');
  await pa.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await pa.waitForSelector('#contenido .page-title', { timeout: 15000 });
  const sigue = await pa.evaluate(() => DB.data.clientes.some(c => c.nombre === 'Cliente sin señal'));
  assert(sigue, 'al recargar sin conexión se perdió el cliente');
  await A.ctx.setOffline(false);
  await pa.evaluate(() => window.dispatchEvent(new Event('online')));
  await hasta(() => sql("select count(*) from fh_registros where coleccion='clientes' and data->>'nombre'='Cliente sin señal'") === '1', 15000, 'cliente subido al volver');
});

await paso('El socio no puede importar ni borrar todo', async () => {
  const r = await pb.evaluate(() => { try { DB.reemplazar({ clientes: [] }); return 'reemplazó'; } catch (e) { return 'bloqueado'; } });
  const n = await pb.evaluate(() => DB.data.clientes.length);
  assert(n > 0, 'el socio vació los clientes (' + r + ')');
  const m = await pb.evaluate(async () => (await Nube.sb.from('fh_miembros').delete().eq('email', 'fede@test.com').select()).data?.length || 0);
  assert(m === 0, 'el socio borró a Fede');
});

await paso('Listas de precios: página y editor', async () => {
  await pa.evaluate(() => App.ir('listas'));
  await pa.waitForTimeout(300);
  const t = await pa.textContent('#contenido');
  assert(/Rosario \(prueba\)/.test(t) && /CABA \(prueba\)/.test(t), 'no muestra las listas');
  await pa.screenshot({ path: '/home/user/fh/tests/cap-listas.png', fullPage: true });
});

await paso('Capturas en celular', async () => {
  await pa.evaluate(() => App.ir('dashboard')); await pa.waitForTimeout(400);
  await pa.screenshot({ path: '/home/user/fh/tests/cap-inicio.png' });
  await pa.evaluate(() => App.ir('stock')); await pa.waitForTimeout(400);
  await pa.screenshot({ path: '/home/user/fh/tests/cap-stock.png' });
  await pa.evaluate(() => App.ir('cotizaciones')); await pa.waitForTimeout(200);
  await pa.evaluate(() => { const P = App.paginas.cotizaciones; P.editando = null; P.verId = null; App.ir('cotizaciones'); document.getElementById('btn-nueva-cot').click(); });
  await pa.waitForSelector('#d-lista'); await pa.evaluate(() => EditorDoc.agregarItem()); await pa.waitForTimeout(200);
  await pa.screenshot({ path: '/home/user/fh/tests/cap-cotizacion.png', fullPage: true });
  await pa.evaluate(() => { App.paginas.cotizaciones.editando = null; App.ir('cotizaciones'); });
});

await paso('Sin errores de JavaScript', async () => {
  assert(errores.length === 0, errores.slice(0, 8).join('\n'));
});

await A.ctx.close(); await B.ctx.close();
await browser.close().catch(() => {});
const fallas = resultados.filter(r => r[0] === 'FALLA');
console.log(`\n${resultados.length - fallas.length}/${resultados.length} pruebas bien`);
process.exit(fallas.length ? 1 : 0);
