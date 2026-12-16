/*
 * Gráficas sin dependencias externas.
 *  - render(): dibuja en HTML/SVG una gráfica de barras horizontales o de
 *    dona, con título, n válidas, cantidad de personas, porcentaje y leyenda.
 *  - descargarPNG(): genera una imagen PNG en alta resolución de la misma
 *    gráfica para incluirla en el informe académico.
 * Colores validados para visión de colores atípica (ver README).
 */
(function () {
  'use strict';

  const COLOR_BARRA = '#8A5A35';
  const CATEGORICOS = ['#2A6FA8', '#C2553A', '#D9A21E'];
  const TEXTO = '#2B2A28';
  const TEXTO_SEC = '#5F5B55';
  const PISTA = '#EEEAE4';

  function esc(v) {
    return String((v === null || v === undefined) ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function pct(v) {
    return window.MAOS_ENCUESTA.formatoPct(v);
  }

  function personas(n) {
    return n.toLocaleString('es-MX') + (n === 1 ? ' persona' : ' personas');
  }

  function htmlBarras(items) {
    // Escala absoluta 0–100 %: la longitud de la barra es el porcentaje real.
    return '<ul class="barras" role="list">' + items.map(function (i) {
      const ancho = Math.max(i.n > 0 ? 1.5 : 0, Math.min(100, i.pct));
      return '<li class="barra" title="' + esc(i.etiqueta + ': ' + personas(i.n) + ' (' + pct(i.pct) + ')') + '">' +
        '<div class="barra-fila"><span class="barra-etiqueta">' + esc(i.etiqueta) + '</span>' +
        '<span class="barra-valor"><strong>' + pct(i.pct) + '</strong> · ' + esc(personas(i.n)) + '</span></div>' +
        '<div class="barra-pista" aria-hidden="true"><div class="barra-relleno" style="width:' + ancho.toFixed(2) + '%;background:' + COLOR_BARRA + '"></div></div>' +
        '</li>';
    }).join('') + '</ul>';
  }

  function htmlDona(items, total) {
    const r = 42;
    const c = 2 * Math.PI * r;
    const hueco = items.filter(function (i) { return i.n > 0; }).length > 1 ? 1.2 : 0;
    let acumulado = 0;
    const segmentos = items.map(function (i, k) {
      const largo = total ? (i.n / total) * c : 0;
      const seg = largo > 0
        ? '<circle r="' + r + '" cx="60" cy="60" fill="none" stroke="' + CATEGORICOS[k % CATEGORICOS.length] + '" stroke-width="16"' +
          ' stroke-dasharray="' + Math.max(largo - hueco, 0.01).toFixed(3) + ' ' + (c - Math.max(largo - hueco, 0.01)).toFixed(3) + '"' +
          ' stroke-dashoffset="' + (-acumulado).toFixed(3) + '" transform="rotate(-90 60 60)"><title>' +
          esc(i.etiqueta + ': ' + personas(i.n) + ' (' + pct(i.pct) + ')') + '</title></circle>'
        : '';
      acumulado += largo;
      return seg;
    }).join('');
    const leyenda = '<ul class="leyenda" role="list">' + items.map(function (i, k) {
      return '<li><span class="muestra" style="background:' + CATEGORICOS[k % CATEGORICOS.length] + '" aria-hidden="true"></span>' +
        '<span class="leyenda-etiqueta">' + esc(i.etiqueta) + '</span>' +
        '<span class="leyenda-valor"><strong>' + pct(i.pct) + '</strong> · ' + esc(personas(i.n)) + '</span></li>';
    }).join('') + '</ul>';
    return '<div class="dona">' +
      '<svg viewBox="0 0 120 120" role="img" aria-label="Gráfica circular">' +
      '<circle r="' + r + '" cx="60" cy="60" fill="none" stroke="' + PISTA + '" stroke-width="16"/>' + segmentos +
      '<text x="60" y="58" text-anchor="middle" class="dona-n">' + total.toLocaleString('es-MX') + '</text>' +
      '<text x="60" y="72" text-anchor="middle" class="dona-sub">respuestas</text></svg>' + leyenda + '</div>';
  }

  /*
   * opciones: { titulo, numero, items, total, tipo: 'barras'|'dona', leyenda, extra }
   */
  function render(contenedor, op) {
    const cuerpo = op.tipo === 'dona' ? htmlDona(op.items, op.total) : htmlBarras(op.items);
    contenedor.innerHTML =
      '<header class="grafica-cabecera">' +
        (op.numero ? '<span class="grafica-num">' + esc(op.numero) + '</span>' : '') +
        '<h3>' + esc(op.titulo) + '</h3>' +
        '<p class="grafica-n">Respuestas válidas: <strong>' + op.total.toLocaleString('es-MX') + '</strong></p>' +
      '</header>' +
      cuerpo +
      '<p class="grafica-leyenda">' + esc(op.leyenda || 'Porcentaje calculado sobre el total de respuestas válidas de esta pregunta. Cada participante eligió una sola opción.') + '</p>' +
      (op.extra || '');
  }

  // ---------- Exportación a PNG (canvas) ----------

  function envolver(ctx, texto, anchoMax) {
    const palabras = String(texto).split(/\s+/);
    const lineas = [];
    let actual = '';
    palabras.forEach(function (p) {
      const prueba = actual ? actual + ' ' + p : p;
      if (ctx.measureText(prueba).width > anchoMax && actual) {
        lineas.push(actual);
        actual = p;
      } else {
        actual = prueba;
      }
    });
    if (actual) lineas.push(actual);
    return lineas;
  }

  function dibujarPNG(op) {
    const escala = 2;
    const ancho = 1000;
    const margen = 48;
    const fuente = '"Inter", "Segoe UI", Arial, sans-serif';
    const medidor = document.createElement('canvas').getContext('2d');
    medidor.font = '600 28px ' + fuente;
    const lineasTitulo = envolver(medidor, op.titulo, ancho - margen * 2);
    const altoCabecera = margen + lineasTitulo.length * 36 + 44;
    const altoCuerpo = op.tipo === 'dona' ? Math.max(320, op.items.length * 56 + 40) : op.items.length * 70 + 10;
    const alto = altoCabecera + altoCuerpo + 110;

    const canvas = document.createElement('canvas');
    canvas.width = ancho * escala;
    canvas.height = alto * escala;
    const ctx = canvas.getContext('2d');
    ctx.scale(escala, escala);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, ancho, alto);

    ctx.fillStyle = TEXTO;
    ctx.font = '600 28px ' + fuente;
    let y = margen + 24;
    lineasTitulo.forEach(function (l) { ctx.fillText(l, margen, y); y += 36; });
    ctx.fillStyle = TEXTO_SEC;
    ctx.font = '400 18px ' + fuente;
    ctx.fillText('Respuestas válidas: ' + op.total.toLocaleString('es-MX') + (op.subtitulo ? ' · ' + op.subtitulo : ''), margen, y + 4);
    y = altoCabecera;

    if (op.tipo === 'dona') {
      const cx = margen + 150;
      const cy = y + altoCuerpo / 2 - 10;
      const radio = 130;
      ctx.lineWidth = 46;
      ctx.strokeStyle = PISTA;
      ctx.beginPath(); ctx.arc(cx, cy, radio, 0, Math.PI * 2); ctx.stroke();
      let inicio = -Math.PI / 2;
      const separacion = op.items.filter(function (i) { return i.n > 0; }).length > 1 ? 0.012 : 0;
      op.items.forEach(function (i, k) {
        if (!i.n) return;
        const ang = (i.n / op.total) * Math.PI * 2;
        ctx.strokeStyle = CATEGORICOS[k % CATEGORICOS.length];
        ctx.beginPath();
        ctx.arc(cx, cy, radio, inicio + separacion, inicio + ang - separacion);
        ctx.stroke();
        inicio += ang;
      });
      ctx.fillStyle = TEXTO; ctx.textAlign = 'center';
      ctx.font = '700 40px ' + fuente; ctx.fillText(op.total.toLocaleString('es-MX'), cx, cy + 10);
      ctx.font = '400 16px ' + fuente; ctx.fillStyle = TEXTO_SEC; ctx.fillText('respuestas', cx, cy + 36);
      ctx.textAlign = 'left';
      let ly = cy - (op.items.length * 56) / 2 + 20;
      op.items.forEach(function (i, k) {
        ctx.fillStyle = CATEGORICOS[k % CATEGORICOS.length];
        ctx.fillRect(margen + 340, ly - 16, 20, 20);
        ctx.fillStyle = TEXTO; ctx.font = '500 20px ' + fuente;
        ctx.fillText(i.etiqueta, margen + 374, ly);
        ctx.font = '400 18px ' + fuente; ctx.fillStyle = TEXTO_SEC;
        ctx.fillText(pct(i.pct) + ' · ' + personas(i.n), margen + 374, ly + 24);
        ly += 56;
      });
    } else {
      op.items.forEach(function (i) {
        ctx.fillStyle = TEXTO; ctx.font = '500 19px ' + fuente; ctx.textAlign = 'left';
        ctx.fillText(i.etiqueta, margen, y + 20);
        ctx.textAlign = 'right'; ctx.fillStyle = TEXTO_SEC; ctx.font = '400 18px ' + fuente;
        ctx.fillText(pct(i.pct) + ' · ' + personas(i.n), ancho - margen, y + 20);
        ctx.textAlign = 'left';
        ctx.fillStyle = PISTA;
        redondeado(ctx, margen, y + 32, ancho - margen * 2, 18, 4);
        const w = Math.max(i.n > 0 ? 6 : 0, ((ancho - margen * 2) * Math.min(100, i.pct)) / 100);
        if (w > 0) { ctx.fillStyle = COLOR_BARRA; redondeado(ctx, margen, y + 32, w, 18, 4); }
        y += 70;
      });
    }

    ctx.fillStyle = TEXTO_SEC; ctx.font = '400 15px ' + fuente; ctx.textAlign = 'left';
    const pie = envolver(ctx, (op.leyenda || '') + ' Fuente: encuesta de opinión pública sobre MAOS, Culiacán, Sinaloa.', ancho - margen * 2);
    let py = alto - 30 - (pie.length - 1) * 20;
    pie.forEach(function (l) { ctx.fillText(l, margen, py); py += 20; });
    return canvas;
  }

  function redondeado(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
    ctx.fill();
  }

  function descargarPNG(op, nombreArchivo) {
    const canvas = dibujarPNG(op);
    canvas.toBlob(function (blob) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nombreArchivo || 'grafica.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    }, 'image/png');
  }

  window.MAOS_GRAFICAS = { render: render, descargarPNG: descargarPNG, esc: esc };
})();
