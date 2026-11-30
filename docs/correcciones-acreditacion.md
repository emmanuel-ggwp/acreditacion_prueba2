# Acreditación: importación, búsqueda y reportes

## Excel de participantes

- En Acompañante (sí/no) escribir Sí o No. Las cantidades van en N° de cargas, sin sumar al acompañante.
- La importación conserva las cargas y las cantidades de invitados, separándolas de los invitados con nombre.
- Al reimportar, una celda vacía conserva el dato anterior. Un cero o un No explícitos sí lo actualizan.
- Las cantidades deben ser enteros no negativos. Los valores inválidos se informan por fila; no se convierten silenciosamente en cero.
- No se actualizan cantidades de una persona cuyo correo coincide con otro RUT, ni se mezclan por reimportación cantidades numéricas con invitados con nombre ya existentes.
- Reimportar no modifica las acreditaciones que ya registraron quién llegó.

## Búsqueda

El listado Participantes admite nombre y apellido juntos, fragmentos como Ricardo V, mayúsculas, tildes y espacios repetidos. Conserva la búsqueda por RUT con distintos formatos.

## Excel de acreditados

Desde Reportes, Descargar acreditados (Excel) consulta datos nuevos y genera dos hojas:

- Resumen: todos los inscritos y los ingresos efectivos por fecha, más un total que suma fechas.
- Acreditados: una fila por titular y fecha con algún ingreso real del grupo. Puede haber invitados acreditados sin que el titular haya asistido.

Para comparar con la web, sumar Total personas acreditadas, no contar filas. Una fila puede representar al titular y varias cargas. Una persona que asistió dos fechas suma dos asistencias.

Invitados inscritos y acreditados se separan, al igual que cargas, acompañantes y otros invitados con nombre. Los invitados numéricos se muestran aparte: si la asistencia se guardó como cantidad, no es posible inventar el desglose de quiénes eran cargas y quiénes acompañantes.

El detalle solo incluye grupos presentes; las columnas de inscritos de Resumen abarcan todo el padrón de la fecha. Los totales de acreditados de ambas hojas sí deben coincidir.

El reporte general conserva las entradas reales aunque no haya inscripción para esa fecha y las acreditaciones históricas de personas eliminadas. El listado de invitados con nombre también se desglosa por fecha; muestra la fecha de ingreso y marca los registros eliminados. Un invitado precargado sin ninguna fecha asignada ni ingresos aparece como Sin fecha asignada.

Los datos declarados reflejan el padrón actual; no se reconstruyen versiones históricas que no se guardaron.

## Contadores

Dashboard, monitor y línea de tiempo suman los invitados numéricos que efectivamente llegaron. Los controles de cupo de participantes siguen contando solo titulares, con sus etiquetas correspondientes.

El corte Acreditados hoy usa el día real de America/Santiago. En cambios de hora puede durar 23 o 25 horas y no se asume un intervalo fijo de 24 horas.

La pantalla de reportes actualiza los contadores cada 20 segundos. La descarga obtiene un nuevo corte; durante el ingreso de personas puede diferir de una pantalla actualizada segundos antes. Comparar evento, fecha y momento de consulta.

## Centinela: acompañante adulto

La adaptación del evento Navidad Centinela vincula la pregunta estable q_tt2xyrl con un adulto declarado. Permite mostrarlo junto a cargas con nombre. No convierte la declaración en asistencia.

La pregunta debe marcarse Sí solo cuando el adulto no esté ya en la nómina. Como no se recoge su identidad, no se puede comprobar automáticamente esa duplicidad.

Tras desplegar, las primeras inscripciones nuevas sincronizan la respuesta automáticamente. Para los inscritos anteriores, ejecutar las consultas de docs/sql/centinela en orden: respaldo (guardar el resultado), actualización de declaraciones y verificación. Es una operación manual separada del build; no modifica las asistencias.

## Despliegue y validación

Usar el procedimiento habitual del proyecto para build y despliegue. Los cambios de reportes, importación, búsqueda y corte diario no necesitan migraciones de esquema ni actualización de asistencias.

Verificar con una persona con cargas numéricas, una con cargas con nombre y adulto, una con entradas en dos fechas y una cuyos invitados hayan ingresado sin el titular. Los totales deben representar las entradas efectivamente guardadas.

Las pruebas unitarias se ejecutan con npm test. La comprobación opcional con PostgreSQL local usa node scripts/verify-attendance-reports.cjs: requiere las dependencias de desarrollo y .env.local con DATABASE_URL de localhost. Trabaja solo con tablas temporales dentro de una transacción y revierte al terminar. No debe apuntarse a producción.

