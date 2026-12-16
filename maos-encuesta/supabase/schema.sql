-- =====================================================================
-- MAOS · Investigación de opinión pública
-- Esquema de base de datos para Supabase (PostgreSQL 15+)
--
-- Cómo usarlo: Supabase > SQL Editor > New query > pegar todo > Run.
-- El script se puede volver a ejecutar sin perder respuestas.
--
-- Modelo de permisos:
--   * Visitantes (rol anon): SOLO pueden insertar una encuesta y leer
--     el total y los resultados agregados (conteos), nunca filas
--     individuales. No pueden modificar ni borrar nada.
--   * Administradores (usuarios de Supabase Auth registrados en la
--     tabla administradores): leen, filtran, exportan y borran
--     respuestas, y redactan el análisis y las conclusiones.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1. Tablas
-- ---------------------------------------------------------------------

create table if not exists public.respuestas (
  id                  uuid primary key default gen_random_uuid(),
  creado_en           timestamptz not null default now(),
  -- Identificador aleatorio que genera el navegador del participante.
  -- No contiene ni se deriva de datos personales; solo evita que el
  -- mismo navegador envíe la encuesta dos veces.
  token_participante  uuid unique,
  metodo              text not null default 'digital'
                      check (metodo in ('digital', 'presencial')),
  duracion_segundos   integer check (duracion_segundos between 0 and 86400),

  p1  text not null check (p1 in ('si', 'no')),
  p2  text not null check (p2 in ('si', 'no', 'no_seguro')),
  p3  text not null check (p3 in ('facebook', 'instagram', 'tiktok', 'recomendaciones', 'google', 'publicidad_fisica', 'otro')),
  p3_otro text check (char_length(p3_otro) <= 120),
  p4  text not null check (p4 in ('calidad_materiales', 'precio', 'diseno', 'atencion', 'cumplimiento')),
  p5  text not null check (p5 in ('mucha', 'regular', 'poca', 'ninguna')),
  p6  text not null check (p6 in ('muy_importante', 'importante', 'poco_importante', 'nada_importante')),
  p7  text not null check (p7 in ('calidad', 'buen_precio', 'disenos_modernos', 'excelente_servicio', 'garantia')),
  p8  text not null check (p8 in ('si', 'tal_vez', 'no')),
  p9  text not null check (p9 in ('facebook', 'instagram', 'tiktok', 'google', 'recomendaciones')),
  p10 text not null check (char_length(btrim(p10)) between 3 and 1000),

  -- Un envío digital siempre trae token; "Otro" solo se especifica en P3 = otro.
  constraint digital_requiere_token check (metodo = 'presencial' or token_participante is not null),
  constraint p3_otro_coherente check (p3 = 'otro' or p3_otro is null)
);

create index if not exists respuestas_creado_en_idx on public.respuestas (creado_en);

create table if not exists public.administradores (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  creado_en  timestamptz not null default now()
);

create table if not exists public.configuracion (
  id                  integer primary key default 1 check (id = 1),
  -- Mínimo de respuestas antes de publicar resultados agregados.
  umbral_resultados   integer not null default 30 check (umbral_resultados between 1 and 10000),
  mostrar_resultados  boolean not null default true,
  meta_muestra        integer not null default 200 check (meta_muestra between 1 and 100000),
  actualizado_en      timestamptz not null default now()
);
insert into public.configuracion (id) values (1) on conflict (id) do nothing;

-- Textos que redacta el equipo de investigación (análisis, conclusiones,
-- propuestas y descripción del muestreo realmente utilizado).
create table if not exists public.contenido_analisis (
  clave           text primary key check (clave ~ '^[a-z0-9_]{1,40}$'),
  texto           text not null default '' check (char_length(texto) <= 8000),
  publicado       boolean not null default false,
  actualizado_en  timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 2. Funciones auxiliares
-- ---------------------------------------------------------------------

create or replace function public.es_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.administradores a where a.user_id = auth.uid());
$$;

