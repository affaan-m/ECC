/*
 * Definición única del cuestionario (10 preguntas).
 * La usan el formulario, las gráficas públicas y el panel administrativo.
 * Los códigos (clave de cada opción) deben coincidir con los CHECK de
 * supabase/schema.sql. Si se modifica una opción, actualizar ambos.
 */
(function () {
  'use strict';

  const PREGUNTAS = [
    {
      id: 'p1',
      texto: '¿Conoce alguna empresa de Culiacán que se dedique a fabricar cocinas y clósets de melamina?',
      tituloGrafica: 'Conocimiento de empresas locales de cocinas y clósets',
      tipo: 'unica',
      grafica: 'dona',
      opciones: [
        { clave: 'si', etiqueta: 'Sí' },
        { clave: 'no', etiqueta: 'No' }
      ]
    },
    {
      id: 'p2',
      texto: '¿Había escuchado hablar de MAOS (Muebles y Asociados Ortiz Serrano)?',
      tituloGrafica: 'Reconocimiento de MAOS',
      tipo: 'unica',
      grafica: 'dona',
      opciones: [
        { clave: 'si', etiqueta: 'Sí' },
        { clave: 'no', etiqueta: 'No' },
        { clave: 'no_seguro', etiqueta: 'No estoy seguro' }
      ]
    },
    {
      id: 'p3',
      texto: '¿Por qué medio conoció o podría conocer una empresa como MAOS?',
      tituloGrafica: 'Medios por los que se conoce o podría conocer una empresa como MAOS',
      tipo: 'unica',
      grafica: 'barras',
      conOtro: true,
      opciones: [
        { clave: 'facebook', etiqueta: 'Facebook' },
        { clave: 'instagram', etiqueta: 'Instagram' },
        { clave: 'tiktok', etiqueta: 'TikTok' },
        { clave: 'recomendaciones', etiqueta: 'Recomendaciones de familiares o amigos' },
        { clave: 'google', etiqueta: 'Google' },
        { clave: 'publicidad_fisica', etiqueta: 'Publicidad física' },
        { clave: 'otro', etiqueta: 'Otro' }
      ]
    },
    {
      id: 'p4',
      texto: '¿Qué aspecto considera más importante al contratar una empresa de cocinas y clósets?',
      tituloGrafica: 'Factores más importantes al contratar una empresa',
      tipo: 'unica',
      grafica: 'barras',
      opciones: [
        { clave: 'calidad_materiales', etiqueta: 'Calidad de materiales' },
        { clave: 'precio', etiqueta: 'Precio' },
        { clave: 'diseno', etiqueta: 'Diseño' },
        { clave: 'atencion', etiqueta: 'Atención al cliente' },
        { clave: 'cumplimiento', etiqueta: 'Cumplimiento en las entregas' }
      ]
    },
    {
      id: 'p5',
      texto: '¿Qué tanta confianza le genera contratar una empresa local de fabricación de muebles?',
      tituloGrafica: 'Nivel de confianza en empresas locales',
      tipo: 'unica',
      grafica: 'barras',
      ordinal: true,
      opciones: [
        { clave: 'mucha', etiqueta: 'Mucha' },
        { clave: 'regular', etiqueta: 'Regular' },
        { clave: 'poca', etiqueta: 'Poca' },
        { clave: 'ninguna', etiqueta: 'Ninguna' }
      ]
    },
    {
      id: 'p6',
      texto: '¿Qué tan importante considera que una empresa muestre fotografías de sus trabajos terminados en redes sociales?',
      tituloGrafica: 'Importancia de mostrar fotografías de trabajos en redes sociales',
      tipo: 'unica',
      grafica: 'barras',
      ordinal: true,
      opciones: [
        { clave: 'muy_importante', etiqueta: 'Muy importante' },
        { clave: 'importante', etiqueta: 'Importante' },
        { clave: 'poco_importante', etiqueta: 'Poco importante' },
        { clave: 'nada_importante', etiqueta: 'Nada importante' }
      ]
    },
    {
      id: 'p7',
      texto: '¿Qué característica le haría recomendar una empresa de cocinas y clósets?',
      tituloGrafica: 'Características que generan recomendaciones',
      tipo: 'unica',
      grafica: 'barras',
      opciones: [
        { clave: 'calidad', etiqueta: 'Calidad' },
        { clave: 'buen_precio', etiqueta: 'Buen precio' },
        { clave: 'disenos_modernos', etiqueta: 'Diseños modernos' },
        { clave: 'excelente_servicio', etiqueta: 'Excelente servicio' },
        { clave: 'garantia', etiqueta: 'Garantía' }
      ]
    },
    {
      id: 'p8',
      texto: 'Si conociera los trabajos de MAOS, ¿consideraría contratar sus servicios?',
      tituloGrafica: 'Intención de contratación de MAOS',
      tipo: 'unica',
      grafica: 'dona',
      opciones: [
        { clave: 'si', etiqueta: 'Sí' },
        { clave: 'tal_vez', etiqueta: 'Tal vez' },
        { clave: 'no', etiqueta: 'No' }
      ]
    },
    {
      id: 'p9',
      texto: '¿Qué medio considera más efectivo para que MAOS dé a conocer sus productos?',
      tituloGrafica: 'Medios de publicidad preferidos para MAOS',
      tipo: 'unica',
      grafica: 'barras',
      opciones: [
        { clave: 'facebook', etiqueta: 'Facebook' },
        { clave: 'instagram', etiqueta: 'Instagram' },
        { clave: 'tiktok', etiqueta: 'TikTok' },
        { clave: 'google', etiqueta: 'Google' },
        { clave: 'recomendaciones', etiqueta: 'Recomendaciones personales' }
      ]
    },
    {
      id: 'p10',
      texto: '¿Qué recomendación daría a una empresa local como MAOS para mejorar su imagen y atraer clientes?',
      tituloGrafica: 'Recomendaciones de los consumidores',
      tipo: 'abierta',
      minimo: 3,
      maximo: 1000
    }
  ];

  function etiqueta(preguntaId, clave) {
    const p = PREGUNTAS.find(function (x) { return x.id === preguntaId; });
    if (!p || !p.opciones) return (clave === null || clave === undefined) ? '' : String(clave);
    const o = p.opciones.find(function (x) { return x.clave === clave; });
    return o ? o.etiqueta : ((clave === null || clave === undefined) ? '' : String(clave));
  }

  /*
   * Convierte un objeto de conteos {clave: n} en una lista ordenada con
   * porcentajes. Las preguntas ordinales conservan el orden de la escala;
   * las nominales se ordenan de mayor a menor.
   */
  function distribucion(pregunta, conteos) {
    const total = pregunta.opciones.reduce(function (s, o) { return s + (Number(conteos[o.clave]) || 0); }, 0);
    const items = pregunta.opciones.map(function (o, indice) {
      const n = Number(conteos[o.clave]) || 0;
      return { clave: o.clave, etiqueta: o.etiqueta, n: n, pct: total ? (n * 100) / total : 0, indice: indice };
    });
    if (!pregunta.ordinal && pregunta.grafica !== 'dona') {
      items.sort(function (a, b) { return b.n - a.n || a.indice - b.indice; });
    }
    return { total: total, items: items };
  }

  function formatoPct(v) {
    return v.toLocaleString('es-MX', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' %';
  }

  window.MAOS_ENCUESTA = {
    PREGUNTAS: PREGUNTAS,
    etiqueta: etiqueta,
    distribucion: distribucion,
    formatoPct: formatoPct
  };
})();