## Búsquedas y claridad de las pantallas

- La tabla de Participantes ignora respuestas antiguas cuando ya se lanzó otra consulta, incluso si se cambia de evento. Un error antiguo tampoco cancela el indicador de carga de la búsqueda vigente.
- En acreditación, una consulta fallida se muestra como error con Reintentar búsqueda. Solo una consulta correcta sin coincidencias muestra Sin resultados. Cambiar o limpiar el texto invalida inmediatamente respuestas anteriores.
- Los resultados se pueden seleccionar mediante botones accesibles con teclado. El acceso por RUT tiene una etiqueta asociada y anuncia sus errores.
- Las tarjetas de Eventos muestran inscritos y acreditados incluyendo invitados, con el desglose de titulares e invitados. Los totales suman fechas; no equivalen a personas únicas. El cupo de titulares se presenta separado, sin dividir la suma de asistencias de varias fechas por un cupo único.
- Horarios muestra día, mes, año y horas en America/Santiago.
- No publicado reemplaza la etiqueta Borrador: un evento privado puede tener inscripciones y acreditaciones válidas.
- El estado de invitados distingue agregar nuevos desde el formulario de conservar invitados precargados. Cambiar el texto no altera ninguna regla de admisión ni asistencia.
- El botón Reporte de Información del evento descarga XLSX con el mismo mecanismo que los otros botones; no guarda bytes Excel con extensión CSV.

## Revisión del 20 de noviembre: invitados, errores del panel y dietas

- Un enlace guest_schedules asigna al invitado a esa fecha. Sin enlaces, el fallback histórico requiere confirmed=true y una inscripción del titular en esa fecha. Los precargados sin confirmar no se suman como inscritos ni aparecen automáticamente para marcar. Los ingresos históricos se conservan aunque el invitado no figure inscrito.
- El endpoint por lotes devuelve error si fallan todos los reportes. Si la respuesta es parcial, el panel conserva los reportes disponibles y avisa qué eventos faltan. El aviso permite reintentar y las respuestas antiguas no reemplazan la página actual.
- Las dietas se consultan al abrir y cada minuto, junto al ciclo de actualización de reportes. Un fallo conserva la última consulta y muestra aviso hasta recuperarse. Los contadores mantienen su actualización cada 20 segundos.
- Requiere build y despliegue. No requiere migraciones ni cambia respuestas, invitados guardados o acreditaciones. Si un dato histórico no tiene ni enlace por fecha ni confirmación, no se infiere que esté inscrito: deberá revisarse y asignarse desde administración.

## Invitados: título, ayuda y adulto nativo por fecha

En Editar evento → General → Mensaje de invitados se puede escribir un título y un texto de ayuda. Se muestran como texto, sin HTML, en el formulario normal, Gala y administración. En modo con nombres, la opción «Permitir un acompañante adulto adicional…» habilita una respuesta Sí/No para cada fecha. Es un adulto adicional al cupo de invitados con nombre y puede coexistir con cargas precargadas.

La respuesta se guarda en customData._adultCompanionsBySchedule, un mapa de fecha a booleano, sin migraciones. El servidor solo incorpora fechas nuevas del evento y conserva respuestas anteriores. Los registros existentes no se convierten automáticamente. La consulta por RUT devuelve únicamente las respuestas de las fechas inscritas. Los reportes y Excel cuentan 0 o 1 según cada fecha; el ingreso real sigue guardándose solo cuando el operador lo marca. Se mantiene el parche de Centinela sin activar esta opción ni trasladar sus datos automáticamente.

Para usarlo: desplegar el nuevo build, editar un evento, elegir invitados con nombre, activar el adulto adicional, escribir el mensaje y guardar. Los eventos que no activen la opción conservan su comportamiento. No crear además una pregunta personalizada para registrar el mismo adulto.

## Ya estás inscrito: resumen guardado

Las plantillas normal y Gala muestran un resumen de la inscripción obtenida del servidor: respuestas a las preguntas configuradas, preferencia alimenticia si está habilitada, fechas y horarios, invitados/cargas seleccionados por fecha y declaraciones numéricas o de acompañante adulto. No se muestra el pool completo de precargados como si todos estuvieran inscritos. Se aplica la misma regla de invitados por fecha que usan los reportes (enlace explícito o legado confirmado sin enlaces).

