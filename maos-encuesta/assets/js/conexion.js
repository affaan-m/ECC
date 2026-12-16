/*
 * Inicializa el cliente de Supabase a partir de config.js.
 * Si falta la configuración, MAOS_DB.configurado = false y la interfaz
 * lo indica en lugar de simular datos.
 */
(function () {
  'use strict';
  const cfg = window.MAOS_CONFIG || {};
  const url = String(cfg.supabaseUrl || '').trim();
  const clave = String(cfg.supabaseAnonKey || '').trim();
  const urlValida = /^https:\/\/[a-z0-9-]+\.supabase\.(co|in)\/?$/i.test(url) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(url);
  const libreria = window.supabase && typeof window.supabase.createClient === 'function';

  let cliente = null;
  let motivo = '';
  if (!url || !clave) {
    motivo = 'Falta configurar la conexión con la base de datos (assets/js/config.js).';
  } else if (!urlValida) {
    motivo = 'La URL de Supabase en assets/js/config.js no es válida.';
  } else if (!libreria) {
    motivo = 'No se pudo cargar la librería de Supabase. Revisa tu conexión a internet.';
  } else {
    cliente = window.supabase.createClient(url.replace(/\/$/, ''), clave, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: 'maos-encuesta-auth' }
    });
  }

  window.MAOS_DB = {
    cliente: cliente,
    configurado: Boolean(cliente),
    motivo: motivo,
    meta: Number(cfg.metaMuestra) || 200,
    intervalo: Math.max(10, Number(cfg.intervaloActualizacion) || 30) * 1000
  };
})();