-- Total de encuestas: lo único que el público puede contar.
create or replace function public.total_respuestas()
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::integer from public.respuestas;
$$;

-- Conteos por opción de una columna (uso interno).
create or replace function public._conteo(col text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  resultado jsonb;
begin
  if col !~ '^p[1-9]$' then
    raise exception 'columna no permitida';
  end if;
  execute format(
    'select coalesce(jsonb_object_agg(v, n), ''{}''::jsonb)
       from (select %1$I as v, count(*) as n from public.respuestas group by %1$I) t',
    col)
  into resultado;
  return resultado;
end;
$$;

-- Resultados agregados para la sección pública.
-- Nunca devuelve filas individuales ni textos completos de P10: de la
-- pregunta abierta solo publica términos frecuentes que aparecen en al
-- menos 3 respuestas distintas.
create or replace function public.resultados_publicos()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  cfg      public.configuracion%rowtype;
  total    integer;
  terminos jsonb;
begin
  select * into cfg from public.configuracion where id = 1;
  select count(*) into total from public.respuestas;

  if not coalesce(cfg.mostrar_resultados, true) or total < coalesce(cfg.umbral_resultados, 30) then
    return jsonb_build_object(
      'total', total,
      'umbral', coalesce(cfg.umbral_resultados, 30),
      'meta', coalesce(cfg.meta_muestra, 200),
      'disponible', false);
  end if;

  with palabras as (
    select distinct r.id,
           w as termino
      from public.respuestas r,
           regexp_split_to_table(
             translate(lower(r.p10), 'áéíóúüàèìòù', 'aeiouuaeiou'),
             '[^a-zñ]+') as w
     where char_length(w) >= 4
       and w not in (
         'para','pero','como','que','porque','esta','este','estos','estas','eso','esto',
         'mas','muy','tiene','tienen','tener','hacer','hace','sean','sea','ser','son',
         'sus','sobre','todo','todos','toda','todas','cuando','donde','desde','hasta',
         'entre','tambien','solo','bien','creo','pues','algo','alguna','algun','cada',
         'otra','otro','otros','otras','mismo','misma','asi','ellos','ellas','nada',
         'empresa','empresas','maos','local','locales','ninguna','ninguno','recomendaria',
         'recomiendo','recomendacion','podria','puede','pueden','deberia','deben','debe',
         'mejor','mejorar','clientes','cliente','gente','personas','persona','hay','haya',
         'dar','den','tengan','hagan','siempre','mucho','mucha','muchos','muchas')
  ),
  conteo as (
    select termino, count(*) as n
      from palabras
     group by termino
    having count(*) >= 3
     order by n desc, termino
     limit 15
  )
  select coalesce(jsonb_agg(jsonb_build_object('termino', termino, 'n', n)), '[]'::jsonb)
    into terminos
    from conteo;

  return jsonb_build_object(
    'total', total,
    'umbral', cfg.umbral_resultados,
    'meta', cfg.meta_muestra,
    'disponible', true,
    'actualizado', now(),
    'preguntas', jsonb_build_object(
      'p1', public._conteo('p1'),
      'p2', public._conteo('p2'),
      'p3', public._conteo('p3'),
      'p4', public._conteo('p4'),
      'p5', public._conteo('p5'),
      'p6', public._conteo('p6'),
      'p7', public._conteo('p7'),
      'p8', public._conteo('p8'),
      'p9', public._conteo('p9')),
    'p10', jsonb_build_object(
      'respondidas', (select count(*) from public.respuestas where char_length(btrim(p10)) >= 3),
      'terminos', terminos)
  );
end;
$$;

-- Meta y umbral (públicos, sin datos de participantes).
create or replace function public.configuracion_publica()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'umbral', umbral_resultados,
    'meta', meta_muestra,
    'mostrar', mostrar_resultados)
    from public.configuracion where id = 1;
$$;

