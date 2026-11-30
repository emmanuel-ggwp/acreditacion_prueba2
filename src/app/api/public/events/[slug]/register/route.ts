import { loadPublicRegistrationSummary } from '@/services/publicRegistrationSummaryService';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { Event, Participant, EventSchedule, Guest, GuestSchedule } from '@/models/index';
import {
  publicRegistrationSchema,
  rutRegistrationSchema,
  RUT_UPDATABLE_FIELDS,
  type PublicGuestInput,
} from '@/utils/validators/participantSchemas';
import { CONTACT_EMAIL } from '@/utils/contact';
import { getCustomQuestions, sanitizeCustomAnswers } from '@/utils/customQuestions';
import { getGuestMode } from '@/utils/formFields';
import { adultCompanionEnabled, addAdultCompanionDates } from '@/utils/adultCompanion';
import { centinelaCompanionAnswer } from '@/utils/centinelaCompanion';
import { sequelize } from '@/lib/sequelize';
import { Op, fn, col, where as sqlWhere } from 'sequelize';
import { getScheduleParticipantCount, getEventParticipantCount } from '@/services/capacityService';
import { limitPublicRegister } from '@/lib/rate-limit';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  // Límite estricto por IP: frena el registro masivo/automatizado (contamina el padrón,
  // agota cupos y enumera inscritos). Antes de abrir la transacción.
  const limited = await limitPublicRegister(request);
  if (limited) return limited;

  const t = await sequelize.transaction();
  try {
    const { slug } = await params;
    const body = await request.json();

    // 1. Buscar evento
    const event = await Event.findOne({
      where: { publicSlug: slug, isActive: true, isPublic: true },
      transaction: t,
    });
    if (!event) {
      await t.rollback();
      return NextResponse.json({ error: 'Event not found or not public' }, { status: 404 });
    }

    // 1b. Rechazar si la inscripción está cerrada
    if ((event as any).registrationOpen === false) {
      await t.rollback();
      return NextResponse.json(
        { error: 'Las inscripciones para este evento se encuentran cerradas.' },
        { status: 403 }
      );
    }

    const mode = (event as any).registrationConfig?.mode === 'rut' ? 'rut' : 'open';
    // Preguntas configurables del evento (Sí/No + lista): sirven para normalizar las
    // respuestas que llegan en `customData` antes de guardarlas.
    const customQuestions = getCustomQuestions((event as any).registrationConfig);

    // 2. VALIDAR EL CUERPO. Va aquí, antes de la primera consulta que lo use (R1-04).
    //
    // `03a2ad1` presumía de que «`participantId` pasa a validarse como UUID, lo que de
    // paso cierra un 500». La validación se añadió, pero VEINTE LÍNEAS DESPUÉS del
    // código que ya consumía entrada sin validar: `scheduleIds` salía crudo del cuerpo
    // y se metía tal cual en un `WHERE id IN (...)` contra una columna `uuid`.
    // `POST {"scheduleIds":["x"]}` → `invalid input syntax for type uuid` → catch → 500.
    //
    // No era un problema de esquema —el esquema ya exigía UUID— sino de ORDEN. Por eso
    // la corrección es mover la validación, no añadir otra comprobación: mientras la
    // primera consulta preceda al `safeParse`, cada campo nuevo que alguien use antes
    // vuelve a abrir el mismo agujero.
    //
    // El evento SÍ se busca antes, y es correcto: solo usa el `slug` de la ruta, no el
    // cuerpo, y hace falta para saber qué esquema aplica.
    const validation = mode === 'rut'
      ? rutRegistrationSchema.safeParse(body)
      : publicRegistrationSchema.safeParse(body);
    if (!validation.success) {
      await t.rollback();
      // La fecha es el primer paso del formulario: merece su mensaje, no el genérico.
      const issues = validation.error.issues;
      if (issues.some((i) => i.path[0] === 'scheduleIds')) {
        return NextResponse.json({ error: 'Selecciona una fecha de asistencia.' }, { status: 400 });
      }
      // `format()` describe la forma del esquema al público. Queda anotado como F2-05
      // y se recorta en el plan 04 (D4.1): hoy es lo único que dice al asistente QUÉ
      // campo rechazó la petición, y quitarlo sin poner un mensaje por campo en su
      // lugar cambiaría un 400 explicable por uno mudo.
      return NextResponse.json(
        { error: 'Validation error', details: validation.error.format() },
        { status: 400 }
      );
    }
    // A partir de aquí `scheduleIds` son UUID comprobados: el esquema los exige en los
    // dos modos (`z.array(z.string().uuid()).min(1)`).
    const scheduleIds: string[] = validation.data.scheduleIds;
    // Invitados por fecha (invitados distintos en cada fecha). Mapa scheduleId → invitados.
    // Si viene, manda sobre `guests`; se aplican por fecha vía GuestSchedule.
    const guestsBySchedule: Record<string, PublicGuestInput[]> | undefined =
      (validation.data as any).guestsBySchedule;

    // 2b. Los horarios existen y son de ESTE evento.
    const schedules = await EventSchedule.findAll({
      where: { id: scheduleIds, eventId: event.id },
      transaction: t,
    });
    if (schedules.length !== scheduleIds.length) {
      await t.rollback();
      return NextResponse.json({ error: 'Fecha inválida para este evento.' }, { status: 400 });
    }
    const primaryScheduleId = scheduleIds[0];

    // Concurrencia del cupo: si HAY algún cupo que respetar (evento o alguna fecha pedida),
    // se SERIALIZAN las inscripciones de ESTE evento bloqueando su fila. Sin esto, dos
    // inscripciones simultáneas por el último cupo leían ambas `count < max` y entraban →
    // se sobrepasaba el aforo (igual que la acreditación bloquea la fila del horario).
    //
    // DEBE ir ANTES de crear/leer el participante: el INSERT del participante toma un lock
    // de clave foránea (FOR KEY SHARE) sobre la fila del evento; si el FOR UPDATE se pidiera
    // DESPUÉS, dos transacciones entrarían en DEADLOCK (cada una con su lock de FK esperando
    // el FOR UPDATE de la otra). Tomando el FOR UPDATE primero, se serializan limpiamente.
    // Los eventos sin cupo solo se serializan si usan respuestas de adulto por fecha, para evitar perder respuestas concurrentes.
    const anyCapacityLimit =
      (Number((event as any).maxCapacity) || 0) > 0 ||
      schedules.some((s: any) => (Number((s as any).maxCapacity) || 0) > 0);
    if (anyCapacityLimit || adultCompanionEnabled(event.registrationConfig)) {
      await Event.findByPk(event.id, { lock: t.LOCK.UPDATE, transaction: t });
    }

    // Sale del resultado VALIDADO. Antes salía de `body.guests` —el cuerpo crudo—, con
    // lo que el esquema de invitados, que existe, resultaba decorativo (F4-02).
    let guestsInput: PublicGuestInput[] = [];

    // 3. Obtener/crear el participante según el modo
    let participant: any;
    let existingScheduleIds: string[] = [];

    if (mode === 'rut') {
      // Confirmar un participante precargado identificado por RUT (lookup previo).
      const data = validation.data as z.infer<typeof rutRegistrationSchema>;
      guestsInput = data.guests ?? [];

      participant = await Participant.findOne({
        where: { id: data.participantId, eventId: event.id },
        transaction: t,
      });
      if (!participant) {
        await t.rollback();
        return NextResponse.json({ error: 'Participante no encontrado.' }, { status: 404 });
      }

      // Los horarios ya inscritos se leen ANTES de cualquier escritura. Antes se leían
      // después del update, y solo el rollback de más abajo salvaba el caso: cuando el
      // evento permite varias fechas, la transacción llegaba a commit y los campos
      // quedaban sobrescritos.
      const existing = await (participant as any).getSchedules({ transaction: t });
      existingScheduleIds = existing.map((s: any) => s.id);

      // Decisión de producto: un participante ya inscrito NO se modifica solo; contacta
      // con una persona. Por eso el camino de escritura se cierra, no se asegura.
      // La inscripción a una fecha adicional sigue permitida cuando el evento lo admite
      // —es funcionalidad viva—, pero sin tocar ni un campo personal.
      if (existingScheduleIds.length === 0) {
        const upd: Record<string, unknown> = {};
        for (const field of RUT_UPDATABLE_FIELDS) {
          const value = (data as Record<string, unknown>)[field];
          if (value === undefined || value === null) continue;
          if (typeof value === 'string' && value.trim() === '') continue;
          upd[field] = value;
        }
        // Respuestas a las preguntas configurables (Sí/No + lista).
        if (customQuestions.length) {
          upd.customData = sanitizeCustomAnswers(customQuestions, (data as any).customData);
        }
        if (Object.keys(upd).length) await participant.update(upd, { transaction: t });
      }
    } else {
      // Modo abierto: reutilizar participante por RUT o crear uno nuevo.
      const data = validation.data as z.infer<typeof publicRegistrationSchema>;
      guestsInput = data.guests ?? [];

      // Reutilizar participante SOLO por RUT (normalizado: sin puntos, guión ni espacios),
      // así la misma persona no se duplica aunque use otro correo. El RUT es obligatorio.
      const rawRut = (data as any).documentNumber;
      const normRut = rawRut ? String(rawRut).replace(/[.\-\s]/g, '').toUpperCase() : '';
      let existing: any = null;
      if (normRut) {
        existing = await Participant.findOne({
          where: {
            eventId: event.id,
            [Op.and]: [
              sqlWhere(
                fn('UPPER', fn('REPLACE', fn('REPLACE', fn('REPLACE', col('document_number'), '.', ''), '-', ''), ' ', '')),
                normRut
              ),
            ],
          },
          transaction: t,
        });
      }
      if (existing) {
        participant = existing;
        const sch = await (existing as any).getSchedules({ transaction: t });
        existingScheduleIds = sch.map((s: any) => s.id);
      } else {
        participant = await Participant.create(
          {
            firstName: data.firstName,
            lastName: data.lastName,
            email: (data as any).email || null,
            phone: (data as any).phone ?? null,
            documentNumber: (data as any).documentNumber ?? null,
            company: (data as any).company ?? null,
            position: (data as any).position ?? null,
            numeroSap: (data as any).numeroSap ?? null,
            dietaryPreference: (data as any).dietaryPreference ?? 'NONE',
            dietaryComments: (data as any).dietaryComments ?? null,
            // Respuestas a las preguntas configurables del evento (Sí/No + lista).
            customData: customQuestions.length ? sanitizeCustomAnswers(customQuestions, (data as any).customData) : null,
            // Invitados en modos numéricos (count / companion).
            guestCount: (data as any).guestCount ?? 0,
            guestCompanion: (data as any).guestCompanion ?? false,
            guestLoads: (data as any).guestLoads ?? 0,
            eventId: event.id,
            createdBy: event.createdBy,
            registrationSource: 'PUBLIC_FORM',
            isNew: true,
            allowedGuests: event.maxGuestsPerParticipant,
          },
          { transaction: t }
        );
      }
    }

    // 3b. Reglas de "ya inscrito" / varias fechas.
    // Permiso efectivo = el evento lo permite, o el participante tiene el override.
    const effectiveMulti = !!(event as any).allowMultipleSchedules || !!(participant as any).allowMultipleSchedules;
    if (existingScheduleIds.length > 0) {
      if (!effectiveMulti) {
        const registrationSummary = await loadPublicRegistrationSummary(event, participant, t);
        await t.rollback();
        return NextResponse.json(
          {
            error: 'Ya estás inscrito en este evento.',
            code: 'ALREADY_REGISTERED',
            registrationSummary,
            registeredScheduleIds: existingScheduleIds,
            // Quien ya está inscrito no puede modificar sus datos por su cuenta:
            // el camino es escribir a esta dirección.
            contactEmail: CONTACT_EMAIL,
          },
          { status: 409 }
        );
      }
      const dup = scheduleIds.some((id) => existingScheduleIds.includes(id));
      if (dup) {
        const registrationSummary = await loadPublicRegistrationSummary(event, participant, t);
        await t.rollback();
        return NextResponse.json(
          {
            error: 'Ya estás inscrito para esa fecha. Elige otra.',
            code: 'ALREADY_REGISTERED_DATE',
            registrationSummary,
            registeredScheduleIds: existingScheduleIds,
            contactEmail: CONTACT_EMAIL,
          },
          { status: 409 }
        );
      }
    }

    // 4. Enlazar solo los horarios nuevos (alias de la asociación: 'schedules')
    const schedulesToAdd = schedules.filter((s: any) => !existingScheduleIds.includes(s.id));

    // Fecha con inscripción CERRADA u OCULTA de la landing: no se puede inscribir a ella.
    // Defensa server-side (la landing ya no la ofrece, pero un cliente podría enviar una
    // fecha cerrada). Solo aplica a fechas NUEVAS; no afecta a inscripciones existentes.
    const blockedSchedule = schedulesToAdd.find(
      (s: any) => s.registrationOpen === false || s.visibleInLanding === false
    );
    if (blockedSchedule) {
      await t.rollback();
      return NextResponse.json(
        {
          error: `La inscripción para la fecha "${(blockedSchedule as any).scheduleName}" está cerrada.`,
          code: 'SCHEDULE_CLOSED',
          scheduleId: (blockedSchedule as any).id,
        },
        { status: 409 }
      );
    }

    // Capacidad: respetar el máximo del evento y de cada fecha (cuenta participantes inscritos).
    const eventMax = Number((event as any).maxCapacity) || 0;
    const isNewToEvent = existingScheduleIds.length === 0;
    if (eventMax > 0 && isNewToEvent) {
      const eventCount = await getEventParticipantCount(event.id, t);
      if (eventCount >= eventMax) {
        await t.rollback();
        return NextResponse.json(
          { error: 'La capacidad máxima del evento ha sido alcanzada.', code: 'EVENT_FULL' },
          { status: 409 }
        );
      }
    }
    for (const s of schedulesToAdd) {
      const sMax = Number((s as any).maxCapacity) || 0;
      if (sMax > 0) {
        const sCount = await getScheduleParticipantCount(s.id, t);
        if (sCount >= sMax) {
          await t.rollback();
          return NextResponse.json(
            { error: `La fecha "${(s as any).scheduleName}" alcanzó su capacidad máxima. Elige otra.`, code: 'SCHEDULE_FULL', scheduleId: s.id },
            { status: 409 }
          );
        }
      }
    }

    await (participant as any).addSchedules(schedulesToAdd, { transaction: t });

    // 5. Invitados (cargas/acompañante): individuales, nunca concatenados.
    //
    // Tope efectivo (F4-02). El bucle no tenía ningún freno: cada elemento con
    // `firstName` creaba una fila, así que una sola petición podía insertar tantas
    // como trajera el array. El `.max()` del esquema ya acotó el tamaño de la
    // petición; aquí se aplica el límite de negocio, que sí depende de los datos.
    //
    // NO se topa por cupo del evento: la capacidad cuenta participantes, no
    // invitados (`capacityService.ts:4`), así que hacerlo sería una regla nueva y
    // cambiaría el significado de las plazas que la landing ya muestra. Queda
    // registrado como SB-24.
    //
    // Saneo de la entrada del cálculo (R1-01). `Math.max(0, NaN)` es `NaN` y
    // `createdGuests >= NaN` es SIEMPRE falso: un `allowedGuests` corrupto no relajaba
    // el tope, lo hacía desaparecer. Negativos y decimales tampoco son topes.
    const toCap = (v: unknown): number => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    // `registrationConfig.guests.max` solo manda cuando declara algo. Su esquema lo trae
    // con `.default(0)` (`eventSchemas.ts:36`), así que TODO evento guardado desde la
    // aplicación lo lleva a 0; con `??` ese 0 tapaba `maxGuestsPerParticipant` y el cupo
    // real nunca se leía. Un 0 ahí significa «no configurado», no «cero invitados»:
    // para cero invitados está `allowGuests = false`.
    const eventGuestCap = toCap((event as any).registrationConfig?.guests?.max)
      || toCap((event as any).maxGuestsPerParticipant);
    const participantCap = toCap((participant as any).allowedGuests);
    const preloadedOnly = getGuestMode((event as any).registrationConfig) === 'named'
      && (event as any).registrationConfig?.guests?.preloadedOnly === true;
    const effectiveGuestCap = preloadedOnly || (event as any).allowGuests === false
      ? 0
      : participantCap > 0
        ? (eventGuestCap > 0 ? Math.min(participantCap, eventGuestCap) : participantCap)
        : eventGuestCap;

    // Los invitados que el propio asistente creó desde el landing cuentan contra el tope:
    // sin esto, reenviar el formulario varias veces acumula sin límite.
    //
    // Las CARGAS PRECARGADAS por el organizador NO cuentan (D1.2): son presupuesto suyo,
    // no del asistente. Contándolas, un precargado con 2 cargas y máximo 2 se quedaba sin
    // poder traer acompañante, y las cargas que ni siquiera seleccionaba le comían el cupo.
    // Se distinguen por `registrationSource`, columna añadida en esta corrección: `guestType`
    // no vale, es una etiqueta libre que el administrador configura por evento.
    const currentGuestCount = await Guest.count({
      where: { participantId: participant.id, registrationSource: 'PUBLIC_FORM' },
      transaction: t,
    });
    const remainingGuestSlots = Math.max(0, effectiveGuestCap - currentGuestCount);

    let createdGuests = 0;
    let skippedGuests = 0;

    // ────────────────────────────────────────────────────────────────────────────
    // R1-02 — LA INVARIANTE, en una línea: si el participante YA ESTÁ INSCRITO, no
    // cambia ni una columna suya ni de sus invitados. Lo único que ocurre es el
    // enlace a la fecha nueva, que ya se hizo en el paso 4.
    //
    // Antes, dos escrituras corrían fuera de esa guarda y las disparaba cualquiera
    // que acertara un RUT, porque `lookup/route.ts` entrega sin autenticación el
    // `participantId` y los `id` de todos los invitados:
    //
    //   a) el recorte de `guestCount`/`guestLoads` — ambos están en
    //      `RUT_UPDATABLE_FIELDS`, es decir son campos personales según la propia
    //      definición del código. Un `guestCount = 5` puesto a mano por el
    //      organizador quedaba DESTRUIDO al inscribirse a una segunda fecha.
    //   b) la rama `g.id`, que reasignaba `scheduleId` de TODAS las cargas de la
    //      víctima a la fecha nueva. Acotada a `participantId`, así que no tocaba
    //      cargas ajenas: solo destrozaba las de la persona a la que se decía proteger.
    //
    // Los invitados NUEVOS también quedan fuera (D2.1): crear filas en el registro de
    // otra persona es escribir en sus datos aunque no sobrescriba ninguna columna, y
    // el camino es el mismo — un RUT acertado. Coherente con la decisión que ya
    // tomaba el código más arriba: quien ya está inscrito no se modifica solo,
    // contacta con una persona.
    // ────────────────────────────────────────────────────────────────────────────
    // Modo de invitados del evento: el servidor es la AUTORIDAD (el cliente puede
    // editarse en el navegador, así que no se confía en él para el tope).
    const guestMode = getGuestMode((event as any).registrationConfig);

    // Campos personales y recorte de invitados NUMÉRICOS: solo en la PRIMERA inscripción
    // (R1-02). Un participante ya inscrito no se modifica solo; los invitados numéricos
    // (guestCount/loads) tampoco se recalculan al agregar una fecha.
    if (existingScheduleIds.length === 0) {
      // Recorte AUTORITATIVO de los invitados numéricos contra el cupo. No se confía en el
      // número que llega: se recalcula y se recorta acá, de modo que una petición manipulada
      // no pueda declarar más invitados que el máximo del evento.
      const clamped: Record<string, unknown> = {};
      if (guestMode === 'companion') {
        // El cupo (máximo) se aplica a las CARGAS; el acompañante es aparte (+1). El total
        // = (acompañante ? 1 : 0) + cargas, y las cargas no pueden pasar el cupo.
        const companion = !!(participant as any).guestCompanion;
        let loads = Math.max(0, Math.floor(Number((participant as any).guestLoads) || 0));
        if (loads > effectiveGuestCap) loads = effectiveGuestCap;
        clamped.guestLoads = loads;
        clamped.guestCount = (companion ? 1 : 0) + loads;
      } else if (guestMode === 'count') {
        clamped.guestCount = Math.min(Math.max(0, Math.floor(Number((participant as any).guestCount) || 0)), effectiveGuestCap);
        clamped.guestLoads = 0;
      } else {
        // Modo 'named': los invitados van en el array y applyGuests los recorta al cupo;
        // los campos numéricos no aplican, se dejan en 0 (evita mezclar conteos).
        clamped.guestCount = 0;
        clamped.guestLoads = 0;
      }
      // Centinela: la pregunta existente declara UN adulto además de las cargas con nombre.
      // Solo primera inscripción; nunca transformar la declaración en asistencia real.
      if (guestMode === 'named') {
        const companionAnswer = centinelaCompanionAnswer(event.id, participant.customData);
        if (companionAnswer !== null) {
          clamped.guestLoads = Number((participant as any).guestLoads) || 0;
          clamped.guestCompanion = companionAnswer;
          clamped.guestCount = companionAnswer ? 1 : 0;
        }
      }
      await participant.update(clamped, { transaction: t });
    }

    // El acompañante nativo se guarda POR FECHA y solo para las inscripciones nuevas.
    if (adultCompanionEnabled(event.registrationConfig)) {
      const answers = (validation.data as any).adultCompanionsBySchedule || {};
      const newIds = schedulesToAdd.map((schedule: any) => schedule.id);
      if (Object.keys(answers).some(id => !newIds.includes(id))) {
        await t.rollback();
        return NextResponse.json({ error: 'La respuesta de acompañante corresponde a una fecha no disponible.' }, { status: 400 });
      }
      if (newIds.length) await participant.update({
        customData: addAdultCompanionDates(participant.customData, newIds, answers),
      }, { transaction: t });
    }

    if (guestsBySchedule) {
      // ── Invitados POR FECHA (nuevo flujo) ──────────────────────────────────────────
      // Se aplican SOLO a las fechas NUEVAS (schedulesToAdd), tanto en la primera
      // inscripción como al volver a agregar una fecha. Nunca se tocan las fechas ya
      // inscritas ni sus invitados (siguen intactos). Esto RELAJA D2.1 de forma acotada:
      // se permite crear invitados en las fechas que se están agregando ahora —el mismo
      // permiso que ya existía para agregar la fecha en sí—, pero jamás modificar una
      // inscripción previa. El cupo de invitados nuevos es POR FECHA (cada fecha admite
      // hasta `effectiveGuestCap` invitados con nombre); las cargas precargadas ({id}) no
      // consumen cupo, igual que antes.
      for (const s of schedulesToAdd) {
        const raw = guestsBySchedule[(s as any).id] || [];
        // En modos numéricos solo se aceptan confirmaciones de cargas ({id}); sin nombres.
        const list = guestMode === 'named' ? raw : raw.filter((g) => g.id);
        const res = await applyGuestsForSchedule(list, {
          participant,
          scheduleId: (s as any).id,
          capForDate: effectiveGuestCap,
          transaction: t,
        });
        createdGuests += res.created;
        skippedGuests += res.skipped;
      }
    } else if (existingScheduleIds.length === 0) {
      // ── Compatibilidad: cliente antiguo con `guests` (una sola lista) ───────────────
      // En modos numéricos NO se aceptan invitados con NOMBRE desde la petición (el cupo se
      // maneja por guestCount): solo se permiten confirmaciones de cargas precargadas ({id}).
      const guestsForApply = guestMode === 'named' ? guestsInput : guestsInput.filter((g) => g.id);
      const guestCounts = await applyGuests(guestsForApply, {
        participant,
        primaryScheduleId,
        remainingGuestSlots,
        transaction: t,
      });
      createdGuests = guestCounts.created;
      skippedGuests = guestCounts.skipped;
    } else {
      // Ya inscrito con cliente antiguo (sin guestsBySchedule): no se guarda ningún
      // invitado de esta petición. Se declaran como no guardados para que la pantalla y el
      // correo no los prometan (D1.3). Las cargas existentes siguen intactas.
      skippedGuests = guestsInput.filter((g) => !g.id && g.firstName).length;
    }

    await t.commit();
    return NextResponse.json(
      {
        message: 'Registration successful',
        participantId: participant.id,
        // Cuántos invitados NUEVOS se guardaron y cuántos no cupieron (D1.3). El cliente
        // los necesita para no prometer en pantalla ni por correo lo que no existe.
        guestsCreated: createdGuests,
        guestsSkipped: skippedGuests,
        guestCap: effectiveGuestCap,
      },
      { status: 201 }
    );
  } catch (error: any) {
    return handleRegistrationError(error, t);
  }
}

