/*
 * Lectura descriptiva automática a partir de conteos agregados reales.
 * No interpreta más allá de los datos: describe proporciones y recuerda
 * el alcance de la muestra. La interpretación de fondo la redacta el
 * equipo desde el panel (tabla contenido_analisis).
 */
(function () {
  'use strict';

  const E = window.MAOS_ENCUESTA;

  function datos(conteos, id) {
    const p = E.PREGUNTAS.find(function (x) { return x.id === id; });
    const c = (conteos && conteos[id]) || {};
    const total = p.opciones.reduce(function (s, o) { return s + (Number(c[o.clave]) || 0); }, 0);
    const pctDe = function () {
      const claves = Array.prototype.slice.call(arguments);
      const n = claves.reduce(function (s, k) { return s + (Number(c[k]) || 0); }, 0);
      return { n: n, pct: total ? (n * 100) / total : 0 };
    };
    const orden = p.opciones
      .map(function (o) { return { clave: o.clave, etiqueta: o.etiqueta, n: Number(c[o.clave]) || 0 }; })
      .sort(function (a, b) { return b.n - a.n; })
      .map(function (o) { return Object.assign(o, { pct: total ? (o.n * 100) / total : 0 }); });
    return { total: total, pctDe: pctDe, orden: orden };
  }

  function f(v) { return E.formatoPct(v.pct) + ' (' + v.n.toLocaleString('es-MX') + ' de ' + v.total.toLocaleString('es-MX') + ')'; }

  function conTotal(v, total) { return Object.assign({}, v, { total: total }); }

  function principal(d) {
    const top = d.orden[0];
    if (!top || !top.n) return null;
    const empatados = d.orden.filter(function (o) { return o.n === top.n; });
    return { lista: empatados, top: top };
  }

  function nombrarPrincipal(d) {
    const p = principal(d);
    if (!p) return 'sin datos';
    const nombres = p.lista.map(function (o) { return '«' + o.etiqueta + '»'; });
    const texto = nombres.length > 1 ? nombres.slice(0, -1).join(', ') + ' y ' + nombres[nombres.length - 1] + ' (empate)' : nombres[0];
    return texto + ' con ' + f(conTotal(p.top, d.total));
  }

  const EJES = [
    { clave: 'reconocimiento', titulo: 'Nivel de reconocimiento de la marca', preguntas: ['p1', 'p2'] },
    { clave: 'fortalezas', titulo: 'Fortalezas percibidas', preguntas: ['p4', 'p7'] },
    { clave: 'oportunidades', titulo: 'Áreas de oportunidad', preguntas: ['p2', 'p5', 'p6'] },
    { clave: 'comunicacion', titulo: 'Preferencias de comunicación', preguntas: ['p3', 'p9'] },
    { clave: 'confianza', titulo: 'Factores que generan confianza', preguntas: ['p5', 'p6', 'p7'] },
    { clave: 'posicionamiento', titulo: 'Posibilidades de posicionamiento de MAOS', preguntas: ['p8', 'p2'] }
  ];

  function lecturas(conteos) {
    const d = {};
    E.PREGUNTAS.forEach(function (p) { if (p.opciones) d[p.id] = datos(conteos, p.id); });
    const t = function (id) { return d[id].total; };

    const r = {};
    r.reconocimiento = [
      'Afirmó haber escuchado hablar de MAOS el ' + f(conTotal(d.p2.pctDe('si'), t('p2'))) + '; respondió «No» el ' +
        f(conTotal(d.p2.pctDe('no'), t('p2'))) + ' y «No estoy seguro» el ' + f(conTotal(d.p2.pctDe('no_seguro'), t('p2'))) + '.',
      'Como referencia del mercado, el ' + f(conTotal(d.p1.pctDe('si'), t('p1'))) +
        ' dijo conocer alguna empresa de Culiacán que fabrica cocinas y clósets de melamina.'
    ];
    r.fortalezas = [
      'Al contratar, el aspecto más señalado fue ' + nombrarPrincipal(d.p4) + '.',
      'La característica que más motivaría una recomendación fue ' + nombrarPrincipal(d.p7) + '.',
      'Estos atributos indican qué valoran los consumidores; la encuesta no mide de forma directa el desempeño de MAOS, por lo que sirven para contrastar su propuesta de valor (funcionalidad, aprovechamiento del espacio y estética).'
    ];
    r.oportunidades = [
      'No conoce a MAOS o no está seguro de conocerla el ' + f(conTotal(d.p2.pctDe('no', 'no_seguro'), t('p2'))) + ', lo que dimensiona el margen para acciones de reconocimiento de marca.',
      'Considera «Muy importante» o «Importante» que una empresa muestre fotografías de sus trabajos terminados el ' + f(conTotal(d.p6.pctDe('muy_importante', 'importante'), t('p6'))) + '.',
      'Expresó poca o ninguna confianza en empresas locales de muebles el ' + f(conTotal(d.p5.pctDe('poca', 'ninguna'), t('p5'))) + '.'
    ];
    r.comunicacion = [
      'Medio por el que se conoció o podría conocer una empresa como MAOS: ' + nombrarPrincipal(d.p3) + '.',
      'Medio considerado más efectivo para que MAOS dé a conocer sus productos: ' + nombrarPrincipal(d.p9) + '.',
      'Redes sociales en conjunto (Facebook, Instagram y TikTok) en la pregunta 9: ' + f(conTotal(d.p9.pctDe('facebook', 'instagram', 'tiktok'), t('p9'))) + '.'
    ];
    r.confianza = [
      'Declaró «Mucha» confianza en una empresa local el ' + f(conTotal(d.p5.pctDe('mucha'), t('p5'))) + ' y «Regular» el ' + f(conTotal(d.p5.pctDe('regular'), t('p5'))) + '.',
      'Valora como «Muy importante» ver trabajos terminados en redes sociales el ' + f(conTotal(d.p6.pctDe('muy_importante'), t('p6'))) + '.',
      'Recomendaría a una empresa por su garantía el ' + f(conTotal(d.p7.pctDe('garantia'), t('p7'))) + ' y por su calidad el ' + f(conTotal(d.p7.pctDe('calidad'), t('p7'))) + '.'
    ];
    r.posicionamiento = [
      'Si conociera sus trabajos, consideraría contratar a MAOS el ' + f(conTotal(d.p8.pctDe('si'), t('p8'))) + '; respondió «Tal vez» el ' +
        f(conTotal(d.p8.pctDe('tal_vez'), t('p8'))) + ' y «No» el ' + f(conTotal(d.p8.pctDe('no'), t('p8'))) + '.',
      'Esta es una intención declarada ante un supuesto, no una decisión de compra; el grupo «Tal vez» representa a quienes podrían inclinarse con más información y evidencia de trabajos realizados.'
    ];
    return r;
  }

  const PROPUESTAS = [
    { titulo: 'Fortalecer la presencia de MAOS en redes sociales', indicador: function (d) { return ['Prefiere redes sociales (P9)', d.p9.pctDe('facebook', 'instagram', 'tiktok'), d.p9.total]; } },
    { titulo: 'Mostrar proyectos terminados', indicador: function (d) { return ['Considera muy importante o importante ver trabajos terminados (P6)', d.p6.pctDe('muy_importante', 'importante'), d.p6.total]; } },
    { titulo: 'Publicar fotografías profesionales', indicador: function (d) { return ['Considera «Muy importante» mostrar fotografías (P6)', d.p6.pctDe('muy_importante'), d.p6.total]; } },
    { titulo: 'Compartir procesos de fabricación e instalación', indicador: function (d) { return ['Prioriza calidad de materiales o cumplimiento (P4)', d.p4.pctDe('calidad_materiales', 'cumplimiento'), d.p4.total]; } },
    { titulo: 'Mejorar la comunicación con clientes potenciales', indicador: function (d) { return ['Prioriza la atención al cliente (P4)', d.p4.pctDe('atencion'), d.p4.total]; } },
    { titulo: 'Desarrollar estrategias de reconocimiento de marca', indicador: function (d) { return ['No conoce o no está seguro de conocer a MAOS (P2)', d.p2.pctDe('no', 'no_seguro'), d.p2.total]; } },
    { titulo: 'Incentivar recomendaciones de clientes satisfechos', indicador: function (d) { return ['Eligió recomendaciones como medio (P3)', d.p3.pctDe('recomendaciones'), d.p3.total]; } }
  ];

  function indicadoresPropuestas(conteos) {
    const d = {};
    E.PREGUNTAS.forEach(function (p) { if (p.opciones) d[p.id] = datos(conteos, p.id); });
    return PROPUESTAS.map(function (p) {
      if (!conteos) return { titulo: p.titulo, indicador: null };
      const i = p.indicador(d);
      return { titulo: p.titulo, indicador: { texto: i[0], valor: f(conTotal(i[1], i[2])) } };
    });
  }

  // Conteos {p1:{si:n}} a partir de filas individuales (panel administrativo).
  function conteosDesdeFilas(filas) {
    const c = {};
    E.PREGUNTAS.forEach(function (p) { if (p.opciones) c[p.id] = {}; });
    filas.forEach(function (fila) {
      Object.keys(c).forEach(function (id) {
        const v = fila[id];
        if ((v !== null && v !== undefined)) c[id][v] = (c[id][v] || 0) + 1;
      });
    });
    return c;
  }

  window.MAOS_ANALISIS = {
    EJES: EJES,
    lecturas: lecturas,
    indicadoresPropuestas: indicadoresPropuestas,
    conteosDesdeFilas: conteosDesdeFilas,
    nota: function (total) {
      return 'Lectura calculada con ' + total.toLocaleString('es-MX') + ' respuestas registradas. Describe a las personas encuestadas; si la selección fue por conveniencia, no debe generalizarse a toda la población de Culiacán.';
    }
  };
})();