-- ---------------------------------------------------------------------
-- 3. Permisos (GRANT) y Row Level Security
-- ---------------------------------------------------------------------

alter table public.respuestas          enable row level security;
alter table public.administradores     enable row level security;
alter table public.configuracion       enable row level security;
alter table public.contenido_analisis  enable row level security;

-- Supabase concede todo a anon/authenticated por defecto: se retira y
-- se concede solo lo necesario, columna por columna.
revoke all on public.respuestas, public.administradores, public.configuracion, public.contenido_analisis
  from anon, authenticated;

-- Visitantes: solo insertar estas columnas (la fecha la pone el servidor).
grant insert (token_participante, metodo, duracion_segundos,
              p1, p2, p3, p3_otro, p4, p5, p6, p7, p8, p9, p10)
  on public.respuestas to anon, authenticated;
grant select, delete on public.respuestas to authenticated;

grant select on public.administradores to authenticated;
grant select, update (umbral_resultados, mostrar_resultados, meta_muestra, actualizado_en)
  on public.configuracion to authenticated;
grant select on public.contenido_analisis to anon, authenticated;
grant insert, update on public.contenido_analisis to authenticated;

revoke all on function public._conteo(text) from public, anon, authenticated;
grant execute on function public.es_admin()               to anon, authenticated;
grant execute on function public.total_respuestas()       to anon, authenticated;
grant execute on function public.resultados_publicos()    to anon, authenticated;
grant execute on function public.configuracion_publica()  to anon, authenticated;

-- Políticas: respuestas
drop policy if exists "publico_inserta_digital" on public.respuestas;
create policy "publico_inserta_digital" on public.respuestas
  for insert to anon
  with check (metodo = 'digital' and token_participante is not null);

drop policy if exists "autenticado_inserta" on public.respuestas;
create policy "autenticado_inserta" on public.respuestas
  for insert to authenticated
  with check (public.es_admin() or (metodo = 'digital' and token_participante is not null));

drop policy if exists "admin_lee_respuestas" on public.respuestas;
create policy "admin_lee_respuestas" on public.respuestas
  for select to authenticated
  using (public.es_admin());

drop policy if exists "admin_borra_respuestas" on public.respuestas;
create policy "admin_borra_respuestas" on public.respuestas
  for delete to authenticated
  using (public.es_admin());

-- Políticas: administradores (cada usuario solo ve si él mismo es admin)
drop policy if exists "ver_propio_registro" on public.administradores;
create policy "ver_propio_registro" on public.administradores
  for select to authenticated
  using (user_id = auth.uid());

-- Políticas: configuración
drop policy if exists "admin_lee_config" on public.configuracion;
create policy "admin_lee_config" on public.configuracion
  for select to authenticated using (public.es_admin());

drop policy if exists "admin_edita_config" on public.configuracion;
create policy "admin_edita_config" on public.configuracion
  for update to authenticated using (public.es_admin()) with check (public.es_admin());

-- Políticas: análisis (el público solo ve lo publicado)
drop policy if exists "publico_lee_publicado" on public.contenido_analisis;
create policy "publico_lee_publicado" on public.contenido_analisis
  for select to anon, authenticated
  using (publicado or public.es_admin());

drop policy if exists "admin_inserta_analisis" on public.contenido_analisis;
create policy "admin_inserta_analisis" on public.contenido_analisis
  for insert to authenticated with check (public.es_admin());

drop policy if exists "admin_edita_analisis" on public.contenido_analisis;
create policy "admin_edita_analisis" on public.contenido_analisis
  for update to authenticated using (public.es_admin()) with check (public.es_admin());

-- =====================================================================
-- 4. Dar de alta a un administrador (ejecutar aparte, una vez creado el
--    usuario en Authentication > Users > Add user):
--
--   insert into public.administradores (user_id)
--   select id from auth.users where email = 'correo-del-admin@ejemplo.com';
-- =====================================================================