/**
 * Guarda los invitados de una inscripción. Vive fuera del handler para que la guarda
 * de «ya inscrito» sea una sola condición y no un `if` repetido por escritura: la
 * forma anterior —el bucle suelto en medio del handler— es la que dejó dos escrituras
 * fuera de la guarda sin que se notara.
 */
async function applyGuests(
  guestsInput: PublicGuestInput[],
  opts: {
    participant: any;
    primaryScheduleId: string;
    remainingGuestSlots: number;
    transaction: any;
  }
): Promise<{ created: number; skipped: number }> {
  const { participant, primaryScheduleId, remainingGuestSlots, transaction: t } = opts;
  let createdGuests = 0;
  let skippedGuests = 0;
  for (const g of guestsInput) {
    if (g.id) {
      // Carga precargada seleccionada → marcar confirmada para esta fecha.
      // El `participantId` del `where` es lo que impide tocar cargas ajenas.
      const guest = await Guest.findOne({
        where: { id: g.id, participantId: participant.id },
        transaction: t,
      });
      if (guest) {
        // Marca confirmada para esta fecha. Si el evento pide preferencia alimenticia
        // a los invitados, el asistente puede corregir la de una carga precargada:
        // solo se actualiza cuando la petición trae un valor (no se borra si no viene).
        const upd: Record<string, unknown> = { confirmed: true, scheduleId: primaryScheduleId };
        if (typeof g.dietaryPreference === 'string' && g.dietaryPreference.trim()) {
          upd.dietaryPreference = g.dietaryPreference.trim();
        }
        await guest.update(upd, { transaction: t });
        await GuestSchedule.findOrCreate({
          where: { guestId: guest.id, scheduleId: primaryScheduleId },
          defaults: { guestId: guest.id, scheduleId: primaryScheduleId, confirmed: true } as any,
          transaction: t,
        });
      }
    } else if (g.firstName) {
      // Invitado nuevo (ej. acompañante). Solo mientras queden plazas: agotado el
      // cupo, los sobrantes NO se crean — el participante queda inscrito, que es lo
      // que vino a hacer. Pero el descarte deja de ser silencioso: se cuenta y la
      // respuesta lo dice (D1.3), porque un 201 mudo produjo el correo que listaba
      // acompañantes que nunca se guardaron.
      if (createdGuests >= remainingGuestSlots) { skippedGuests++; continue; }
      createdGuests++;
      const created = await Guest.create(
        {
          participantId: participant.id,
          firstName: g.firstName,
          lastName: g.lastName ?? null,
          documentNumber: g.documentNumber ?? null,
          age: (g as any).age ?? null,
          guestType: g.guestType ?? null,
          dietaryPreference: g.dietaryPreference ?? null,
          confirmed: true,
          scheduleId: primaryScheduleId,
          // Este sí consume el cupo del asistente: lo creó él, no el organizador.
          registrationSource: 'PUBLIC_FORM',
        },
        { transaction: t }
      );
      await GuestSchedule.create(
        { guestId: (created as any).id, scheduleId: primaryScheduleId, confirmed: true } as any,
        { transaction: t }
      );
    }
  }
  return { created: createdGuests, skipped: skippedGuests };
}