El resumen se devuelve en el lookup por RUT y en las respuestas ALREADY_REGISTERED/ALREADY_REGISTERED_DATE del registro. Se mantiene el bloqueo a modificar inscripciones existentes y no se envía otro correo de confirmación al consultar. El resumen no incorpora RUT, teléfonos o correos de los invitados ni metadata interna. Si no puede cargarse, se informa el fallo en lugar de mostrar una lista vacía como si fuera la inscripción. En eventos de varias fechas se puede desplegar «Ver mi inscripción guardada» mientras se eligen fechas nuevas. Requiere build y despliegue, sin SQL ni migraciones.

## Acreditación en una fecha distinta a la inscripción

Si el titular está inscrito en otras fechas del mismo evento pero no en la fecha de ingreso, la búsqueda ofrece los invitados inscritos en esas fechas originales, conservando fuera las cargas precargadas sin confirmar. La ficha informa las fechas de origen y no marca llegadas automáticamente. El adulto nativo puede marcarse como 0/1 si fue declarado en alguna fecha inscrita.

El servidor permite esa excepción solo cuando el invitado pertenece al mismo evento, el titular no está inscrito en la fecha actual y el invitado está ligado a alguna fecha inscrita del titular. Si el titular sí está inscrito aquí, se mantiene el filtro y la validación habituales. Se conserva la protección frente a duplicados por fecha. Se crea la acreditación real en la fecha de llegada y se registra la excepción en auditoría; no se crean ni se mueven ParticipantSchedule o GuestSchedule. Los inscritos y sus resúmenes de landing conservan sus fechas originales; los reportes de ingresos incluyen la asistencia real fuera de inscripción.

## Correcciones de asistencia: punto 4

Desmarcar un invitado y corregir la cantidad de invitados usan ahora una transacción gestionada. Las escrituras y las lecturas del titular/invitado/horario necesarias para completar la operación participan en la misma transacción. Un fallo posterior a la escritura, antes del commit, revierte el cambio. La edición de cantidad bloquea la fila para mantener correcto el valor anterior cuando hay ediciones simultáneas. La auditoría conserva su política best-effort y se llama después de confirmar, sin nuevas lecturas críticas posteriores.

No se modificaron el valor inicial del selector de adultos, los estados de horarios ni el manejo de errores de verificación (puntos 1–3 de la revisión). Requiere build y despliegue, sin SQL ni migraciones.

## Centinela: respuesta de adulto desde administración

Al crear o editar desde administración, una respuesta booleana en q_tt2xyrl sincroniza guestCompanion y guestCount (0/1), conservando guestLoads, exclusivamente para Navidad Centinela. Sí habilita un adulto; No retira la declaración sin modificar acreditaciones existentes. Se conserva la pregunta y las demás respuestas. La sincronización valida que guestCount sea 0 o 1, para no sobrescribir otros conteos. Una edición que no envía la pregunta no cambia estos campos. También se aplica al alta nueva en lote y al alta individual que reutiliza un participante existente (en esta última solo se actualiza la pregunta del adulto y sus campos derivados).

Para inscritos anteriores están los SQL de docs/sql/centinela/admin, con respaldo, vista previa/aplicación y verificación. Solo se actualizan respuestas Sí pendientes con cantidades seguras; no se crean asistencias ni se alteran invitados con nombre. No se ejecutan automáticamente durante el build.

## Centinela: conservar el campo de cargas numéricas

La declaración de adulto no exige guestLoads=0. Si la pregunta es Sí, guestCompanion=true y guestCount=1, se muestra el selector del adulto conservando guestLoads y las cargas con nombre. La sincronización administrativa y las consultas ya no ponen guestLoads a cero. La primera inscripción pública también conserva ese valor para el parche. El contador del bloque de acompañante continúa siendo exclusivamente 0/1; las cargas con nombre se marcan por separado. Esta regla sustituye la condición anterior de exigir cargas numéricas en cero.

## Centinela: conciliar inscritos del Excel y la web

El conteo numérico por fecha descuenta un adulto en Centinela cuando ya existe un cónyuge o conviviente seleccionado en esa fecha (tipo o parentesco). Respeta enlaces explícitos y el legado confirmado sin enlaces. Los demás eventos conservan su regla; los adultos sin cónyuge seleccionado permanecen declarados aunque la pregunta sea No. No modifica guestCount, guestLoads, respuestas ni acreditaciones históricas.

El Excel de Participantes conserva el padrón completo, identifica invitados sin inscripción y deja sus fechas vacías. Agrega Resumen por fecha con titulares, invitados con nombre, numéricos sin duplicar al cónyuge y totales comparables con la web. La columna Invitados inscritos (suma de fechas) usa el mismo criterio que Resumen por fecha y los totales del evento en la web. Requiere build y despliegue, sin UPDATE ni migraciones.
