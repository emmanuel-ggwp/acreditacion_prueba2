import { ValidationError } from './errors';
/** Adaptación exclusiva para el evento y la pregunta ya publicados de Centinela. */
export const CENTINELA_EVENT_ID = 'd2da5e1c-affb-4418-8569-e32b16e56deb';
export const CENTINELA_COMPANION_KEY = 'q_tt2xyrl';

/** null = sin respuesta válida: no inferir Sí/No ni tocar otros eventos. */
export function centinelaCompanionAnswer(eventId: unknown, customData: any): boolean | null {
  if (eventId !== CENTINELA_EVENT_ID) return null;
  const answer = customData?.[CENTINELA_COMPANION_KEY]?.enabled;
  return typeof answer === 'boolean' ? answer : null;
}

/** Solo habilitar la combinación con cargas cuando los datos ya fueron sincronizados. */
export function hasCentinelaAdultCompanion(participant: any): boolean {
  return centinelaCompanionAnswer(participant?.eventId, participant?.customData) === true &&
    participant?.guestCompanion === true && Number(participant?.guestCount) === 1 &&
    (Number(participant?.guestLoads) || 0) === 0;
}

/** En el admin, la pregunta estable es la fuente de la declaración del adulto. */
export function centinelaAdminCompanionPatch(eventId: unknown, incoming: any, stored: any = {}): Record<string, unknown> {
  const answer = centinelaCompanionAnswer(eventId, incoming?.customData);
  if (answer === null) return {};
  const count = Number(incoming?.guestCount ?? stored?.guestCount ?? 0);
  const loads = Number(incoming?.guestLoads ?? stored?.guestLoads ?? 0);
  if (loads !== 0 || ![0, 1].includes(count)) {
    throw new ValidationError('Este registro tiene otras cantidades numéricas de invitados o cargas. Revísalas antes de sincronizar el acompañante adulto de Centinela.');
  }
  return { guestCompanion: answer, guestCount: answer ? 1 : 0, guestLoads: 0 };
}
