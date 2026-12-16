# MAOS · Plataforma de investigación de opinión pública

Sitio web académico para presentar a MAOS (Muebles y Asociados Ortiz Serrano,
Culiacán, Sinaloa), aplicar la encuesta de 10 preguntas, recopilar respuestas
reales en una base de datos y generar estadísticas, análisis y exportaciones
para el informe en PDF.

No contiene datos ficticios: el contador, las gráficas y la lectura
descriptiva se calculan únicamente con respuestas registradas.

## Contenido

| Archivo | Función |
|---------|---------|
| `index.html` | Sitio público: inicio, Conoce MAOS, proceso, objetivos, metodología, encuesta, resultados, análisis y conclusiones |
| `admin.html` | Panel privado del equipo de investigación |
| `assets/js/config.js` | **Único archivo que se edita**: URL y clave pública de Supabase |
| `assets/js/encuesta-datos.js` | Definición de las 10 preguntas y sus opciones |
| `assets/js/main.js` | Lógica del sitio público y del formulario |
| `assets/js/admin.js` | Panel: filtros, tablas, gráficas, exportaciones y edición del análisis |
| `assets/js/graficas.js` | Gráficas de barras y circulares, y exportación a PNG |
| `assets/js/analisis.js` | Lectura descriptiva automática a partir de los datos |
| `supabase/schema.sql` | Tablas, funciones y políticas de seguridad (RLS) |

Es un sitio estático (HTML, CSS y JavaScript sin compilación). La base de
datos y el inicio de sesión los proporciona [Supabase](https://supabase.com)
(plan gratuito suficiente para este proyecto).

## Puesta en marcha

### 1. Crear la base de datos

1. Crea una cuenta y un proyecto nuevo en Supabase.
2. Abre **SQL Editor > New query**, pega todo el contenido de
   `supabase/schema.sql` y presiona **Run**.
3. En **Authentication > Sign In / Providers**, desactiva
   **Allow new users to sign up**, para que nadie pueda registrarse por su
   cuenta.

### 2. Crear las cuentas de administración

1. En **Authentication > Users > Add user > Create new user**, crea la cuenta
   de cada integrante del equipo (correo y contraseña; marca
   *Auto Confirm User*).
2. En **SQL Editor**, autoriza cada cuenta:

```sql
insert into public.administradores (user_id)
select id from auth.users where email = 'correo-del-admin@ejemplo.com';
```

Una cuenta que inicia sesión pero no está en `administradores` no puede ver
ningún dato.

### 3. Conectar el sitio

En Supabase, abre **Project Settings > API** y copia los valores en
`assets/js/config.js`:

```js
window.MAOS_CONFIG = {
  supabaseUrl: 'https://TU-PROYECTO.supabase.co',
  supabaseAnonKey: 'TU-CLAVE-ANON-PUBLICA',
  metaMuestra: 200,
  intervaloActualizacion: 30
};
```

La clave **anon** está diseñada para usarse en el navegador: los permisos
reales los imponen las políticas del esquema. Nunca uses la clave
`service_role` en el sitio.

### 4. Publicar

Sube la carpeta completa a cualquier hosting estático, por ejemplo:

- **Netlify** o **Vercel**: arrastra la carpeta o conecta el repositorio.
- **GitHub Pages**: publica la carpeta desde la configuración del repositorio.

Después abre el sitio, contesta una encuesta de prueba, entra a
`admin.html`, comprueba que aparece y elimínala desde el detalle de la
respuesta.

## Seguridad y privacidad

- **Visitantes**: solo pueden *insertar* una encuesta (columna por columna;
  la fecha la asigna el servidor) y consultar el total y los conteos
  agregados. No pueden leer, modificar ni borrar respuestas.
- **Resultados públicos**: se publican a partir de un número mínimo de
  respuestas (30 por defecto, configurable). De la pregunta abierta solo se
  publican palabras que aparecen en al menos 3 respuestas; los textos
  completos se ven únicamente en el panel.
- **Una respuesta por participante**: el navegador genera un identificador
  aleatorio que la base de datos exige que sea único. No se recopilan
  nombres, teléfonos, correos, domicilios ni direcciones IP. Limitación: una
  persona podría responder otra vez desde otro dispositivo o borrando los
  datos del navegador; se recomienda mencionarlo en la metodología.
- **Calidad de datos**: cada respuesta guarda su duración. En el panel se
  puede filtrar por duración mínima para revisar respuestas demasiado
  rápidas. El formulario incluye un campo oculto contra envíos automáticos.

## Aplicación presencial

1. Inicia sesión en `admin.html` en la tableta o computadora que se usará.
2. Presiona **Captura presencial**: se abre la encuesta en modo presencial.
3. Cada envío se registra con método `presencial` y el formulario se
   reinicia para la siguiente persona (sin límite de una respuesta por
   dispositivo).

## Panel administrativo

- Total de encuestas, avance hacia la meta, método de recolección,
  duración mediana y respuestas por día.
- Filtros por fecha, método, respuesta a cualquier pregunta y duración.
- Gráficas por pregunta con porcentajes y cantidad de personas.
- Tabla cruzada: intención de contratación (P8) según reconocimiento (P2).
- Tabla de respuestas individuales con detalle y eliminación de registros de
  prueba.
- Recomendaciones (P10) con buscador y términos frecuentes.
- Exportaciones: respuestas en CSV, libro de Excel (.xlsx) con hojas de
  respuestas, frecuencias, recomendaciones y ficha, tablas de frecuencia
  en CSV, cada gráfica en PNG e informe imprimible para guardar como PDF.
- Editor de textos: procedimiento de muestreo, interpretación de cada eje y
  pregunta, conclusiones y propuestas. Solo lo marcado como *publicado*
  aparece en el sitio.
- Configuración de la meta, del umbral de publicación y de la visibilidad de
  los resultados.

## Información pendiente de MAOS

El sitio no incluye historia, antigüedad, dirección exacta, número de
colaboradores, certificaciones, garantías, precios ni cifras de ventas.
Cuando la empresa los confirme, se pueden agregar en la sección
`#conoce` de `index.html`.

## Fotografías

Las imágenes son fotografías de referencia de Unsplash y se identifican como
tales en el sitio. Si alguna no carga, se muestra un fondo neutro. Para usar
fotografías propias, colócalas en `assets/img/` y cambia el atributo `src`
en `index.html`. Fotografías de proyectos reales de MAOS solo deben usarse
con autorización de la empresa.

## Si se modifica el cuestionario

Las opciones están definidas en dos lugares que deben coincidir:
`assets/js/encuesta-datos.js` (claves y textos) y las restricciones `check`
de `supabase/schema.sql`.
