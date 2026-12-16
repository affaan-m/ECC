/*
 * Panel administrativo privado.
 * El acceso real a los datos lo controla Supabase (RLS): aunque alguien
 * abra esta página, sin una cuenta registrada en `administradores` la
 * base de datos no devuelve ninguna respuesta individual.
 */
(function () {
  'use strict';

  const DB = window.MAOS_DB;
  const E = window.MAOS_ENCUESTA;
  const G = window.MAOS_GRAFICAS;
  const A = window.MAOS_ANALISIS;
  const esc = G.esc;
  const $ = function (s, r) { return (r || document).querySelector(s); };
  const $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  const CERRADAS = E.PREGUNTAS.filter(function (p) { return p.tipo !== 'abierta'; });
  const POR_PAGINA = 25;
  const XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';

  const estado = {
    filas: [],
    filtradas: [],
    pagina: 0,
    textos: {},
    config: null,
    detalle: null
  };

  // ---------------- Vistas ----------------
  function mostrarVista(id) {
    ['vista-login', 'vista-sin-permiso', 'vista-config', 'vista-panel'].forEach(function (v) {
      $('#' + v).hidden = v !== id;
    });
  }

  function fechaLocal(iso) {
    return new Date(iso).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function claveDia(iso) {
    const d = new Date(iso);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function parrafos(t) {
    return String(t || '').split(/\n{2,}/).map(function (p) { return '<p>' + esc(p.trim()).replace(/\n/g, '<br>') + '</p>'; }).join('');
  }

  // ---------------- Autenticación ----------------
  async function verificarSesion() {
    const r = await DB.cliente.auth.getSession();
    const sesion = r.data && r.data.session;
    if (!sesion) {
      $('#admin-usuario').hidden = true;
      mostrarVista('vista-login');
      return;
    }
    $('#usuario-correo').textContent = sesion.user.email || '';
    $('#admin-usuario').hidden = false;
    const adm = await DB.cliente.rpc('es_admin');
    if (adm.error || adm.data !== true) {
      $('#sin-permiso-correo').textContent = sesion.user.email || '';
      mostrarVista('vista-sin-permiso');
      return;
    }
    mostrarVista('vista-panel');
    await cargarTodo();
  }

  async function entrar(ev) {
    ev.preventDefault();
    const correo = $('#login-correo').value.trim();
    const clave = $('#login-clave').value;
    const error = $('#login-error');
    error.textContent = '';
    if (!correo || !clave) { error.textContent = 'Escribe tu correo y contraseña.'; return; }
    const boton = $('#btn-entrar');
    boton.disabled = true;
    boton.textContent = 'Verificando…';
    const r = await DB.cliente.auth.signInWithPassword({ email: correo, password: clave });
    boton.disabled = false;
    boton.textContent = 'Iniciar sesión';
    if (r.error) {
      error.textContent = 'No fue posible iniciar sesión. Verifica tus datos.';
      return;
    }
    $('#login-clave').value = '';
    await verificarSesion();
  }

  async function salir() {
    await DB.cliente.auth.signOut();
    estado.filas = [];
    estado.filtradas = [];
    $('#admin-usuario').hidden = true;
    mostrarVista('vista-login');
  }

  // ---------------- Carga de datos ----------------
  async function cargarRespuestas() {
    const filas = [];
    const bloque = 1000;
    for (let desde = 0; ; desde += bloque) {
      const r = await DB.cliente.from('respuestas').select('*').order('creado_en', { ascending: true }).range(desde, desde + bloque - 1);
      if (r.error) throw r.error;
      filas.push.apply(filas, r.data);
      if (r.data.length < bloque) break;
    }
    return filas;
  }

  async function cargarTodo() {
    $('#estado-carga').textContent = 'Cargando respuestas…';
    try {
      const [filas, textos, config] = await Promise.all([
        cargarRespuestas(),
        DB.cliente.from('contenido_analisis').select('*'),
        DB.cliente.from('configuracion').select('*').eq('id', 1).maybeSingle()
      ]);
      estado.filas = filas;
      estado.textos = {};
      (textos.data || []).forEach(function (t) { estado.textos[t.clave] = t; });
      estado.config = config.data || { meta_muestra: DB.meta, umbral_resultados: 30, mostrar_resultados: true };
      $('#estado-carga').textContent = 'Datos actualizados: ' + new Date().toLocaleString('es-MX', { dateStyle: 'long', timeStyle: 'short' }) + ' · ' + estado.filas.length + ' respuestas registradas';
      pintarConfig();
      construirEditores();
      aplicarFiltros();
    } catch (e) {
      console.error('[Panel]', e);
      $('#estado-carga').textContent = 'No fue posible cargar las respuestas. Revisa la conexión o tus permisos.';
    }
  }

  // ---------------- Filtros ----------------
  function iniciarFiltros() {
    const sel = $('#f-pregunta');
    CERRADAS.forEach(function (p, i) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = 'P' + (i + 1) + '. ' + p.tituloGrafica;
      sel.appendChild(o);
    });
    sel.addEventListener('change', function () {
      const resp = $('#f-respuesta');
      resp.innerHTML = '';
      const p = CERRADAS.find(function (x) { return x.id === sel.value; });
      if (!p) {
        resp.innerHTML = '<option value="">—</option>';
        resp.disabled = true;
      } else {
        resp.disabled = false;
        resp.innerHTML = '<option value="">Cualquiera</option>' + p.opciones.map(function (o) {
          return '<option value="' + esc(o.clave) + '">' + esc(o.etiqueta) + '</option>';
        }).join('');
      }
      aplicarFiltros();
    });
    ['#f-desde', '#f-hasta', '#f-metodo', '#f-respuesta', '#f-duracion'].forEach(function (s) {
      $(s).addEventListener('change', aplicarFiltros);
    });
    $('#f-duracion').addEventListener('input', aplicarFiltros);
    $('#filtros').addEventListener('reset', function () {
      window.setTimeout(function () {
        $('#f-respuesta').innerHTML = '<option value="">—</option>';
        $('#f-respuesta').disabled = true;
        aplicarFiltros();
      }, 0);
    });
    $('#filtros').addEventListener('submit', function (e) { e.preventDefault(); });
  }

  function filtrosActivos() {
    return {
      desde: $('#f-desde').value,
      hasta: $('#f-hasta').value,
      metodo: $('#f-metodo').value,
      pregunta: $('#f-pregunta').value,
      respuesta: $('#f-respuesta').value,
      duracion: Number($('#f-duracion').value) || 0
    };
  }

  function descripcionFiltros(f) {
    const partes = [];
    if (f.desde) partes.push('desde ' + f.desde);
    if (f.hasta) partes.push('hasta ' + f.hasta);
    if (f.metodo) partes.push('método ' + f.metodo);
    if (f.pregunta && f.respuesta) partes.push(f.pregunta.toUpperCase() + ' = «' + E.etiqueta(f.pregunta, f.respuesta) + '»');
    if (f.duracion) partes.push('duración ≥ ' + f.duracion + ' s');
    return partes.length ? partes.join(' · ') : 'sin filtros';
  }

  function aplicarFiltros() {
    const f = filtrosActivos();
    estado.filtradas = estado.filas.filter(function (r) {
      const dia = claveDia(r.creado_en);
      if (f.desde && dia < f.desde) return false;
      if (f.hasta && dia > f.hasta) return false;
      if (f.metodo && r.metodo !== f.metodo) return false;
      if (f.pregunta && f.respuesta && r[f.pregunta] !== f.respuesta) return false;
      if (f.duracion && ((r.duracion_segundos === null || r.duracion_segundos === undefined) || r.duracion_segundos < f.duracion)) return false;
      return true;
    });
    estado.pagina = 0;
    $('#filtro-resumen').textContent = 'Mostrando ' + estado.filtradas.length + ' de ' + estado.filas.length + ' respuestas (' + descripcionFiltros(f) + ').';
    pintarTodo();
  }

  function pintarTodo() {
    pintarKpis();
    pintarPorDia();
    pintarCruce();
    pintarGraficas();
    pintarTabla();
    pintarAbiertas();
    actualizarLecturasEditores();
  }

  // ---------------- Resumen ----------------
  function mediana(nums) {
    if (!nums.length) return null;
    const s = nums.slice().sort(function (a, b) { return a - b; });
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
  }

  function pintarKpis() {
    const total = estado.filas.length;
    const meta = (estado.config && estado.config.meta_muestra) || DB.meta;
    const f = estado.filtradas;
    const digitales = f.filter(function (r) { return r.metodo === 'digital'; }).length;
    const ultima = estado.filas.length ? fechaLocal(estado.filas[estado.filas.length - 1].creado_en) : '—';
    const med = mediana(f.map(function (r) { return r.duracion_segundos; }).filter(function (v) { return typeof v === 'number'; }));
    const pct = Math.min(100, (total * 100) / meta);
    const kpi = function (titulo, valor, detalle) {
      return '<article class="kpi"><p class="kpi-titulo">' + esc(titulo) + '</p><p class="kpi-valor">' + esc(valor) + '</p>' + (detalle ? '<p class="kpi-detalle">' + detalle + '</p>' : '') + '</article>';
    };
    $('#kpis').innerHTML =
      kpi('Total de encuestas', total.toLocaleString('es-MX'),
        '<span class="avance-barra"><span style="width:' + pct.toFixed(1) + '%"></span></span>' + esc(pct.toFixed(1) + ' % de la meta de ' + meta)) +
      kpi('En la selección filtrada', f.length.toLocaleString('es-MX'), esc(descripcionFiltros(filtrosActivos()))) +
      kpi('Digitales / presenciales', digitales + ' / ' + (f.length - digitales), 'Método de recolección') +
      kpi('Duración mediana', (med === null || med === undefined) ? '—' : (Math.floor(med / 60) + ' min ' + (med % 60) + ' s'), 'Última respuesta: ' + esc(ultima));
  }

  function pintarPorDia() {
    const cont = $('#por-dia');
    const mapa = {};
    estado.filtradas.forEach(function (r) { const k = claveDia(r.creado_en); mapa[k] = (mapa[k] || 0) + 1; });
    const dias = Object.keys(mapa).sort().slice(-14);
    if (!dias.length) { cont.innerHTML = '<p class="pendiente-texto">Sin respuestas en la selección.</p>'; return; }
    const total = estado.filtradas.length;
    const items = dias.map(function (d) { return { etiqueta: new Date(d + 'T12:00:00').toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' }), n: mapa[d], pct: (mapa[d] * 100) / total }; });
    const max = Math.max.apply(null, items.map(function (i) { return i.n; }));
    cont.innerHTML = '<ul class="barras barras-compactas">' + items.map(function (i) {
      return '<li class="barra"><div class="barra-fila"><span class="barra-etiqueta">' + esc(i.etiqueta) + '</span><span class="barra-valor"><strong>' + i.n + '</strong></span></div>' +
        '<div class="barra-pista"><div class="barra-relleno" style="width:' + ((i.n * 100) / max).toFixed(1) + '%;background:#8A5A35"></div></div></li>';
    }).join('') + '</ul>' + (Object.keys(mapa).length > 14 ? '<p class="nota">Se muestran los últimos 14 días con respuestas.</p>' : '');
  }

  function pintarCruce() {
    const p2 = E.PREGUNTAS[1];
    const p8 = E.PREGUNTAS[7];
    const f = estado.filtradas;
    if (!f.length) { $('#cruce').innerHTML = '<p class="pendiente-texto">Sin respuestas en la selección.</p>'; return; }
    let html = '<table class="tabla tabla-cruce"><thead><tr><th scope="col">P2 \\ P8</th>' +
      p8.opciones.map(function (o) { return '<th scope="col">' + esc(o.etiqueta) + '</th>'; }).join('') + '<th scope="col">Total</th></tr></thead><tbody>';
    p2.opciones.forEach(function (o2) {
      const fila = f.filter(function (r) { return r.p2 === o2.clave; });
      html += '<tr><th scope="row">' + esc(o2.etiqueta) + '</th>' + p8.opciones.map(function (o8) {
        const n = fila.filter(function (r) { return r.p8 === o8.clave; }).length;
        return '<td>' + n + (fila.length ? ' <span class="pct">(' + E.formatoPct((n * 100) / fila.length) + ')</span>' : '') + '</td>';
      }).join('') + '<td><strong>' + fila.length + '</strong></td></tr>';
    });
    html += '</tbody></table>';
    $('#cruce').innerHTML = html;
  }

  // ---------------- Estadísticas ----------------
  function definicionGrafica(p, conteos) {
    const d = E.distribucion(p, conteos[p.id] || {});
    const num = E.PREGUNTAS.indexOf(p) + 1;
    return {
      numero: String(num),
      titulo: p.tituloGrafica,
      subtitulo: 'Pregunta ' + num,
      tipo: p.grafica,
      items: d.items,
      total: d.total,
      leyenda: 'Pregunta ' + num + ': «' + p.texto + '» Porcentajes sobre ' + d.total + ' respuestas válidas.'
    };
  }

  function pintarGraficas() {
    const cont = $('#admin-graficas');
    const conteos = A.conteosDesdeFilas(estado.filtradas);
    if (!estado.filtradas.length) {
      cont.innerHTML = '<div class="estado-vacio grafica-ancha"><p class="estado-titulo">No hay respuestas en la selección actual.</p></div>';
      return;
    }
    cont.innerHTML = CERRADAS.map(function (p) { return '<article class="grafica" id="ag-' + p.id + '"></article>'; }).join('') +
      '<article class="grafica grafica-ancha" id="ag-p10"></article>';
    CERRADAS.forEach(function (p) {
      const def = definicionGrafica(p, conteos);
      def.extra = '<div class="grafica-acciones"><button type="button" class="boton-texto" data-png="' + p.id + '">Descargar PNG</button>' +
        '<button type="button" class="boton-texto" data-tabla="' + p.id + '">Descargar tabla (CSV)</button></div>';
      G.render($('#ag-' + p.id), def);
    });
    const terminos = frecuenciaTerminos(estado.filtradas, 2).slice(0, 15);
    const conP10 = estado.filtradas.filter(function (r) { return r.p10 && r.p10.trim().length >= 3; }).length;
    if (terminos.length) {
      G.render($('#ag-p10'), {
        numero: '10', titulo: 'Recomendaciones de los consumidores: términos más frecuentes', tipo: 'barras', total: conP10,
        items: terminos.map(function (t) { return { etiqueta: t.termino, n: t.n, pct: (t.n * 100) / conP10 }; }),
        leyenda: 'Pregunta abierta. Palabras presentes en al menos 2 respuestas; porcentaje de respuestas que las mencionan (no suman 100 %). Revisa los textos completos en la pestaña Recomendaciones.',
        extra: '<div class="grafica-acciones"><button type="button" class="boton-texto" data-png="p10">Descargar PNG</button></div>'
      });
    } else {
      $('#ag-p10').innerHTML = '<h3>Recomendaciones de los consumidores</h3><p class="nota">Respuestas: ' + conP10 + '. Aún no hay términos repetidos; consulta la pestaña Recomendaciones.</p>';
    }
  }

  function definicionP10() {
    const conP10 = estado.filtradas.filter(function (r) { return r.p10 && r.p10.trim().length >= 3; }).length;
    const terminos = frecuenciaTerminos(estado.filtradas, 2).slice(0, 15);
    return {
      titulo: 'Recomendaciones de los consumidores: términos más frecuentes', subtitulo: 'Pregunta 10', tipo: 'barras', total: conP10,
      items: terminos.map(function (t) { return { etiqueta: t.termino, n: t.n, pct: conP10 ? (t.n * 100) / conP10 : 0 }; }),
      leyenda: 'Pregunta abierta. Porcentaje de respuestas que mencionan cada término (no suman 100 %).'
    };
  }

  function descargarGrafica(id) {
    const conteos = A.conteosDesdeFilas(estado.filtradas);
    const def = id === 'p10' ? definicionP10() : definicionGrafica(E.PREGUNTAS.find(function (p) { return p.id === id; }), conteos);
    G.descargarPNG(def, 'maos-grafica-' + id + '.png');
  }

  // ---------------- Tabla de respuestas ----------------
  function pintarTabla() {
    const tabla = $('#tabla-respuestas');
    const f = estado.filtradas.slice().reverse();
    const paginas = Math.max(1, Math.ceil(f.length / POR_PAGINA));
    estado.pagina = Math.min(estado.pagina, paginas - 1);
    const inicio = estado.pagina * POR_PAGINA;
    const visibles = f.slice(inicio, inicio + POR_PAGINA);
    tabla.innerHTML = '<thead><tr><th scope="col">Fecha</th><th scope="col">Método</th>' +
      CERRADAS.map(function (p, i) { return '<th scope="col" title="' + esc(p.texto) + '">P' + (i + 1) + '</th>'; }).join('') +
      '<th scope="col">P10</th></tr></thead><tbody>' +
      (visibles.length ? visibles.map(function (r) {
        return '<tr tabindex="0" data-id="' + esc(r.id) + '"><td>' + esc(fechaLocal(r.creado_en)) + '</td><td>' + esc(r.metodo) + '</td>' +
          CERRADAS.map(function (p) { return '<td>' + esc(E.etiqueta(p.id, r[p.id])) + '</td>'; }).join('') +
          '<td class="celda-texto">' + esc(r.p10) + '</td></tr>';
      }).join('') : '<tr><td colspan="12">Sin respuestas en la selección.</td></tr>') + '</tbody>';
    $('#pag-info').textContent = 'Página ' + (estado.pagina + 1) + ' de ' + paginas;
    $('#pag-anterior').disabled = estado.pagina === 0;
    $('#pag-siguiente').disabled = estado.pagina >= paginas - 1;
  }

  function abrirDetalle(id) {
    const r = estado.filas.find(function (x) { return x.id === id; });
    if (!r) return;
    estado.detalle = r;
    $('#detalle-cuerpo').innerHTML = '<dl class="detalle-lista">' +
      '<div><dt>Fecha</dt><dd>' + esc(fechaLocal(r.creado_en)) + '</dd></div>' +
      '<div><dt>Método</dt><dd>' + esc(r.metodo) + '</dd></div>' +
      '<div><dt>Duración</dt><dd>' + ((r.duracion_segundos === null || r.duracion_segundos === undefined) ? '—' : esc(r.duracion_segundos + ' s')) + '</dd></div>' +
      E.PREGUNTAS.map(function (p, i) {
        let v = p.tipo === 'abierta' ? r[p.id] : E.etiqueta(p.id, r[p.id]);
        if (p.id === 'p3' && r.p3_otro) v += ' — ' + r.p3_otro;
        return '<div><dt>' + (i + 1) + '. ' + esc(p.texto) + '</dt><dd>' + esc(v) + '</dd></div>';
      }).join('') + '</dl>';
    const dlg = $('#detalle');
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  async function borrarDetalle() {
    const r = estado.detalle;
    if (!r) return;
    if (!window.confirm('¿Eliminar definitivamente esta respuesta? Úsalo solo para registros de prueba o inválidos. Esta acción no se puede deshacer.')) return;
    const res = await DB.cliente.from('respuestas').delete().eq('id', r.id);
    if (res.error) { window.alert('No fue posible eliminar la respuesta.'); return; }
    estado.filas = estado.filas.filter(function (x) { return x.id !== r.id; });
    $('#detalle').close();
    aplicarFiltros();
  }

  // ---------------- Pregunta abierta ----------------
  const VACIAS = new Set(('para pero como porque esta este estos estas esto mas muy tiene tienen tener hacer hace sean ser son sus sobre todo todos toda todas ' +
    'cuando donde desde hasta entre tambien solo bien creo pues algo alguna algun cada otra otro otros otras mismo misma asi ellos ellas nada empresa empresas maos ' +
    'local locales ninguna ninguno recomendaria recomiendo recomendacion podria puede pueden deberia deben debe mejor mejorar clientes cliente gente personas persona ' +
    'haya tengan hagan siempre mucho mucha muchos muchas').split(' '));

  function normalizar(t) {
    return String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  }

  function frecuenciaTerminos(filas, minimo) {
    const cuenta = {};
    filas.forEach(function (r) {
      const unicas = new Set(normalizar(r.p10).split(/[^a-zñ]+/).filter(function (w) { return w.length >= 4 && !VACIAS.has(w); }));
      unicas.forEach(function (w) { cuenta[w] = (cuenta[w] || 0) + 1; });
    });
    return Object.keys(cuenta).filter(function (k) { return cuenta[k] >= minimo; })
      .map(function (k) { return { termino: k, n: cuenta[k] }; })
      .sort(function (a, b) { return b.n - a.n || a.termino.localeCompare(b.termino); });
  }

  function pintarAbiertas() {
    const q = normalizar($('#buscar-p10').value.trim());
    const lista = estado.filtradas.filter(function (r) { return !q || normalizar(r.p10).indexOf(q) !== -1; }).slice().reverse();
    const terminos = frecuenciaTerminos(estado.filtradas, 2).slice(0, 25);
    $('#terminos-p10').innerHTML = terminos.length
      ? '<p class="nota">Términos frecuentes (selecciona uno para filtrar):</p>' + terminos.map(function (t) {
        return '<button type="button" class="chip" data-termino="' + esc(t.termino) + '">' + esc(t.termino) + ' <span>' + t.n + '</span></button>';
      }).join('')
      : '';
    $('#lista-p10').innerHTML = lista.length ? lista.map(function (r) {
      return '<li><p>' + esc(r.p10) + '</p><p class="abierta-meta">' + esc(fechaLocal(r.creado_en)) + ' · ' + esc(r.metodo) +
        ' · Conoce MAOS: ' + esc(E.etiqueta('p2', r.p2)) + ' · Contrataría: ' + esc(E.etiqueta('p8', r.p8)) + '</p></li>';
    }).join('') : '<li class="pendiente-texto">Sin recomendaciones que coincidan.</li>';
  }

  // ---------------- Exportación ----------------
  function filaExport(r) {
    const o = { 'Fecha': fechaLocal(r.creado_en), 'Fecha ISO': r.creado_en, 'Método': r.metodo, 'Duración (s)': (r.duracion_segundos === null || r.duracion_segundos === undefined) ? '' : r.duracion_segundos };
    E.PREGUNTAS.forEach(function (p, i) {
      o['P' + (i + 1) + '. ' + p.texto] = p.tipo === 'abierta' ? r[p.id] : E.etiqueta(p.id, r[p.id]);
      if (p.id === 'p3') o['P3. Otro (especificar)'] = r.p3_otro || '';
    });
    return o;
  }

  function aCSV(objetos) {
    if (!objetos.length) return '';
    const cols = Object.keys(objetos[0]);
    const celda = function (v) {
      let s = (v === null || v === undefined) ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // evita inyección de fórmulas en Excel
      return '"' + s.replace(/"/g, '""') + '"';
    };
    return [cols.map(celda).join(',')].concat(objetos.map(function (o) { return cols.map(function (c) { return celda(o[c]); }).join(','); })).join('\r\n');
  }

  function descargarTexto(texto, nombre, tipo) {
    const blob = new Blob([String.fromCharCode(0xFEFF) + texto], { type: tipo || 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nombre;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function sello() { return new Date().toISOString().slice(0, 10); }

  function avisoExport(msg) { $('#export-estado').textContent = msg; }

  function exigirDatos() {
    if (!estado.filtradas.length) { avisoExport('No hay respuestas en la selección para exportar.'); return false; }
    return true;
  }

  function frecuencias() {
    const conteos = A.conteosDesdeFilas(estado.filtradas);
    const filas = [];
    CERRADAS.forEach(function (p) {
      const d = E.distribucion(p, conteos[p.id] || {});
      const num = E.PREGUNTAS.indexOf(p) + 1;
      p.opciones.forEach(function (o) {
        const it = d.items.find(function (x) { return x.clave === o.clave; });
        filas.push({ 'Pregunta': 'P' + num, 'Texto de la pregunta': p.texto, 'Opción': o.etiqueta, 'Frecuencia': it.n, 'Porcentaje': d.total ? Number(it.pct.toFixed(2)) : 0, 'Respuestas válidas': d.total });
      });
    });
    return filas;
  }

  function exportarCSV() {
    if (!exigirDatos()) return;
    descargarTexto(aCSV(estado.filtradas.map(filaExport)), 'maos-respuestas-' + sello() + '.csv');
    avisoExport('Se descargó el archivo CSV con ' + estado.filtradas.length + ' respuestas.');
  }

  function exportarFrecuencias() {
    if (!exigirDatos()) return;
    descargarTexto(aCSV(frecuencias()), 'maos-frecuencias-' + sello() + '.csv');
    avisoExport('Se descargaron las tablas de frecuencia.');
  }

  function cargarScript(src) {
    return new Promise(function (ok, falla) {
      if (window.XLSX) { ok(); return; }
      const s = document.createElement('script');
      s.src = src;
      s.onload = function () { ok(); };
      s.onerror = function () { falla(new Error('No se pudo cargar ' + src)); };
      document.head.appendChild(s);
    });
  }

  async function exportarXLSX() {
    if (!exigirDatos()) return;
    avisoExport('Preparando libro de Excel…');
    try {
      await cargarScript(XLSX_URL);
      const X = window.XLSX;
      const libro = X.utils.book_new();
      X.utils.book_append_sheet(libro, X.utils.json_to_sheet(estado.filtradas.map(filaExport)), 'Respuestas');
      X.utils.book_append_sheet(libro, X.utils.json_to_sheet(frecuencias()), 'Frecuencias');
      X.utils.book_append_sheet(libro, X.utils.json_to_sheet(estado.filtradas.map(function (r) {
        return { 'Fecha': fechaLocal(r.creado_en), 'Recomendación (P10)': r.p10, 'Conoce MAOS (P2)': E.etiqueta('p2', r.p2), 'Contrataría (P8)': E.etiqueta('p8', r.p8) };
      })), 'Recomendaciones P10');
      X.utils.book_append_sheet(libro, X.utils.json_to_sheet([
        { 'Dato': 'Fecha de exportación', 'Valor': new Date().toLocaleString('es-MX') },
        { 'Dato': 'Filtros', 'Valor': descripcionFiltros(filtrosActivos()) },
        { 'Dato': 'Respuestas exportadas', 'Valor': estado.filtradas.length },
        { 'Dato': 'Total registrado', 'Valor': estado.filas.length }
      ]), 'Ficha');
      X.writeFile(libro, 'maos-encuesta-' + sello() + '.xlsx');
      avisoExport('Se descargó el libro de Excel.');
    } catch (e) {
      console.error('[Excel]', e);
      avisoExport('No se pudo generar el archivo .xlsx (sin conexión a la librería). Usa la exportación CSV, que Excel abre directamente.');
    }
  }

  function exportarP10() {
    const filas = estado.filtradas.filter(function (r) { return r.p10; }).map(function (r) {
      return { 'Fecha': fechaLocal(r.creado_en), 'Método': r.metodo, 'Recomendación': r.p10, 'Conoce MAOS (P2)': E.etiqueta('p2', r.p2), 'Contrataría (P8)': E.etiqueta('p8', r.p8) };
    });
    if (!filas.length) return;
    descargarTexto(aCSV(filas), 'maos-recomendaciones-' + sello() + '.csv');
  }

  async function descargarTodasPNG() {
    if (!exigirDatos()) return;
    const ids = CERRADAS.map(function (p) { return p.id; }).concat(['p10']);
    for (let i = 0; i < ids.length; i++) {
      descargarGrafica(ids[i]);
      await new Promise(function (ok) { window.setTimeout(ok, 350); });
    }
    avisoExport('Se descargaron ' + ids.length + ' gráficas en PNG.');
  }

  function imprimirInforme() {
    if (!exigirDatos()) return;
    const conteos = A.conteosDesdeFilas(estado.filtradas);
    const lect = A.lecturas(conteos);
    let html = '<h1>Investigación de opinión pública sobre MAOS</h1>' +
      '<p>Muebles y Asociados Ortiz Serrano · Culiacán, Sinaloa, México</p>' +
      '<p><strong>Respuestas analizadas:</strong> ' + estado.filtradas.length + ' (total registrado: ' + estado.filas.length + ') · <strong>Filtros:</strong> ' + esc(descripcionFiltros(filtrosActivos())) +
      ' · <strong>Fecha de corte:</strong> ' + esc(new Date().toLocaleString('es-MX', { dateStyle: 'long', timeStyle: 'short' })) + '</p>';
    if (estado.textos.muestreo && estado.textos.muestreo.texto) html += '<h2>Selección de participantes</h2>' + parrafos(estado.textos.muestreo.texto);
    html += '<h2>Tablas de frecuencia</h2>';
    CERRADAS.forEach(function (p) {
      const d = E.distribucion(p, conteos[p.id] || {});
      const num = E.PREGUNTAS.indexOf(p) + 1;
      html += '<h3>P' + num + '. ' + esc(p.texto) + '</h3><table class="tabla"><thead><tr><th>Opción</th><th>Frecuencia</th><th>Porcentaje</th></tr></thead><tbody>' +
        d.items.map(function (i) { return '<tr><td>' + esc(i.etiqueta) + '</td><td>' + i.n + '</td><td>' + E.formatoPct(i.pct) + '</td></tr>'; }).join('') +
        '<tr><th>Total válidas</th><th>' + d.total + '</th><th>100 %</th></tr></tbody></table>';
      if (estado.textos[p.id] && estado.textos[p.id].texto) html += '<div class="interpretacion">' + parrafos(estado.textos[p.id].texto) + '</div>';
    });
    html += '<h2>Lectura descriptiva</h2>';
    A.EJES.forEach(function (eje) {
      html += '<h3>' + esc(eje.titulo) + '</h3><ul>' + lect[eje.clave].map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul>';
      if (estado.textos[eje.clave] && estado.textos[eje.clave].texto) html += parrafos(estado.textos[eje.clave].texto);
    });
    if (estado.textos.conclusiones && estado.textos.conclusiones.texto) html += '<h2>Conclusiones</h2>' + parrafos(estado.textos.conclusiones.texto);
    if (estado.textos.propuestas && estado.textos.propuestas.texto) html += '<h2>Propuestas de Relaciones Públicas</h2>' + parrafos(estado.textos.propuestas.texto);
    html += '<p class="nota">' + esc(A.nota(estado.filtradas.length)) + '</p>';
    $('#informe').innerHTML = html;
    window.print();
  }

  // ---------------- Editores de análisis ----------------
  const EDITORES = [
    { clave: 'muestreo', titulo: 'Selección de participantes (metodología)', ayuda: 'Describe el procedimiento realmente utilizado (p. ej., muestreo por conveniencia, lugares y fechas de aplicación).' }
  ].concat(A.EJES.map(function (e) { return { clave: e.clave, titulo: 'Eje: ' + e.titulo, eje: true }; }))
    .concat(E.PREGUNTAS.map(function (p, i) { return { clave: p.id, titulo: 'Pregunta ' + (i + 1) + ': ' + p.tituloGrafica }; }))
    .concat([
      { clave: 'conclusiones', titulo: 'Conclusiones de la investigación' },
      { clave: 'propuestas', titulo: 'Propuestas de Relaciones Públicas' }
    ]);

  function construirEditores() {
    $('#editores').innerHTML = EDITORES.map(function (ed) {
      const t = estado.textos[ed.clave] || { texto: '', publicado: false };
      return '<article class="admin-tarjeta editor" data-clave="' + ed.clave + '">' +
        '<h2>' + esc(ed.titulo) + '</h2>' +
        (ed.ayuda ? '<p class="nota">' + esc(ed.ayuda) + '</p>' : '') +
        (ed.eje ? '<div class="lectura-apoyo" data-lectura="' + ed.clave + '"></div>' : '') +
        '<label class="sr" for="ed-' + ed.clave + '">' + esc(ed.titulo) + '</label>' +
        '<textarea id="ed-' + ed.clave + '" rows="5" maxlength="8000">' + esc(t.texto) + '</textarea>' +
        '<div class="editor-pie"><label class="casilla"><input type="checkbox"' + (t.publicado ? ' checked' : '') + '> Publicado en el sitio</label>' +
        '<button type="button" class="boton boton-chico" data-guardar="' + ed.clave + '">Guardar</button>' +
        '<span class="nota editor-estado" aria-live="polite">' + (t.actualizado_en ? 'Guardado: ' + esc(fechaLocal(t.actualizado_en)) : '') + '</span></div></article>';
    }).join('');
    actualizarLecturasEditores();
  }

  function actualizarLecturasEditores() {
    const conteos = estado.filtradas.length ? A.conteosDesdeFilas(estado.filtradas) : null;
    const lect = conteos ? A.lecturas(conteos) : null;
    $$('[data-lectura]').forEach(function (el) {
      el.innerHTML = lect
        ? '<p class="nota"><strong>Lectura automática (selección actual):</strong></p><ul class="lectura">' + lect[el.dataset.lectura].map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul>'
        : '<p class="nota">La lectura automática aparecerá cuando existan respuestas.</p>';
    });
  }

  async function guardarTexto(clave) {
    const tarjeta = $('.editor[data-clave="' + clave + '"]');
    const texto = $('textarea', tarjeta).value;
    const publicado = $('input[type=checkbox]', tarjeta).checked;
    const est = $('.editor-estado', tarjeta);
    est.textContent = 'Guardando…';
    const r = await DB.cliente.from('contenido_analisis')
      .upsert({ clave: clave, texto: texto, publicado: publicado, actualizado_en: new Date().toISOString() }, { onConflict: 'clave' })
      .select().maybeSingle();
    if (r.error) { est.textContent = 'No se pudo guardar.'; console.error('[Análisis]', r.error); return; }
    estado.textos[clave] = r.data || { clave: clave, texto: texto, publicado: publicado };
    est.textContent = 'Guardado: ' + fechaLocal(new Date().toISOString()) + (publicado ? ' · publicado' : ' · borrador');
  }

  // ---------------- Configuración ----------------
  function pintarConfig() {
    const c = estado.config;
    $('#c-meta').value = c.meta_muestra;
    $('#c-umbral').value = c.umbral_resultados;
    $('#c-mostrar').checked = Boolean(c.mostrar_resultados);
  }

  async function guardarConfig(ev) {
    ev.preventDefault();
    const meta = Number($('#c-meta').value);
    const umbral = Number($('#c-umbral').value);
    const est = $('#config-estado');
    if (!(meta >= 1) || !(umbral >= 1)) { est.textContent = 'Revisa los valores numéricos.'; return; }
    const cambios = { meta_muestra: meta, umbral_resultados: umbral, mostrar_resultados: $('#c-mostrar').checked, actualizado_en: new Date().toISOString() };
    const r = await DB.cliente.from('configuracion').update(cambios).eq('id', 1);
    if (r.error) { est.textContent = 'No se pudo guardar la configuración.'; return; }
    estado.config = Object.assign({}, estado.config, cambios);
    est.textContent = 'Configuración guardada.';
    pintarKpis();
  }

  // ---------------- Pestañas ----------------
  function iniciarPestanas() {
    const tabs = $$('.pestana');
    tabs.forEach(function (t) {
      t.addEventListener('click', function () { activar(t); });
      t.addEventListener('keydown', function (e) {
        const i = tabs.indexOf(t);
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const sig = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
          activar(sig);
          sig.focus();
        }
      });
    });
    function activar(t) {
      tabs.forEach(function (x) {
        const sel = x === t;
        x.setAttribute('aria-selected', String(sel));
        x.tabIndex = sel ? 0 : -1;
        $('#' + x.getAttribute('aria-controls')).hidden = !sel;
      });
    }
    activar(tabs[0]);
  }

  // ---------------- Inicio ----------------
  document.addEventListener('DOMContentLoaded', function () {
    if (!DB.configurado) {
      $('#config-motivo').textContent = DB.motivo;
      mostrarVista('vista-config');
      return;
    }
    iniciarPestanas();
    iniciarFiltros();
    $('#form-login').addEventListener('submit', entrar);
    $('#btn-salir').addEventListener('click', salir);
    $('#btn-salir-2').addEventListener('click', salir);
    $('#btn-recargar').addEventListener('click', cargarTodo);
    $('#btn-csv').addEventListener('click', exportarCSV);
    $('#btn-xlsx').addEventListener('click', exportarXLSX);
    $('#btn-frecuencias').addEventListener('click', exportarFrecuencias);
    $('#btn-pngs').addEventListener('click', descargarTodasPNG);
    $('#btn-imprimir').addEventListener('click', imprimirInforme);
    $('#btn-csv-p10').addEventListener('click', exportarP10);
    $('#btn-borrar').addEventListener('click', borrarDetalle);
    $('#form-config').addEventListener('submit', guardarConfig);
    $('#buscar-p10').addEventListener('input', pintarAbiertas);
    $('#pag-anterior').addEventListener('click', function () { estado.pagina--; pintarTabla(); });
    $('#pag-siguiente').addEventListener('click', function () { estado.pagina++; pintarTabla(); });

    $('#admin-graficas').addEventListener('click', function (e) {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.png) descargarGrafica(b.dataset.png);
      if (b.dataset.tabla) {
        const p = E.PREGUNTAS.find(function (x) { return x.id === b.dataset.tabla; });
        const num = E.PREGUNTAS.indexOf(p) + 1;
        descargarTexto(aCSV(frecuencias().filter(function (f) { return f.Pregunta === 'P' + num; })), 'maos-frecuencias-p' + num + '.csv');
      }
    });
    $('#tabla-respuestas').addEventListener('click', function (e) {
      const tr = e.target.closest('tr[data-id]');
      if (tr) abrirDetalle(tr.dataset.id);
    });
    $('#tabla-respuestas').addEventListener('keydown', function (e) {
      const tr = e.target.closest('tr[data-id]');
      if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); abrirDetalle(tr.dataset.id); }
    });
    $('#terminos-p10').addEventListener('click', function (e) {
      const b = e.target.closest('[data-termino]');
      if (!b) return;
      $('#buscar-p10').value = b.dataset.termino;
      pintarAbiertas();
    });
    $('#editores').addEventListener('click', function (e) {
      const b = e.target.closest('[data-guardar]');
      if (b) guardarTexto(b.dataset.guardar);
    });

    DB.cliente.auth.onAuthStateChange(function (evento) {
      if (evento === 'SIGNED_OUT') mostrarVista('vista-login');
    });
    verificarSesion();
  });
})();
