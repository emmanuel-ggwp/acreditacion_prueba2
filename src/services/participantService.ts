import { centinelaAdminCompanionPatch, centinelaCompanionAnswer, CENTINELA_COMPANION_KEY } from '@/utils/centinelaCompanion';

/**
 * Servicio de participantes (Participant) de un evento.
 *
 * Responsable del ciclo completo del padrón: creación individual, carga masiva e importación desde
 * Excel/CSV (con deduplicación por RUT normalizado o correo), edición, inscripción por fecha, paso a
 * "precargado", borrado en cascada (individual y masivo) y consultas/listados con filtros. El RUT se
 * compara siempre normalizado (sin puntos, guion ni espacios) para no depender del formato guardado.
 * Las operaciones que tocan varias tablas usan transacción; toda escritura registra auditoría.
 */
import { adultCompanionForDate } from '@/utils/adultCompanion';
import { z } from 'zod';
import { numericGuestImport } from '@/utils/participantImport';
import { Op, fn, col, where as sqlWhere } from 'sequelize';
import { sequelize } from '@/lib/sequelize';
import { cleanRut, isValidRut, normalizeRut } from '@/utils/validators/rut';
import {
  Participant,
  Guest,
  Award,
  Event,
  EventSchedule,
  ParticipantSchedule,
  GuestSchedule,
  Accreditation
} from '@/models/index';
import { createParticipantSchema, updateParticipantSchema, bulkCreateParticipantSchema } from '@/utils/validators/participantSchemas';
import { isJunkGuestName } from '@/utils/guestNames';
import { auditLogService } from './auditLogService';

/**
 * Columna de RUT normalizada en SQL (sin puntos, guion ni espacios, en mayúsculas),
 * para comparar/buscar sin importar el formato con que se haya guardado
 * (28.088.678-5 = 28088678-5 = 280886785). En consultas con JOIN hay que calificar
 * la columna (p. ej. 'Participant.document_number').
 */
const normalizedRutCol = (column = 'document_number') =>
  fn('UPPER', fn('REPLACE', fn('REPLACE', fn('REPLACE', col(column), '.', ''), '-', ''), ' ', ''));

