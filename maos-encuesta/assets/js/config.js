/*
 * CONFIGURACIÓN DEL PROYECTO
 * --------------------------------------------------------------
 * 1. Crea un proyecto en https://supabase.com y ejecuta supabase/schema.sql.
 * 2. En Supabase > Project Settings > API copia:
 *      - Project URL          -> supabaseUrl
 *      - anon / public key    -> supabaseAnonKey
 * La clave "anon" está pensada para usarse en el navegador: los permisos
 * reales los imponen las políticas RLS del esquema. NUNCA pongas aquí la
 * clave "service_role".
 */
window.MAOS_CONFIG = {
  supabaseUrl: '',
  supabaseAnonKey: '',
  // Meta de la muestra mostrada si aún no hay conexión (la definitiva se
  // guarda en la tabla configuracion y se edita desde el panel).
  metaMuestra: 200,
  // Cada cuántos segundos se actualizan el contador y los resultados.
  intervaloActualizacion: 30
};
