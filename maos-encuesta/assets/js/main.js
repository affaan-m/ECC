/*
 * Sitio público: navegación, contador de la muestra, formulario de la
 * encuesta, resultados agregados, análisis y conclusiones publicadas.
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

  const CLAVE_ENVIADA = 'maos_encuesta_enviada';
  const CLAVE_TOKEN = 'maos_encuesta_token';

  const estado = {
    meta: DB.meta,
    total: null,
    paso: 0,
    inicio: null,
    presencial: false,
    enviando: false,
    conteos: null
  };

  // ---------------- Utilidades ----------------
  const almacen = {
    get: function (k) { try { return window.localStorage.getItem(k); } catch (_e) { return null; } },
    set: function (k, v) { try { window.localStorage.setItem(k, v); } catch (_e) { /* modo privado */ } }
  };

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    const b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  function tokenParticipante() {
    let t = almacen.get(CLAVE_TOKEN);
    if (!t || !/^[0-9a-f-]{36}$/i.test(t)) {
      t = uuid();
      almacen.set(CLAVE_TOKEN, t);
    }
    return t;
  }

  function textoParrafos(texto) {
    return String(texto || '').split(/\n{2,}/).map(function (p) {
      return '<p>' + esc(p.trim()).replace(/\n/g, '<br>') + '</p>';
    }).join('');
  }

  // ---------------- Navegación ----------------
  function iniciarNavegacion() {
    const boton = $('#menu-boton');
    const menu = $('#menu-principal');
    boton.addEventListener('click', function () {
      const abierto = boton.getAttribute('aria-expanded') === 'true';
      boton.setAttribute('aria-expanded', String(!abierto));
      menu.classList.toggle('abierto', !abierto);
      document.body.classList.toggle('menu-abierto', !abierto);
    });
    $$('a', menu).forEach(function (a) {
      a.addEventListener('click', function () {
        boton.setAttribute('aria-expanded', 'false');
        menu.classList.remove('abierto');
        document.body.classList.remove('menu-abierto');
      });
    });
    const cabecera = $('#cabecera');
    const alDesplazar = function () { cabecera.classList.toggle('con-sombra', window.scrollY > 10); };
    window.addEventListener('scroll', alDesplazar, { passive: true });
    alDesplazar();

    if ('IntersectionObserver' in window) {
      const enlaces = $$('.menu a[href^="#"]');
      const obs = new IntersectionObserver(function (entradas) {
        entradas.forEach(function (en) {
          if (!en.isIntersecting) return;
          enlaces.forEach(function (a) { a.classList.toggle('activo', a.getAttribute('href') === '#' + en.target.id); });
        });
      }, { rootMargin: '-45% 0px -50% 0px' });
      $$('main section[id]').forEach(function (s) { obs.observe(s); });
    }
  }

  // Si una fotografía de referencia no carga, se muestra un fondo neutro.
  function respaldoImagenes() {
    $$('img').forEach(function (img) {
      const marcar = function () {
        const cont = img.closest('figure, .hero-fondo');
        if (cont) cont.classList.add('sin-imagen');
        img.remove();
      };
      if (img.complete && img.naturalWidth === 0 && img.src) marcar();
      else img.addEventListener('error', marcar, { once: true });
    });
  }

  // ---------------- Contador ----------------
  function pintarContador() {
    const total = estado.total;
    const meta = estado.meta || 200;
    $$('[data-contador]').forEach(function (el) { el.textContent = (total === null || total === undefined) ? '—' : total.toLocaleString('es-MX'); });
    $$('[data-meta]').forEach(function (el) { el.textContent = meta.toLocaleString('es-MX'); });
    $$('[data-barra]').forEach(function (el) {
      const v = (total === null || total === undefined) ? 0 : Math.min(100, (total * 100) / meta);
      el.setAttribute('aria-valuemax', String(meta));
      el.setAttribute('aria-valuenow', String(total || 0));
      el.querySelector('span').style.width = v.toFixed(1) + '%';
    });
  }

  async function actualizarContador() {
    if (!DB.configurado) return;
    const r = await DB.cliente.rpc('total_respuestas');
    if (!r.error && typeof r.data === 'number') {
      estado.total = r.data;
      pintarContador();
    }
  }

  async function cargarConfiguracion() {
    if (!DB.configurado) return;
    const r = await DB.cliente.rpc('configuracion_publica');
    if (!r.error && r.data && r.data.meta) {
      estado.meta = Number(r.data.meta) || estado.meta;
      pintarContador();
    }
  }

  // ---------------- Encuesta ----------------
  function construirPreguntas() {
    const cont = $('#preguntas');
    cont.innerHTML = E.PREGUNTAS.map(function (p, i) {
      const num = i + 1;
      let cuerpo;
      if (p.tipo === 'abierta') {
        cuerpo = '<label class="sr" for="campo-' + p.id + '">' + esc(p.texto) + '</label>' +
          '<textarea id="campo-' + p.id + '" name="' + p.id + '" rows="5" maxlength="' + p.maximo + '" ' +
          'placeholder="Escribe tu recomendación…" aria-describedby="ayuda-' + p.id + '"></textarea>' +
          '<p class="ayuda" id="ayuda-' + p.id + '"><span data-cuenta="' + p.id + '">0</span> / ' + p.maximo + ' caracteres. Evita escribir datos personales.</p>';
      } else {
        cuerpo = '<div class="opciones' + (p.opciones.length > 4 ? ' opciones-multi' : '') + '">' + p.opciones.map(function (o) {
          return '<label class="opcion"><input type="radio" name="' + p.id + '" value="' + esc(o.clave) + '">' +
            '<span class="opcion-caja"><span class="opcion-marca" aria-hidden="true"></span>' + esc(o.etiqueta) + '</span></label>';
        }).join('') + '</div>';
        if (p.conOtro) {
          cuerpo += '<div class="otro-campo" id="otro-' + p.id + '" hidden><label for="campo-' + p.id + '-otro">¿Cuál? (opcional)</label>' +
            '<input type="text" id="campo-' + p.id + '-otro" name="' + p.id + '_otro" maxlength="120" autocomplete="off"></div>';
        }
      }
      return '<fieldset class="pregunta" data-paso="' + i + '"' + (i === 0 ? '' : ' hidden') + '>' +
        '<legend><span class="pregunta-num">Pregunta ' + num + '</span>' + esc(p.texto) + '</legend>' + cuerpo + '</fieldset>';
    }).join('');

    $$('input[type=radio]', cont).forEach(function (r) {
      r.addEventListener('change', function () {
        marcarInicio();
        limpiarError();
        const p = E.PREGUNTAS[estado.paso];
        if (p.conOtro) {
          const visible = r.value === 'otro';
          $('#otro-' + p.id).hidden = !visible;
          if (visible) { $('#campo-' + p.id + '-otro').focus(); return; }
        }
        if (estado.paso < E.PREGUNTAS.length - 1) {
          window.setTimeout(function () { if (validarPaso(false)) irA(estado.paso + 1); }, 320);
        }
      });
    });
    const area = $('#campo-p10');
    area.addEventListener('input', function () {
      marcarInicio();
      $('[data-cuenta="p10"]').textContent = String(area.value.length);
      limpiarError();
    });
  }

  function marcarInicio() { if (!estado.inicio) estado.inicio = Date.now(); }

  function valor(id) {
    const p = E.PREGUNTAS.find(function (x) { return x.id === id; });
    if (p.tipo === 'abierta') return $('#campo-' + id).value.trim();
    const sel = $('input[name="' + id + '"]:checked');
    return sel ? sel.value : '';
  }

  function mostrarError(msg) { $('#error-form').textContent = msg; }
  function limpiarError() { $('#error-form').textContent = ''; }

  function validarPaso(conMensaje) {
    const p = E.PREGUNTAS[estado.paso];
    const v = valor(p.id);
    if (p.tipo === 'abierta') {
      if (v.length < p.minimo) {
        if (conMensaje) mostrarError('Escribe tu recomendación (al menos ' + p.minimo + ' caracteres) para poder enviar la encuesta.');
        return false;
      }
      return true;
    }
    if (!v) {
      if (conMensaje) mostrarError('Selecciona una opción para continuar.');
      return false;
    }
    return true;
  }

  function irA(paso) {
    estado.paso = paso;
    $$('.pregunta').forEach(function (f) { f.hidden = Number(f.dataset.paso) !== paso; });
    const total = E.PREGUNTAS.length;
    $('#paso-texto').textContent = 'Pregunta ' + (paso + 1) + ' de ' + total;
    $('#paso-barra').style.width = (((paso + 1) * 100) / total).toFixed(1) + '%';
    $('#btn-anterior').disabled = paso === 0;
    const ultimo = paso === total - 1;
    $('#btn-siguiente').hidden = ultimo;
    $('#btn-enviar').hidden = !ultimo;
    limpiarError();
    const actual = $('.pregunta[data-paso="' + paso + '"]');
    const foco = actual.querySelector('input:checked') || actual.querySelector('input, textarea');
    if (foco && document.activeElement && document.activeElement.closest && document.activeElement.closest('#formulario')) {
      foco.focus({ preventScroll: true });
    }
  }

  function recolectar() {
    const datos = {};
    E.PREGUNTAS.forEach(function (p) { datos[p.id] = valor(p.id); });
    const otro = datos.p3 === 'otro' ? $('#campo-p3-otro').value.trim() : '';
    datos.p3_otro = otro ? otro.slice(0, 120) : null;
    datos.duracion_segundos = estado.inicio ? Math.min(86400, Math.round((Date.now() - estado.inicio) / 1000)) : null;
    if (estado.presencial) {
      datos.metodo = 'presencial';
      datos.token_participante = null;
    } else {
      datos.metodo = 'digital';
      datos.token_participante = tokenParticipante();
    }
    return datos;
  }

  function faltantes(datos) {
    return E.PREGUNTAS.filter(function (p) {
      const v = datos[p.id];
      return p.tipo === 'abierta' ? !v || v.length < p.minimo : !v;
    });
  }

  async function enviar(ev) {
    ev.preventDefault();
    if (estado.enviando) return;
    if (!DB.configurado) { mostrarError(DB.motivo); return; }
    if ($('#sitio_web').value) { mostrarGracias(); return; }

    const datos = recolectar();
    const falta = faltantes(datos);
    if (falta.length) {
      irA(E.PREGUNTAS.indexOf(falta[0]));
      validarPaso(true);
      return;
    }

    estado.enviando = true;
    const boton = $('#btn-enviar');
    boton.disabled = true;
    boton.textContent = 'Enviando…';
    try {
      const r = await DB.cliente.from('respuestas').insert(datos);
      if (r.error) {
        if (r.error.code === '23505') {
          almacen.set(CLAVE_ENVIADA, new Date().toISOString());
          mostrarYaParticipo();
          return;
        }
        console.error('[Encuesta]', r.error);
        mostrarError('No fue posible guardar tus respuestas. Verifica tu conexión e inténtalo de nuevo.');
        return;
      }
      if (!estado.presencial) almacen.set(CLAVE_ENVIADA, new Date().toISOString());
      mostrarGracias();
      actualizarContador();
      cargarResultados();
    } catch (e) {
      console.error('[Encuesta]', e);
      mostrarError('No fue posible guardar tus respuestas. Verifica tu conexión e inténtalo de nuevo.');
    } finally {
      estado.enviando = false;
      boton.disabled = false;
      boton.textContent = 'Enviar respuestas';
    }
  }

  function mostrarGracias() {
    $('#formulario').hidden = true;
    $('#ya-participo').hidden = true;
    const g = $('#gracias');
    g.hidden = false;
    $('#btn-otra').hidden = !estado.presencial;
    g.focus({ preventScroll: true });
    $('#tarjeta-encuesta').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function mostrarYaParticipo() {
    $('#formulario').hidden = true;
    $('#gracias').hidden = true;
    $('#ya-participo').hidden = false;
  }

  function reiniciarFormulario() {
    $('#formulario').reset();
    $('#otro-p3').hidden = true;
    $('[data-cuenta="p10"]').textContent = '0';
    estado.inicio = null;
    $('#gracias').hidden = true;
    $('#formulario').hidden = false;
    irA(0);
    $('#tarjeta-encuesta').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function detectarPresencial() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('modo') !== 'presencial') return;
    const aviso = $('#aviso-presencial');
    aviso.hidden = false;
    if (!DB.configurado) {
      aviso.textContent = 'Modo de captura presencial no disponible: falta configurar la base de datos.';
      return;
    }
    const sesion = await DB.cliente.auth.getSession();
    const admin = sesion.data && sesion.data.session ? await DB.cliente.rpc('es_admin') : { data: false };
    if (admin.data === true) {
      estado.presencial = true;
      aviso.innerHTML = '<strong>Modo captura presencial activo.</strong> Cada envío se registra como aplicación presencial y el formulario se reinicia para el siguiente participante.';
      aviso.classList.add('activo');
    } else {
      aviso.innerHTML = 'Para capturar encuestas presenciales, primero inicia sesión en el <a href="admin.html">panel del equipo de investigación</a> desde este dispositivo.';
    }
  }

  function iniciarEncuesta() {
    construirPreguntas();
    irA(0);
    $('#btn-siguiente').addEventListener('click', function () { if (validarPaso(true)) irA(estado.paso + 1); });
    $('#btn-anterior').addEventListener('click', function () { if (estado.paso > 0) irA(estado.paso - 1); });
    $('#formulario').addEventListener('submit', enviar);
    $('#btn-otra').addEventListener('click', reiniciarFormulario);

    if (!DB.configurado) {
      const aviso = $('#aviso-conexion');
      aviso.hidden = false;
      aviso.textContent = 'La encuesta todavía no está conectada a la base de datos, por lo que aún no puede recibir respuestas. ' + DB.motivo;
      $('#btn-enviar').disabled = true;
    }
  }

  // ---------------- Resultados ----------------
  function textoEquipo(textos, clave) {
    const t = textos[clave];
    return t ? '<div class="interpretacion"><h4>Interpretación del equipo</h4>' + textoParrafos(t) + '</div>' : '';
  }

  function pintarResultados(res, textos) {
    const vacio = $('#resultados-vacio');
    const grid = $('#resultados-grid');
    if (!res || !res.disponible) {
      vacio.hidden = false;
      grid.hidden = true;
      grid.innerHTML = '';
      const det = $('#resultados-detalle');
      if (!res) det.textContent = DB.configurado ? '' : 'La base de datos aún no está conectada.';
      else if (res.total > 0) det.textContent = 'Por privacidad y solidez estadística, las gráficas se publican a partir de ' + res.umbral + ' respuestas. Respuestas registradas hasta ahora: ' + res.total + '.';
      else det.textContent = '';
      estado.conteos = null;
      return;
    }
    estado.conteos = res.preguntas;
    vacio.hidden = true;
    grid.hidden = false;

    const orden = ['p2', 'p1', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'];
    const html = orden.map(function (id, i) {
      return '<article class="grafica" id="grafica-' + id + '" data-id="' + id + '" data-num="' + (i + 1) + '"></article>';
    }).join('') + '<article class="grafica grafica-ancha" id="grafica-p10"></article>';
    grid.innerHTML = html;

    orden.forEach(function (id, i) {
      const p = E.PREGUNTAS.find(function (x) { return x.id === id; });
      const d = E.distribucion(p, res.preguntas[id] || {});
      G.render($('#grafica-' + id), {
        numero: String(i + 1),
        titulo: p.tituloGrafica,
        tipo: p.grafica,
        items: d.items,
        total: d.total,
        leyenda: 'Pregunta ' + id.slice(1) + ': «' + p.texto + '» Porcentajes sobre ' + d.total + ' respuestas válidas; cada participante eligió una opción.',
        extra: textoEquipo(textos, id)
      });
    });

    // Pregunta 10 (abierta): solo términos frecuentes, nunca textos individuales.
    const p10 = res.p10 || { respondidas: 0, terminos: [] };
    const terminos = p10.terminos || [];
    const cont = $('#grafica-p10');
    if (terminos.length) {
      const items = terminos.map(function (t) {
        return { etiqueta: t.termino, n: t.n, pct: p10.respondidas ? (t.n * 100) / p10.respondidas : 0 };
      });
      G.render(cont, {
        numero: '10',
        titulo: 'Recomendaciones de los consumidores: términos más frecuentes',
        tipo: 'barras',
        items: items,
        total: p10.respondidas,
        leyenda: 'Pregunta abierta. Se muestran las palabras que aparecen en al menos 3 respuestas distintas y el porcentaje de respuestas que las mencionan. Una respuesta puede contener varios términos, por lo que los porcentajes no suman 100 %.',
        extra: textoEquipo(textos, 'p10')
      });
    } else {
      cont.innerHTML = '<header class="grafica-cabecera"><span class="grafica-num">10</span><h3>Recomendaciones de los consumidores</h3>' +
        '<p class="grafica-n">Respuestas válidas: <strong>' + (p10.respondidas || 0) + '</strong></p></header>' +
        '<p class="grafica-leyenda">Aún no hay términos que se repitan en al menos 3 respuestas. Las recomendaciones completas se analizan en el panel del equipo de investigación para proteger el anonimato.</p>' +
        textoEquipo(textos, 'p10');
    }
    const fecha = res.actualizado ? new Date(res.actualizado) : new Date();
    $('#resultados-actualizado').textContent = 'Datos actualizados: ' + fecha.toLocaleString('es-MX', { dateStyle: 'long', timeStyle: 'short' }) + ' · Total de encuestas: ' + res.total;
  }

  function pintarAnalisis(textos) {
    const grid = $('#analisis-grid');
    const lect = estado.conteos ? A.lecturas(estado.conteos) : null;
    grid.innerHTML = A.EJES.map(function (eje) {
      const auto = lect
        ? '<ul class="lectura">' + lect[eje.clave].map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul>'
        : '<p class="pendiente-texto">La lectura descriptiva se generará automáticamente cuando se publiquen los resultados.</p>';
      const equipo = textos[eje.clave]
        ? textoParrafos(textos[eje.clave])
        : '<p class="pendiente-texto">Interpretación pendiente de redactar por el equipo de investigación.</p>';
      return '<article class="eje">' +
        '<h3>' + esc(eje.titulo) + '</h3>' +
        '<p class="eje-preguntas">Preguntas relacionadas: ' + eje.preguntas.map(function (p) { return 'P' + p.slice(1); }).join(', ') + '</p>' +
        '<h4>Lectura descriptiva automática</h4>' + auto +
        '<h4>Interpretación del equipo</h4>' + equipo +
        '</article>';
    }).join('');
    if (lect && (estado.total !== null && estado.total !== undefined)) {
      grid.insertAdjacentHTML('beforeend', '<p class="nota analisis-nota">' + esc(A.nota(estado.total)) + '</p>');
    }
  }

  function pintarConclusiones(textos) {
    if (textos.conclusiones) $('#texto-conclusiones').innerHTML = textoParrafos(textos.conclusiones);
    $('#texto-propuestas').innerHTML = textos.propuestas
      ? '<h4>Propuesta del equipo</h4>' + textoParrafos(textos.propuestas) : '';
    $('#propuestas').innerHTML = A.indicadoresPropuestas(estado.conteos).map(function (p) {
      return '<li><span class="propuesta-titulo">' + esc(p.titulo) + '</span>' +
        (p.indicador
          ? '<span class="propuesta-indicador">' + esc(p.indicador.texto) + ': <strong>' + esc(p.indicador.valor) + '</strong></span>'
          : '<span class="propuesta-indicador">Indicador disponible al publicarse los resultados.</span>') + '</li>';
    }).join('');
    if (textos.muestreo) $('#texto-muestreo').innerHTML = textoParrafos(textos.muestreo);
  }

  async function cargarTextos() {
    if (!DB.configurado) return {};
    const r = await DB.cliente.from('contenido_analisis').select('clave, texto').eq('publicado', true);
    const textos = {};
    if (!r.error && Array.isArray(r.data)) {
      r.data.forEach(function (t) { if (t.texto && t.texto.trim()) textos[t.clave] = t.texto; });
    }
    return textos;
  }

  async function cargarResultados() {
    let res = null;
    if (DB.configurado) {
      const r = await DB.cliente.rpc('resultados_publicos');
      if (!r.error) {
        res = r.data;
        if (res && typeof res.total === 'number') { estado.total = res.total; }
        if (res && res.meta) { estado.meta = Number(res.meta) || estado.meta; }
        pintarContador();
      } else {
        console.error('[Resultados]', r.error);
      }
    }
    const textos = await cargarTextos();
    pintarResultados(res, textos);
    pintarAnalisis(textos);
    pintarConclusiones(textos);
  }

  // ---------------- Inicio ----------------
  document.addEventListener('DOMContentLoaded', async function () {
    iniciarNavegacion();
    respaldoImagenes();
    pintarContador();
    iniciarEncuesta();
    await detectarPresencial();
    if (!estado.presencial && almacen.get(CLAVE_ENVIADA)) mostrarYaParticipo();
    await cargarConfiguracion();
    await cargarResultados();
    if (DB.configurado) {
      window.setInterval(function () {
        if (document.visibilityState === 'visible') cargarResultados();
      }, DB.intervalo);
    }
  });
})();
