# FluxShield en VireoPlayTV

Guía de mantenimiento y diagnóstico para Android TV ARMv7. Si reaparecen anuncios, empieza por anotar **versión del APK, generación activa en FluxShield → Rule version, estado del interruptor principal, modo de avance rápido y el texto de FluxShield → Actividad desde el inicio**. Dos equipos con el mismo APK pueden tener reglas distintas.

## Prioridad del bloqueo

Desde 0.1.24, al cambiar solo «Acelerar anuncios residuales», las opciones enviadas al motor deben ser idénticas, incluso tras reiniciar. Con FluxShield activo comprobar estas tres garantías en solicitudes y respuestas compatibles:

1. Mantener los bloqueos de red, incluido `initplayback` con los parámetros publicitarios de TV.
2. Mantener la marca `isInlinePlaybackNoAd` en `player`, `get_watch` y `reel/reel_item_watch`. Es siempre la primera forma; las de respaldo solo entran si el servidor la rechaza.
3. Eliminar la programación publicitaria de `player`, `reel/*`, `get_watch` y `navigation/resolve_url`, sin alterar licencias. El DRM limita la intervención sobre los formatos y la reproducción.

La aceleración solo actúa después, sobre anuncios visibles. Si reaparece publicidad, comprobar primero el ajuste guardado y la generación activa en el mismo equipo. En 0.1.23 el interruptor enviaba `ads.fast-forward` y permitía anuncios. El [contraste ADB](VALIDATION.md#residual-ad-playback) aisló ese cambio en dos vídeos, sin determinar cuánto aporta cada capa por separado.

Antes de publicar, ejecutar `npm run check`, `python3 tooling/test-native-java-logic.py` y `cargo test --locked --manifest-path engine/content-filter/Cargo.toml`. Verificar la actualización sobre una instalación con el ajuste activado. Una prueba del token antiguo en el motor comprueba compatibilidad, nunca autoriza volver a emitirlo desde el menú.

## Método: de la fuente a la TV

Así se recuperó el bloqueo en 0.1.24 y así se amplía. Cada paso deja algo comprobable, y no se pasa al siguiente sin él.

| Paso | Qué se hace | Dónde queda |
|---|---|---|
| 1. Fuente | Once listas de uAssets, EasyList y EasyPrivacy avisan de rutas y campos nuevos. Las capturas del cliente de TV y las pruebas ADB confirman cuáles existen ahí. | [Vigilancia de reglas](../tooling/fluxshield-upstream.mjs) y [evidencia](evidence) |
| 2. Decisión | Cada entrada se adopta, se declara cubierta o se rechaza con su motivo. No se copian listas ni guiones: se escribe una regla propia para la ruta de TV. | [Inventario](../engine/content-filter/upstream/youtube-rules.lock.json) |
| 3. Capa | Se elige la primera capa que lo resuelve (tabla siguiente). Si basta una regla de la gramática instalada, no se toca el código. | [Lista](../engine/content-filter/lists/default-rules.txt) o motor |
| 4. Prueba | Un caso con anuncio que falle antes y pase después, y uno legítimo que quede intacto byte a byte. | [Pruebas del motor](../engine/content-filter/src/lib.rs) |
| 5. Contraste | El motor y la lista anteriores se comparan con los nuevos sobre las mismas entradas. Solo puede cambiar lo que se quería cambiar. | [VALIDATION.md](VALIDATION.md) |
| 6. Coste | Se cuentan instrucciones y tamaño del módulo antes y después. Una librería se queda si aporta algo que las reglas usan. | [VALIDATION.md](VALIDATION.md) |
| 7. Entrega | Las reglas van por el canal firmado. El código va en un APK. | [Comprobaciones y entrega](#comprobaciones-y-entrega) |

Las capas actúan en este orden. Cada una cubre lo que se escapa de la anterior:

| Capa | Qué consigue | Alcance actual |
|---|---|---|
| 1. Red | La petición publicitaria no sale. | `initplayback` con `oad`, `player/ad_break`, `get_midroll_info` y dominios publicitarios. Tras ver un anuncio en pantalla, también el [inicio combinado](#cierre-del-inicio-combinado). |
| 2. Marca de la solicitud | El servidor recibe que la reproducción va sin anuncios. | `player`, `get_watch` y `reel/reel_item_watch`. Si el servidor rechaza la marca, [cambia de forma](#cambio-de-forma-al-pedir-el-vídeo). |
| 3. Poda de la respuesta | Los anuncios programados desaparecen antes de que la página los lea. | `player`, `get_watch`, `reel/*` y `navigation/resolve_url`. Las tarjetas, en Inicio, búsqueda, siguiente, guía y Shorts, también cuando ocupan solas un `richItemRenderer`, `richSectionRenderer` o `shelfRenderer`. `get_watch` reúne `player` y `next`: desde la generación 1798477613 sigue todas las reglas de ambas, y una prueba falla si una regla nueva la olvida. |
| 4. Espera SABR | El vídeo no se queda parado por un anuncio que ya no está. | Respuestas de flujo de hasta 4096 bytes. Si no declaran su tamaño, solo las 32 primeras de cada reproducción (desde 0.1.27). |
| 5. Cosmética | Se ocultan restos visuales de la página. | Ajuste opcional. |
| 6. Fin del anuncio | Un anuncio que llega a la pantalla se lleva a su final: con su propia fuente de vídeo, o cosido dentro del vídeo si el reproductor lo declara. | Con `ad-showing` y FluxShield activo, sin ajuste aparte (desde 0.1.27). Ver [Anuncios que llegan a la pantalla](#anuncios-que-llegan-a-la-pantalla). |
| 7. Aceleración residual | Un anuncio unido al flujo pasa silenciado y acelerado. | Solo con `ad-showing`. Apagada por defecto. |

La prueba `packaged_rules_cover_every_reviewed_endpoint_and_key` cruza el inventario con la lista empaquetada: si una fuente añade una ruta o alguien retira una regla, falla y obliga a decidir.

Dos pruebas más recorren las direcciones con cada tipo de solicitud que distingue el interceptor. `covered_addresses_are_blocked_as_any_kind_of_request` exige que lo revisado se bloquee se envíe como se envíe. `essential_services_are_allowed_as_any_kind_of_request` exige que [estas direcciones](../engine/content-filter/tests/fixtures/network-allowed.txt) sigan abiertas: inicio de sesión, licencias DRM, reproducción, historial y rutas que solo se parecen a una bloqueada. Al añadir una regla de red, añade ahí su ruta parecida.

**Telemetría: qué se corta y qué se deja.**

| Destino | Decisión |
|---|---|
| `log_event`, `api/stats/ads`, `ptracking`, `pagead`, `userpaneltv-pa` | Bloqueado. Desde la generación 1798387456, con cualquier tipo de solicitud; antes `pagead` pasaba si se enviaba como `ping`. En `pagead` se siguen permitiendo vídeo, estilos y fuentes. |
| `adtrafficquality.google`, `2mdn.net`, `adservice.google.*`, `google.*/pagead/`, `fcmatch`, `csi.gstatic.com` | Bloqueado desde la generación 1798122434. |
| `client_204`, `csi_204`, `gen_204`, `youtube.com/error_204`, `play.google.com/log`, `google-analytics.com`, `googletagmanager.com` | Bloqueado desde la generación 1798254701. `generate_204` comprueba la conexión y sigue permitido. Desde la generación 1798299516 también se cortan sin parámetros en la dirección, por ejemplo al enviarlos por POST. |
| `log_event` y `player/ad_break` en `youtubei.googleapis.com` | Bloqueado desde la generación 1798299516. Es la misma API en su dominio propio, que está exento del resto de reglas. |
| Respuestas y peticiones de `youtubei/v1` en `youtube.googleapis.com` | Se podan y se marcan igual que en los otros dos dominios de la API. Necesita un APK nuevo (parche 0001). Preventivo: no se ha visto al cliente de TV usar ese dominio. |
| `player/ad_break` en `youtube.googleapis.com` | Bloqueado desde la generación 1798387456. Preventivo: no se ha visto al cliente de TV usar ese dominio para esta ruta. |
| `accounts.google.com/log`; los avisos `gen_204`, `client_204` y `csi_204` en `googlevideo.com`, `ytimg.com`, `accounts.google.com` y `youtubei.googleapis.com`; `api/stats/ads`, `api/stats/qoe`, `ptracking`, `pcs/activeview`, `error_204`, `player_204`, `cspreport`, `get_midroll_info` y `pagead/` en los dos dominios de la API | Bloqueado desde la generación 1798629972. Las excepciones de vídeo, imágenes e inicio de sesión los dejaban pasar. Cada regla lleva el dominio y el principio de la ruta: una regla general con `$important` bloquearía también un vídeo cuya dirección contuviera ese texto. Preventivo: no se han visto en la TV. |
| `youtube.com/pcs/activeview` | Bloqueado desde la generación 1798477613. Mide si un anuncio fue visible. Preventivo: el cliente de TV no lo nombra en los guiones revisados. |
| Identificador publicitario de Android | La página recibe un identificador a cero y el seguimiento limitado ([parche 0026](../engine/cobalt/patches/0026-no-engine-telemetry.patch)). Quitar el permiso solo bastaba desde Android 13: en versiones anteriores se entregaba el real. Requiere APK. |
| Informes de fallos de Cobalt a `clients2.google.com/cr/report` | No pasan por FluxShield: los envía un proceso nativo. El [parche 0016](../engine/cobalt/patches/0016-local-crash-reports.patch) los deja en el aparato. Requiere APK. |
| Informes de error de red del navegador (`gvt2.com` y similares) | Cobalt ya deniega su envío: no tiene gestor de permisos y Chromium los rechaza. Sin cambios. |
| Informes del navegador que piden los servidores (Reporting API y Network Error Logging) | Ya se denegaba su envío. El [parche 0027](../engine/cobalt/patches/0027-no-reporting-api.patch) los deja fuera del motor. Requiere APK. |
| Huella de compilación de la TV, versión de Google Play, tipo de Android TV y ámbito de certificación | Van en cabeceras `Sec-CH-UA-Co-*`. Cobalt las añadía a todas las conexiones seguras de la página. El [parche 0029](../engine/cobalt/patches/0029-client-hints-scope.patch) las limita a `youtube.com`, `googleapis.com`, `googlevideo.com` y `google.com`. No se retiran ahí: el código no dice qué decide YouTube con ellas. Requiere APK. |
| Librerías de Google Play (mensajes de texto, ubicación y su base común) | El [parche 0028](../engine/cobalt/patches/0028-no-google-play-services.patch) deja de enlazarlas. Requiere APK. |
| Métricas internas de Cobalt, y registros de fallos y bloqueos que la página puede pedir | El parche 0026 no se los entrega a la página, así que no importa adónde los enviara. Requiere APK. |
| Nombre del aparato y ámbito de certificación | Permitido: el primero identifica la TV al enlazar el móvil y el segundo forma parte del cliente certificado. |
| `api/stats/qoe` | Bloqueado desde la generación 1798308291. Informa del códec, el ancho de banda, los cortes y los errores de cada vídeo. |
| `play.googleapis.com/log`, `youtube.com/player_204`, `log_event` en `youtube.googleapis.com` | Bloqueado desde la misma generación. |
| Avisos de la política de seguridad de la página (`csp.withgoogle.com`, `youtube.com/cspreport`) | Bloqueado desde la misma generación. Van aparte de los informes del navegador y pueden describir elementos añadidos por la app. |
| Si Android cerró la app por falta de memoria en la sesión anterior | El parche 0026 responde siempre que no. Requiere APK. |
| `api/stats/playback`, `watchtime` | Permitido: son el historial y el punto donde se dejó el vídeo. Cortarlos los quita. |
| `api/stats/delayplay` | Permitido: repite el vídeo y la sesión que ya lleva `playback`, así que cortarlo no oculta nada. |
| `api/stats/atr` | Permitido: es la comprobación del cliente. Dos listas lo bloquearon en 2025, se relacionó con una caída de las visitas contadas a los canales y la regla se retiró. |
| `att/get`, `jnn-pa.googleapis.com`, `oauth2`, `accounts.google.com`, alta de Widevine en `www.googleapis.com` | Permitido: comprobación del cliente, inicio de sesión y licencias. Las direcciones están en la lista de prueba de lo que nunca se bloquea, también `Waa/Create` y `Waa/GenerateIT` de `jnn-pa`. |
| Sonda `*-panelresearch.googlevideo.com` | Permitida: su fallo es lo que inicia el registro en el panel, y ese registro sí está bloqueado. |

**Lo que envía VireoPlayTV por su cuenta.** Ninguna función envía estadísticas de uso.

| Función | Destino | Qué viaja |
|---|---|---|
| FluxSkip y FluxClarity | `sponsor.ajay.app`, `dearrow-thumb.ajay.app` | Sin cookies. Para segmentos y títulos, solo el principio de un resumen del identificador. Para una miniatura, el identificador del vídeo. |
| Reglas y actualizaciones | `raw.githubusercontent.com`, `api.github.com`, `github.com` | Descarga, sin identificador del aparato. |
| Copia de ajustes | Copia de seguridad de Android | Los ajustes de la app, si la TV tiene activada la copia. |

**De dónde sale cada decisión** (consultado el 2026-12-26).

| Dato | Fuente |
|---|---|
| `qoe` se puede cortar | [AdGuard, specific.txt](https://github.com/AdguardTeam/AdguardFilters/blob/683cb94391c5458c8c581b9acb6051d621570048/SpywareFilter/sections/specific.txt), línea 6321, lo bloquea en `youtube.com`. EasyPrivacy bloquea una de sus formas. [MediaServiceCore](https://github.com/yuliskov/MediaServiceCore/blob/4e0f0f40370836c3388721b7b781da6d5ece173b/youtubeapi/src/main/java/com/liskovsoft/youtubeapi/track/TrackingApi.java), usado en Android TV, solo envía `playback` y `watchtime` y mantiene el historial. |
| `player_204` y `play.googleapis.com/log` | AdGuard, misma revisión: `specific.txt`, línea 6324, y `mobile.txt`, líneas 1276 y 1277. |
| `playback` mantiene el historial | EasyPrivacy [retiró su regla](https://github.com/easylist/easylist/commit/b3e33b360dce8d4c79fd93879cce4f30cd285075) porque rompía el historial. |
| `atr` y las visitas | [Análisis de Jeff Geerling](https://www.jeffgeerling.com/blog/2025/digging-deeper-youtubes-view-count-discrepancy). EasyPrivacy conserva la regla comentada. |
| Avisos de la política de seguridad | Diseño propio. Ninguna lista revisada los nombra para YouTube y no se ha capturado su envío en una TV. |
| TizenTube y youtube-webos | Su código no corta ningún envío de telemetría: solo quitan anuncios de las respuestas. |

**Lo que no se hace y por qué.** No se bloquea `initplayback` sin `oad` de entrada: puede ser contenido. Solo se cierra si un anuncio llega a la pantalla. No se retienen todas las respuestas de vídeo sin longitud, solo las primeras de cada reproducción: hacerlo siempre obligaría a copiar todo el vídeo en la TV. No se recorta la espera en respuestas de más de 4096 bytes: ya traen vídeo, y ahí la espera es el ritmo normal de descarga, no la de un anuncio retirado. `adSlotRenderer` como miembro suelto se quita desde 0.1.27 con `!vf-prune-loose`: si define una tarjeta de una lista, se va la tarjeta entera. Los motores anteriores dejarían un objeto vacío, por eso leen esa línea como comentario. No se tocan `daiConfig` ni `adBreakHeartbeatParams`, que no programan por sí solos un anuncio que hayamos observado. Estos casos se reabren con una lectura de «Actividad» o una captura.

## Anuncios que llegan a la pantalla

Si un anuncio escapa a las capas de red, se distinguen los casos por la duración de la fuente que se está reproduciendo y por lo que declara el reproductor:

| Caso | Cómo se reconoce | Qué se hace |
|---|---|---|
| Anuncio con fuente propia | `ad-showing`, fuente de 180 segundos o menos y al menos 5 segundos más corta que el vídeo, según los datos del propio vídeo | Se salta al final del anuncio. Hasta 6 saltos por pausa. |
| Anuncio cosido por el servidor dentro del vídeo | `ad-showing`, el reproductor lo declara (`SSAP, AD`) con su posición y duración, y la fuente dura lo que el vídeo más el anuncio | Tras un segundo de comprobación se avanza justo lo que le queda al anuncio. Hasta 6 saltos por pausa y 2 al mismo punto: el decodificador cae siempre en el mismo fotograma, y repetir el salto solo gastaba los que hacían falta para el anuncio siguiente. |
| Anuncio cosido que el reproductor no declara | `ad-showing` y el flujo marca la pausa, o declara cuánto dura el anuncio y la pausa se vio empezar | Tras un segundo se avanza hasta el final de la pausa marcada o del anuncio. Ver el apartado siguiente. |
| Anuncio cosido sin ninguno de esos datos | `ad-showing` y ni el reproductor ni el flujo aclaran cuál es | No se salta: se podría perder vídeo. Queda la aceleración residual, si está encendida. |

No se salta en contenido protegido, en directos ni cuando se desconoce la duración del vídeo. Un anuncio más largo que el vídeo tampoco se salta. El servidor puede contar el salto como anuncio no visto; no se ha medido si reacciona. Código: [stitched-ad-skipper.ts](../modules/playback/stitched-ad-skipper.ts).

**El final de un anuncio no es el final del vídeo.** Al terminar un anuncio con fuente propia, la sesión del vídeo sigue abierta: la cola, el canal y el temporizador no avanzan. Vale también si el reproductor quita `ad-showing` antes del último `timeupdate` de esa fuente y después llega `seeked` o `ended`. Al cambiar de sesión se descartan los saltos y tiempos anteriores, aunque se reutilice el elemento de vídeo. Un anuncio cosido al final del vídeo sí termina con él, también si el reproductor no lo declara: la fuente que ya mostró el vídeo sin la marca es el vídeo. Código: `endsAd` en [stitched-ad-skipper.ts](../modules/playback/stitched-ad-skipper.ts).

**Directos.** Una ventana de directo corta se parece a un anuncio mientras dura la marca. Hasta haber visto el directo, solo se salta una fuente que empieza por su principio y no cambia de duración.

**Por qué se espera un segundo en el anuncio cosido.** Tras un salto, el reproductor puede seguir informando del anuncio anterior. Saltar con ese dato quitaría vídeo. Por eso el inicio calculado del anuncio tiene que ser el mismo en dos lecturas separadas por un segundo de reproducción: un dato atrasado se queda quieto mientras el vídeo avanza, y no pasa la comprobación.

**Para saber qué vía usa YouTube.** Actividad añade «Pausas dentro del propio video» cuando una pausa se reproduce al menos un segundo sobre la fuente del vídeo. Si sube y «Anuncios saltados» no, hay anuncios cosidos que el reproductor de TV no declara. Si solo sube «Pausas publicitarias en pantalla», el anuncio traía su propia fuente. El recuento es local e incluye los títulos protegidos, que nunca se saltan. En cada una de esas pausas el registro (`adb logcat -s VireoPlay`) añade una línea `ads.inside` con lo que el reproductor declara: si el título está protegido, la marca (`mark`), la posición y duración del anuncio, el estado y los segundos que la fuente dura de más. Un dato que falta es una función que el reproductor de TV no ofrece. No lleva direcciones, títulos ni identificadores. La marca del reproductor puede ser `ad-showing` o `ad-interrupting`.

**Sin confirmar en TV.** La señal se ha visto usar en la web de escritorio. Si el reproductor de TV no ofrece `getProgressState` o la marca `SSAP, AD`, el anuncio sigue, igual que antes. El salto no evita que el servidor inserte el anuncio.

### Anuncios embebidos: lo que declara el flujo

El servidor puede unir los anuncios al vídeo en un solo flujo. No hay entonces una petición de anuncio que bloquear ni un campo que quitar. Pero el flujo tiene que describir cada vídeo que lleva antes de enviar sus datos: su identificador y dónde termina (parte 42). Un anuncio unido es otro vídeo dentro del flujo, así que esa descripción da su duración exacta. Si el anuncio va cosido en los propios segmentos del vídeo, no tiene descripción, pero el servidor marca la pausa en la línea de tiempo: dónde empieza y cuánto dura en total (parte 69). También puede situar cada anuncio (parte 71), y cada segmento empieza diciendo qué anuncios contiene, en MP4 y en WebM. La investigación completa, con sus fuentes y lo descartado, está en [ADR 0008](adr/0008-fluxshield-ads-joined-to-the-stream.md).

| Paso | Qué ocurre | Dónde |
|---|---|---|
| 1. Activar | Si la respuesta del reproductor anuncia anuncios cosidos por el servidor (`daiConfig.enableServerStitchedDai`), la opción `ads.read-stream` se activa en ese momento, antes del primero. Sin ese aviso, la activa el primer anuncio embebido que el reproductor no declara, si la duración es finita y sobran al menos 3 segundos. El plazo de 30 días se renueva con cada detección válida. En títulos protegidos se apaga: nunca se saltan. | [streamed-ads.ts](../modules/playback/streamed-ads.ts) |
| 2. Leer | El motor recorre las cabeceras del flujo según pasa. En segmentos con reloj, examina hasta 4 KiB iniciales, antes de la imagen o el sonido, para leer qué anuncios contienen, y salta el resto por tamaño. Conserva hasta cuatro prefijos por respuesta sin modificar el flujo. Guarda en memoria los últimos 32 vídeos descritos y las últimas 16 pausas marcadas, cada uno con una clave de su flujo. | [stream_videos.rs](../engine/content-filter/src/stream_videos.rs), regla `!vf-stream-videos` |
| 3. Emparejar | Solo cuenta el flujo que trajo el vídeo en pantalla: nada de lo del vídeo anterior o el siguiente. Con el anuncio en pantalla se busca cuál es: la pausa que el servidor marcó en ese punto, entera; si no hay marca, el que nombra el reproductor o, si no lo nombra, aquel cuya duración explica por sí sola todo lo que la fuente dura de más. Sin clave de flujo se exige que el reproductor nombre el anuncio y se descartan las marcas anónimas. El orden de varios anuncios solo sirve al inicio, en un flujo identificado y sin un salto previo por nombre en esa pausa. | `findStreamedAd` |
| 4. Saltar | Se avanza desde el inicio de la pausa la duración del anuncio. Con la marca del servidor vale también para una pausa en la que se entra con un salto y para varias en un mismo vídeo. Sin ella, ese inicio se toma algo antes, nunca después, para no perder vídeo: puede quedar hasta medio segundo de anuncio. | [stitched-ad-skipper.ts](../modules/playback/stitched-ad-skipper.ts) |

**Relojes y reintentos.** Si el reloj publicitario devuelve la duración del vídeo completo, se comprueba el flujo. El lector descarta posiciones negativas o fuera de la pausa y toma el final positivo más temprano si las señales de cierre discrepan. Solo se consume el identificador y se pasa al siguiente anuncio cuando se confirma la llegada. Si el reproductor ignora el salto, se exige otro segundo de confirmación. Hay seis intentos por pausa que no avancen; los que llegan más lejos no gastan, porque una pausa larga contada por segmentos necesita muchos.

**Evitar un segundo salto.** Si el reproductor mantiene el mismo identificador tras el salto, se deja pasar el tiempo hasta tener datos nuevos. Cada identificador del flujo se usa una vez por pausa. Una marca de pausa (parte 69) debe quedar a 2,5 segundos o menos del inicio estimado cuando se conoce, salvo que otra marca de la misma pausa ya acertara. Lo que dicen los segmentos o la parte 71 va en el reloj del propio vídeo y no lo necesita: así se salta el segundo anuncio aunque el primero no se anunciara. Cambiar de título borra el historial de la pausa aunque se reutilice el elemento de vídeo.

**Cambio desde el menú.** Al apagar FluxShield, la app retira `ads.read-stream` de las opciones enviadas al motor aunque el vídeo anuncie publicidad embebida. Al reactivarlo, vuelve a evaluar si necesita leer el flujo. Para comprobarlo, ejecuta `bash tooling/test-embedded-ads.sh` con el módulo nativo y el paquete de la app compilados. El caso de cambio desde el menú comprueba la opción enviada y el punto de llegada al reactivar el bloqueo. La prueba no mide las copias de una descarga ya abierta en Cobalt.

**Coste.** Con la lectura apagada: el vídeo conserva su canal original. Con la opción activa, el proceso nativo copia el vídeo una vez, de un canal al otro, sin memoria intermedia ni cambio de hilo. Lo que no cabe espera en el canal de la red.

**Pausas acortadas.** Si una pausa de la parte 69 termina antes de lo previsto por la parte 71, limita el anuncio solapado al cierre más temprano. Comprueba ambos órdenes de llegada. Compara los límites en milisegundos para conservar el anuncio que empieza justo al cierre, también cuando llega en un segmento MP4 o WebM.

**Directos.** Se puede saltar el anuncio previo en su propia fuente. Cuando el directo ya está en marcha, compara la fuente del elemento al saltar y al recibir el final. Si la ventana cambia de duración con la misma fuente, conserva la reproducción. Sin una dirección de fuente disponible, una duración menor sigue siendo una señal ambigua que hay que comprobar en TV.

**Qué sigue sin saltarse.** Los títulos protegidos y los anuncios dentro de un directo. Si el servidor no marca la pausa: un anuncio en el que se entra a mitad con un salto y, si el reproductor no nombra el anuncio, varias pausas en un mismo vídeo. Si no avisa antes: el primero que llega a la TV.

**Sin confirmar en TV.** El formato sale de clientes que ya leen este flujo y las pruebas usan flujos construidos con él. No hay ninguna captura de un anuncio embebido en el cliente de TV. La línea `ads.inside` del registro muestra en `named` si el reproductor nombra el anuncio y en `streamed` qué duraciones y pausas (`break:inicio+duración`) declaró el flujo, sin identificadores; `announced`, si el reproductor avisó antes.

#### Cómo leerlo en la TV

Con el APK que lleve este cambio, durante un anuncio dentro del vídeo:

1. `adb logcat -s VireoPlay` y buscar `ads.inside`. Sale una línea por pausa, tras un segundo de anuncio.
   La línea muestra los acumulados hasta ese momento. `attempts` cuenta solicitudes, `confirmed` llegadas entre 0,5 s antes y 1 s después del destino con la misma duración, también las que caen hasta 5 s antes en un fotograma anterior y las de un anuncio con fuente propia que el reproductor ya cambió, `unconfirmed` intentos sin esa confirmación y `returns` retrocesos de más de 1 s durante la pausa. Un retroceso manual también puede contar. El salto de esta pausa puede ocurrir después de la línea.
2. En FluxShield, «Actividad desde el inicio»: anotar «Pausas dentro del propio video» y «Anuncios saltados».
3. Guardar la línea entera, la versión y si había sesión iniciada. No contiene direcciones, títulos ni identificadores.

| Lectura | Qué significa | Siguiente paso |
|---|---|---|
| No sale `ads.inside` y sube «Pausas publicitarias en pantalla» | El anuncio traía su propia fuente | No es embebido. Mirar las capas de red y el salto de fuente propia |
| `mark="SSAP, AD"` con `position` y `adLength` | El reproductor declara el anuncio | Debe saltarse. Si no, revisar `extra` frente a `adLength` |
| `streamed` con `ad:inicio+duración` | Los segmentos o la parte 71 sitúan un anuncio. Hay hasta 16 intervalos de segmentos, sin salvar huecos. | Debe saltarse. Comprobar los límites en la TV. Un intervalo de segmentos que coincide con una pausa de la parte 69 cede ante ella. |
| `streamed` con `break:inicio+duración` | El servidor marca la pausa | Debe saltarse. Si no, el inicio no cuadra con la línea de tiempo: comparar con el momento del anuncio |
| `named=other` y una duración `other:` en `streamed` | El reproductor nombra el anuncio y el flujo lo describe | Debe saltarse si la pausa se vio empezar |
| `named=none` o `video`, y las duraciones `other:` suman `extra` | Se reconoce por la suma | Debe saltarse si es un solo anuncio o la pausa abre el vídeo |
| `streamed=""` en el primer anuncio | La lectura no estaba encendida | Normal si `announced=false`. Debe tener datos en el siguiente vídeo con anuncio |
| `streamed=""` también después | El cliente de TV no recibe este formato, o la opción no llega al motor | Comprobar la generación de reglas y la versión. Si están bien, hace falta una captura del tipo de respuesta, sin contenido |
| `extra` cerca de 0 | La duración de la fuente no incluye el anuncio | El diseño no cubre este caso. Volver a investigar con ese dato |

#### Mantenerlo al día

La vigilancia diaria cubre las reglas, no el formato del flujo. Estas fuentes se revisan a mano antes de cada versión, desde el commit anotado, y el resultado se escribe en [VALIDATION.md](VALIDATION.md):

| Fuente | Último commit leído | Qué mirar |
|---|---|---|
| [googlevideo](https://github.com/LuanRT/googlevideo) | Versión 5.2.0 | `protos/video_streaming`: `format_initialization_metadata`, `media_header`, `src/utils/EmsgSegmentMetadata.ts`, y el número de las partes 20, 21, 22, 42, 69 y 71 |
| Reproductor web de YouTube | `c271e571` (15 de octubre de 2026) | `Stitched-Video-` y la parte 71. Cómo encontrarlo, en [ADR 0008](adr/0008-fluxshield-ads-joined-to-the-stream.md#what-the-official-player-reads) |
| [yt-dlp, rama de desarrollo](https://github.com/coletdjnz/yt-dlp-dev) | `886098f` | `sabr/processor.py`: cómo lee las marcas de pausa |
| [omniplay](https://github.com/omniplay-player/omniplay) | `5834f3d` | `docs/qa` y `docs/youtube`: observaciones nuevas de anuncios cosidos |

- **Si cambia un número de campo o de parte:** corregir [stream_videos.rs](../engine/content-filter/src/stream_videos.rs) y sus pruebas. Necesita APK. Mientras tanto el lector no reconoce el dato y el anuncio se ve; el vídeo sigue.
- **Si el salto falla en la TV:** retirar la línea `!vf-stream-videos` en una generación nueva de reglas apaga la lectura sin APK. El salto que declara el propio reproductor sigue activo.
- **Antes de aceptar un cambio aquí:** `bash tooling/test-embedded-ads.sh` y `python3 tooling/test-media-host-fallback.py`. La comprobación de GitHub también las ejecuta.
- **Lo que nunca se relaja:** no se salta sin la señal de anuncio, en títulos protegidos ni con datos de otro flujo. Cada una de esas condiciones evita perder vídeo.

#### Mantenimiento de EMSG y WebM

El **lector de segmentos de FluxShield** vive en `fluxshield_segments.rs`. `SegmentReader` relaciona las cabeceras con los fragmentos. `AdIntervals` agrupa los intervalos publicitarios confirmados por los metadatos. Son nombres internos. Mantén los nombres de los campos y el formato del puente para conservar la compatibilidad. El formato de las listas está en [ADR 0008](adr/0008-fluxshield-ads-joined-to-the-stream.md#segment-events-when-a-cue-is-missing).

El lector deja de copiar al completar la primera cabecera `moof` o `mdat` en MP4, o `Cluster` en WebM. Si el segmento empieza directamente con datos de medios, se retiene la cabecera inicial de 8 bytes en MP4 o la cabecera de tamaño variable en WebM. El contador sigue hasta el cierre para comprobar el tamaño. Al cambiar el lector, prueba también cabeceras partidas entre entregas.

Al revisar incidentes, comprueba estos límites del lector.

- En MP4 se admiten eventos de versión 0 o 1. En WebM se sigue la ruta `Tags > Tag > SimpleTag > TagString`. Una cadena suelta no identifica un anuncio.
- Las duraciones sitúan cada pieza; las posiciones previas solo dicen cuánto se vio antes del segmento. Se usan si hay una por pieza y solo para la que abre el segmento. Si faltan o no cuadran, el anuncio cuenta desde donde empieza en el segmento: no se pierde ni invade el vídeo. Se descartan intervalos que se quedan sin duración al redondear a milisegundos.
- Si la parte 71 ya confirmó el final de un anuncio, una previsión tardía para el mismo flujo e identificador, con el inicio a un segundo o menos, no puede prolongarlo. Cada segmento redondea su propio inicio y puede variar un milisegundo. Otro inicio puede identificar una pausa nueva.

1. En la TV, compara `ads.inside` con el inicio y el final observados de la pausa. En `ad:inicio+duración` ambos valores están en segundos. La línea se emite una vez por pausa y puede preceder a la llegada del segmento. Guarda la versión, la generación de reglas y los tiempos, sin direcciones ni identificadores.
2. Si falta un intervalo, revisa [el lector UMP](../engine/content-filter/src/stream_videos.rs) y [el analizador EMSG](../engine/content-filter/src/stream_videos/fluxshield_segments.rs). Comprueba que las partes 20, 21 y 22 comparten clave, que el segmento está completo y que el texto aparece antes de `moof`, `mdat` o `Cluster` en los primeros 4096 bytes. Las listas de identificadores y duraciones deben tener el mismo número de entradas. Conserva el límite de cuatro prefijos por respuesta.
3. Si aparece el intervalo pero falla el salto, comprueba la conversión de milisegundos a segundos en [streamed-ads.ts](../modules/playback/streamed-ads.ts) y la confirmación de llegada en [stitched-ad-skipper.ts](../modules/playback/stitched-ad-skipper.ts). Una pausa de la parte 69 tiene prioridad si se solapan. Nunca unas intervalos separados por contenido. El intervalo crece mientras llegan segmentos: tras un primer salto, el mismo anuncio puede necesitar otro. El intervalo no pasa del trozo de anuncio que el segmento declara, porque el último puede seguir con el vídeo.
4. Reproduce el fallo con datos sintéticos. Desde la raíz, ejecuta `npm run check`, `cargo test --locked --release --manifest-path engine/content-filter/Cargo.toml` y `cargo build --locked --release --manifest-path engine/content-filter/Cargo.toml`. Después ejecuta las dos pruebas de integración indicadas arriba. Comprueba un anuncio de tres segmentos contiguos y otro caso con un hueco que debe conservarse.
5. Si se pierde contenido, desactiva la lectura con las reglas firmadas como se indica arriba. Los cambios del lector requieren un APK. Registra en [VALIDATION.md](VALIDATION.md) qué se comprobó en el equipo de desarrollo y qué se verificó en TV.

## Cierre del inicio combinado

`initplayback` puede traer la respuesta del reproductor dentro del flujo de vídeo. Ahí no llegan ni la marca (capa 2) ni la poda (capa 3). Si esa petición se rechaza, el cliente pide `player`, que sí pasa por ambas. Cuesta un viaje más al servidor en cada vídeo, así que no se cierra por defecto.

| Momento | Qué ocurre |
|---|---|
| Ningún anuncio en pantalla | Nada cambia y no se crea ningún temporizador. |
| Dirección con `oad`, en la consulta o en la ruta | Se bloquea desde el primer vídeo, sin esperar a ver un anuncio y con cualquier tipo de solicitud. La regla de red solo cubre `xmlhttprequest`; se conserva para los APK anteriores. |
| Primera pausa publicitaria (`ad-showing`) con FluxShield activo | [stream-start-guard.ts](../modules/content/stream-start-guard.ts) envía la opción `ads.block-stream-start`. La regla `!vf-stream-start block if ads.block-stream-start` bloquea `initplayback` con `source=youtube` y `c=TVHTML5` en `googlevideo.com`. Vale desde el vídeo siguiente. |
| El vídeo pedido falla antes de tener metadatos, o no los tiene en 15 segundos, con la app visible y con conexión | Se retira hasta reiniciar la app. No cuentan el fallo de otro elemento, por ejemplo una vista previa, un corte de red ni un error a mitad de un vídeo que ya había empezado: antes cualquiera de ellos reabría la vía de anuncios. Tampoco cuenta un vídeo que el propio servicio declara no disponible (`playabilityStatus` distinto de `OK`). |
| Más pausas publicitarias con la vía cerrada | Sigue cerrada. Antes se retiraba a la tercera y, en una sesión larga, volvía a abrir esta vía además de la otra. |

La protección reactiva reconoce también pares completos en la ruta, por ejemplo `/initplayback/source/youtube/c/TVHTML5`. Se exige el cliente exacto. Una ruta ambigua, incompleta o con la identidad repetida en la consulta se deja pasar. Sin `oad`, solo se activa tras detectar publicidad. Con `oad` en la ruta se bloquea desde el primer vídeo, igual que ya hacía la regla de red cuando va en la consulta.

**Memoria de 24 horas.** Si el cierre se aprendió de un anuncio y tres vídeos han empezado bien con él, se recuerda un día. Al abrir la app dentro de ese plazo, el primer vídeo ya sale cerrado. El plazo no se renueva solo. Se olvida si el cierre se retira por un fallo o si aparece un anuncio con la vía cerrada, porque entonces esa vía no era la causa.

No es un ajuste. El recuerdo va en su propia clave local, `vireoplay.stream-start.v1`, fuera de los ajustes y de la copia de seguridad. El registro local anota `ads.streamStart` con el estado y el motivo. El vídeo que revela el fallo puede tardar esos 15 segundos; los siguientes ya usan el camino normal. La regla llega por el canal firmado, pero solo actúa con un APK que la entienda.

## Cambio de forma al pedir el vídeo

El servidor puede dejar de aceptar una forma de pedir vídeo sin anuncios y seguir aceptando otra. La capa 2 tiene una lista ordenada y usa una en cada solicitud. **Solo entran campos que el cliente de YouTube para TV envía o que ya se usan con él**:

| Orden | Forma | Regla |
|---|---|---|
| 1 | `isInlinePlaybackNoAd: true` | `!vf-request no-ad-playback` |
| 2 | `lactMilliseconds` alto: espectador inactivo desde hace mucho | `!vf-request-fallback` |

**Cuándo cambia.** [rotation.rs](../engine/content-filter/src/rotation.rs) exige las dos señales en el mismo arranque: la respuesta del reproductor aún programa anuncios y, en los 10 segundos siguientes, el servidor impone una espera superior al tope de `!vf-sabr`. Con dos arranques así descarta la forma. Una de estas señales suelta no cuenta: la poda ya quita la programación, y una espera puede ser el ritmo normal del vídeo.

**Anuncio visto en pantalla.** Hay otro camino, sin depender de esas dos señales. Si salen anuncios en dos vídeos distintos pedidos con el inicio combinado ya cerrado, la página lo comunica con la opción `ads.seen-marked` y se descarta la forma en uso. El primer valor que lee el motor es solo la referencia: un aviso guardado de otra sesión no cambia nada. Requiere APK.

**Cuándo descarta un respaldo.** Al primer `UNPLAYABLE`, `ERROR` o error HTTP. Ese arranque puede fallar; el siguiente ya usa otra forma. Agotada la lista, vuelve la primera y se queda hasta reiniciar la app o cargar reglas nuevas. Un vídeo no disponible también descarta el respaldo: se prefiere perderlo a repetir un fallo.

**Qué no cambia.** Mientras la primera forma funciona, las solicitudes son idénticas byte a byte a las de 0.1.26. Una cuenta sin anuncios no da la señal y nunca cambia. La poda, los bloqueos de red y el tope de espera siguen activos con cualquier forma.

**Ampliarla.** Una forma nueva que consista en un valor simple dentro de la solicitud se añade, se reordena o se retira con una regla firmada, sin APK. Los motores anteriores leen esas líneas como comentarios. Máximo ocho formas y 256 bytes por cambio. Lo que no se incluyó y su motivo está en [Origen de cada técnica](#origen-de-cada-técnica-y-cómo-repetir-la-revisión).

**Coste en ARMv7** (instrucciones emuladas, frente a 0.1.26). Marcar la solicitud: 37.800 a 38.300. Arranque completo con una respuesta de 198 KB: igual sin anuncios (1,45 millones) y 1,28 millones más con anuncios. Si la respuesta no trae nada que podar, no hay programación de anuncios y no se vuelve a leer. Solo se lee una segunda vez cuando la poda actuó o hay un respaldo en uso, una vez por reproducción. Agotada la lista, no se lee más.

**Qué puede detectar YouTube.** La página no ve funciones alteradas: FluxShield actúa en la red del motor y no toca `fetch`, `XMLHttpRequest` ni `JSON.parse`. El servidor sí puede notar que no se piden ni reproducen anuncios. Cambiar de forma no oculta eso; evita depender de un único campo.

## Origen de cada técnica y cómo repetir la revisión

Este es el único sitio donde se nombran las fuentes de esta capa. El código, las reglas nuevas, el menú y los commits describen lo que hace FluxShield, sin nombrar a otros proyectos. Se mantienen los avisos de licencia y los nombres de las listas que consulta la vigilancia automática. De las fuentes se toma el dato (campo, valor o señal); el código se escribe desde cero.

| Técnica | Dónde se obtuvo (consultado el 2026-12-26) | Qué hace la fuente | Cómo lo hacemos nosotros |
|---|---|---|---|
| Varias formas en orden | [uAssets, quick-fixes.txt](https://github.com/uBlockOrigin/uAssets/blob/5923f050f2111f345b3635afeefaf1c35ec585b2/filters/quick-fixes.txt), líneas 25 a 34; [AdGuard, specific.txt](https://github.com/AdguardTeam/AdguardFilters/blob/6e203489f2121393e3df23de6db6818b83a951ac/BaseFilter/sections/specific.txt), líneas 1082 a 1089 | Modifica la solicitud desde la página y prueba otra forma si el vídeo no abre. Excluye YouTube para TV. | Lista en las reglas firmadas; el cambio se hace en el proceso nativo, antes de enviar la solicitud. |
| Señal de rechazo: anuncios y espera | [Morphe, WebsiteSession.java](https://github.com/MorpheApp/morphe-patches/blob/99002f12e624a9003d5379faf25a22adb9d04aa1/extensions/shared-youtube/library/src/main/java/app/morphe/extension/shared/spoof/WebsiteSession.java), líneas 340 a 396 y 2379 a 2402 | Si el servidor retiene el vídeo por los anuncios, prueba la forma siguiente. | Se exigen las dos señales en el mismo arranque, dos veces, porque en TV no se ha medido cada una. |
| `isInlinePlaybackNoAd` | [uAssets, quick-fixes.txt](https://github.com/uBlockOrigin/uAssets/blob/5923f050f2111f345b3635afeefaf1c35ec585b2/filters/quick-fixes.txt), línea 98 (ahora comentada); [explicación del mecanismo](https://iter.ca/post/yt-adblock/) | La usó en escritorio y la retiró. | Sigue primera: es la que funciona en TV desde 0.1.24. |
| `lactMilliseconds` | Morphe, misma referencia (`AD_RULE_INACTIVE_USER`); AdGuard, línea 1119, en la web móvil. Base en TV: [MediaServiceCore](https://github.com/yuliskov/MediaServiceCore/blob/4e0f0f40370836c3388721b7b781da6d5ece173b/youtubeapi/src/test/resources/youtube-requests.http), líneas 515 y 1410, solicitudes de la app de TV de 2021 y 2023 | En web, pone la hora actual en milisegundos. El cliente de TV envía este campo en cada vídeo con su valor real. | Valor fijo de la misma magnitud, en la regla. Cambia el valor de un campo que el servidor ya espera de la TV. |
| Tarjeta publicitaria suelta | [VAG11TV, vag11.user.js](https://github.com/VAG11/VAG11TV) en `cobalt/`, rama principal | Borra `adSlotRenderer` a cualquier profundidad, también como miembro suelto, en Inicio de una TV real. | `!vf-prune-loose` en las reglas y retirada de la tarjeta completa en el motor nativo. |
| Anuncio con fuente propia | Diseño propio. [Explicación de los flujos separados](https://iter.ca/post/yt-adblock/) | Describe que anuncio y vídeo van en flujos distintos. | Salto al final según la duración, sin alterar funciones de la página. |
| Anuncio cosido: marca del reproductor | [uAssets, quick-fixes.txt](https://github.com/uBlockOrigin/uAssets/blob/335b4885bc2d6722572bcd7e91aa5f0534b3a69c/filters/quick-fixes.txt#L25), línea 25 | En escritorio, si `getStatsForNerds().debug_info` empieza por `SSAP, AD`, lleva el reproductor al final del anuncio. Se desactiva en YouTube para TV. | La misma marca, solo durante `ad-showing`. En vez de pedir una posición al reproductor se avanza lo que le queda al anuncio, para que un dato mal interpretado no salte más que eso. |
| Anuncio cosido: el tiempo del anuncio está dentro del elemento de vídeo | [AdGuard, specific.txt](https://github.com/AdguardTeam/AdguardFilters/blob/91f54ed43f0ec68367210843c35979d35b1449b9/BaseFilter/sections/specific.txt#L1075), línea 1075; [maze-utils](https://github.com/ajayyy/maze-utils/blob/6ed7bd71b64c14b1c94f634b6669f8be90f06af9/src/injected/document.ts#L397), línea 397 | Leen los tramos `ssap` que el reproductor guarda, sustituyendo `Array.prototype.push`. AdGuard salta al inicio del vídeo; maze-utils solo mide el desfase. | Se toma el dato, no el método: se exige que la fuente dure lo que el vídeo más el anuncio. No se altera ninguna función de la página. |
| Anuncio embebido: descripción de cada vídeo del flujo | [googlevideo 5.2.0](https://github.com/LuanRT/googlevideo), partes `FORMAT_INITIALIZATION_METADATA` (42) y `MEDIA_HEADER` (20); [PipePipe, notas del protocolo](https://priveetee.github.io/Docs-PipePipe/extractor/sabr-control-parts.html). Consultados el 2026-12-30 | Leen esa parte para preparar la reproducción y avisan si llega con otro identificador de vídeo. No la usan para anuncios. | Se lee el identificador y el final de cada vídeo para saber cuánto dura el anuncio. No se cambia ni se quita ninguna parte. |
| Anuncio cosido: marca de la pausa y aviso previo | [omniplay, investigación](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/youtube/research-ads.md) y [observaciones](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/qa/YT-OBS.md); [yt-dlp, rama de desarrollo](https://github.com/coletdjnz/yt-dlp-dev/blob/886098f1a983c3224469f9a56cfb92d7cb4fab99/yt_dlp/extractor/youtube/_streaming/sabr/processor.py). Consultados el 2026-12-30 | Describen cómo calcula el reproductor web el inicio y la duración de cada pausa de la parte 69 y qué campo la anuncia. En 11 vídeos normales de la web no la vieron; sí en un directo. | Se leen el inicio y la duración de la pausa y se salta entera, solo con la marca de anuncio en pantalla. El aviso enciende la lectura antes del primer anuncio. |
| Anuncio cosido: protocolo | [googlevideo, SabrStream.ts](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/src/core/SabrStream.ts), parte `CUEPOINT_LIST` | Su propio reproductor declara al servidor los anuncios como limitados por el cliente. | No incluido: exigiría reescribir las solicitudes de vídeo en curso. |
| Anuncio cosido: clientes de TV | TizenTube, TizenTube Cobalt, NoTubeTV, VAG11TV, SmartTube y Morphe | No lo detectan ni lo saltan en lo revisado. | Queda además silencio y velocidad mientras dura `ad-showing`, opcional. |
| Formas nuevas de anuncio, Shorts y directos en las listas | [youtube-webos de NicholasBly, constants.js](https://github.com/NicholasBly/youtube-webos/blob/44e0d6a3d34b58634129b80b6825a2e8462f6934/src/features/adblock/constants.js), rama `test` | Quita en JavaScript las tarjetas con esos nombres. | Reglas de poda en el motor nativo desde la generación 1798316243. Anuncios siempre; Shorts, directos y estrenos según su opción. |
| Botones de gracias, compras e IA | [TizenTube, customUI.js](https://github.com/reisxd/TizenTube/blob/f99945a84ff767bf14ad8c1146e8e3fd49a3d628/mods/ui/customUI.js), líneas 120 a 145 | Los filtra al dibujar los controles. | Se quitan de la respuesta `next`, con la opción `clarity.player-extras`. |

### Funciones fuera del bloqueo

| Función | Dónde se obtuvo | Qué hace la fuente | Cómo lo hacemos nosotros |
|---|---|---|---|
| Seguir donde lo dejaste | [TizenTube, propuesta 781](https://github.com/reisxd/TizenTube/pull/781) | Guarda la posición en la TV. | [flux-resume.ts](../modules/playback/flux-resume.ts): 200 vídeos y 60 días como máximo; una vez por visita y solo si el reproductor empieza de cero. |
| Página al abrir | [TizenTube, ui.js](https://github.com/reisxd/TizenTube/blob/f99945a84ff767bf14ad8c1146e8e3fd49a3d628/mods/ui/ui.js), línea 233 | Envía una orden al arrancar. | [startup-choices.ts](../core/runtime/startup-choices.ts): cede ante un enlace, un vídeo o una tecla. |
| Entrar sin preguntar quién eres | [TizenTube, disableWhosWatching.js](https://github.com/reisxd/TizenTube/blob/f99945a84ff767bf14ad8c1146e8e3fd49a3d628/mods/ui/disableWhosWatching.js) | Adelanta la fecha del último aviso. | Mismo archivo: solo cambia registros que ya existen y los devuelve al apagar la opción. |
| Filas por adelantado | [youtube-webos de NicholasBly, rows-ahead.js](https://github.com/NicholasBly/youtube-webos/blob/44e0d6a3d34b58634129b80b6825a2e8462f6934/src/features/rows-ahead.js) | Sube el umbral con que el cliente pide más filas. | [client-environment.ts](../core/runtime/client-environment.ts): de 1 a 4, solo si el cliente envía un número menor. |
| Miniaturas más nítidas | [youtube-webos de webOS Brew, thumbnail-quality.ts](https://github.com/webosbrew/youtube-webos/blob/f1b3b72926bb0cc312b5ceddc6a5b8c8ca081914/src/thumbnail-quality.ts) | Cambia cada miniatura por `sddefault`. | [sharp-thumbnails.ts](../modules/interface/sharp-thumbnails.ts): cuatro descargas a la vez y sin repetir las que no existen. |
| Aviso de vídeo entero | [Interfaz de SponsorBlock](https://wiki.sponsor.ajay.app/w/API_Docs), acción `full` | Publica la etiqueta. | [smart-skip.ts](../modules/playback/smart-skip.ts): en la misma consulta, sin saltar nada. |
| Orden del siguiente vídeo | [SmartTube, SuggestionsController.java](https://github.com/yuliskov/SmartTube/blob/a71c1d78f14c9e8e9ab08a9efc76302b37e11633/common/src/main/java/com/liskovsoft/smartyoutubetv2/common/app/models/playback/controllers/SuggestionsController.java), `getNext`, y su [corrección de mixes](https://github.com/yuliskov/SmartTube/commit/ad1418b1c4cc45d6235002756bf36aaa24066997) del 2026-10-03 | Cola, mix, fila elegida y, al final, el relacionado de YouTube. TizenTube y las dos versiones de youtube-webos revisadas no sustituyen la elección de YouTube. | [channel-sequence.ts](../core/runtime/channel-sequence.ts): mismo orden; en un canal sigue además el resto de la página, y en Inicio y búsqueda se deja el relacionado. |
| Repetir vídeo, estado de la conexión | Diseño propio | | Repite sin que el reproductor vea el final. La conexión se lee de lo que ya se descarga, sin pruebas de velocidad. |

**Visto y no incluido.** `params` = `oAEBogYBLg` (uAssets, línea 27): se probó como tercera forma y se retiró el mismo día; es de la web de escritorio y ninguna de las solicitudes de TV revisadas lleva `params`. `eAFgAQ`: AdGuard corrige después un arranque silenciado (línea 1088). `adPlaybackContext.pyv`: Morphe documenta que la web de escritorio responde con un vídeo no reproducible. `clientScreen: CHANNEL`: ambas listas lo limitan al cliente web. [Reabrir el vídeo en una sesión nueva](https://github.com/brave/adblock-lists/blob/da2714a1d53221a6377a8e4c939291646dc26673/brave-unbreak.txt): la regla estaba desactivada en su propia lista y exigiría controlar el reproductor desde la página.

**Secuencia para la próxima revisión.**

1. Abrir cada fuente en su versión actual y compararla con la revisión enlazada. Buscar `SSAP`, `isInlinePlaybackNoAd`, `lactMilliseconds`, `params`, `adPlaybackContext` y `clientScreen`.
2. Anotar qué forma se añadió, se retiró o cambió de orden. Descartarla si el cliente de TV no envía ese campo y nadie la usa con él.
3. Leer «Formas de pedir vídeo sin anuncios rechazadas» en Actividad, en una TV real.
4. Probar la forma candidata la primera en una compilación de desarrollo: que el vídeo abra, suene, conserve sus calidades y guarde el historial.
5. Cambiar las líneas `!vf-request-fallback` y publicar una generación nueva. Solo hace falta un APK si la forma no es un valor simple.
6. Actualizar esta tabla con la revisión consultada y [VALIDATION.md](VALIDATION.md) con el resultado.

## Segundo servidor de vídeo

No es bloqueo, pero vive en el mismo paso nativo y solo actúa con FluxShield activo (desde 0.1.27, [parche 0033](../engine/cobalt/patches/0033-second-media-host.patch)). La dirección de cada vídeo nombra dos servidores.

| Situación | Qué ocurre |
|---|---|
| El servidor responde en menos de 2 segundos | Se pide una sola vez y sin cambios. |
| Rechaza la conexión o la corta antes de responder | Se pide enseguida al segundo servidor. |
| Lleva 2 segundos sin responder | Se pide también al segundo. Sigue el primero que conteste y se cancela el otro. |
| Fallan los dos | La página recibe el primer error, como antes. |
| Contestó el segundo | Durante 10 minutos se le pregunta primero a él. Se olvida al cerrar la app. |

Quedan fuera los directos, donde el servidor puede retener la respuesta hasta que exista el fragmento, las direcciones sin segundo servidor y la TV sin red. **Origen:** [SmartTube, GoogleVideoHosts.java](https://github.com/yuliskov/SmartTube/blob/a71c1d78f14c9e8e9ab08a9efc76302b37e11633/exoplayer-amzn-2.10.6/library/sabr/src/main/java/com/google/android/exoplayer2/source/sabr/GoogleVideoHosts.java), que documenta que el servidor no forma parte de la firma y cómo se forma la segunda dirección, y [DefaultSabrChunkSource.java](https://github.com/yuliskov/SmartTube/blob/a71c1d78f14c9e8e9ab08a9efc76302b37e11633/exoplayer-amzn-2.10.6/library/sabr/src/main/java/com/google/android/exoplayer2/source/sabr/DefaultSabrChunkSource.java), línea 1193, que cambia de servidor cuando no llega respuesta. El código es propio.

## Qué cambiar según el síntoma

| Síntoma | Primera comprobación | Código responsable |
|---|---|---|
| Anuncio antes del vídeo | Ver si se modifica la solicitud de reproducción y si la respuesta aún contiene una programación de anuncios | [Política de solicitudes](../engine/content-filter/src/request_policy.rs) y [filtrado JSON](../engine/content-filter/src/response.rs) |
| Vídeos que no abren y aparecen formas rechazadas en Actividad | Retirar la forma de respaldo con una generación nueva de reglas | [Reglas](../engine/content-filter/lists/default-rules.txt) y [cambio de forma](../engine/content-filter/src/rotation.rs) |
| Anuncio al avanzar o a mitad del vídeo | Comprobar el destino, tipo de recurso y parámetros de `initplayback`, `player/ad_break` y `get_midroll_info` | [Lista local](../engine/content-filter/lists/default-rules.txt) y [motor de red](../engine/content-filter/src/lib.rs) |
| Tarjetas, promociones o anuncios en Inicio, búsqueda o Shorts | Identificar el elemento en la respuesta y distinguirlo de una tarjeta normal. Comprobar por separado el filtrado visual opcional | [Reglas](../engine/content-filter/lists/default-rules.txt) y [CosmeticShield](../modules/content/cosmetic-shield.ts) |
| Anuncio integrado en el flujo de vídeo | Leer la línea `ads.inside` con la tabla de [Cómo leerlo en la TV](#cómo-leerlo-en-la-tv). Después, el ajuste de aceleración residual y la clase `ad-showing` | [Salto](../modules/playback/stitched-ad-skipper.ts), [emparejamiento](../modules/playback/streamed-ads.ts), [lector del flujo](../engine/content-filter/src/stream_videos.rs) y [sesión](../core/runtime/media-session-binding.ts) |
| Espera o pantalla negra | Separar la espera del protocolo SABR de los reintentos del decodificador, las licencias y los cambios de formato | [Política SABR](../engine/content-filter/src/stream_policy.rs), [selección de formatos](../engine/content-filter/src/codec.rs) y [registro de validación](VALIDATION.md) |
| El menú indica activo pero nada cambia | Leer la fila de actividad (sección siguiente). Revisar generación, carga de la lista, activación nativa y opciones enviadas por el menú | [Parche 0001](../engine/cobalt/patches/0001-vireoplay-content-engine.patch), [puente 0004](../engine/cobalt/patches/0004-vireoplay-runtime-bridge.patch) y [opciones](../modules/content/response-options.ts) |

## Qué dice la fila «Actividad desde el inicio»

Está en FluxShield, bajo «Versión de reglas». Suma lo ocurrido desde que se abrió la app y vuelve a cero al cerrarla. Son números en memoria: no guardan direcciones, títulos ni identificadores, y no se envían a ningún servicio. La página de YouTube puede leerlos por el puente local, igual que la generación. Ver un número confirma que FluxShield actuó sobre una petición o respuesta, no que hubiera un anuncio.

| Lectura | Qué revisar |
|---|---|
| Cero solicitudes revisadas | La interceptación no llega al servicio, o el interruptor nativo está apagado. |
| Solicitudes antes de cargar las reglas | Tráfico que pasó sin revisar durante el arranque. Si no deja de crecer, la lista no se cargó. |
| Cero modificadas tras reproducir varios vídeos | La marca de reproducción sin anuncios no se aplica: cuerpo distinto, otra ruta o motor sin reglas activas. |
| Cero limpiadas del reproductor, con anuncios en pantalla | Comprobar primero las respuestas omitidas. El contador por sí solo no identifica la vía de entrega. |
| Inicios de flujo permitidos | Solicitudes `initplayback` que ninguna regla bloqueó. Pueden llevar la respuesta del reproductor dentro del flujo, donde no llega el filtrado JSON. Si crece al ver un anuncio, la app cierra esa vía por sí sola: ver [Cierre del inicio combinado](#cierre-del-inicio-combinado). |
| Solicitudes de reproducción con un cuerpo no admitido | El cuerpo supera 256 KiB, contiene más de 32 bloques o datos fuera de memoria, usa una codificación no admitida o no se pudo descomprimir. Se conserva la solicitud original. |
| Solicitudes de reproducción sin nada que cambiar | El cuerpo ya estaba marcado, no trae el contexto de reproducción o no es JSON legible, por ejemplo si va comprimido con otro método. |
| Servidores de vídeo sustituidos | Veces que el primer servidor no contestó y siguió el segundo. Requiere el parche 0033. |
| Esperas recortadas | Veces que `!vf-sabr` redujo una espera. Con cero y pantalla negra al empezar, mirar la fila siguiente. |
| Formas de pedir vídeo sin anuncios rechazadas | Con 1 está en uso la forma 2 y con 2 la forma 3. Con 3 se agotaron y volvió la primera. Si aparece a menudo, anotar el número y revisar el orden de las reglas. |
| Respuestas de vídeo sin longitud | Respuestas SABR que no declaran su tamaño. Desde 0.1.27 se comprueba la espera en las 32 primeras de cada reproducción; las demás pasan sin comprobar. |
| Pausas publicitarias en pantalla | Veces que el reproductor activó `ad-showing` o `ad-interrupting` durante la reproducción, con la aceleración encendida o apagada. Varios anuncios seguidos cuentan como una. Es el dato que confirma que un anuncio escapó. |
| Anuncios saltados | Saltos cuyo destino se observó en la primera actualización fuera de búsqueda, descontando retornos observados durante la pausa. Una pausa completa puede contar como un salto. |
| Excepción antigua de filtrado | Debe valer cero desde 0.1.24. En clientes anteriores indicaba una excepción aplicable a la ruta, sin confirmar que hubiera publicidad. |
| Con error del servidor, en otro formato, demasiado grandes o ilegibles | Respuestas que una regla nombra y pasaron intactas. El motivo indica la ruta del código que hay que revisar. |

## Bloqueo y DRM

Decisión del propietario: FluxShield bloquea la publicidad igual en todo el contenido. El motor de red, el filtrado JSON y el filtrado visual no consultan si un título está protegido, y no se añaden excepciones ni ramas por DRM en ellos. La excepción de DRM cubre solo las intervenciones de reproducción: resolución, HDR, FPS, códec, audio y velocidad. Nació porque forzar formatos causaba pantallas negras, reinicios del decodificador y reproducción sin fin. La prueba `ad_removal_is_the_same_for_protected_and_clear_titles` fija esta separación.

## Cómo funciona

1. Cobalt intercepta las solicitudes con el cargador de red de Chromium. El servicio C++ carga las reglas empaquetadas y comparte el motor Rust mediante la [interfaz C](../engine/content-filter/include/content_filter.h). Java conserva el interruptor nativo. El [runtime](../core/runtime/tv-document.ts) lee ese estado al arrancar. La generación acredita qué reglas se cargaron. Para confirmar que actuaron hay que observar una petición o respuesta concreta.
2. El motor evalúa la URL, el origen y el tipo de recurso. La excepción general de Google Video protege el contenido legítimo. La regla específica de inicialización tiene prioridad. Comprueba los seis órdenes de `source=youtube`, `c=TVHTML5` y `oad` con cualquier valor: positivo, cero, vacío, lista o lista codificada. uBlock Origin tampoco mira el valor. Un nombre parecido, como `notoad`, no coincide.
3. Con FluxShield activo, `!vf-request` intenta marcar `isInlinePlaybackNoAd` en el contexto de reproducción de una solicitud a `player`, `get_watch` o `reel/reel_item_watch`. En las dos últimas el contexto puede ir dentro de `playerRequest`. `!vf-prune` elimina campos como `adPlacements`, `adSlots` y `playerAds` en las rutas configuradas. El analizador calcula los rangos antes de compactar el búfer. Avanza por el texto en palabras de memoria y solo compara las claves cuya longitud coincide con la de alguna regla; las pruebas `word_scan_stops_where_a_byte_scan_does` y `keys_whose_length_shares_a_bit_are_still_compared` fijan que decide lo mismo que byte a byte. Ante datos incompatibles o fuera de presupuesto se conserva la respuesta. Una regla para JSON no cubre automáticamente HTML, otros dominios ni una solicitud con otro cuerpo.
4. `!vf-sabr` limita determinadas esperas a 500 ms según la regla actual. No identifica anuncios. El filtrado cosmético oculta elementos de la página. FluxSkip gestiona segmentos comunitarios dentro del contenido y tiene su propio interruptor.
5. Con FluxShield activo, un anuncio con fuente propia se lleva a su final. **Acelerar anuncios residuales** está apagado por defecto. Desde 0.1.24 solo interviene si el reproductor señala un anuncio con `ad-showing`. Silencia e intenta 4× o 2×, oculta el indicador de velocidad y los avisos de salto propios durante la intervención y restaura el sonido y la velocidad que aún controla. En contenido protegido deja la velocidad al reproductor. El bloqueo sigue activo en ambos casos. FluxSkip espera la primera actualización de posición del contenido antes de ofrecer saltos o momentos destacados que sigan vigentes.
6. La selección de códec, HDR, calidad y audio sigue una ruta independiente. Conserva los formatos y las licencias protegidas. Una lista larga de formatos no demuestra DRM. No modifiques la gestión de claves ni bloquees el dominio completo de vídeo para corregir una regla.

## Dependencias y adaptaciones que hay que conservar

Las versiones siguientes corresponden a la revisión de la rama sobre 0.1.23. Para cualquier revisión posterior consulta los archivos enlazados.

| Componente | Referencia y función |
|---|---|
| Cobalt 27.lts.30, Chromium 138, NDK r28 | [Pin del motor](../engine/cobalt/upstream.lock) y [serie de parches](../engine/cobalt/patches/SERIES). Revisar juntos la carga nativa, los recursos del APK y el puente. El destino de publicación es `android-arm`, ABI `armeabi-v7a`. |
| Rust y motor de red | [Toolchain](../engine/content-filter/rust-toolchain.toml), [Cargo.toml](../engine/content-filter/Cargo.toml) y [Cargo.lock](../engine/content-filter/Cargo.lock). El paquete `adblock` 0.14.0 usa expresiones regulares completas. Desde la revisión posterior a 0.1.24, [domains.rs](../engine/content-filter/src/domains.rs) decide qué peticiones son del propio sitio, en lugar de incluir la lista mundial de sufijos de dominio (`addr`, `psl`, `psl-types`). Si algún día se filtran páginas de otros sitios, revisar esa decisión. La versión 0.1.20 usaba 0.13.10. |
| Adaptación local | [Comparador de dominios](../engine/content-filter/vendor/adblock/src/filters/network_matchers.rs). Comprueba el límite final del dominio para evitar coincidencias engañosas. Al actualizar compara el paquete oficial sin cambios y la copia local con los mismos casos positivos y negativos. Conserva el ajuste mientras falle el caso original. En la compilación de reglas, [el constructor](../engine/content-filter/vendor/adblock/src/filters/fb_builder.rs) reutiliza cadenas vacías según [el cambio #789](https://github.com/brave/adblock-rust/pull/789). Retira la adaptación cuando venga integrada y repite los casos de dominios vacíos. Revisa [licencias y procedencia](../THIRD_PARTY_NOTICES.md). |
| Compilación de reglas | Antes de cambiar de versión ejecuta `cargo test --locked network_rule_boundaries` en `engine/content-filter` con el paquete oficial y con la copia local. Revisa el ancla final de `/\.json$/` y sus excepciones en `abstract_network.rs`, las barras inversas y los separadores consecutivos en `regex_manager.rs` y la clasificación en `fb_network_builder.rs`. Una regla `redirect-rule` solo elige o cancela una redirección, incluso con `important`. Comprueba también `malformed_complete_regex`, que comprueba reglas válidas y excepciones junto a expresiones inválidas. En `optimizer.rs` se compila cada expresión regular completa por separado. Antes de volver a agruparlas, verifica que dos paréntesis incompletos no se completen entre reglas y que dos capturas con el mismo nombre sigan funcionando. Prueba también `/ads$\|promo/` con y sin opciones. Retira cada ajuste cuando la versión estable pase sus casos y repite las pruebas del módulo. Cambiar el compilador requiere un APK nuevo. |
| Integridad y datos | `sha2`, `ed25519-dalek`, `serde` y `serde_json`. Las claves públicas verifican el canal. Las claves privadas pertenecen al proceso de publicación. |
| Menú y reproducción | TypeScript, [configuración](../core/configuration/configuration-store.ts), [runtime](../core/runtime/vireoplay-runtime.ts) y [dependencias npm](../package-lock.json). El paquete JS se incluye en el APK. |

## Cómo revisar las fuentes de desarrollo

- [Vigilancia de versiones](../tooling/check-upstream-versions.py) e [inventario de dependencias](../tooling/development-sources.txt). Comparar el pin publicado de adblock-rust con `master` y la rama de versión configurada cuando exista. Si una rama desaparece tras una integración, comprobar el historial. Revisar también cambios de dominios, expresiones regulares, serialización y listas de sufijos. Para Cobalt usar [la revisión de parches](../tooling/check-upstream-fixes.py).
- [Vigilancia de reglas](../tooling/fluxshield-upstream.mjs). La tabla `SOURCES` identifica once entradas de uAssets, EasyList y EasyPrivacy. El filtro extrae las reglas que nombran a YouTube y las de los servidores publicitarios de Google que lo atienden, aunque la lista no nombre ningún sitio. Las listas que solo traen excepciones para otras webs quedan fuera. El motor de uBlock Origin sirve de referencia para estudiar cambios de sintaxis. El APK ejecuta el motor Rust local. Las listas de referencia no se descargan directamente en la TV. Los scripts externos se excluyen.
- Para cada cambio relevante registrar repositorio, rama, SHA, ruta, problema, evidencia y decisión en [VALIDATION.md](VALIDATION.md). Revisar el diff completo desde el último punto verificado. Una alerta automática solo identifica candidatos. Dejar constancia de fuentes inaccesibles y de revisiones parciales.
- Contrastar con las peticiones de TV y registrar cada decisión en el [inventario de reglas](../engine/content-filter/upstream/youtube-rules.lock.json). Una entrada marcada como cubierta necesita una prueba sobre la ruta exacta. Una regla de navegador de escritorio puede romper el inicio de sesión, las miniaturas o la reproducción en TV.

- El vigilante compara también huellas SHA-256 del texto ordenado por archivo y señal de cliente. Un cambio de parámetros puede activar la alerta aunque las claves y rutas coincidan. Las etiquetas TVHTML5, mobile y other son indicios, incluso una exclusión puede mencionar TVHTML5. Revisar el diff antes de actualizar el inventario. El APK no recibe esos scripts.
- En «Actividad desde el inicio», `browseBeforeRules` cuenta respuestas de navegación que llegaron a la decisión de reservar búfer antes de disponer de reglas. Incluye otras páginas además de Inicio. Comparar tras arranque en frío y al volver a Inicio, con la misma generación. El contador no identifica anuncios ni guarda direcciones. Evitar recargas o esperas forzadas sin reproducir el fallo en la TV.

La carga de reglas se programa en `PreCreateThreads` para empezar al liberarse los trabajadores. Sigue siendo asíncrona. Una respuesta que llegue antes de tener reglas puede pasar intacta. Para las solicitudes a `player`, `get_watch` y `reel/reel_item_watch`, la ruta habitual lee un bloque sin copiarlo. Solo se unen fragmentos completos en memoria. Se reconoce gzip sin distinguir mayúsculas. No modificar cuerpos desconocidos.

Los marcos opacos o de otro origen **dentro de la página de TV** pasan por las reglas de red, y solo por ellas: sus solicitudes no se marcan y sus respuestas no se podan. Fuera de esa página no se interviene. No se vuelve a comprobar una redirección de esos marcos. El contexto lo da `top_frame_origin` de Chromium, no la página ([parche 0001](../engine/cobalt/patches/0001-vireoplay-content-engine.patch)). Requiere APK.

La app retira `VireoPlayNativeBridge` de `window` antes de que se ejecuten los guiones de la página. Desde el parche 0035 el motor solo entrega el puente al documento principal, así que un marco del mismo origen ya no obtiene otro. El permiso de cada llamada lo decide el hilo de la interfaz al cambiar de página; las llamadas solo leen esa decisión y, si la primera de un documento llega antes, esperan 2 segundos como máximo.

## Cómo aislar una regresión

1. Conserva los ajustes. Anota el paquete instalado, SHA del APK, versión, generación activa, equipo, salida HDMI, sesión, región y modo de FluxShield. El cambio del identificador anterior a `com.reiniertutoriales.vireoplaytv` creó dos instalaciones independientes. Iguala manualmente los ajustes antes de comparar.
2. Alterna ambas versiones en el mismo equipo con el mismo vídeo y punto de reproducción. Repite como invitado y con sesión. Registra oportunidades de anuncio, anuncios vistos, esperas, avance normal y errores. Una reproducción sin oferta publicitaria no acredita un bloqueo. Comprueba también un directo, una película protegida y después un vídeo normal.
3. Con una muestra anonimizada, reproduce la misma solicitud y respuesta en los dos motores. Cruza motor anterior y nuevo con lista anterior y nueva en pruebas locales. Si el resultado cambia solo al cambiar la lista, revisa las reglas. Si cambia con el motor, revisa la dependencia y la integración. Si empatan, investiga activación, datos de la sesión, formato de la respuesta y publicidad integrada. No instales listas antiguas a la fuerza en la TV.
4. Conserva solo el host, ruta, tipo de recurso, parámetros relevantes saneados y estructura JSON mínima. Excluye cookies, credenciales, URL firmadas, identificadores personales y datos de licencia. Añade una prueba que falle antes y pase después, junto a un caso legítimo que deba conservarse.
5. La 0.1.20 exige la cabecera `vireoflux-rules 1`. El canal publica `vireoplay-rules 1` desde la generación 1798025381, así que esa versión rechaza todo manifiesto posterior y se queda en la última generación que activó, como máximo 1798020780. Anota siempre la generación de cada equipo.
6. Para el ensayo 0.1.20 frente a 0.1.23, ambos motores bloquearon 8 de 10 muestras con la lista antigua y 10 con la nueva. Es cobertura de [peticiones de prueba](../engine/content-filter/tests/fixtures/network-coverage.tsv), no un porcentaje de anuncios reales. El orden de parámetros fallaba en ambas versiones. La causa de la diferencia observada en TV sigue abierta. Véanse la [captura anterior](evidence/2026-12-22-fluxshield-live-rule-audit.md) y los resultados en [VALIDATION.md](VALIDATION.md).

## Comprobaciones y entrega

Desde la raíz, con las herramientas fijadas por el proyecto y el NDK r28 en `ANDROID_NDK_HOME`:

```sh
node tooling/fluxshield-upstream.mjs check
npm run check
(
  cd engine/content-filter &&
  cargo fmt --check &&
  cargo clippy --locked --all-targets -- -D warnings &&
  cargo test --locked &&
  cargo test --release --locked
)
python3 tooling/test-codec-preference.py
python3 tooling/test-content-engine-service.py
python3 tooling/test-media-host-fallback.py
(cd engine/content-filter && cargo build --release --locked)
npm run test:sessions  # sesiones completas y control de que cada función se usa
node tests/browser/explore.mjs --sessions 60  # uso al azar de la app; otra semilla con --seed
bash tooling/test-embedded-ads.sh  # anuncios embebidos: módulo y bundle reales en Chromium
bash tooling/check-content-filter-android.sh "$ANDROID_NDK_HOME" armeabi-v7a
```

| Cambio | Cómo llega a la TV |
|---|---|
| Reglas compatibles con la gramática instalada | Actualizar la [lista](../engine/content-filter/lists/default-rules.txt), su SHA-256 y el [manifiesto](../engine/content-filter/lists/default-rules.manifest) con generación superior. Revisar el inventario y pasar las pruebas. Tras integrar en main, [el workflow de reglas](../.github/workflows/rules-release.yml) firma y publica con la aprobación correspondiente. Confirmar la generación activa en TV. |
| Rust, Java, C++, puente, bundle TypeScript o nueva gramática | Compilar y validar un APK ARMv7 con el código actualizado. Un cambio de reglas compatible se puede distribuir por separado. |
| Solo documentación | Ejecutar `npm run verify:docs`. No requiere APK ni publicación de reglas. |

Para corregir una lista publicada, prepara una generación superior con las últimas reglas buenas. El canal rechaza retrocesos. Conserva la sesión al verificar la actualización. El servicio comprueba el canal al volver al primer plano cuando corresponde y periódicamente mientras está visible y habilitado. Consulta [ADR 0003](adr/0003-fluxshield-shared-module.md), [ADR 0004](adr/0004-fluxshield-signed-rule-channel.md), [ADR 0005](adr/0005-fluxshield-document-start-injection-and-prune-rules.md) y [ADR 0006](adr/0006-fluxshield-upstream-rule-watch.md) para los contratos del motor y del canal.

## Actualización desde 0.1.23

El ajuste guardado `fastForwardPlayerAds` sigue en el menú. El módulo deja de enviar `ads.fast-forward` y el puente Android descarta esa entrada al restaurar opciones antes de la primera solicitud. Mantener el resto de opciones, incluidos los canales ocultos. Las listas firmadas conservan la condición para clientes antiguos. La corrección requiere actualizar el APK.

Si aparece pantalla negra, comparar temporalmente con el interruptor principal apagado, recuperar su estado y anotar generación, ruta, demora y actividad. Esa prueba desactiva el filtro completo. La aceleración residual ya no recupera los anuncios programados. Véase [contraste en TV](VALIDATION.md#residual-ad-playback).