// Búsqueda tolerante a ACENTOS: no hay extensión `unaccent` instalada, así que se baja a
// minúsculas y se reemplazan los acentos por su letra base con TRANSLATE (mapa fijo). Así
// "perez" encuentra "Pérez" y viceversa. Para la query se hace lo mismo en JS (NFD) y debe
// pasarse ya normalizada con `normalizeForSearch`.
const ACCENTS_FROM = 'áàäâãéèëêíìïîóòöôõúùüûñç';
const ACCENTS_TO = 'aaaaaeeeeiiiiooooouuuunc';
const unaccentLowerExpr = (expr: any) => fn('TRANSLATE', fn('LOWER', expr), ACCENTS_FROM, ACCENTS_TO);
const normalizeForSearch = (s: string) =>
  (s || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * Lógica de negocio para crear, importar, editar, inscribir, eliminar y consultar los participantes
 * de un evento y sus invitados asociados, con deduplicación por RUT/correo y registro de auditoría.
 */
export class ParticipantService {
  /**
   * Valida y crea (o reutiliza) un participante de un evento y lo inscribe en los horarios indicados.
   * El evento se determina por los horarios (`scheduleIds`) o por `eventId` (precarga sin fecha). Si ya
   * existe en ESE evento por correo o documento, se reutiliza en vez de duplicar. Solo registra auditoría
   * si se crea uno nuevo.
   *
   * @param data - Datos del participante (incluye `scheduleIds`/`eventId`); se validan con `createParticipantSchema`.
   * @param createdBy - ID del usuario creador (queda en `createdBy` y en la auditoría, acción `CREATE`).
   * @returns El participante (`Participant`) creado o reutilizado, ya inscrito en los horarios dados.
   * @throws {z.ZodError} Si `data` no cumple `createParticipantSchema`.
   * @throws {Error} `'One or more schedules not found'` si algún `scheduleId` no existe.
   * @throws {Error} `'Se requiere el evento (eventId) o al menos un horario.'` si no se puede determinar el evento.
   *
   * Nota: desde el admin NO se limita la cantidad de invitados (`allowedGuests`); el
   * máximo del evento (`maxGuestsPerParticipant`) es solo para la inscripción pública.
   */
  async createParticipant(data: z.infer<typeof createParticipantSchema>, createdBy: string) {
    const validatedData = createParticipantSchema.parse(data);
    const { scheduleIds = [], eventId, ...participantData } = validatedData as any;

    // Determinar el evento: por horario(s) o por eventId explícito (precarga sin fecha).
    let event: any = null;
    let schedules: any[] = [];
    if (scheduleIds.length > 0) {
      schedules = await EventSchedule.findAll({ where: { id: scheduleIds }, include: [{ model: Event }] });
      if (schedules.length !== scheduleIds.length) {
        throw new Error('One or more schedules not found');
      }
      event = (schedules[0] as any).Event;
    }
    if (!event && eventId) {
      event = await Event.findByPk(eventId);
    }
    if (!event) {
      throw new Error('Se requiere el evento (eventId) o al menos un horario.');
    }

    // Desde el ADMIN no se limita la cantidad de invitados: `maxGuestsPerParticipant`
    // es un tope de la INSCRIPCIÓN PÚBLICA (lo aplican la landing y
    // /api/public/.../register), no de la carga manual. El operador puede asignar los
    // invitados que necesite; por eso aquí NO se compara contra el máximo del evento.

    // Reutilizar si ya existe en ESTE evento (por correo o documento).
    const orConds: any[] = [{ email: participantData.email }];
    if (participantData.documentNumber) orConds.push({ documentNumber: participantData.documentNumber });
    let participant = await Participant.findOne({ where: { eventId: event.id, [Op.or]: orConds } });

    let created = false;
    if (!participant) {
      participant = await Participant.create({ ...participantData, ...centinelaAdminCompanionPatch(event.id, participantData), eventId: event.id, createdBy });
      created = true;
    }

    // El alta administrativa puede reutilizar una persona ya existente: sincronizar solo esta pregunta.
    if (!created && centinelaCompanionAnswer(event.id, participantData.customData) !== null) {
      const patch = centinelaAdminCompanionPatch(event.id, participantData, participant);
      const previousAnswer = centinelaCompanionAnswer(event.id, (participant as any).customData);
      const customData = { ...((participant as any).customData || {}), [CENTINELA_COMPANION_KEY]: participantData.customData[CENTINELA_COMPANION_KEY] };
      await participant.update({ customData, ...patch });
      await auditLogService.log({ userId: createdBy, action: 'UPDATE', entity: 'Participant', entityId: participant.id,
        details: { changes: { acompananteAdulto: { from: previousAnswer, to: centinelaCompanionAnswer(event.id, customData) } } } });
    }

    // La asociación tiene alias 'schedules' → mixin addSchedules.
    if (schedules.length > 0) {
      await (participant as any).addSchedules(schedules);
    }

    if (created) {
      await auditLogService.log({
        userId: createdBy,
        action: 'CREATE',
        entity: 'Participant',
        entityId: participant.id,
        details: { name: `${(participant as any).firstName} ${(participant as any).lastName}`.trim(), email: (participant as any).email },
      });
    }

    return participant;
  }

  /**
   * Crea varios participantes en un evento y los inscribe en TODOS los horarios activos del evento.
   * Procesa fila por fila en su propia transacción (un error no aborta el resto) y reutiliza por correo
   * dentro del evento en vez de duplicar.
   *
   * @param participantsData - Lista de participantes; se valida con `bulkCreateParticipantSchema`.
   * @param eventId - ID del evento al que se agregan.
   * @param createdBy - ID del usuario creador (queda en `createdBy`).
   * @returns `{ created, errors }`: nº de creados y detalle de las filas con error.
   * @throws {z.ZodError} Si `participantsData` no cumple `bulkCreateParticipantSchema`.
   * @throws {Error} `'Event not found'` si el evento no existe.
   * @throws {Error} `'No active schedules found for this event to assign participants to.'` si el evento no tiene horarios activos.
   */
  async bulkCreateParticipants(participantsData: z.infer<typeof bulkCreateParticipantSchema>, eventId: string, createdBy: string) {
    // For bulk create, we assume we are adding them to ALL active schedules of the event, 
    // or we need to change the input to include scheduleIds.
    // Given the signature takes eventId, let's find all active schedules for this event.
    
    const event = await Event.findByPk(eventId);
    if (!event) {
      throw new Error('Event not found');
    }

    const schedules = await EventSchedule.findAll({ where: { eventId, isActive: true } });
    if (schedules.length === 0) {
        throw new Error('No active schedules found for this event to assign participants to.');
    }

    const validatedData = bulkCreateParticipantSchema.parse(participantsData);
    const results = { created: 0, errors: [] as { data: any, error: string }[] };
    
    // We process one by one to handle errors and associations
    for (const participantData of validatedData) {
        const transaction = await sequelize.transaction();
        try {
            // Sin tope de invitados en la carga desde el ADMIN: el máximo del evento
            // (`maxGuestsPerParticipant`) es solo para la inscripción pública.

            let participant = await Participant.findOne({ where: { eventId, email: participantData.email }, transaction });

            if (!participant) {
                participant = await Participant.create({ ...participantData, ...centinelaAdminCompanionPatch(eventId, participantData), eventId, createdBy }, { transaction });
                results.created++;
            }

            // Add to all active schedules of the event (alias 'schedules' → addSchedules)
            await (participant as any).addSchedules(schedules, { transaction });

            await transaction.commit();
        } catch (error: any) {
            await transaction.rollback();
            results.errors.push({ data: participantData, error: error.message });
        }
    }

    return results;
  }

  /**
   * Importación masiva con filas ya mapeadas desde Excel/CSV.
   * Si se entrega scheduleId, los participantes quedan "inscritos" a esa fecha;
   * si no, quedan "precargados" (se inscriben luego por la landing).
   * Cada fila trae: datos del participante + `guests` (invitados individuales).
   *
   * Cada fila corre en su propia transacción (un error no aborta el resto). Deduplica por RUT
   * normalizado o correo; el RUT, si viene, debe ser válido. Con `overwriteNames` corrige solo nombre y
   * apellido de los ya existentes (salvo acreditados/premiados, protegidos salvo `includeProtected`).
   * Descarta nombres de invitado basura y evita invitados duplicados. Registra un resumen en auditoría.
   *
   * @param eventId - ID del evento al que se importan las filas.
   * @param scheduleId - ID de la fecha para inscribir; `null` deja a los participantes precargados.
   * @param rows - Filas ya mapeadas (datos del participante + `guests`).
   * @param createdBy - ID del usuario que ejecuta la importación (queda en `createdBy` y en la auditoría).
   * @param opts - Opciones: `overwriteNames` (sobrescribe solo nombre/apellido) e `includeProtected` (incluye acreditados/premiados).
   * @returns Objeto con contadores: `created`, `reused`, `namesUpdated`, `namesProtected`, `guestsCreated`, `guestsDiscarded` y `errors` (detalle por fila).
   * @throws {Error} `'Event not found'` si el evento no existe.
   * @throws {Error} `'Schedule not found for this event'` si se pasa `scheduleId` y no pertenece al evento.
   */
  async importParticipants(
    eventId: string,
    scheduleId: string | null,
    rows: any[],
    createdBy: string,
    opts: { overwriteNames?: boolean; includeProtected?: boolean } = {}
  ) {
    const event = await Event.findByPk(eventId);
    if (!event) throw new Error('Event not found');

    let schedule: any = null;
    if (scheduleId) {
      schedule = await EventSchedule.findOne({ where: { id: scheduleId, eventId } });
      if (!schedule) throw new Error('Schedule not found for this event');
    }

    const results = { created: 0, reused: 0, namesUpdated: 0, namesProtected: 0, guestsCreated: 0, guestsDiscarded: 0, warnings: [] as { row: number; rut?: string; name?: string; message: string }[], errors: [] as { row: number; rut?: string; name?: string; error: string }[] };

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const { guests = [], ...pdata } = row;
      const tx = await sequelize.transaction();
      try {
        // El RUT es opcional: sin RUT se exige al menos nombre o apellido para poder
        // identificar a la persona en acreditación. Si el RUT viene, debe ser un RUT
        // chileno válido (dígito verificador correcto); un RUT malo rechaza la fila,
        // porque la landing lo usa como llave de ingreso.
        const rawRut = pdata.documentNumber != null ? String(pdata.documentNumber).trim() : '';
        if (rawRut && !isValidRut(rawRut)) {
          throw new Error('RUT inválido (dígito verificador incorrecto).');
        }
        if (!rawRut && !String(pdata.firstName || '').trim() && !String(pdata.lastName || '').trim()) {
          throw new Error('Fila sin RUT y sin nombre: se necesita al menos uno para identificar a la persona.');
        }

        // Dedup: por RUT NORMALIZADO (sin puntos, guion ni espacios, así 28088678-5 =
        // 28.088.678-5 = 280886785) y/o por correo. Sin RUT ni correo no hay llave de
        // dedup y la fila siempre crea un participante nuevo.
        const orConds: any[] = [];
        if (rawRut) orConds.push(sqlWhere(normalizedRutCol(), cleanRut(rawRut)));
        if (pdata.email) orConds.push({ email: pdata.email });
        let participant = orConds.length
          ? await Participant.findOne({ where: { eventId, [Op.or]: orConds }, transaction: tx, lock: tx.LOCK.UPDATE })
          : null;

        // Diagnóstico únicamente: conservar la selección actual por RUT O correo.
        // Publicar el aviso solo si la transacción termina correctamente.
        const identityWarning = participant && rawRut &&
          cleanRut(String(participant.documentNumber || '')) !== cleanRut(rawRut)
          ? `El correo ${pdata.email} coincide con ${[participant.firstName, participant.lastName].filter(Boolean).join(' ') || 'un participante existente'} (RUT ${participant.documentNumber || 'sin RUT'}), pero la fila trae RUT ${rawRut}. El importador reutilizó ese participante por correo y no creó a la persona de esta fila.`
          : null;

        // RUT canónico para guardar (28088678-5: sin puntos, con guion), o null si no vino.
        const canonicalRut = rawRut ? normalizeRut(rawRut) : null;

        const numericGuests = numericGuestImport(pdata, participant || {});
        if (participant && Object.keys(numericGuests).length) {
          if (identityWarning) throw new Error('No se actualizaron las cargas: el correo coincide con otro RUT.');
          if (await Guest.count({ where: { participantId: participant.id }, transaction: tx })) {
            throw new Error('No se actualizaron las cargas: el participante tiene invitados con nombre.');
          }
          await participant.update(numericGuests, { transaction: tx });
        }

        if (!participant) {
          participant = await Participant.create({
            firstName: pdata.firstName || '',
            lastName: pdata.lastName || '',
            email: pdata.email || null,
            documentNumber: canonicalRut || null,
            phone: pdata.phone || null,
            company: pdata.company || null,
            position: pdata.position || null,
            numeroSap: pdata.numeroSap || null,
            dietaryPreference: (pdata.dietaryPreference && String(pdata.dietaryPreference).trim()) || 'NONE',
            dietaryComments: pdata.dietaryComments || null,
            allowedGuests: Number(pdata.allowedGuests) || (Array.isArray(guests) ? guests.length : 0),
            guestCount: 0,
            guestCompanion: false,
            guestLoads: 0,
            ...numericGuests,
            eventId,
            createdBy,
            registrationSource: 'IMPORT',
          } as any, { transaction: tx });
          results.created++;
        } else {
          results.reused++;
          // Sobrescribir SOLO nombre y apellido del ya existente con lo que trae el
          // Excel (opt-in): corrige cargas anteriores con nombres pisados sin tocar
          // correo, teléfono ni ningún otro campo.
          if (opts.overwriteNames) {
            const fName = String(pdata.firstName || '').trim();
            const lName = String(pdata.lastName || '').trim();
            const upd: any = {};
            if (fName && fName !== (participant as any).firstName) upd.firstName = fName;
            if (lName && lName !== (participant as any).lastName) upd.lastName = lName;
            if (Object.keys(upd).length) {
              // Protección: si la persona YA fue acreditada o tiene marca de premiado,
              // su identidad ya se usó en puerta o en la premiación — no se le toca el
              // nombre, salvo que se pida explícitamente incluirlos (includeProtected:
              // corrige SOLO el nombre; la acreditación y la premiación no se tocan).
              const isProtected = !opts.includeProtected && (
                !!(participant as any).isAwarded ||
                (await Accreditation.count({ where: { participantId: participant.id }, transaction: tx })) > 0
              );
              if (isProtected) {
                results.namesProtected++;
              } else {
                await participant.update(upd, { transaction: tx });
                results.namesUpdated++;
              }
            }
          }
        }

        if (schedule) {
          await ParticipantSchedule.findOrCreate({
            where: { participantId: participant.id, scheduleId: schedule.id },
            defaults: { participantId: participant.id, scheduleId: schedule.id } as any,
            transaction: tx,
          });
        }

        for (const g of (Array.isArray(guests) ? guests : [])) {
          if (!g || !g.firstName) continue;
          const gName = String(g.firstName).trim();
          // Respuestas tipo "Si"/"No llevo acompañante" del formulario web no son
          // nombres de invitado: se descartan en vez de crear invitados basura.
          if (isJunkGuestName(gName)) { results.guestsDiscarded++; continue; }
          // No duplicar: si el titular ya tiene un invitado con el mismo nombre
          // (p. ej. al reimportar el mismo Excel para corregir datos), se salta.
          const dupGuest = await Guest.findOne({
            where: { participantId: participant.id, firstName: { [Op.iLike]: gName } },
            transaction: tx,
          });
          if (dupGuest) continue;
          await Guest.create({
            participantId: participant.id,
            firstName: gName,
            lastName: g.lastName || null,
            documentNumber: g.documentNumber ? (isValidRut(g.documentNumber) ? normalizeRut(g.documentNumber) : String(g.documentNumber).trim()) : null,
            guestType: g.guestType || null,
            dietaryPreference: (g.dietaryPreference && String(g.dietaryPreference).trim()) || null,
            confirmed: !!schedule,
            scheduleId: schedule ? schedule.id : null,
            // Carga precargada por el organizador: NO consume el cupo del asistente (D1.2).
            registrationSource: 'IMPORT',
          } as any, { transaction: tx });
          results.guestsCreated++;
        }

        await tx.commit();
        if (identityWarning) {
          results.warnings.push({
            row: i + 1,
            rut: rawRut,
            name: `${pdata.firstName || ''} ${pdata.lastName || ''}`.trim(),
            message: identityWarning,
          });
        }
      } catch (e: any) {
        await tx.rollback();
        results.errors.push({
          row: i + 1,
          rut: pdata.documentNumber ? String(pdata.documentNumber) : '',
          name: `${pdata.firstName || ''} ${pdata.lastName || ''}`.trim(),
          error: e.message,
        });
      }
    }

    // Log de auditoría de la importación (carga masiva o precarga).
    const scheduleLabel = schedule
      ? `${schedule.scheduleName || 'Fecha'}${schedule.startDateTime ? ' · ' + new Date(schedule.startDateTime).toLocaleString('es-CL', { timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}${schedule.location ? ' · ' + schedule.location : ''}`
      : 'Sin fecha (precarga)';
    await auditLogService.log({
      userId: createdBy,
      action: 'CREATE',
      entity: 'Participant',
      entityId: eventId,
      details: {
        name: `Importación de participantes — ${event.name}`,
        summary: `${schedule ? 'Carga masiva (inscritos)' : 'Precarga'} · Fecha: ${scheduleLabel} · ${results.created} creados, ${results.reused} reusados${results.namesUpdated ? `, ${results.namesUpdated} nombres corregidos` : ''}${results.namesProtected ? `, ${results.namesProtected} protegidos (acreditados/premiados, no se tocaron)` : ''}, ${results.guestsCreated} invitados, ${results.errors.length} con error (de ${rows.length} filas)`,
        operacion: schedule ? 'Carga masiva (inscritos)' : 'Precarga',
        evento: event.name,
        fecha: scheduleLabel,
        creados: results.created,
        reusados: results.reused,
        invitados: results.guestsCreated,
        errores: results.errors.length,
        totalFilas: rows.length,
      },
    });

    return results;
  }
  /**
   * Premiación masiva desde Excel/CSV, posterior a la carga del padrón: marca como premiados
   * (`isAwarded` + `awardReason`) a participantes que YA existen en el evento. No crea a nadie:
   * cada fila se busca por RUT normalizado o correo y, si no trae ninguno de los dos, por nombre y
   * apellido exactos (solo si la coincidencia es única). Las filas sin coincidencia se devuelven en
   * `notFound` y no se marcan. Un participante ya premiado solo actualiza su motivo si la fila trae
   * uno distinto. Registra un resumen en auditoría.
   *
   * @param eventId - ID del evento cuyo padrón se premia.
   * @param rows - Filas ya mapeadas: `{ documentNumber?, email?, firstName?, lastName?, awardReason? }`.
   * @param userId - ID del usuario que ejecuta (queda en la auditoría).
   * @returns Contadores `awarded` (marcados nuevos), `alreadyAwarded` (ya lo estaban), `reasonUpdated`,
   *   más `notFound` (filas sin participante) y `errors` (filas inválidas), ambas con detalle por fila.
   * @throws {Error} `'Event not found'` si el evento no existe.
   */
  async importAwards(
    eventId: string,
    rows: any[],
    userId: string
  ) {
    const event = await Event.findByPk(eventId);
    if (!event) throw new Error('Event not found');

    type RowRef = { row: number; rut?: string; email?: string; name?: string };
    const results = {
      awarded: 0,
      alreadyAwarded: 0,
      reasonUpdated: 0,
      notFound: [] as RowRef[],
      errors: [] as (RowRef & { error: string })[],
    };
    const awardedNames: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const rawRut = r.documentNumber != null ? String(r.documentNumber).trim() : '';
      const email = r.email != null ? String(r.email).trim() : '';
      const fName = String(r.firstName || '').trim();
      const lName = String(r.lastName || '').trim();
      const reason = r.awardReason != null ? String(r.awardReason).trim() : '';
      const ref: RowRef = {
        row: i + 1,
        rut: rawRut || undefined,
        email: email || undefined,
        name: `${fName} ${lName}`.trim() || undefined,
      };

      try {
        if (rawRut && !isValidRut(rawRut)) {
          throw new Error('RUT inválido (dígito verificador incorrecto).');
        }
        if (!rawRut && !email && !fName && !lName) {
          throw new Error('Fila sin RUT, correo ni nombre: no hay cómo identificar a la persona.');
        }

        // Búsqueda: RUT normalizado y/o correo (misma llave que la importación del padrón).
        let participant: any = null;
        const orConds: any[] = [];
        if (rawRut) orConds.push(sqlWhere(normalizedRutCol(), cleanRut(rawRut)));
        if (email) orConds.push({ email: { [Op.iLike]: email } });
        if (orConds.length) {
          participant = await Participant.findOne({ where: { eventId, [Op.or]: orConds } });
        } else {
          // Sin RUT ni correo: nombre y apellido exactos (sin distinguir mayúsculas), y solo
          // si hay UNA coincidencia; con varias no se adivina y la fila queda sin marcar.
          const matches = await Participant.findAll({
            where: {
              eventId,
              firstName: { [Op.iLike]: fName },
              lastName: { [Op.iLike]: lName },
            },
            limit: 2,
          });
          if (matches.length > 1) {
            throw new Error('Hay más de un participante con ese nombre: agrega el RUT o el correo para distinguirlo.');
          }
          participant = matches[0] || null;
        }

        if (!participant) {
          results.notFound.push(ref);
          continue;
        }

        const fullName = `${participant.firstName || ''} ${participant.lastName || ''}`.trim();
        // Datos comunes de la entrada de auditoría por persona: en Actividad se ve el
        // nombre, los campos que cambiaron (solo premiado y motivo) y una nota que
        // explica que vino de la carga masiva por Excel.
        const logBase = {
          userId,
          action: 'UPDATE' as const,
          entity: 'Participant',
          entityId: participant.id,
          eventId,
        };
        const rowRef = `fila ${i + 2} del archivo`;

        if (participant.isAwarded) {
          results.alreadyAwarded++;
          if (reason && reason !== (participant.awardReason || '')) {
            const prevReason = participant.awardReason || null;
            // SOLO el motivo: la marca de premiado ya estaba y no se toca nada más.
            await participant.update({ awardReason: reason });
            results.reasonUpdated++;
            await auditLogService.log({
              ...logBase,
              details: {
                name: fullName,
                email: participant.email || undefined,
                origen: 'Premiado por Excel',
                changes: { awardReason: { from: prevReason, to: reason } },
                nota: `Premiado por Excel (carga masiva, ${rowRef}): ya estaba premiado en ${event.name}; solo se actualizó el motivo del premio. Ningún otro dato fue modificado.`,
              },
            });
          }
          continue;
        }

        // SOLO se escriben la marca de premiado y el motivo; el resto del participante
        // (nombre, correo, fechas, acreditación, invitados) no se toca.
        await participant.update({ isAwarded: true, awardReason: reason || null });
        results.awarded++;
        awardedNames.push(fullName);
        await auditLogService.log({
          ...logBase,
          details: {
            name: fullName,
            email: participant.email || undefined,
            origen: 'Premiado por Excel',
            changes: {
              isAwarded: { from: false, to: true },
              ...(reason ? { awardReason: { from: null, to: reason } } : {}),
            },
            nota: `Premiado por Excel (carga masiva, ${rowRef}) en ${event.name}${reason ? ` · motivo: ${reason}` : ' · sin motivo'}. Solo se marcó como premiado; ningún otro dato fue modificado.`,
          },
        });
      } catch (e: any) {
        results.errors.push({ ...ref, error: e.message });
      }
    }

    await auditLogService.log({
      userId,
      action: 'UPDATE',
      entity: 'Participant',
      entityId: eventId,
      details: {
        name: `Premiados por Excel — ${event.name}`,
        summary: [
          `Carga masiva de premiados desde Excel/CSV (${rows.length} filas).`,
          `${results.awarded} marcado(s) como premiado(s)${awardedNames.length ? `: ${awardedNames.slice(0, 20).join(', ')}${awardedNames.length > 20 ? ` y ${awardedNames.length - 20} más` : ''}` : ''}.`,
          results.alreadyAwarded ? `${results.alreadyAwarded} ya estaba(n) premiado(s) y se conservaron${results.reasonUpdated ? ` (${results.reasonUpdated} con el motivo actualizado)` : ''}.` : '',
          results.notFound.length ? `${results.notFound.length} no estaba(n) en el padrón y NO se marcaron: ${results.notFound.slice(0, 20).map((n) => n.name || n.rut || n.email || `fila ${n.row + 1}`).join(', ')}${results.notFound.length > 20 ? ` y ${results.notFound.length - 20} más` : ''}.` : '',
          results.errors.length ? `${results.errors.length} fila(s) con error (RUT inválido o sin datos) que no se procesaron.` : '',
          'Solo se modificó la marca de premiado y el motivo; ningún otro dato de los participantes fue tocado.',
        ].filter(Boolean).join(' '),
        operacion: 'Premiado por Excel (carga masiva)',
        evento: event.name,
        premiados: results.awarded,
        yaPremiados: results.alreadyAwarded,
        noEncontrados: results.notFound.length,
        errores: results.errors.length,
        totalFilas: rows.length,
        nombres: awardedNames.slice(0, 50),
      },
    });

    return results;
  }

  /**
   * Valida y actualiza un participante. No permite moverlo de evento (`eventId` se descarta). Si se
   * envían `scheduleIds`, fija sus fechas (solo del mismo evento) y limpia los enlaces por fecha de sus
   * invitados a fechas que el participante ya no tiene, preservando los ya acreditados. Registra los cambios.
   *
   * @param participantId - ID del participante a actualizar.
   * @param data - Campos a modificar (puede incluir `scheduleIds`); se validan con `updateParticipantSchema`.
   * @param userId - ID del usuario que edita; si viene y hubo cambios reales, se registra en auditoría (acción `UPDATE`).
   * @returns El participante (`Participant`) actualizado.
   * @throws {z.ZodError} Si `data` no cumple `updateParticipantSchema`.
   * @throws {Error} `'Participant not found'` si el participante no existe.
   */
  async updateParticipant(participantId: string, data: z.infer<typeof updateParticipantSchema>, userId?: string) {
    const validatedData = updateParticipantSchema.parse(data);
    // `eventId` se descarta: un participante NO se mueve de evento por la API de
    // edición (mass-assignment). Se registra qué evento tiene, no se cambia.
    // `isAwarded`/`awardReason` SÍ se permiten aquí (ruta ADMIN/OPERATOR): es la
    // premiación manual desde la lista de participantes. createdAt/updatedAt los gestiona
    // la BD (el esquema los excluye).
    const { scheduleIds, eventId: _ignoredEventId, ...rest } = validatedData as any;
    const participant = await Participant.findByPk(participantId);
    if (!participant) {
      throw new Error('Participant not found');
    }
    // Clon profundo: get({plain:true}) queda aliased a los datos vivos y update() lo mutaría.
    const before: any = JSON.parse(JSON.stringify(participant.get({ plain: true })));
    const companionPatch = centinelaAdminCompanionPatch((participant as any).eventId, rest, participant);
    if (Object.keys(companionPatch).length) {
      rest.customData = { ...((participant as any).customData || {}), ...rest.customData };
      Object.assign(rest, companionPatch);
    }
    await participant.update(rest);

    // Persistir cambios de horarios (la asociación tiene alias 'schedules'). Solo se
    // aceptan fechas del MISMO evento del participante: sin el filtro por eventId se le
    // podía inscribir en fechas de OTRO evento y contaminar el cupo ajeno.
    if (Array.isArray(scheduleIds)) {
      const schedules = await EventSchedule.findAll({ where: { id: scheduleIds, eventId: (participant as any).eventId } });
      await (participant as any).setSchedules(schedules);

      // Al quitar una fecha del participante, sus invitados no deben quedar ligados a esa
      // fecha (GuestSchedule huérfano: si no, un invitado seguiría "asistiendo" a una fecha
      // en la que su titular ya no está y hasta podría acreditarse ahí). Se limpian los
      // enlaces a fechas que el participante ya NO tiene, PRESERVANDO los ya acreditados
      // (no romper check-ins hechos).
      const keepIds = schedules.map((s: any) => s.id);
      const guests = await Guest.findAll({ where: { participantId }, attributes: ['id'] });
      const guestIds = guests.map((g: any) => g.id);
      if (guestIds.length) {
        const accredited = await Accreditation.findAll({
          where: { guestId: { [Op.in]: guestIds } }, attributes: ['guestId', 'eventScheduleId'],
        });
        const keepPair = new Set(accredited.map((a: any) => `${a.guestId}:${a.eventScheduleId}`));
        const links = await GuestSchedule.findAll({ where: { guestId: { [Op.in]: guestIds } } });
        const toRemove = links
          .filter((l: any) => !keepIds.includes(l.scheduleId) && !keepPair.has(`${l.guestId}:${l.scheduleId}`))
          .map((l: any) => l.id);
        if (toRemove.length) {
          await GuestSchedule.destroy({ where: { id: { [Op.in]: toRemove } } });
        }
      }
    }

    if (userId) {
      const after: any = participant.get({ plain: true });
      // buildChanges trata null/''/undefined como el mismo "vacío": evita registrar
      // cambios falsos (vacío)→(vacío) al pasar un campo de null (BD) a '' (formulario).
      const changes = auditLogService.buildChanges(before, after, Object.keys(rest));
      if (Object.keys(changes).length) {
        await auditLogService.log({
          userId,
          action: 'UPDATE',
          entity: 'Participant',
          entityId: participant.id,
          details: { name: `${after.firstName} ${after.lastName}`.trim(), changes },
        });
      }
    }

    return participant;
  }

  /**
   * Vuelve un participante INSCRITO a estado "precargado" sin borrarlo. Deja el padrón
   * como lo dejó el organizador: sin fecha, sin acreditación y con las cargas precargadas
   * en estado precargado. Los acompañantes que la persona agregó al inscribirse
   * (registrationSource PUBLIC_FORM) se eliminan, porque no eran parte de la precarga. Todo el
   * proceso corre en una transacción.
   *
   * @param participantId - ID del participante a revertir a precargado.
   * @param userId - ID del usuario que ejecuta la acción; si viene, se registra en auditoría (acción `UPDATE`).
   * @returns Objeto `{ message: 'Participant reverted to preloaded' }`.
   * @throws {Error} `'Participant not found'` si el participante no existe.
   */
  async revertToPreloaded(participantId: string, userId?: string) {
    const participant = await Participant.findByPk(participantId);
    if (!participant) {
      throw new Error('Participant not found');
    }

    const tx = await sequelize.transaction();
    try {
      const guests = await Guest.findAll({ where: { participantId }, attributes: ['id'], transaction: tx });
      const guestIds = guests.map((g: any) => g.id);

      // 1. Quitar acreditaciones del participante y de sus invitados (todas las fechas).
      await Accreditation.destroy({
        where: {
          [Op.or]: [
            { participantId },
            ...(guestIds.length ? [{ guestId: { [Op.in]: guestIds } }] : []),
          ],
        },
        transaction: tx,
      });

      // 2. Eliminar los invitados que la persona sumó al inscribirse (no eran precarga).
      await Guest.destroy({
        where: { participantId, registrationSource: 'PUBLIC_FORM' },
        transaction: tx,
      });

      // 3. Las cargas precargadas (IMPORT) y las agregadas por admin (MANUAL) vuelven a
      //    estado precargado: sin confirmar y sin fecha.
      await Guest.update(
        { confirmed: false, scheduleId: null },
        { where: { participantId, registrationSource: { [Op.in]: ['IMPORT', 'MANUAL'] } }, transaction: tx }
      );

      // 3b. Quitar los enlaces por fecha (GuestSchedule) de TODOS sus invitados: al volver a
      //     precargado el participante no tiene fechas, así que sus invitados tampoco.
      if (guestIds.length) {
        await GuestSchedule.destroy({ where: { guestId: { [Op.in]: guestIds } }, transaction: tx });
      }

      // 4. Quitar la inscripción: desasociar todas las fechas.
      await (participant as any).setSchedules([], { transaction: tx });

      await tx.commit();
    } catch (e) {
      await tx.rollback();
      throw e;
    }

    if (userId) {
      await auditLogService.log({
        userId,
        action: 'UPDATE',
        entity: 'Participant',
        entityId: participantId,
        details: { name: `${(participant as any).firstName} ${(participant as any).lastName}`.trim(), action: 'revert_to_preloaded', summary: 'Revertido a precargado (se le quitaron sus fechas)' },
      });
    }

    return { message: 'Participant reverted to preloaded' };
  }

  /**
   * Elimina un participante y, en cascada dentro de una transacción, sus inscripciones (join) e
   * invitados (borrado real). Solo si no tiene acreditaciones. Registra la eliminación en auditoría.
   *
   * @param participantId - ID del participante a eliminar.
   * @param userId - ID del usuario que elimina; si viene, se registra en auditoría (acción `DELETE`).
   * @param reason - Motivo opcional de la eliminación (queda en el detalle de auditoría).
   * @returns Objeto `{ message: 'Participante e invitados eliminados correctamente' }`.
   * @throws {Error} `'Cannot delete participant with existing accreditations.'` si el participante tiene acreditaciones.
   * @throws {Error} `'Participant not found'` si el participante no existe.
   */
  async deleteParticipant(participantId: string, userId?: string, reason?: string) {
    const accreditationCount = await Accreditation.count({ where: { participantId } });
    if (accreditationCount > 0) {
      throw new Error('Cannot delete participant with existing accreditations.');
    }

    const participant = await Participant.findByPk(participantId);
    if (!participant) {
        throw new Error('Participant not found');
    }

    const details = {
      name: `${(participant as any).firstName} ${(participant as any).lastName}`.trim(),
      email: (participant as any).email,
      reason: reason || null,
    };

    // Borrado en cascada y en una transacción, igual que bulkDeleteParticipants: sin
    // esto, el soft-delete del participante dejaba invitados e inscripciones (join)
    // colgando y el mensaje afirmaba que se habían eliminado.
    const tx = await sequelize.transaction();
    try {
      await ParticipantSchedule.destroy({ where: { participantId }, transaction: tx });
      await Guest.destroy({ where: { participantId }, force: true, transaction: tx });
      await Participant.destroy({ where: { id: participantId }, force: true, transaction: tx });
      await tx.commit();
    } catch (e) {
      await tx.rollback();
      throw e;
    }

    // Registro de auditoría: qué se eliminó, el motivo y quién lo hizo.
    if (userId) {
      await auditLogService.log({
        userId,
        action: 'DELETE',
        entity: 'Participant',
        entityId: participantId,
        details,
      });
    }
    return { message: 'Participante e invitados eliminados correctamente' };
  }

  // Elimina varios participantes (o todos los del evento) junto con sus invitados,
  // inscripciones y acreditaciones. Borrado definitivo, en una transacción.
  /**
   * Elimina varios participantes (o todos los del evento con `all`) junto con sus invitados,
   * inscripciones y acreditaciones. Borrado definitivo dentro de una transacción. Registra auditoría.
   *
   * @param eventId - ID del evento cuyos participantes se eliminan.
   * @param opts - `{ ids?, all? }`: lista de IDs a eliminar, o `all: true` para vaciar todo el evento.
   * @param userId - ID del usuario que elimina; si viene, se registra en auditoría (acción `DELETE`).
   * @returns `{ deleted, guestsDeleted }` con los conteos eliminados.
   * @throws {Error} `'No hay participantes seleccionados.'` si `all` es falso y no se entregan `ids`.
   */
  async bulkDeleteParticipants(eventId: string, opts: { ids?: string[]; all?: boolean }, userId?: string) {
    const tx = await sequelize.transaction();
    try {
      const where: any = { eventId };
      if (!opts.all) {
        if (!opts.ids || !opts.ids.length) throw new Error('No hay participantes seleccionados.');
        where.id = { [Op.in]: opts.ids };
      }
      const participants = await Participant.findAll({ where, attributes: ['id'], transaction: tx, paranoid: false });
      const ids = participants.map((p: any) => p.id);
      if (!ids.length) { await tx.commit(); return { deleted: 0, guestsDeleted: 0 }; }

      const guests = await Guest.findAll({ where: { participantId: { [Op.in]: ids } }, attributes: ['id'], transaction: tx, paranoid: false });
      const guestIds = guests.map((g: any) => g.id);

      // Acreditaciones (de participantes e invitados)
      await Accreditation.destroy({
        where: { [Op.or]: [{ participantId: { [Op.in]: ids } }, ...(guestIds.length ? [{ guestId: { [Op.in]: guestIds } }] : [])] },
        transaction: tx,
      });
      await ParticipantSchedule.destroy({ where: { participantId: { [Op.in]: ids } }, transaction: tx });
      await Guest.destroy({ where: { participantId: { [Op.in]: ids } }, force: true, transaction: tx });
      await Participant.destroy({ where: { id: { [Op.in]: ids } }, force: true, transaction: tx });

      if (userId) {
        await auditLogService.log({
          userId, action: 'DELETE', entity: 'Participant', entityId: eventId,
          details: {
            name: 'Eliminación de participantes',
            summary: `${opts.all ? 'Vaciar todos' : 'Eliminar seleccionados'}: ${ids.length} participantes y ${guestIds.length} invitados`,
            operacion: opts.all ? 'Vaciar participantes' : 'Eliminar seleccionados',
            eliminados: ids.length, invitados: guestIds.length,
          },
        });
      }
      await tx.commit();
      return { deleted: ids.length, guestsDeleted: guestIds.length };
    } catch (e) {
      await tx.rollback();
      throw e;
    }
  }

  /**
   * Inscribe VARIOS participantes en VARIAS fechas de una sola vez (aditivo). Suma las
   * fechas marcadas SIN quitar las que la persona ya tuviera; es idempotente gracias al
   * índice único (participant_id, schedule_id), así que reinscribir en una fecha ya
   * asignada no duplica ni falla. Solo actúa sobre participantes y horarios del MISMO
   * evento (guardas por eventId), para no contaminar el cupo de otro evento.
   *
   * @param eventId - ID del evento (acota participantes y fechas a este evento).
   * @param opts - `{ participantIds, scheduleIds }`: participantes y fechas a inscribir (se deduplican).
   * @param userId - ID del usuario que ejecuta; si viene, se registra en auditoría (acción `UPDATE`).
   * @returns `{ enrolled, schedules }`: nº de participantes inscritos y de fechas usadas.
   * @throws {Error} `'No hay participantes seleccionados.'` si `participantIds` viene vacío.
   * @throws {Error} `'Debes elegir al menos una fecha.'` si `scheduleIds` viene vacío.
   * @throws {Error} `'Una o más fechas no pertenecen a este evento.'` si alguna fecha es de otro evento.
   * @throws {Error} `'No hay participantes válidos para este evento.'` si ninguno de los IDs pertenece al evento.
   */
  async bulkEnrollParticipants(
    eventId: string,
    opts: { participantIds: string[]; scheduleIds: string[] },
    userId?: string
  ) {
    const participantIds = Array.from(new Set(opts.participantIds || []));
    const scheduleIds = Array.from(new Set(opts.scheduleIds || []));
    if (!participantIds.length) throw new Error('No hay participantes seleccionados.');
    if (!scheduleIds.length) throw new Error('Debes elegir al menos una fecha.');

    // Fechas: solo las de ESTE evento. Si alguna no pertenece al evento, se aborta.
    const schedules = await EventSchedule.findAll({ where: { id: { [Op.in]: scheduleIds }, eventId } });
    if (schedules.length !== scheduleIds.length) {
      throw new Error('Una o más fechas no pertenecen a este evento.');
    }

    // Participantes: solo los de ESTE evento (descarta ids ajenos silenciosamente).
    const participants = await Participant.findAll({
      where: { id: { [Op.in]: participantIds }, eventId },
    });
    if (!participants.length) throw new Error('No hay participantes válidos para este evento.');

    const tx = await sequelize.transaction();
    try {
      for (const participant of participants) {
        // addSchedules es aditivo e idempotente: no toca las fechas ya asignadas.
        await (participant as any).addSchedules(schedules, { transaction: tx });
      }
      await tx.commit();
    } catch (e) {
      await tx.rollback();
      throw e;
    }

    if (userId) {
      await auditLogService.log({
        userId, action: 'UPDATE', entity: 'Participant', entityId: eventId,
        details: {
          name: 'Inscripción masiva en fechas',
          summary: `Inscritos ${participants.length} participante(s) en ${schedules.length} fecha(s)`,
          operacion: 'Inscripción masiva',
          participantes: participants.length,
          fechas: schedules.length,
        },
      });
    }

    return { enrolled: participants.length, schedules: schedules.length };
  }

  /**
   * Asigna los invitados de un participante a fechas concretas (admin). Para cada invitado
   * (existente por id, o nuevo con nombre) fija su conjunto de fechas (GuestSchedule) dentro
   * de las fechas en las que el participante YA está inscrito. PRESERVA los enlaces
   * (invitado, fecha) que ya tengan una acreditación, para no romper check-ins hechos. Los
   * invitados nuevos se crean con registrationSource MANUAL. Todo el proceso corre en una transacción.
   *
   * @param participantId - ID del participante titular de los invitados.
   * @param guestsInput - Invitados a fijar: por `id` (existente) o `firstName` (nuevo), cada uno con sus `scheduleIds`.
   * @param userId - ID del usuario que ejecuta; si viene, se registra en auditoría (acción `UPDATE`).
   * @returns `{ ok: true, created }` con el nº de invitados nuevos creados.
   * @throws {Error} `'Participant not found'` si el participante no existe.
   * @throws {Error} `'El participante no está inscrito en ninguna fecha.'` si el participante no tiene fechas inscritas.
   */
  async setGuestDates(
    participantId: string,
    guestsInput: Array<{ id?: string; firstName?: string; lastName?: string; documentNumber?: string; age?: number | null; guestType?: string | null; scheduleIds: string[] }>,
    userId?: string
  ) {
    const participant: any = await Participant.findByPk(participantId, {
      include: [{ model: EventSchedule, as: 'schedules', through: { attributes: [] } }],
    });
    if (!participant) throw new Error('Participant not found');
    const enrolled: any[] = participant.schedules || [];
    const enrolledIds: string[] = enrolled.map((s: any) => s.id);
    if (!enrolledIds.length) throw new Error('El participante no está inscrito en ninguna fecha.');
    const enrolledSet = new Set(enrolledIds);
    const scheduleById = new Map<string, any>(enrolled.map((s: any) => [s.id, s]));

    const tx = await sequelize.transaction();
    try {
      let created = 0;
      for (const gi of guestsInput) {
        let guest: any;
        if (gi.id) {
          guest = await Guest.findOne({ where: { id: gi.id, participantId }, transaction: tx });
          if (!guest) continue; // invitado ajeno: se ignora
        } else if ((gi.firstName || '').trim()) {
          guest = await Guest.create({
            participantId,
            firstName: gi.firstName!.trim(),
            lastName: gi.lastName?.trim() || null,
            documentNumber: gi.documentNumber?.trim() || null,
            age: gi.age ?? null,
            guestType: gi.guestType || null,
            registrationSource: 'MANUAL',
          } as any, { transaction: tx });
          created++;
        } else {
          continue;
        }

        // Fechas deseadas ∩ fechas inscritas del participante.
        const desired = (gi.scheduleIds || []).filter((id) => enrolledSet.has(id));
        // Preservar enlaces ya acreditados (no romper check-ins hechos).
        const accs: any[] = await Accreditation.findAll({
          where: { guestId: guest.id, eventScheduleId: { [Op.in]: enrolledIds } },
          attributes: ['eventScheduleId'], transaction: tx,
        });
        const finalIds = Array.from(new Set([...desired, ...accs.map((a: any) => a.eventScheduleId)]));
        const finalSchedules = finalIds.map((id) => scheduleById.get(id)).filter(Boolean);
        await (guest as any).setSchedules(finalSchedules, { transaction: tx });
      }
      await tx.commit();
      if (userId) {
        await auditLogService.log({
          userId, action: 'UPDATE', entity: 'Participant', entityId: participantId,
          details: { name: `${participant.firstName} ${participant.lastName}`.trim(), action: 'set_guest_dates', invitadosNuevos: created, summary: `Invitados por fecha actualizados${created ? ` · ${created} invitado(s) nuevo(s)` : ''}` },
        });
      }
      return { ok: true, created };
    } catch (e) {
      await tx.rollback();
      throw e;
    }
  }

  /**
   * Obtiene un participante por su ID, opcionalmente con sus invitados (y las fechas de cada invitado)
   * y siempre con sus horarios inscritos (incluyendo la asistencia de la tabla puente).
   *
   * @param participantId - ID del participante a buscar.
   * @param includeGuests - Si es `true`, incluye la asociación `guests` con sus fechas. Por defecto `false`.
   * @param includeAwards - Reservado (actualmente sin efecto). Por defecto `false`.
   * @returns El participante (`Participant`) con las asociaciones solicitadas.
   * @throws {Error} `'Participant not found'` si el participante no existe.
   */
  async getParticipant(participantId: string, includeGuests = false, includeAwards = false) {
    const include: any[] = [];
    if (includeGuests) {
      // Se anidan las fechas de cada invitado (GuestSchedule) para poder mostrar/editar
      // la asignación de invitados por fecha en el panel admin.
      include.push({ model: Guest, as: 'guests', include: [{ model: EventSchedule, as: 'schedules', through: { attributes: [] }, attributes: ['id'] }] });
    }
    if (includeAwards) {
      // include.push({ model: Award, as: 'awards' });
    }
    // Include schedules to see what they are registered for
    include.push({ model: EventSchedule, as: 'schedules', through: { attributes: ['attended', 'attendedAt'] } });

    const participant = await Participant.findByPk(participantId, { include });
    if (!participant) {
      throw new Error('Participant not found');
    }
    return participant;
  }

  /**
   * Lista los participantes de un evento (incluye precargados sin horario) con paginación, filtros y
   * agregados: total de invitados (con nombre + numéricos), si está acreditado/inscrito y su hora de
   * acreditación. El filtro por nombre reconoce el RUT en cualquier formato vía la columna normalizada.
   *
   * @param eventId - ID del evento cuyos participantes se listan.
   * @param filters - Filtros: `name`, `email`, `accredited`, `withAward`, `awarded`, `registered` y `mail` (`sent | failed | unsent`).
   * @param pagination - `{ page, limit }`; con `limit <= 0` no se pagina.
   * @returns Objeto `{ participants, total, page, limit }` con las filas de la página.
   */
  async listParticipants(eventId: string, filters: { name?: string, email?: string, accredited?: boolean, withAward?: boolean, awarded?: boolean, registered?: boolean, mail?: 'sent' | 'failed' | 'unsent', scheduleId?: string }, pagination: { page: number, limit: number }) {
    const { page = 1, limit = 10 } = pagination;
    
    // Participantes del evento (incluye precargados sin horario) vía eventId.
    const where: any = { eventId };

    const include: any[] = [
        { model: Guest, as: 'guests', attributes: [] },
        {
            model: EventSchedule,
            as: 'schedules',
            attributes: [],
            through: { attributes: [] },
            required: false // Left join: incluir precargados sin horario
        }
    ];

    if (filters.name?.trim()) {
      const nameQuery = normalizeForSearch(filters.name).replace(/\s+/g, ' ');
      const fullNameExpr = fn('REGEXP_REPLACE',
        unaccentLowerExpr(fn('CONCAT_WS', ' ', col('Participant.first_name'), col('Participant.last_name'))),
        '[[:space:]]+', ' ', 'g');
      where[Op.or] = [
        { firstName: { [Op.iLike]: `%${filters.name}%` } },
        { lastName: { [Op.iLike]: `%${filters.name}%` } },
        sqlWhere(fullNameExpr, { [Op.like]: `%${nameQuery}%` }),
        { documentNumber: { [Op.iLike]: `%${filters.name}%` } },
      ];
      // Si lo buscado parece un RUT (o un trozo de RUT), comparar además contra la
      // columna normalizada: así 28088678-5, 28.088.678-5 y 280886785 encuentran al
      // mismo participante sin importar el formato con que quedó guardado.
      const rutTerm = cleanRut(filters.name);
      if (/^\d+K?$/.test(rutTerm)) {
        where[Op.or].push(
          sqlWhere(normalizedRutCol('Participant.document_number'), { [Op.like]: `%${rutTerm}%` })
        );
      }
    }
    if (filters.email) {
      where.email = { [Op.iLike]: `%${filters.email}%` };
    }
    // Premiación manual (columna isAwarded), distinta del módulo de premios
    // (participant_awards) que filtra withAward.
    if (filters.awarded) {
      where.isAwarded = true;
    }
    
    // Note: Accredited logic might need to change if accreditation is per schedule. 
    // Assuming accreditation is still global or we check if they have ANY accreditation?
    // The previous logic checked "accreditations" table. If that table has participantId, it's fine.
    // Condiciones EXISTS/NOT EXISTS combinables: antes cada bloque asignaba where[Op.and]
    // y pisaba al anterior (p. ej. accredited + withAward juntos). Se acumulan en un array.
    const andConds: any[] = [];
    if (filters.accredited !== undefined) {
        const subQuery = `(SELECT 1 FROM "accreditations" WHERE "accreditations"."participant_id" = "Participant"."id" LIMIT 1)`;
        andConds.push(sequelize.literal(`${filters.accredited ? 'EXISTS' : 'NOT EXISTS'} ${subQuery}`));
    }
    if (filters.withAward !== undefined) {
        const subQuery = `(SELECT 1 FROM "participant_awards" WHERE "participant_awards"."participant_id" = "Participant"."id" LIMIT 1)`;
        andConds.push(sequelize.literal(`${filters.withAward ? 'EXISTS' : 'NOT EXISTS'} ${subQuery}`));
    }
    // Estado de inscripción: registered=true → ya inscrito (tiene fecha); false → precargado.
    if (filters.registered !== undefined) {
        const subQuery = `(SELECT 1 FROM "participant_schedules" ps WHERE ps."participant_id" = "Participant"."id" LIMIT 1)`;
        andConds.push(sequelize.literal(`${filters.registered ? 'EXISTS' : 'NOT EXISTS'} ${subQuery}`));
    }
    // Filtro por FECHA: solo los inscritos en ese horario. scheduleId se ESCAPA (sequelize.escape)
    // para evitar inyección SQL al interpolarlo en la subconsulta.
    if (filters.scheduleId) {
        andConds.push(sequelize.literal(`EXISTS (SELECT 1 FROM "participant_schedules" ps WHERE ps."participant_id" = "Participant"."id" AND ps."schedule_id" = ${sequelize.escape(filters.scheduleId)})`));
    }
    // Estado del correo de confirmación: enviado / fallido / no enviado (null o skipped).
    if (filters.mail === 'sent') where.emailStatus = 'sent';
    else if (filters.mail === 'failed') where.emailStatus = 'failed';
    else if (filters.mail === 'unsent') andConds.push({ [Op.or]: [{ emailStatus: null }, { emailStatus: 'skipped' }] } as any);
    if (andConds.length) where[Op.and] = andConds;

    const findOptions: any = {
      where,
      include,
      attributes: {
        include: [
            // Invitados CON NOMBRE (filas Guest). DISTINCT: el join con horarios haría
            // un producto cartesiano y contaría de más si el participante tiene varias fechas.
            [fn('COUNT', fn('DISTINCT', col('guests.id'))), 'guestCount'],
            // TOTAL de invitados considerando TODAS las formas: con nombre (filas Guest) +
            // numéricos (guest_count, de los modos "solo número" y "acompañante + cargas").
            [sequelize.literal('(COUNT(DISTINCT "guests"."id") + COALESCE("Participant"."guest_count", 0))'), 'guestsTotal'],
            [fn('BOOL_OR', col('schedules.ParticipantSchedule.attended')), 'accredited'],
            [sequelize.literal('(EXISTS (SELECT 1 FROM "participant_schedules" ps WHERE ps."participant_id" = "Participant"."id"))'), 'registered'],
            // Hora de acreditación (la más temprana registrada en el evento).
            [sequelize.literal('(SELECT MIN(a."check_in_time") FROM "accreditations" a WHERE a."participant_id" = "Participant"."id")'), 'accreditedAt'],
        ],
      },
      group: ['Participant.id'],
      order: [['firstName', 'ASC']],
      subQuery: false,
    };

    if (limit > 0) {
      findOptions.limit = limit;
      findOptions.offset = (page - 1) * limit;
    }

    const { count, rows } = await Participant.findAndCountAll(findOptions);

    const total = Array.isArray(count) ? count.length : count;

    return { participants: rows, total, page, limit };
  }

  /**
   * Busca hasta 10 participantes de un evento por nombre, apellido, correo o RUT (en cualquier formato,
   * vía columna normalizada). Requiere al menos 3 caracteres. Si se pasa `scheduleId`, filtra los
   * invitados de cada resultado según la fecha; si el titular llega fuera de inscripción, ofrece los de sus fechas originales.
   *
   * @param eventId - ID del evento en el que se busca.
   * @param query - Texto a buscar (debe tener al menos 3 caracteres tras recortar espacios).
   * @param scheduleId - ID de fecha opcional para filtrar los invitados por la fecha del check-in.
   * @returns Arreglo (máx. 10) de participantes en JSON con sus invitados (filtrados por fecha si aplica); `[]` si la búsqueda es demasiado corta.
   */
  async searchParticipants(eventId: string, query: string, scheduleId?: string) {
    if (!query || query.trim().length < 3) {
        return [];
    }
    // Búsqueda tolerante a ACENTOS y por NOMBRE COMPLETO: "perez" encuentra "Pérez" y
    // "juan perez" encuentra "Juan Pérez". Nombre/apellido/nombre completo se comparan sin
    // acentos (TRANSLATE + query normalizada en JS); email y RUT mantienen su comparación.
    const qNorm = normalizeForSearch(query);
    const likeNorm = { [Op.like]: `%${qNorm}%` };
    const orConds: any[] = [
      sqlWhere(unaccentLowerExpr(col('Participant.first_name')), likeNorm),
      sqlWhere(unaccentLowerExpr(col('Participant.last_name')), likeNorm),
      sqlWhere(unaccentLowerExpr(fn('CONCAT_WS', ' ', col('Participant.first_name'), col('Participant.last_name'))), likeNorm),
      { email: { [Op.iLike]: `%${query}%` } },
      { documentNumber: { [Op.iLike]: `%${query}%` } },
    ];
    // Igual que en listParticipants: un RUT (o trozo de RUT) debe encontrar al
    // participante sin importar el formato guardado (con/sin puntos o guion).
    const rutTerm = cleanRut(query);
    if (/^\d+K?$/.test(rutTerm)) {
      orConds.push(sqlWhere(normalizedRutCol('Participant.document_number'), { [Op.like]: `%${rutTerm}%` }));
    }
    const participants = await Participant.findAll({
      where: {
        eventId,
        [Op.or]: orConds,
      },
      include: [
        // Invitados + las fechas a las que están ligados (para filtrar por la fecha del check-in).
        { model: Guest, as: 'guests', include: [{ model: EventSchedule, as: 'schedules', through: { attributes: [] }, attributes: ['id'] }] },
        // Fechas en que el participante se inscribió (para avisar si acredita en otra fecha).
        {
          model: EventSchedule,
          as: 'schedules',
          through: { attributes: [] },
          ...(scheduleId ? { required: true, where: { eventId } } : {}),
        },
      ],
      limit: 25,
    });

    // Acreditación POR FECHA: si se acredita una fecha concreta, solo se muestran los
    // invitados ligados a ESA fecha. Si el titular viene en otra fecha, se ofrecen los inscritos en sus fechas originales.
    // Fallback: un invitado CONFIRMADO sin ninguna fecha ligada
    // se muestra solo en las fechas inscritas del titular.
    const plain = participants.map((p: any) => p.get({ plain: true }));
    if (scheduleId) {
      for (const p of plain) {
        const registeredSchedules = p.schedules || [];
        const registeredIds = registeredSchedules.map((s: any) => s.id);
        const otherDate = registeredIds.length > 0 && !registeredIds.includes(scheduleId);
        const sourceAdults = otherDate ? registeredIds.map((id: string) => adultCompanionForDate(p.customData, id)).filter((answer: any) => answer !== null) : [];
        const adult = otherDate && sourceAdults.length ? sourceAdults.some((answer: boolean) => answer) : adultCompanionForDate(p.customData, scheduleId);
        if (otherDate && adult !== null) p.accreditationAdultCompanion = adult;
        if (adult !== null) { p.guestCount = adult ? 1 : 0; p.guestCompanion = adult; p.guestLoads = 0; }
        p.guests = (p.guests || []).filter((g: any) => {
          const links = g.schedules || [];
          const forCurrent = links.some((s: any) => s.id === scheduleId);
          const forOriginal = links.some((s: any) => registeredIds.includes(s.id));
          const eligible = links.length > 0
            ? forCurrent || (otherDate && forOriginal)
            : g.confirmed === true && (registeredIds.includes(scheduleId) || otherDate);
          if (eligible && otherDate) g.accreditationSourceSchedules = registeredSchedules.filter((s: any) => links.length === 0 || links.some((link: any) => link.id === s.id));
          return eligible;
        });
      }
    }
    return plain;
  }
}

export const participantService = new ParticipantService();
