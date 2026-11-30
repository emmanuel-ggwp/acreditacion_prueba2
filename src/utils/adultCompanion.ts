/** Acompañante nativo por fecha. No depende de identificadores de eventos. */
export const ADULT_COMPANIONS_KEY = '_adultCompanionsBySchedule';
export function adultCompanionEnabled(config: any): boolean {
  return (config?.guests?.mode || 'named') === 'named' && config?.guests?.adultCompanionEnabled === true;
}
export function adultCompanionAnswers(customData: any): Record<string, boolean> {
  const value = customData?.[ADULT_COMPANIONS_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, answer]) => typeof answer === 'boolean')) as Record<string, boolean>;
}
export function adultCompanionForDate(customData: any, scheduleId: string): boolean | null {
  const answer = adultCompanionAnswers(customData)[scheduleId];
  return typeof answer === 'boolean' ? answer : null;
}
/** Solo agrega respuestas de fechas nuevas; preserva las anteriores y otras preguntas. */
export function addAdultCompanionDates(customData: any, scheduleIds: string[], answers: Record<string, boolean> = {}) {
  const saved = adultCompanionAnswers(customData);
  for (const id of scheduleIds) if (!Object.prototype.hasOwnProperty.call(saved, id)) saved[id] = answers[id] === true;
  return { ...(customData && typeof customData === 'object' && !Array.isArray(customData) ? customData : {}), [ADULT_COMPANIONS_KEY]: saved };
}
/** Fechas explícitas; el legado solo hereda fechas si fue confirmado. */
export function guestRegistrationSchedules(guest: any, participant: any): any[] {
  if (Array.isArray(guest.schedules) && guest.schedules.length) return guest.schedules;
  return guest.confirmed === true ? participant.schedules || [] : [];
}
export function isSpouseGuest(guest: any): boolean {
  const text = [guest.guestType, guest.relationship].filter(Boolean).join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /conyug|conviv/.test(text);
}
/** Conteo de inscripción; nunca modifica declaraciones ni ingresos históricos. */
export function numericGuestsForDate(participant: any, scheduleId: string): number {
  const native = adultCompanionForDate(participant.customData, scheduleId);
  const declared = native === null ? Number(participant.guestCount) || 0 : native ? 1 : 0;
  const spouseSelected = (participant.guests || []).some((g: any) =>
    isSpouseGuest(g) && guestRegistrationSchedules(g, participant).some((s: any) => s.id === scheduleId));
  return participant.eventId === 'd2da5e1c-affb-4418-8569-e32b16e56deb' &&
    (native === true || participant.guestCompanion === true) && spouseSelected
    ? Math.max(0, declared - 1) : declared;
}
/** Argumentos internos constantes: nunca interpolar entradas del usuario. */
export function numericGuestsForDateSql(alias: string, schedule: string): string {
  const answer = alias + ".custom_data::jsonb -> '" + ADULT_COMPANIONS_KEY + "' -> (" + schedule + ")::text";
  const declared = "CASE WHEN jsonb_typeof(" + answer + ") = 'boolean' THEN CASE WHEN " + answer + " = 'true'::jsonb THEN 1 ELSE 0 END ELSE COALESCE(" + alias + ".guest_count,0) END";
  return `GREATEST(0, (${declared}) - CASE WHEN ${alias}.event_id = 'd2da5e1c-affb-4418-8569-e32b16e56deb'::uuid
    AND (COALESCE(${alias}.guest_companion,false) OR ${answer} = 'true'::jsonb)
    AND EXISTS (
      SELECT 1 FROM guests spouse
      WHERE spouse.participant_id = ${alias}.id AND spouse.deleted_at IS NULL
        AND lower(translate(concat_ws(' ',spouse.guest_type,spouse.relationship),'áéíóúüñ','aeiouun')) ~ '(conyug|conviv)'
        AND (EXISTS (SELECT 1 FROM guest_schedules spouse_date
              WHERE spouse_date.guest_id = spouse.id AND spouse_date.schedule_id = (${schedule}))
          OR (spouse.confirmed IS TRUE
            AND NOT EXISTS (SELECT 1 FROM guest_schedules any_date WHERE any_date.guest_id = spouse.id)
            AND EXISTS (SELECT 1 FROM participant_schedules spouse_owner_date
              WHERE spouse_owner_date.participant_id = ${alias}.id AND spouse_owner_date.schedule_id = (${schedule}))))
    ) THEN 1 ELSE 0 END)`;
}
