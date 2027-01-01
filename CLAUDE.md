# monedas

Gemela de `vinilos` (mismo estilo y misma forma de trabajar): foto de una moneda → Gemini la lee → búsqueda en Numista → ficha.

## Versionado (obligatorio en cada push)

- La versión vive solo en `index.html`: en la cabecera (`.app-version`) y como `?v=` en `styles.css`, `app.js` y el import map. Al publicar, sustituye la versión en **todas** sus apariciones de ese archivo.
- El `?v=` evita que Safari (caché de 10 min de GitHub Pages) siga usando JS/CSS antiguos. Todo módulo `.js` nuevo debe añadirse al import map.
- `update.js` recarga la app sola cuando hay otra versión publicada: la lee del `.app-version` de `index.html`, así que sin subir la versión nadie recibe el cambio.
- Publica siempre en `main` al terminar y probar un cambio, sin preguntar (lo pidió el usuario).
- Sube la versión en **cada** push a `main`, para que el usuario compruebe en el móvil qué versión está probando.
- Desde `1.0.0` (MVP terminado), formato semver: `1.0.<n>` para arreglos y `1.<m>.0` para funciones nuevas.

## Supabase (usuario y contraseña)

- Proyecto `muscledex` (`lmfdpetsqmmymbuwbziw`), compartido con otra app: todo lo de Monedas lleva el prefijo `monedas`.
- Las llaves de Gemini y Numista están cifradas en Vault (`monedas_gemini_key`, `monedas_numista_key`) y las funciones las leen con la función SQL `monedas_llave` (solo `service_role`). Si existen los secretos `GEMINI_KEY` / `NUMISTA_KEY`, tienen prioridad. Nunca van al navegador.
- `monedas-gemini` y `monedas-numista` (código en `supabase/functions`, desplegadas con `verify_jwt: false` porque comprueban ellas la sesión) solo dejan pasar a usuarios de la tabla `monedas_usuarios`. Devuelven la respuesta de fuera dentro de `{ status, body }`.
- Esquema `monedas` (expuesto en la API, `pgrst.db_schemas` del rol `authenticator`; si se cambia, conservar los de las otras apps): `coleccion` (RLS: cada invitado lo suyo), `traducciones` (los invitados leen y añaden) y `cache` (solo `service_role`; respuestas de Numista, 30 días, las usa `monedas-numista` salvo en las búsquedas). `monedas_usuarios` y `monedas_llave` siguen en `public`.
- «Mis monedas»: `history.js` guarda en el móvil una lista por usuario y apunta lo que falta por subir; `sync.js` sube eso y luego baja la lista. Todo cambio en la lista debe pasar por las funciones de `history.js`.
- Si cambias una función, vuelve a desplegarla (y el `_shared/common.ts` con ella).

## Gemini

- `identify` (`ai.js`) pregunta primero al modelo ligero (1-3 s). Si falla o no contesta en 4 s, pregunta también al siguiente, a la vez, y gana la primera respuesta buena (máximo 15 s por modelo). El modelo grande iba primero hasta la 1.6.1: estaba saturado y las búsquedas tardaban más de 30 s.

## Numista

- Plan gratuito: 2.000 consultas al mes. Cada búsqueda y cada ficha gasta una; las fichas y la lista de países se guardan en el móvil 30 días para ahorrar cupo. No añadas consultas sin necesidad.
- La búsqueda de Numista no trae el metal: cada candidato que se enseña pide su ficha (`getType`, con caché) para la pastilla del metal. Por eso «✓ Es esta» luego no gasta.
- Numista da los títulos en inglés aunque se pida `lang=es`: `translate.js` los traduce con Gemini (una llamada por lista, guardadas en el móvil). Los textos así se marcan con `trEl` / `data-tr`; en el historial se guarda el título original.
- «¿Cuánto vale?» en la ficha: se pide solo al abrir la ficha completa (años de la moneda, 1 consulta, y precio del año elegido, 1 consulta), con caché de 30 días. Si ese año no tiene precio, «Ver precios de otros años» mira los más cercanos de 6 en 6, solo al pulsar (1 consulta cada uno). `monedas-numista` deja pasar `/types/{id}/issues` y `/types/{id}/issues/{issue}/prices`.
- Metal y precio en «Mis monedas»: se piden solo de las monedas visibles, de una en una, y se guardan en la propia moneda (`metal` y `price` en el historial), así que gastan una sola vez (2 consultas el precio y 1 el metal, o 0 si la ficha está en el móvil). Al ordenar por precio se piden también los de las monedas que no se ven.
- Precios de más de 30 días: nunca se borran de la pantalla. Se enseña el que había y se pide el nuevo por detrás (`onFresh` en `getPrices`, `price.at` en la colección); si falla o Numista ya no tiene, se queda el anterior.
- La búsqueda por imagen de Numista es de pago: la foto la lee Gemini y luego se busca por texto.
- La API se consulta a través de `monedas-numista`. Las fotos sí se cargan directamente, pero Numista no siempre deja enseñarlas dentro de otra web. `coinImg` en `app.js` prueba varias rutas por foto (directa sin Referer, wsrv.nl, i0.wp.com, wsrv otra vez y luego la miniatura): no las quites, con ellas cargan todas.
