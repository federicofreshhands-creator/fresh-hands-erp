// ============================================================
// FRESH HANDS · Capa en la nube
// Conexión a Supabase, usuarios, sincronización en tiempo real,
// listas de precios, usuarios y perfil. Se carga después del
// sistema original y reemplaza el guardado en el navegador.
// ============================================================
(function () {
  'use strict';

  const LS_CONEXION = 'fh_conexion_v1';
  const LS_CACHE = 'fh_cache_v1_';
  const SEP = '\u241F';
  const COLECCIONES = ['clientes', 'productos', 'stock', 'movimientos_stock', 'cotizaciones', 'pedidos', 'entregas', 'cobranzas', 'listas_precios'];
  // Documentos únicos que se combinan campo por campo. La función dice qué campos nunca bajan (contadores).
  const DOCS_COMBINABLES = {
    configuracion: (k) => k.indexOf('numeracion_') === 0,
    contadores: () => true
  };
  const MANUAL = '__manual';

  const esc = (s) => Utils.escapar(s == null ? '' : String(s));

  // ── JSON canónico (claves ordenadas) para comparar sin falsos cambios ──
  function canon(v) {
    if (v === undefined) return 'null';
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }

  function claveItem(col, it) {
    return col === 'stock' ? (it.producto_id + '|' + it.deposito) : String(it.id);
  }
  function envolver(valor) {
    return (valor && typeof valor === 'object' && !Array.isArray(valor)) ? valor : { __v: valor };
  }
  function desenvolver(data) {
    if (data && typeof data === 'object' && Object.keys(data).length === 1 && '__v' in data) return data.__v;
    return data;
  }

  // Convierte DB.data en filas { "coleccion␟id": json }
  function aFilas(data) {
    const m = new Map();
    for (const k of Object.keys(data)) {
      const v = data[k];
      if (COLECCIONES.indexOf(k) >= 0 && Array.isArray(v)) {
        for (const it of v) {
          if (!it || typeof it !== 'object') continue;
          if (k !== 'stock' && (it.id === undefined || it.id === null)) it.id = DB.nuevoId(k);
          m.set(k + SEP + claveItem(k, it), canon(it));
        }
      } else {
        m.set('_doc' + SEP + k, canon(envolver(v)));
      }
    }
    return m;
  }

  function filaClave(f) { return f.coleccion + SEP + f.id; }

  // Arma DB.data a partir de las filas de la base
  function deFilas(filas) {
    const data = DB._defaultData();
    const tieneDatos = filas.length > 0;
    if (tieneDatos) for (const c of COLECCIONES) data[c] = [];
    const ordenadas = filas.slice().sort((a, b) => {
      if (a.creado_en !== b.creado_en) return a.creado_en < b.creado_en ? -1 : 1;
      return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
    });
    for (const f of ordenadas) {
      if (f.coleccion === '_doc') {
        const v = desenvolver(f.data);
        data[f.id] = (v && typeof v === 'object' && !Array.isArray(v) && data[f.id] && typeof data[f.id] === 'object' && !Array.isArray(data[f.id]))
          ? Object.assign({}, data[f.id], v) : v;
      } else {
        if (!Array.isArray(data[f.coleccion])) data[f.coleccion] = [];
        data[f.coleccion].push(f.data);
      }
    }
    return data;
  }

  // ── Leer/escribir un registro puntual en DB.data ──
  function partir(clave) { const i = clave.indexOf(SEP); return [clave.slice(0, i), clave.slice(i + 1)]; }
  function leerLocal(clave) {
    const [c, id] = partir(clave);
    if (c === '_doc') return DB.data[id] === undefined ? undefined : envolver(DB.data[id]);
    const arr = DB.data[c];
    if (!Array.isArray(arr)) return undefined;
    return arr.find(it => it && claveItem(c, it) === id);
  }
  function escribirLocal(clave, valor) {
    const [c, id] = partir(clave);
    if (c === '_doc') {
      if (valor === null) delete DB.data[id];
      else DB.data[id] = desenvolver(JSON.parse(JSON.stringify(valor)));
      return;
    }
    if (!Array.isArray(DB.data[c])) DB.data[c] = [];
    const arr = DB.data[c];
    const i = arr.findIndex(it => it && claveItem(c, it) === id);
    if (valor === null) { if (i >= 0) arr.splice(i, 1); return; }
    const copia = JSON.parse(JSON.stringify(valor));
    if (i >= 0) arr[i] = copia; else arr.push(copia);
  }

  // ============================================================
  // MOTOR DE SINCRONIZACIÓN
  // ============================================================
  const Sync = {
    snap: new Map(),          // último estado conocido del servidor (clave -> json)
    empujando: false,
    repetir: false,
    timer: null,
    sinMax: false,            // true = permitir bajar numeraciones (guardado de Configuración)
    estado: 'ok',
    error: '',

    // Combina un cambio del servidor con lo local, respetando cambios locales sin subir
    integrar(clave, remoto, base) {
      const localObj = leerLocal(clave);
      const local = localObj === undefined ? undefined : canon(localObj);
      const remotoStr = remoto === null || remoto === undefined ? undefined : canon(remoto);
      const [c, id] = partir(clave);
      if (local === base || local === remotoStr) {
        escribirLocal(clave, remoto === undefined ? null : remoto);
      } else if (remoto !== null && remoto !== undefined && local !== undefined) {
        // Hay un cambio local pendiente: rebasar sobre lo del servidor
        const baseObj = base ? JSON.parse(base) : {};
        if (c === 'stock') {
          const nuevo = Object.assign({}, localObj);
          nuevo.cantidad = (parseFloat(remoto.cantidad) || 0) + ((parseFloat(localObj.cantidad) || 0) - (parseFloat(baseObj.cantidad) || 0));
          escribirLocal(clave, nuevo);
        } else if (c === '_doc' && DOCS_COMBINABLES[id]) {
          const nuevo = Object.assign({}, remoto);
          for (const k of Object.keys(localObj)) if (canon(localObj[k]) !== canon(baseObj[k])) nuevo[k] = localObj[k];
          escribirLocal(clave, nuevo);
        }
        // Otros registros: gana lo local (se sube en el próximo guardado)
      }
      // Si se borró en el servidor y acá había cambios, se conserva lo local (se vuelve a subir)
      if (remotoStr === undefined) this.snap.delete(clave); else this.snap.set(clave, remotoStr);
    },

    programar(ms = 350) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.empujar(), ms);
    },

    async empujar() {
      if (!Nube.sb || !Nube.listo) return;
      if (this.empujando) { this.repetir = true; return; }
      const actual = aFilas(DB.data);
      const p = { upserts: [], deletes: [], stock: [], docs: [] };
      const enviados = new Map();   // clave -> json enviado (o null si se borró)
      for (const [k, v] of actual) {
        const s = this.snap.get(k);
        if (s === v) continue;
        const [c, id] = partir(k);
        const data = JSON.parse(v);
        if (c === 'stock') {
          const prev = s ? (parseFloat(JSON.parse(s).cantidad) || 0) : 0;
          p.stock.push({ id, delta: (parseFloat(data.cantidad) || 0) - prev, data });
          enviados.set(k, v);
        } else if (c === '_doc' && DOCS_COMBINABLES[id]) {
          const prev = s ? JSON.parse(s) : {};
          const patch = {};
          for (const kk of Object.keys(data)) if (canon(data[kk]) !== canon(prev[kk])) patch[kk] = data[kk];
          if (!Object.keys(patch).length) { this.snap.set(k, v); continue; }
          p.docs.push({ id, patch, max_keys: this.sinMax ? [] : Object.keys(patch).filter(DOCS_COMBINABLES[id]) });
          enviados.set(k, v);
        } else {
          p.upserts.push({ c, id, data });
          enviados.set(k, v);
        }
      }
      for (const k of this.snap.keys()) {
        if (!actual.has(k)) { const [c, id] = partir(k); p.deletes.push({ c, id }); enviados.set(k, null); }
      }
      this.sinMax = false;
      if (!enviados.size) { this.ponerEstado('ok'); return; }
      if (!navigator.onLine) { this.ponerEstado('offline'); return; }

      this.empujando = true;
      this.ponerEstado('guardando');
      try {
        const { data: res, error } = await Nube.sb.rpc('fh_aplicar', { p });
        if (error) throw error;
        const devueltos = new Map((res || []).map(r => [r.c + SEP + r.id, r.data]));
        for (const [k, v] of enviados) {
          if (devueltos.has(k)) this.integrar(k, devueltos.get(k), v);
          else if (v === null) this.snap.delete(k);
          else this.snap.set(k, v);
        }
        this.ponerEstado('ok');
        Nube.guardarCache();
        if (devueltos.size) Nube.refrescarSiSePuede();
      } catch (e) {
        console.error('Error subiendo cambios', e);
        this.error = (e && (e.message || e.error_description)) || String(e);
        this.ponerEstado(navigator.onLine ? 'error' : 'offline');
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.empujar(), 8000);
      } finally {
        this.empujando = false;
        if (this.repetir) { this.repetir = false; this.programar(50); }
      }
    },

    // Trae todo de la base y lo combina con lo local
    async traerTodo() {
      const filas = [];
      const paso = 1000;
      for (let desde = 0; ; desde += paso) {
        const { data, error } = await Nube.sb.from('fh_registros')
          .select('coleccion,id,data,creado_en')
          .order('coleccion').order('id')
          .range(desde, desde + paso - 1);
        if (error) throw error;
        filas.push(...data);
        if (data.length < paso) break;
      }
      return filas;
    },

    reconciliar(filas) {
      const remotos = new Map(filas.map(f => [filaClave(f), f.data]));
      for (const [k, d] of remotos) {
        const s = this.snap.get(k);
        if (s !== canon(d)) this.integrar(k, d, s);
      }
      for (const k of Array.from(this.snap.keys())) {
        if (!remotos.has(k)) this.integrar(k, null, this.snap.get(k));
      }
    },

    alCambioRemoto(payload) {
      const fila = payload.eventType === 'DELETE' ? payload.old : payload.new;
      if (!fila || !fila.coleccion) return;
      const k = filaClave(fila);
      const remoto = payload.eventType === 'DELETE' ? null : fila.data;
      const s = this.snap.get(k);
      if (remoto === null ? s === undefined : s === canon(remoto)) return; // eco de lo propio
      this.integrar(k, remoto, s);
      Nube.guardarCache();
      Nube.avisarCambioRemoto(fila.actualizado_por);
    },

    ponerEstado(e) {
      this.estado = e;
      Nube.pintarEstado();
    }
  };

  // ============================================================
  // NUBE: conexión, sesión, pantallas
  // ============================================================
  const Nube = {
    sb: null,
    conexion: null,
    sesion: null,
    perfil: null,
    miembros: [],
    listo: false,
    canal: null,
    _ultimoId: 0,
    _cacheT: null,
    _renderT: null,
    _hayCambiosSinPintar: false,

    // ── Conexión guardada ──
    leerConexion() {
      // 1) Link de invitación (#conectar=...)
      const m = /[#&]conectar=([^&]+)/.exec(location.hash);
      if (m) {
        try {
          const c = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')))));
          if (c.u && c.k) localStorage.setItem(LS_CONEXION, JSON.stringify({ url: c.u, key: c.k }));
        } catch (e) { console.warn('Link de conexión inválido', e); }
        history.replaceState(null, '', location.pathname + location.search);
      }
      // 2) config.js publicado junto a la app
      if (window.FH_CONFIG && window.FH_CONFIG.url && window.FH_CONFIG.key) return { url: window.FH_CONFIG.url, key: window.FH_CONFIG.key };
      // 3) Guardada en este dispositivo
      try { const c = JSON.parse(localStorage.getItem(LS_CONEXION) || 'null'); if (c && c.url && c.key) return c; } catch (e) {}
      return null;
    },

    linkInvitacion() {
      const c = this.conexion;
      const b64 = btoa(unescape(encodeURIComponent(JSON.stringify({ u: c.url, k: c.key })))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return location.origin + location.pathname + '#conectar=' + b64;
    },

    urlApp() { return location.origin + location.pathname; },

    // ── Arranque ──
    async arrancar() {
      this.instalarParches();
      this.registrarPWA();
      this.conexion = this.leerConexion();
      if (!this.conexion) return this.pantallaConexion();
      this.sb = supabase.createClient(this.conexion.url, this.conexion.key, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'fh_auth' }
      });
      this.sb.auth.onAuthStateChange((evento, sesion) => {
        if (evento === 'PASSWORD_RECOVERY') { this.sesion = sesion; this.pantallaNuevaClave(); }
        if (evento === 'SIGNED_OUT' && this.listo) location.reload();
      });
      const { data } = await this.sb.auth.getSession();
      this.sesion = data.session;
      if (/type=recovery/.test(location.hash)) return; // lo maneja PASSWORD_RECOVERY
      if (!this.sesion) return this.pantallaLogin();
      return this.despuesDeLogin();
    },

    async despuesDeLogin() {
      this.pantallaCargando('Verificando tu usuario...');
      let perfil;
      try {
        const r = await this.sb.rpc('fh_mi_perfil');
        if (r.error) throw r.error;
        perfil = r.data;
      } catch (e) {
        // Sin señal: si ya entró antes en este equipo, arranca con lo guardado
        const sinRed = !navigator.onLine || /Failed to fetch|NetworkError|Load failed|network/i.test(String(e && e.message));
        const guardado = this.perfilGuardado();
        if (sinRed && guardado && this.leerCache(guardado.email)) { this.perfil = guardado; return this.cargarDatos(); }
        return this.pantallaError('No se pudo verificar tu usuario.', e, /fh_mi_perfil|function|schema/i.test(String(e && e.message)));
      }
      if (!perfil || !perfil.activo) {
        const hay = await this.sb.rpc('fh_hay_miembros');
        if (!hay.error && hay.data === false) return this.pantallaPrimerAdmin();
        return this.pantallaSinPermiso(perfil && !perfil.activo);
      }
      this.perfil = perfil;
      try { localStorage.setItem('fh_perfil_v1', JSON.stringify(perfil)); } catch (e) {}
      return this.cargarDatos();
    },

    perfilGuardado() {
      try {
        const p = JSON.parse(localStorage.getItem('fh_perfil_v1') || 'null');
        const email = this.sesion && this.sesion.user && (this.sesion.user.email || '').toLowerCase();
        return p && p.email && p.email === email && p.activo ? p : null;
      } catch (e) { return null; }
    },

    async cargarDatos() {
      const email = this.perfil.email;
      const cache = this.leerCache(email);
      if (cache) {
        DB.data = this.normalizar(cache.data);
        Sync.snap = new Map(Object.entries(cache.snap || {}));
        this.mostrarApp();
      } else {
        this.pantallaCargando('Trayendo los datos...');
      }
      try {
        const filas = await Sync.traerTodo();
        if (cache) {
          Sync.reconciliar(filas);
        } else {
          DB.data = this.normalizar(deFilas(filas));
          Sync.snap = new Map(filas.map(f => [filaClave(f), canon(f.data)]));
        }
        await this.cargarMiembros();
        this.listo = true;
        this.guardarCache();
        if (!cache) this.mostrarApp(); else this.refrescarSiSePuede(true);
        Sync.programar(10);
        this.suscribir();
      } catch (e) {
        console.error(e);
        if (cache) {
          this.listo = true;
          Sync.ponerEstado('offline');
          this.suscribir();
        } else {
          this.pantallaError('No se pudieron traer los datos.', e);
        }
      }
    },

    // Aplica migraciones del sistema original y completa claves faltantes
    normalizar(data) {
      const anteriorGuardar = DB.guardar;
      const previo = localStorage.getItem(DB.KEY);
      DB.guardar = function () {};
      try {
        localStorage.setItem(DB.KEY, JSON.stringify(data));
        Nube._cargarOriginal.call(DB);
      } finally {
        if (previo === null) localStorage.removeItem(DB.KEY); else localStorage.setItem(DB.KEY, previo);
        DB.guardar = anteriorGuardar;
      }
      if (!Array.isArray(DB.data.listas_precios)) DB.data.listas_precios = [];
      return DB.data;
    },

    suscribir() {
      if (this.canal) return;
      this.canal = this.sb.channel('fh-cambios')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'fh_registros' }, (p) => Sync.alCambioRemoto(p))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'fh_miembros' }, () => this.cargarMiembros().then(() => this.refrescarSiSePuede()))
        .subscribe((estado) => {
          if (estado === 'SUBSCRIBED' && this._resincronizarAlSuscribir) { this._resincronizarAlSuscribir = false; this.resincronizar(); }
          if (estado === 'CHANNEL_ERROR' || estado === 'TIMED_OUT' || estado === 'CLOSED') this._resincronizarAlSuscribir = true;
        });
      // Al volver a la app o recuperar conexión, revisar si hubo cambios
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.resincronizar(); });
      window.addEventListener('online', () => { Sync.ponerEstado('ok'); this.resincronizar(); });
      window.addEventListener('offline', () => Sync.ponerEstado('offline'));
    },

    async resincronizar() {
      if (!this.listo || this._resincronizando) return;
      this._resincronizando = true;
      try {
        const filas = await Sync.traerTodo();
        Sync.reconciliar(filas);
        this.guardarCache();
        this.refrescarSiSePuede();
        Sync.programar(10);
      } catch (e) { console.warn('No se pudo resincronizar', e); }
      finally { this._resincronizando = false; }
    },

    async cargarMiembros() {
      const { data, error } = await this.sb.from('fh_miembros').select('*').order('creado_en');
      if (!error) {
        this.miembros = data || [];
        const yo = this.miembros.find(m => m.email === this.perfil.email);
        if (yo) this.perfil = yo;
      }
    },

    esAdmin() { return !!(this.perfil && this.perfil.rol === 'admin'); },
    nombreUsuario(email) {
      const m = this.miembros.find(x => x.email === email);
      return m ? (m.nombre || m.email) : (email || '');
    },

    // ── Cache local (para abrir rápido y funcionar sin señal) ──
    leerCache(email) {
      try { return JSON.parse(localStorage.getItem(LS_CACHE + email) || 'null'); } catch (e) { return null; }
    },
    guardarCache() {
      if (!this.perfil) return;
      clearTimeout(this._cacheT);
      this._cacheT = setTimeout(() => {
        try {
          localStorage.setItem(LS_CACHE + this.perfil.email, JSON.stringify({ data: DB.data, snap: Object.fromEntries(Sync.snap), guardado: Date.now() }));
        } catch (e) { console.warn('No se pudo guardar la copia local', e); }
      }, 200);
    },

    // ── Repintar cuando llegan cambios de otro usuario ──
    avisarCambioRemoto(quien) {
      clearTimeout(this._renderT);
      this._ultimoQuien = quien;
      this._renderT = setTimeout(() => this.refrescarSiSePuede(), 400);
    },
    hayEdicionAbierta() {
      if (document.getElementById('modal').classList.contains('open')) return true;
      if (document.getElementById('btn-guardar-doc')) return true;
      const a = document.activeElement;
      return !!(a && a.closest && a.closest('#contenido') && /INPUT|TEXTAREA|SELECT/.test(a.tagName));
    },
    refrescarSiSePuede(silencioso) {
      if (!this.appVisible) return;
      App.actualizarIndicadorDatos();
      if (this.hayEdicionAbierta()) { this._hayCambiosSinPintar = true; this.pintarAvisoCambios(); return; }
      this._hayCambiosSinPintar = false;
      this.pintarAvisoCambios();
      const y = window.scrollY;
      App.ir(App.rutaActual);
      window.scrollTo(0, y);
      if (!silencioso && this._ultimoQuien && this._ultimoQuien !== this.perfil.email) {
        App.toast('Datos actualizados por ' + this.nombreUsuario(this._ultimoQuien));
        this._ultimoQuien = null;
      }
    },
    pintarAvisoCambios() {
      let el = document.getElementById('nube-aviso-cambios');
      if (!el) {
        el = document.createElement('button');
        el.id = 'nube-aviso-cambios';
        el.className = 'nube-aviso-cambios';
        el.textContent = 'Hay datos nuevos de otro usuario · tocá para actualizar';
        el.onclick = () => { if (document.getElementById('btn-guardar-doc')) { App.toast('Guardá o cancelá el documento primero', 'error'); return; } this._hayCambiosSinPintar = false; this.refrescarSiSePuede(true); };
        document.body.appendChild(el);
      }
      el.hidden = !this._hayCambiosSinPintar;
    },

    pintarEstado() {
      const el = document.getElementById('nube-estado');
      if (!el) return;
      const textos = { ok: 'Sincronizado', guardando: 'Guardando…', offline: 'Sin conexión · se sube al volver', error: 'Error al guardar · reintentando' };
      el.className = 'nube-estado ' + Sync.estado;
      el.innerHTML = '<span class="nube-punto"></span>' + esc(textos[Sync.estado] || '');
      el.title = Sync.estado === 'error' ? Sync.error : '';
    },

    // ============================================================
    // PARCHES AL SISTEMA ORIGINAL
    // ============================================================
    instalarParches() {
      Nube._cargarOriginal = DB.cargar;
      DB.cargar = function () { /* los datos los trae la nube */ };
      DB.guardar = function () {
        App.actualizarIndicadorDatos();
        Nube.guardarCache();
        Sync.programar();
      };
      DB.nuevoId = function () {
        let n = Date.now() * 100 + Math.floor(Math.random() * 100);
        if (n <= Nube._ultimoId) n = Nube._ultimoId + 1;
        Nube._ultimoId = n;
        return n;
      };
      DB.siguienteNumero = function (tipo) {
        const prefijos = { cotizacion: 'COT', pedido: 'PED', entrega: 'REM', cobranza: 'REC' };
        const cols = { cotizacion: 'cotizaciones', pedido: 'pedidos', entrega: 'entregas', cobranza: 'cobranzas' };
        const key = 'numeracion_' + tipo;
        const re = new RegExp('^' + prefijos[tipo] + '-(\\d+)$');
        let maxExistente = 0;
        for (const d of (this.data[cols[tipo]] || [])) {
          const m = re.exec(d.numero || '');
          if (m) maxExistente = Math.max(maxExistente, parseInt(m[1], 10));
        }
        const n = Math.max(parseInt(this.data.configuracion[key], 10) || 1, maxExistente + 1);
        this.data.configuracion[key] = n + 1;
        return prefijos[tipo] + '-' + String(n).padStart(4, '0');
      };
      DB.reemplazar = function (nueva) {
        if (!Nube.esAdmin()) { App.toast('Solo un administrador puede reemplazar todos los datos', 'error'); return; }
        this.data = Nube.normalizar(JSON.parse(JSON.stringify(nueva)));
        Sync.sinMax = true;
        this.guardar();
      };
      const defaultOriginal = DB._defaultData;
      DB._defaultData = function () {
        const d = defaultOriginal.call(this);
        d.listas_precios = [];
        return d;
      };

      // App: recordar parámetros y avisos pendientes al cerrar un modal
      const cerrarOriginal = App.cerrarModal;
      App.cerrarModal = function () {
        cerrarOriginal.call(App);
        if (Nube._hayCambiosSinPintar) setTimeout(() => Nube.refrescarSiSePuede(true), 50);
      };
      const indicadorOriginal = App.actualizarIndicadorDatos;
      App.actualizarIndicadorDatos = function () {
        if (!DB.data || !DB.data.clientes) return;
        indicadorOriginal.call(App);
      };
      const irOriginal = App.ir;
      App.ir = function (ruta, params) {
        irOriginal.call(App, ruta, params || {});
        const btn = document.querySelector('.nav-item[data-ruta="' + ruta + '"]');
        const mt = document.getElementById('mtTitulo');
        if (btn && mt) mt.textContent = btn.textContent.trim();
        document.querySelectorAll('.bottom-nav [data-ruta]').forEach(b => b.classList.toggle('active', b.dataset.ruta === ruta));
      };

      // Configuración: permitir bajar numeraciones a propósito
      const cfgPage = App.paginas.configuracion;
      const cfgRender = cfgPage.render;
      cfgPage.render = function (cont) {
        cfgRender.call(this, cont);
        const btn = document.getElementById('btn-guardar-cfg');
        if (btn) { const h = btn.onclick; btn.onclick = function (e) { Sync.sinMax = true; return h.call(this, e); }; }
      };

      // Backup: importar y borrar solo para administradores
      const bkPage = App.paginas.backup;
      const bkRender = bkPage.render;
      bkPage.render = function (cont) {
        bkRender.call(this, cont);
        const sub = cont.querySelector('.page-subtitle');
        if (sub) sub.textContent = 'Los datos viven en la nube y se comparten entre todos. Igual conviene bajar un backup cada tanto.';
        if (!Nube.esAdmin()) {
          ['btn-import-json', 'btn-borrar-todo'].forEach(id => { const b = document.getElementById(id); if (b) { b.disabled = true; b.title = 'Solo administradores'; b.style.opacity = .45; } });
        } else {
          const card = document.createElement('div');
          card.className = 'card mb-1';
          card.innerHTML = '<div class="card-hd">Datos de prueba</div>' +
            '<p style="font-size:13px;color:var(--text-light);line-height:1.7;margin-bottom:1rem">Carga clientes, stock, listas de precios y una cotización de ejemplo para probar el sistema. Antes de cargar los datos reales, usá “Borrar todos los datos”.</p>' +
            '<button class="btn" id="btn-demo">Cargar datos de prueba</button>';
          const peligro = document.getElementById('btn-borrar-todo').closest('.card');
          peligro.parentNode.insertBefore(card, peligro);
          document.getElementById('btn-demo').onclick = () => App.confirmar({
            titulo: 'Cargar datos de prueba',
            mensaje: 'Se agregan registros de ejemplo marcados como “(prueba)”. Los ven todos los usuarios.',
            botonConfirmar: 'Cargar', claseConfirmar: 'btn-primary',
            onConfirm: () => { Demo.cargar(); App.toast('Datos de prueba cargados'); App.ir('dashboard'); }
          });
        }
      };
    },

    // ============================================================
    // INTERFAZ: mostrar la app, menú, estado
    // ============================================================
    mostrarApp() {
      const p = document.getElementById('nube-pantalla');
      if (p) p.remove();
      if (this.appVisible) { this.refrescarSiSePuede(true); return; }
      this.appVisible = true;
      this.agregarMenu();
      App.init();
      this.pintarEstado();
    },

    agregarMenu() {
      const nav = document.querySelector('.sidebar nav');
      const ref = nav.querySelector('[data-ruta="reportes"]');
      const iconoLista = '<svg viewBox="0 0 20 20" fill="currentColor"><path d="M4 4h12v2H4V4zm0 5h12v2H4V9zm0 5h8v2H4v-2z"/></svg>';
      const iconoUsuarios = '<svg viewBox="0 0 20 20" fill="currentColor"><path d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z"/></svg>';
      const bListas = document.createElement('button');
      bListas.className = 'nav-item'; bListas.dataset.ruta = 'listas';
      bListas.innerHTML = iconoLista + 'Listas de precios';
      nav.querySelector('[data-ruta="precios-molde"]').after(bListas);
      const bUsuarios = document.createElement('button');
      bUsuarios.className = 'nav-item'; bUsuarios.dataset.ruta = 'usuarios';
      bUsuarios.innerHTML = iconoUsuarios + 'Usuarios';
      ref.before(bUsuarios);
      [bListas, bUsuarios].forEach(b => b.addEventListener('click', () => {
        if (window.matchMedia('(max-width: 900px)').matches) {
          document.querySelector('.sidebar').classList.remove('open');
          document.getElementById('sidebarOverlay').classList.remove('open');
        }
      }));

      const footer = document.querySelector('.sidebar-footer');
      footer.innerHTML = '<strong>Fresh Hands · en la nube</strong>' +
        '<div id="nube-estado" class="nube-estado ok"></div>' +
        '<div style="margin-top:4px">' + esc(this.perfil.nombre || this.perfil.email) + (this.esAdmin() ? ' · admin' : '') + '</div>' +
        '<span id="indicador-datos">0 registros</span><br>' +
        '<button id="nube-btn-perfil">Mi perfil</button> · <button id="nube-btn-salir">Salir</button>';
      document.getElementById('nube-btn-perfil').onclick = () => App.ir('usuarios', { perfil: true });
      document.getElementById('nube-btn-salir').onclick = () => this.salir();

      // Barra inferior (celular)
      const bar = document.querySelector('.bottom-nav');
      if (bar) {
        bar.querySelectorAll('[data-ruta]').forEach(b => b.addEventListener('click', () => App.ir(b.dataset.ruta)));
        const mas = bar.querySelector('[data-mas]');
        if (mas) mas.addEventListener('click', () => {
          document.querySelector('.sidebar').classList.add('open');
          document.getElementById('sidebarOverlay').classList.add('open');
        });
      }
    },

    async salir() {
      try { localStorage.removeItem(LS_CACHE + this.perfil.email); localStorage.removeItem('fh_perfil_v1'); } catch (e) {}
      await this.sb.auth.signOut();
      location.reload();
    },

    registrarPWA() {
      if ('serviceWorker' in navigator && location.protocol !== 'file:') {
        navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
      }
    },

    // ============================================================
    // PANTALLAS DE ACCESO
    // ============================================================
    pantalla(html) {
      let p = document.getElementById('nube-pantalla');
      if (!p) { p = document.createElement('div'); p.id = 'nube-pantalla'; document.body.appendChild(p); }
      p.innerHTML = '<div class="nube-caja"><div class="nube-logo">fresh hands</div><div class="nube-logo-sub">wet wipes · gestión</div>' + html + '</div>';
      return p;
    },
    pantallaCargando(texto) {
      this.pantalla('<p class="nube-cargando">' + esc(texto) + '</p>');
    },
    pantallaError(texto, e, sugerirSql) {
      const det = e && (e.message || e.error_description || String(e));
      this.pantalla('<div class="nube-error">' + esc(texto) + (det ? '<br><small>' + esc(det) + '</small>' : '') + '</div>' +
        (sugerirSql ? '<p class="nube-txt">Parece que la base todavía no tiene las tablas. Corré el código del paso 1 en Supabase y volvé a intentar.</p><button class="btn" id="n-ver-config">Ver pasos de conexión</button> ' : '') +
        '<button class="btn btn-primary" id="n-reintentar">Reintentar</button>');
      document.getElementById('n-reintentar').onclick = () => location.reload();
      const v = document.getElementById('n-ver-config'); if (v) v.onclick = () => this.pantallaConexion(true);
    },

    pantallaConexion(desdeError) {
      const url = this.urlApp();
      const p = this.pantalla(`
        <h2 class="nube-h">Conectar con la base de datos</h2>
        <p class="nube-txt">Esto se hace una sola vez por dispositivo. Si te pasaron un <strong>link de invitación</strong>, pegalo acá y tocá <em>Conectar con el link</em>.</p>
        <div class="form-group"><label>Link de invitación</label><input id="n-link" placeholder="https://…#conectar=…" autocomplete="off"></div>
        <div class="nube-error" id="n-link-err" hidden></div>
        <button class="btn btn-primary nube-ancho" id="n-conectar-link">Conectar con el link</button>
        <p class="nube-txt" style="margin-top:18px">Si sos quien configura la base por primera vez, seguí estos pasos:</p>
        <ol class="nube-pasos">
          <li><strong>Crear las tablas.</strong> En Supabase entrá a <em>SQL Editor</em> → <em>New query</em>, pegá el código y tocá <em>Run</em>.
            <div><button class="btn btn-sm" id="n-copiar-sql">Copiar código</button> <span class="nube-ok" id="n-sql-ok"></span></div></li>
          <li><strong>Dirección de la app.</strong> En Supabase entrá a <em>Authentication</em> → <em>URL Configuration</em>, pegá esto en <em>Site URL</em> y tocá <em>Save</em>.
            <div class="nube-codigo">${esc(url)}</div><button class="btn btn-sm" id="n-copiar-url">Copiar dirección</button> <span class="nube-ok" id="n-url-ok"></span></li>
          <li><strong>Datos de conexión.</strong> En Supabase tocá <em>Connect</em> (arriba) o entrá a <em>Project Settings</em> → <em>API Keys</em>. Copiá la <em>Project URL</em> y la <em>Publishable key</em> (empieza con <code>sb_publishable_</code>) y pegalas acá:
            <div class="form-group" style="margin-top:8px"><label>Project URL</label><input id="n-url" placeholder="https://xxxx.supabase.co" autocomplete="off"></div>
            <div class="form-group" style="margin-top:8px"><label>Publishable key</label><input id="n-key" placeholder="sb_publishable_..." autocomplete="off"></div></li>
        </ol>
        <div class="nube-error" id="n-err" hidden></div>
        <button class="btn btn-primary nube-ancho" id="n-conectar">Conectar</button>
        ${desdeError ? '<button class="btn nube-ancho" id="n-volver" style="margin-top:8px">Reintentar sin cambiar nada</button>' : ''}
      `);
      const copiar = async (texto, okId) => {
        try { await navigator.clipboard.writeText(texto); document.getElementById(okId).textContent = '✓ Copiado'; }
        catch (e) { prompt('Copiá este texto:', texto); }
      };
      p.querySelector('#n-copiar-sql').onclick = async () => {
        try { const r = await fetch('schema.sql', { cache: 'no-store' }); copiar(await r.text(), 'n-sql-ok'); }
        catch (e) { App.toast('No se pudo leer el código', 'error'); }
      };
      p.querySelector('#n-copiar-url').onclick = () => copiar(url, 'n-url-ok');
      const v = p.querySelector('#n-volver'); if (v) v.onclick = () => location.reload();
      const probarYGuardar = async (u, k, err) => {
        if (/^sb_secret_/i.test(k) || /service_role/.test((() => { try { return atob(k.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')); } catch (e) { return ''; } })())) {
          err.textContent = 'Esa es la clave secreta y no tiene que ir en la app. Copiá la Publishable key (empieza con sb_publishable_).'; err.hidden = false; return;
        }
        try {
          const r = await fetch(u + '/auth/v1/settings', { headers: { apikey: k } });
          if (!r.ok) throw new Error('La base respondió ' + r.status + '. Revisá que la URL y la key sean del mismo proyecto.');
        } catch (e) {
          err.textContent = 'No pude conectar: ' + (e.message || e); err.hidden = false; return;
        }
        localStorage.setItem(LS_CONEXION, JSON.stringify({ url: u, key: k }));
        location.reload();
      };
      p.querySelector('#n-conectar-link').onclick = async () => {
        const err = p.querySelector('#n-link-err');
        err.hidden = true;
        const m = /conectar=([A-Za-z0-9_\-]+)/.exec(p.querySelector('#n-link').value.trim());
        let c = null;
        if (m) { try { c = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))))); } catch (e) { c = null; } }
        if (!c || !c.u || !c.k) { err.textContent = 'Ese no parece un link de invitación. Pedile al administrador que te lo mande de nuevo y pegalo completo.'; err.hidden = false; return; }
        await probarYGuardar(String(c.u).replace(/\/+$/, ''), String(c.k), err);
      };
      p.querySelector('#n-conectar').onclick = async () => {
        const u = p.querySelector('#n-url').value.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
        const k = p.querySelector('#n-key').value.trim();
        const err = p.querySelector('#n-err');
        err.hidden = true;
        if (!/^https?:\/\/.+/.test(u) || !k) { err.textContent = 'Completá la Project URL y la Publishable key.'; err.hidden = false; return; }
        if (/^sb_secret_/i.test(k) || /service_role/.test((() => { try { return atob(k.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')); } catch (e) { return ''; } })())) {
          err.textContent = 'Esa es la clave secreta y no tiene que ir en la app. Copiá la Publishable key (empieza con sb_publishable_).'; err.hidden = false; return;
        }
        try {
          const r = await fetch(u + '/auth/v1/settings', { headers: { apikey: k } });
          if (!r.ok) throw new Error('La base respondió ' + r.status + '. Revisá que la URL y la key sean del mismo proyecto.');
        } catch (e) {
          err.textContent = 'No pude conectar: ' + (e.message || e); err.hidden = false; return;
        }
        localStorage.setItem(LS_CONEXION, JSON.stringify({ url: u, key: k }));
        location.reload();
      };
    },

    pantallaLogin(modo = 'entrar', aviso = '') {
      const titulos = { entrar: 'Ingresar', crear: 'Crear mi cuenta', olvido: 'Recuperar contraseña' };
      const p = this.pantalla(`
        <h2 class="nube-h">${titulos[modo]}</h2>
        ${aviso ? '<div class="nube-aviso">' + aviso + '</div>' : ''}
        ${modo === 'crear' ? '<p class="nube-txt">Usá el mismo email que te habilitó el administrador.</p>' : ''}
        <form id="n-form">
          ${modo === 'crear' ? '<div class="form-group"><label>Tu nombre</label><input id="n-nombre" autocomplete="name"></div>' : ''}
          <div class="form-group"><label>Email</label><input id="n-email" type="email" autocomplete="email" required></div>
          ${modo !== 'olvido' ? '<div class="form-group" style="margin-top:10px"><label>Contraseña</label><input id="n-clave" type="password" autocomplete="' + (modo === 'crear' ? 'new-password' : 'current-password') + '" minlength="6" required></div>' : ''}
          <div class="nube-error" id="n-err" hidden></div>
          <button class="btn btn-primary nube-ancho" type="submit" id="n-enviar" style="margin-top:14px">${modo === 'entrar' ? 'Ingresar' : modo === 'crear' ? 'Crear cuenta' : 'Mandarme el link'}</button>
        </form>
        <div class="nube-links">
          ${modo !== 'entrar' ? '<button data-modo="entrar">Ya tengo cuenta</button>' : '<button data-modo="crear">Crear cuenta</button>'}
          ${modo !== 'olvido' ? '<button data-modo="olvido">Olvidé mi contraseña</button>' : ''}
          <button data-modo="conexion">Cambiar conexión</button>
        </div>
      `);
      p.querySelectorAll('[data-modo]').forEach(b => b.onclick = () => b.dataset.modo === 'conexion' ? this.pantallaConexion() : this.pantallaLogin(b.dataset.modo));
      p.querySelector('#n-form').onsubmit = async (ev) => {
        ev.preventDefault();
        const email = p.querySelector('#n-email').value.trim().toLowerCase();
        const claveEl = p.querySelector('#n-clave');
        const clave = claveEl ? claveEl.value : '';
        const err = p.querySelector('#n-err');
        const btn = p.querySelector('#n-enviar');
        err.hidden = true; btn.disabled = true;
        try {
          if (modo === 'entrar') {
            const { data, error } = await this.sb.auth.signInWithPassword({ email, password: clave });
            if (error) throw error;
            this.sesion = data.session;
            return this.despuesDeLogin();
          }
          if (modo === 'crear') {
            const nombre = p.querySelector('#n-nombre').value.trim();
            const { data, error } = await this.sb.auth.signUp({ email, password: clave, options: { data: { nombre }, emailRedirectTo: this.urlApp() } });
            if (error) throw error;
            if (nombre) localStorage.setItem('fh_nombre_pendiente', nombre);
            if (data.session) { this.sesion = data.session; return this.despuesDeLogin(); }
            return this.pantallaLogin('entrar', 'Listo. Te mandamos un mail a <strong>' + esc(email) + '</strong>: tocá el link para confirmar la cuenta y después ingresá acá.');
          }
          const { error } = await this.sb.auth.resetPasswordForEmail(email, { redirectTo: this.urlApp() });
          if (error) throw error;
          return this.pantallaLogin('entrar', 'Te mandamos un mail a <strong>' + esc(email) + '</strong> con un link para elegir una contraseña nueva.');
        } catch (e) {
          err.textContent = this.traducirError(e);
          err.hidden = false;
          btn.disabled = false;
        }
      };
    },

    traducirError(e) {
      const m = (e && (e.message || e.error_description)) || String(e);
      if (/Invalid login credentials/i.test(m)) return 'Email o contraseña incorrectos.';
      if (/Email not confirmed/i.test(m)) return 'Todavía no confirmaste el email. Buscá el mail de confirmación (mirá también en spam).';
      if (/already registered|already been registered/i.test(m)) return 'Ese email ya tiene cuenta. Ingresá o recuperá la contraseña.';
      if (/Password should be at least/i.test(m)) return 'La contraseña tiene que tener al menos 6 caracteres.';
      if (/rate limit/i.test(m)) return 'Se mandaron demasiados mails seguidos. Esperá un rato y probá de nuevo.';
      if (/Failed to fetch|NetworkError/i.test(m)) return 'Sin conexión con la base. Revisá internet.';
      return m;
    },

    pantallaNuevaClave() {
      const p = this.pantalla(`
        <h2 class="nube-h">Elegí una contraseña nueva</h2>
        <form id="n-form">
          <div class="form-group"><label>Contraseña nueva</label><input id="n-clave" type="password" minlength="6" autocomplete="new-password" required></div>
          <div class="nube-error" id="n-err" hidden></div>
          <button class="btn btn-primary nube-ancho" type="submit" style="margin-top:14px">Guardar</button>
        </form>`);
      p.querySelector('#n-form').onsubmit = async (ev) => {
        ev.preventDefault();
        const { error } = await this.sb.auth.updateUser({ password: p.querySelector('#n-clave').value });
        if (error) { const err = p.querySelector('#n-err'); err.textContent = this.traducirError(error); err.hidden = false; return; }
        history.replaceState(null, '', location.pathname);
        this.despuesDeLogin();
      };
    },

    pantallaPrimerAdmin() {
      const email = this.sesion && this.sesion.user && this.sesion.user.email;
      const nombreGuardado = localStorage.getItem('fh_nombre_pendiente') || (this.sesion && this.sesion.user && this.sesion.user.user_metadata && this.sesion.user.user_metadata.nombre) || '';
      const p = this.pantalla(`
        <h2 class="nube-h">Sos el primero en entrar</h2>
        <p class="nube-txt">La base está vacía. Si tocás el botón, <strong>${esc(email)}</strong> queda como administrador: vas a poder habilitar a los demás y manejar todo.</p>
        <div class="form-group"><label>Tu nombre</label><input id="n-nombre" value="${esc(nombreGuardado)}"></div>
        <div class="nube-error" id="n-err" hidden></div>
        <button class="btn btn-primary nube-ancho" id="n-reclamar" style="margin-top:14px">Quedar como administrador</button>
        <div class="nube-links"><button id="n-salir">Salir</button></div>`);
      p.querySelector('#n-salir').onclick = () => this.sb.auth.signOut().then(() => location.reload());
      p.querySelector('#n-reclamar').onclick = async () => {
        const { error } = await this.sb.rpc('fh_reclamar_admin', { p_nombre: p.querySelector('#n-nombre').value });
        if (error) { const err = p.querySelector('#n-err'); err.textContent = error.message; err.hidden = false; return; }
        localStorage.removeItem('fh_nombre_pendiente');
        this.despuesDeLogin();
      };
    },

    pantallaSinPermiso(desactivado) {
      const email = this.sesion && this.sesion.user && this.sesion.user.email;
      const p = this.pantalla(`
        <h2 class="nube-h">${desactivado ? 'Tu usuario está desactivado' : 'Falta que te habiliten'}</h2>
        <p class="nube-txt">Tu cuenta <strong>${esc(email)}</strong> existe, pero ${desactivado ? 'un administrador la desactivó' : 'todavía no está en la lista de usuarios'}. Pedile a Fede (o a quien administre) que la agregue en <em>Usuarios</em> con este mismo email, y después tocá <em>Reintentar</em>.</p>
        <button class="btn btn-primary nube-ancho" id="n-reintentar">Reintentar</button>
        <div class="nube-links"><button id="n-salir">Salir y usar otra cuenta</button></div>`);
      p.querySelector('#n-reintentar').onclick = () => this.despuesDeLogin();
      p.querySelector('#n-salir').onclick = () => this.sb.auth.signOut().then(() => location.reload());
    }
  };

  // ============================================================
  // LISTAS DE PRECIOS
  // ============================================================
  // Devuelve las escalas de un producto en una lista (o null si la lista no lo define)
  function escalasDeLista(prod, listaId) {
    if (!prod || !listaId || listaId === MANUAL) return null;
    const lista = ((DB.data && DB.data.listas_precios) || []).find(l => String(l.id) === String(listaId));
    if (!lista) return null;
    const entrada = (lista.precios || []).find(x => x.producto_id === prod.id);
    return entrada && entrada.escalas && entrada.escalas.length ? entrada.escalas : null;
  }
  function precioDeLista(prod, cantidad, listaId) {
    const escalas = escalasDeLista(prod, listaId);
    if (!escalas) return null;
    return precioSegunEscala({ escalas_precio: escalas, precio_base: prod.precio_base }, cantidad);
  }
  function listasVisibles() {
    return ((DB.data && DB.data.listas_precios) || []).filter(l => l.activa !== false);
  }
  function listaPorDefecto() {
    const id = Nube.perfil && Nube.perfil.lista_default;
    if (id && listasVisibles().some(l => String(l.id) === String(id))) return String(id);
    return '';
  }
  function nombreLista(id) {
    if (!id) return 'Precio base del producto';
    if (id === MANUAL) return 'Precio personalizado';
    const l = ((DB.data && DB.data.listas_precios) || []).find(x => String(x.id) === String(id));
    return l ? l.nombre : 'Lista eliminada';
  }
  window.FH_Listas = { escalasDeLista, precioDeLista, listasVisibles, listaPorDefecto, nombreLista, MANUAL };

  App.paginas.listas = {
    render(cont) {
      const listas = (DB.data && DB.data.listas_precios) || [];
      const prods = DB.data.productos.filter(p => p.activo !== false && p.unidad !== 'servicio');
      cont.innerHTML = `
        <div class="page-header">
          <div class="page-header-text">
            <div class="page-title">Listas de precios</div>
            <div class="page-subtitle">Cada uno elige la suya al cotizar. Si una lista no define un producto, se usa el precio base del producto.</div>
          </div>
          <div class="page-header-actions"><button class="btn btn-primary" id="btn-nueva-lista">+ Nueva lista</button></div>
        </div>
        ${listas.length === 0 ? '<div class="table-card"><div class="empty-state"><p>Todavía no hay listas</p><span>Creá una lista por cada forma de vender (por ejemplo: “Rosario mayorista”, “CABA”).</span></div></div>' :
        '<div class="listas-grid">' + listas.map(l => `
          <div class="card lista-card">
            <div class="card-hd" style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <span>${esc(l.nombre)}</span>
              ${l.activa === false ? '<span class="badge badge-inactivo">Inactiva</span>' : ''}
            </div>
            <div class="lista-meta">Para: <strong>${l.para ? esc(Nube.nombreUsuario(l.para)) : 'todos'}</strong>${Nube.miembros.filter(m => String(m.lista_default) === String(l.id)).length ? ' · por defecto de ' + Nube.miembros.filter(m => String(m.lista_default) === String(l.id)).map(m => esc(m.nombre || m.email)).join(', ') : ''}</div>
            ${l.notas ? '<div class="lista-meta">' + esc(l.notas) + '</div>' : ''}
            <table class="lista-tabla"><tbody>
              ${prods.map(p => {
                const e = (l.precios || []).find(x => x.producto_id === p.id);
                const escs = e && e.escalas && e.escalas.length ? e.escalas : null;
                return '<tr><td>' + esc(p.nombre) + '</td><td class="num">' + (escs ? escs.map(s => '<div><span class="text-muted">' + Utils.numero(s.desde) + (s.hasta === null ? '+' : '–' + Utils.numero(s.hasta)) + '</span> $ ' + s.precio + '</div>').join('') : '<span class="text-muted">precio base</span>') + '</td></tr>';
              }).join('')}
            </tbody></table>
            <div class="btn-group" style="margin-top:12px">
              <button class="btn btn-sm" data-editar="${esc(l.id)}">Editar</button>
              <button class="btn btn-sm" data-duplicar="${esc(l.id)}">Duplicar</button>
              <button class="btn btn-sm btn-danger" data-borrar="${esc(l.id)}">Eliminar</button>
            </div>
          </div>`).join('') + '</div>'}
      `;
      document.getElementById('btn-nueva-lista').onclick = () => this.editar(null);
      cont.querySelectorAll('[data-editar]').forEach(b => b.onclick = () => this.editar(b.dataset.editar));
      cont.querySelectorAll('[data-duplicar]').forEach(b => b.onclick = () => {
        const l = listas.find(x => String(x.id) === b.dataset.duplicar);
        const copia = JSON.parse(JSON.stringify(l));
        copia.id = DB.nuevoId('lista'); copia.nombre = l.nombre + ' (copia)';
        DB.data.listas_precios.push(copia); DB.guardar(); App.toast('Lista duplicada'); App.ir('listas');
      });
      cont.querySelectorAll('[data-borrar]').forEach(b => b.onclick = () => {
        const l = listas.find(x => String(x.id) === b.dataset.borrar);
        App.confirmar({
          titulo: 'Eliminar lista', mensaje: '¿Eliminar <strong>' + esc(l.nombre) + '</strong>? Las cotizaciones ya hechas conservan sus precios.',
          botonConfirmar: 'Eliminar',
          onConfirm: () => { DB.data.listas_precios = DB.data.listas_precios.filter(x => x !== l); DB.guardar(); App.toast('Lista eliminada'); App.ir('listas'); }
        });
      });
    },

    editar(id) {
      const existente = id ? DB.data.listas_precios.find(x => String(x.id) === String(id)) : null;
      const l = existente ? JSON.parse(JSON.stringify(existente)) : { nombre: '', para: '', notas: '', activa: true, precios: [] };
      const prods = DB.data.productos.filter(p => p.activo !== false && p.unidad !== 'servicio');
      const form = document.createElement('div');
      const escalasDe = (pid) => { let e = l.precios.find(x => x.producto_id === pid); if (!e) { e = { producto_id: pid, escalas: [] }; l.precios.push(e); } return e.escalas; };
      const pintarProd = (p) => {
        const escs = escalasDe(p.id);
        const box = form.querySelector('[data-prod="' + p.id + '"] .lp-escalas');
        box.innerHTML = escs.length === 0 ? '<p class="text-muted" style="font-size:12px;font-style:italic">Usa el precio base del producto.</p>' :
          escs.map((s, i) => `<div class="lp-fila">
            <input type="number" min="0" data-i="${i}" data-f="desde" value="${s.desde}" placeholder="Desde">
            <input type="number" min="0" data-i="${i}" data-f="hasta" value="${s.hasta === null ? '' : s.hasta}" placeholder="∞">
            <input type="number" min="0" step="0.01" data-i="${i}" data-f="precio" value="${s.precio}" placeholder="$">
            <button type="button" class="remove-line-btn" data-quitar="${i}">×</button></div>`).join('');
        box.querySelectorAll('input').forEach(inp => inp.oninput = () => {
          const s = escs[parseInt(inp.dataset.i)];
          const v = inp.value.trim();
          s[inp.dataset.f] = inp.dataset.f === 'hasta' ? (v === '' ? null : parseFloat(v)) : (parseFloat(v) || 0);
        });
        box.querySelectorAll('[data-quitar]').forEach(b => b.onclick = () => { escs.splice(parseInt(b.dataset.quitar), 1); pintarProd(p); });
      };
      form.innerHTML = `
        <div class="form-grid">
          <div class="form-group"><label class="req">Nombre</label><input id="lp-nombre" value="${esc(l.nombre)}" placeholder="Ej: Rosario mayorista"></div>
          <div class="form-group"><label>Para</label><select id="lp-para"><option value="">Todos</option>${Nube.miembros.map(m => '<option value="' + esc(m.email) + '"' + (l.para === m.email ? ' selected' : '') + '>' + esc(m.nombre || m.email) + '</option>').join('')}</select></div>
        </div>
        <div class="form-grid full"><div class="form-group"><label>Notas</label><input id="lp-notas" value="${esc(l.notas || '')}" placeholder="Ej: precios sin IVA, mínimo 5.000 u."></div></div>
        <label class="switch ${l.activa !== false ? 'on' : ''}" id="lp-activa" style="margin-bottom:1rem"><span class="switch-track"><span class="switch-thumb"></span></span><span class="switch-label">Lista activa</span></label>
        <div class="form-section-title">Precios por volumen</div>
        <p class="text-muted" style="font-size:11px;margin-bottom:10px">Desde · Hasta (vacío = sin tope) · Precio por unidad.</p>
        ${prods.map(p => `<div class="lp-prod" data-prod="${p.id}">
          <div class="lp-prod-hd"><strong>${esc(p.nombre)}</strong>
            <span><button type="button" class="add-line-btn" data-copiar="${p.id}" style="display:inline;margin:0 10px 0 0">Copiar del producto</button><button type="button" class="add-line-btn" data-agregar="${p.id}" style="display:inline;margin:0">+ Escala</button></span></div>
          <div class="lp-escalas"></div></div>`).join('')}
      `;
      App.modal({
        titulo: existente ? 'Editar lista' : 'Nueva lista de precios', contenido: form, ancho: '680px',
        acciones: [{ texto: 'Cancelar' }, {
          texto: 'Guardar', clase: 'btn-primary', onClick: () => {
            l.nombre = form.querySelector('#lp-nombre').value.trim();
            if (!l.nombre) { App.toast('Poné un nombre', 'error'); return true; }
            l.para = form.querySelector('#lp-para').value;
            l.notas = form.querySelector('#lp-notas').value.trim();
            l.activa = form.querySelector('#lp-activa').classList.contains('on');
            l.precios = l.precios
              .map(e => ({ producto_id: e.producto_id, escalas: e.escalas.filter(s => (parseFloat(s.precio) || 0) > 0).sort((a, b) => a.desde - b.desde) }))
              .filter(e => e.escalas.length);
            l.actualizado_en = Utils.ahora();
            if (existente) Object.assign(existente, l);
            else { l.id = DB.nuevoId('lista'); l.creado_en = Utils.ahora(); l.creado_por = Nube.perfil.email; DB.data.listas_precios.push(l); }
            DB.guardar(); App.toast('Lista guardada'); App.ir('listas');
          }
        }]
      });
      form.querySelector('#lp-activa').onclick = (e) => { e.preventDefault(); e.currentTarget.classList.toggle('on'); };
      prods.forEach(p => pintarProd(p));
      form.querySelectorAll('[data-agregar]').forEach(b => b.onclick = () => {
        const p = prods.find(x => x.id === parseInt(b.dataset.agregar));
        const escs = escalasDe(p.id);
        const ult = escs[escs.length - 1];
        escs.push({ desde: ult ? (ult.hasta === null ? ult.desde + 1 : ult.hasta + 1) : 5000, hasta: null, precio: 0 });
        pintarProd(p);
      });
      form.querySelectorAll('[data-copiar]').forEach(b => b.onclick = () => {
        const p = prods.find(x => x.id === parseInt(b.dataset.copiar));
        const escs = escalasDe(p.id);
        escs.length = 0;
        (p.escalas_precio || []).forEach(s => escs.push(Object.assign({}, s)));
        pintarProd(p);
      });
    }
  };

  // ============================================================
  // USUARIOS Y PERFIL
  // ============================================================
  App.paginas.usuarios = {
    render(cont, params) {
      const yo = Nube.perfil;
      const admin = Nube.esAdmin();
      const listas = listasVisibles();
      const opcLista = (sel) => '<option value="">Precio base del producto</option>' + listas.map(l => '<option value="' + esc(l.id) + '"' + (String(sel) === String(l.id) ? ' selected' : '') + '>' + esc(l.nombre) + '</option>').join('');
      const opcDep = (sel) => '<option value="">—</option>' + DB.data.depositos.map(d => '<option' + (sel === d ? ' selected' : '') + '>' + esc(d) + '</option>').join('');
      cont.innerHTML = `
        <div class="page-header"><div class="page-header-text">
          <div class="page-title">${admin ? 'Usuarios' : 'Mi perfil'}</div>
          <div class="page-subtitle">${admin ? 'Quién puede entrar y con qué lista cotiza cada uno' : 'Tus datos y tu lista de precios por defecto'}</div>
        </div></div>

        <div class="card mb-1" id="perfil-card">
          <div class="card-hd">Mi perfil</div>
          <div class="form-grid three">
            <div class="form-group"><label>Nombre</label><input id="pf-nombre" value="${esc(yo.nombre)}"></div>
            <div class="form-group"><label>Mi lista por defecto</label><select id="pf-lista">${opcLista(yo.lista_default)}</select></div>
            <div class="form-group"><label>Mi depósito</label><select id="pf-dep">${opcDep(yo.deposito_default)}</select></div>
          </div>
          <div class="text-muted" style="font-size:12px;margin-bottom:12px">${esc(yo.email)} · ${yo.rol === 'admin' ? 'Administrador' : 'Socio'}</div>
          <div class="btn-group">
            <button class="btn btn-primary btn-sm" id="pf-guardar">Guardar perfil</button>
            <button class="btn btn-sm" id="pf-clave">Cambiar contraseña</button>
            <button class="btn btn-sm" id="pf-salir">Cerrar sesión</button>
          </div>
        </div>

        ${admin ? `
        <div class="card mb-1">
          <div class="card-hd">Invitar a alguien</div>
          <ol class="nube-pasos" style="margin:0 0 12px 18px">
            <li>Agregalo abajo con <strong>Nuevo usuario</strong> (su email exacto).</li>
            <li>Mandale el link de invitación: abre la app ya conectada a la base.</li>
            <li>Él toca <strong>Crear cuenta</strong> con ese mismo email, confirma el mail que le llega y entra.</li>
          </ol>
          <div class="btn-group"><button class="btn btn-sm" id="us-copiar-link">Copiar link de invitación</button><button class="btn btn-sm" id="us-wa">Mandar por WhatsApp</button></div>
        </div>
        <div class="table-card">
          <div class="toolbar" style="padding:12px 16px 0;justify-content:space-between"><strong style="font-weight:500">Usuarios habilitados</strong><button class="btn btn-primary btn-sm" id="us-nuevo">+ Nuevo usuario</button></div>
          <div class="table-wrap"><table>
            <thead><tr><th>Nombre</th><th>Email</th><th>Rol</th><th>Lista</th><th>Depósito</th><th>Estado</th><th></th></tr></thead>
            <tbody>${Nube.miembros.map(m => `<tr>
              <td class="td-strong">${esc(m.nombre)}</td><td class="td-muted">${esc(m.email)}</td>
              <td>${m.rol === 'admin' ? 'Admin' : 'Socio'}</td><td>${esc(nombreLista(m.lista_default))}</td><td>${esc(m.deposito_default || '—')}</td>
              <td><span class="badge ${m.activo ? 'badge-activo' : 'badge-inactivo'}">${m.activo ? 'Activo' : 'Inactivo'}</span></td>
              <td><div class="table-actions"><button class="btn btn-sm" data-editar="${esc(m.email)}">Editar</button></div></td></tr>`).join('')}</tbody>
          </table></div>
        </div>` : ''}
      `;
      document.getElementById('pf-guardar').onclick = async () => {
        const { data, error } = await Nube.sb.rpc('fh_actualizar_mi_perfil', {
          p_nombre: document.getElementById('pf-nombre').value, p_lista: document.getElementById('pf-lista').value || null, p_deposito: document.getElementById('pf-dep').value || null
        });
        if (error) { App.toast(error.message, 'error'); return; }
        Nube.perfil = data; await Nube.cargarMiembros(); App.toast('Perfil guardado'); App.ir('usuarios');
      };
      document.getElementById('pf-clave').onclick = () => {
        App.modal({
          titulo: 'Cambiar contraseña', contenido: '<div class="form-group"><label>Contraseña nueva</label><input id="pf-nueva" type="password" minlength="6" autocomplete="new-password"></div>',
          acciones: [{ texto: 'Cancelar' }, { texto: 'Guardar', clase: 'btn-primary', onClick: async () => {
            const v = document.getElementById('pf-nueva').value;
            if (v.length < 6) { App.toast('Mínimo 6 caracteres', 'error'); return true; }
            const { error } = await Nube.sb.auth.updateUser({ password: v });
            if (error) { App.toast(Nube.traducirError(error), 'error'); return true; }
            App.toast('Contraseña cambiada');
          } }]
        });
      };
      document.getElementById('pf-salir').onclick = () => Nube.salir();
      if (!admin) return;
      const link = Nube.linkInvitacion();
      document.getElementById('us-copiar-link').onclick = async () => {
        try { await navigator.clipboard.writeText(link); App.toast('Link copiado'); } catch (e) { prompt('Copiá el link:', link); }
      };
      document.getElementById('us-wa').onclick = () => {
        window.open('https://wa.me/?text=' + encodeURIComponent('Te paso la app de Fresh Hands. Abrila desde el celu, tocá "Crear cuenta" con tu email y después instalala: ' + link), '_blank');
      };
      document.getElementById('us-nuevo').onclick = () => this.editar(null);
      cont.querySelectorAll('[data-editar]').forEach(b => b.onclick = () => this.editar(b.dataset.editar));
    },

    editar(email) {
      const m = email ? Nube.miembros.find(x => x.email === email) : { email: '', nombre: '', rol: 'socio', lista_default: '', deposito_default: '', activo: true };
      const esYo = email && email === Nube.perfil.email;
      const listas = listasVisibles();
      const form = document.createElement('div');
      form.innerHTML = `
        <div class="form-grid">
          <div class="form-group"><label class="req">Email</label><input id="um-email" type="email" value="${esc(m.email)}" ${email ? 'disabled' : ''}></div>
          <div class="form-group"><label>Nombre</label><input id="um-nombre" value="${esc(m.nombre)}"></div>
        </div>
        <div class="form-grid three">
          <div class="form-group"><label>Rol</label><select id="um-rol" ${esYo ? 'disabled' : ''}><option value="socio"${m.rol === 'socio' ? ' selected' : ''}>Socio</option><option value="admin"${m.rol === 'admin' ? ' selected' : ''}>Administrador</option></select></div>
          <div class="form-group"><label>Lista por defecto</label><select id="um-lista"><option value="">Precio base del producto</option>${listas.map(l => '<option value="' + esc(l.id) + '"' + (String(m.lista_default) === String(l.id) ? ' selected' : '') + '>' + esc(l.nombre) + '</option>').join('')}</select></div>
          <div class="form-group"><label>Depósito</label><select id="um-dep"><option value="">—</option>${DB.data.depositos.map(d => '<option' + (m.deposito_default === d ? ' selected' : '') + '>' + esc(d) + '</option>').join('')}</select></div>
        </div>
        <label class="switch ${m.activo ? 'on' : ''}" id="um-activo"><span class="switch-track"><span class="switch-thumb"></span></span><span class="switch-label">Puede entrar</span></label>
        <p class="text-muted" style="font-size:11px;margin-top:10px">Socio: usa todo el sistema. Administrador: además maneja usuarios, importa backups y borra datos.</p>`;
      const acciones = [{ texto: 'Cancelar' }];
      if (email && !esYo) acciones.push({ texto: 'Quitar', clase: 'btn-danger', onClick: async () => {
        const { error } = await Nube.sb.from('fh_miembros').delete().eq('email', email);
        if (error) { App.toast(error.message, 'error'); return true; }
        await Nube.cargarMiembros(); App.toast('Usuario quitado'); App.ir('usuarios');
      } });
      acciones.push({ texto: 'Guardar', clase: 'btn-primary', onClick: async () => {
        const fila = {
          email: (form.querySelector('#um-email').value || '').trim().toLowerCase(),
          nombre: form.querySelector('#um-nombre').value.trim(),
          rol: form.querySelector('#um-rol').value,
          lista_default: form.querySelector('#um-lista').value || null,
          deposito_default: form.querySelector('#um-dep').value || null,
          activo: esYo ? true : form.querySelector('#um-activo').classList.contains('on')
        };
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fila.email)) { App.toast('Email inválido', 'error'); return true; }
        if (esYo) fila.rol = 'admin';
        const q = email ? Nube.sb.from('fh_miembros').update(fila).eq('email', email) : Nube.sb.from('fh_miembros').insert(fila);
        const { error } = await q;
        if (error) { App.toast(/duplicate/i.test(error.message) ? 'Ese email ya está habilitado' : error.message, 'error'); return true; }
        await Nube.cargarMiembros(); App.toast('Usuario guardado'); App.ir('usuarios');
      } });
      App.modal({ titulo: email ? 'Editar usuario' : 'Nuevo usuario', contenido: form, acciones, ancho: '620px' });
      form.querySelector('#um-activo').onclick = (e) => { e.preventDefault(); if (!esYo) e.currentTarget.classList.toggle('on'); };
    }
  };

  // ============================================================
  // DATOS DE PRUEBA
  // ============================================================
  const Demo = {
    cargar() {
      const d = DB.data;
      const ahora = Utils.ahora();
      const nuevoCliente = (nombre, extra) => {
        const c = Object.assign({ id: DB.nuevoId('cliente'), nombre: nombre + ' (prueba)', razon_social: '', cuit: '', telefono: '', email: '', direccion: '', localidad: '', provincia: '', rubro: 'Gastronomía', activo: true, creado_en: ahora, notas: 'Cliente de prueba' }, extra || {});
        d.clientes.push(c); return c;
      };
      const c1 = nuevoCliente('Hamburguesería Demo', { localidad: 'Rosario', provincia: 'Santa Fe' });
      nuevoCliente('Café Demo', { localidad: 'CABA', provincia: 'Buenos Aires' });
      nuevoCliente('Hotel Demo', { localidad: 'Córdoba', provincia: 'Córdoba' });
      const prodStd = d.productos.find(p => (p.sku || '').toUpperCase() === 'TH') || d.productos[0];
      const prodPrem = d.productos.find(p => (p.sku || '').toUpperCase() === 'THP') || d.productos[1];
      try {
        Negocio.moverStock(prodStd.id, d.depositos[0], 12000, 'ingreso', 'Prueba', 'Stock inicial de prueba');
        Negocio.moverStock(prodStd.id, d.depositos[1] || d.depositos[0], 8000, 'ingreso', 'Prueba', 'Stock inicial de prueba');
        Negocio.moverStock(prodPrem.id, d.depositos[0], 5000, 'ingreso', 'Prueba', 'Stock inicial de prueba');
      } catch (e) { console.warn(e); }
      const lista = (nombre, precios) => {
        const l = { id: DB.nuevoId('lista'), nombre: nombre + ' (prueba)', para: '', notas: 'Lista de ejemplo', activa: true, precios, creado_en: ahora, creado_por: Nube.perfil.email };
        d.listas_precios.push(l); return l;
      };
      const l1 = lista('Rosario', [
        { producto_id: prodStd.id, escalas: [{ desde: 5000, hasta: 24999, precio: 90 }, { desde: 25000, hasta: 49999, precio: 80 }, { desde: 50000, hasta: null, precio: 75 }] },
        { producto_id: prodPrem.id, escalas: [{ desde: 5000, hasta: 24999, precio: 100 }, { desde: 25000, hasta: 49999, precio: 90 }, { desde: 50000, hasta: null, precio: 85 }] }
      ]);
      lista('CABA', [
        { producto_id: prodStd.id, escalas: [{ desde: 1, hasta: 9999, precio: 95 }, { desde: 10000, hasta: null, precio: 85 }] }
      ]);
      const items = [{ id: 'demo1', producto_id: prodStd.id, descripcion: prodStd.descripcion || '', cantidad: 10000, precio_unitario: precioDeLista(prodStd, 10000, l1.id), descuento_pct: 0, subtotal: 0 }];
      const t = Negocio.calcularTotales(items, 0, false, 21);
      d.cotizaciones.push({
        id: DB.nuevoId('cotizacion'), numero: DB.siguienteNumero('cotizacion'), fecha: Utils.hoy(), cliente_id: c1.id, direccion_entrega: '', estado: 'Borrador',
        escenario_precio: 'prorrateado', lista_id: String(l1.id), lista_nombre: l1.nombre, items, logistica: 0, iva_activo: false, iva_porcentaje: 21,
        subtotal: t.subtotal_items, descuentos: t.descuentos, neto: t.neto, iva_monto: t.iva_monto, total: t.total,
        condiciones_pago: 'Pago contra entrega', plazo_entrega: '', validez: '15 días', fecha_validez: Utils.sumarDias(Utils.hoy(), 15),
        notas_cliente: '', notas_internas: 'Cotización de prueba', creado_en: ahora, actualizado_en: ahora, creado_por: Nube.perfil.email
      });
      DB.guardar();
    }
  };

  window.Nube = Nube;
  window.FH_Sync = Sync;
  window.FH_Interno = { canon, aFilas, deFilas };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => Nube.arrancar());
  else Nube.arrancar();
})();