/**
 * Aplica los invitados de UNA fecha (nuevo flujo "invitados por fecha"). Liga cada carga
 * precargada y cada invitado nuevo a ESA fecha vía GuestSchedule, de modo que un
 * participante pueda llevar personas distintas en cada función. El cupo (`capForDate`)
 * es POR FECHA: cuenta solo los invitados NUEVOS con nombre; las cargas precargadas ({id})
 * no consumen cupo. Idempotente al re-ligar (índice único guest_id, schedule_id).
 */
async function applyGuestsForSchedule(
  guestsInput: PublicGuestInput[],
  opts: { participant: any; scheduleId: string; capForDate: number; transaction: any }
): Promise<{ created: number; skipped: number }> {
  const { participant, scheduleId, capForDate, transaction: t } = opts;
  let created = 0;
  let skipped = 0;
  for (const g of guestsInput) {
    if (g.id) {
      // Carga precargada seleccionada para esta fecha. El participantId del where impide
      // ligar cargas ajenas.
      const guest = await Guest.findOne({
        where: { id: g.id, participantId: participant.id },
        transaction: t,
      });
      if (guest) {
        const upd: Record<string, unknown> = { confirmed: true, scheduleId };
        if (typeof g.dietaryPreference === 'string' && g.dietaryPreference.trim()) {
          upd.dietaryPreference = g.dietaryPreference.trim();
        }
        await guest.update(upd, { transaction: t });
        await GuestSchedule.findOrCreate({
          where: { guestId: guest.id, scheduleId },
          defaults: { guestId: guest.id, scheduleId, confirmed: true } as any,
          transaction: t,
        });
      }
    } else if (g.firstName) {
      if (created >= capForDate) { skipped++; continue; }
      created++;
      const ng = await Guest.create(
        {
          participantId: participant.id,
          firstName: g.firstName,
          lastName: g.lastName ?? null,
          documentNumber: g.documentNumber ?? null,
          age: (g as any).age ?? null,
          guestType: g.guestType ?? null,
          dietaryPreference: g.dietaryPreference ?? null,
          confirmed: true,
          scheduleId,
          registrationSource: 'PUBLIC_FORM',
        },
        { transaction: t }
      );
      await GuestSchedule.create(
        { guestId: (ng as any).id, scheduleId, confirmed: true } as any,
        { transaction: t }
      );
    }
  }
  return { created, skipped };
}

/** Cierre común del handler: deshace la transacción y no filtra el error al público. */
async function handleRegistrationError(error: any, t: any) {
  await t.rollback();
  console.error('Error in public registration:', error);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}
