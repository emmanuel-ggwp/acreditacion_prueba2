import { guestRegistrationSchedules, numericGuestsForDate } from './adultCompanion';
import * as XLSX from 'xlsx';
import apiClient from './apiClient';
import { dietaryFull, dietaryLabel } from './dietary';
import { getCustomQuestions, answerText } from './customQuestions';
import { formatDateCL, formatDateTimeCL } from './formatters';

// Fecha corta (solo día) y fecha+hora, siempre en hora de Chile (es-CL + America/Santiago)
// para que la exportación no dependa del reloj/zona del navegador que la genera.
const fmtDate = (d?: string) => (d ? formatDateCL(d) : '');
const fmtDateTime = (d?: string | null) => (d ? formatDateTimeCL(d) : '');

const guestTypeLabel = (t?: string) =>
  t === 'CARGA' ? 'Carga' : t === 'ACOMPANANTE' ? 'Acompañante' : (t || '');

// Etiqueta de una fecha del evento: "Nombre de la fecha (dd-mm-aaaa)".
const scheduleLabel = (s: any) => `${s.label || s.scheduleName} (${fmtDate(s.startDateTime)})`;

/** Las cargas sin seleccionar se conservan en el padrón, sin fechas inscritas. */
const guestFechas = (g: any, p: any) => guestRegistrationSchedules(g, p).map(scheduleLabel).join(' ; ');

/**
 * Descarga un Excel (.xlsx) con los participantes del evento + sus invitados + fechas.
 * Hoja 1 "Participantes": UNA fila por participante; cada invitado sale en la misma fila
 *   en columnas propias (nombre, dieta, fecha elegida, acreditación y fecha/hora de check-in).
 * Hoja 2 "Invitados": una fila por invitado (lista plana), con su dieta y su fecha real.
 */
export async function exportParticipantsToExcel(eventId: string, eventName: string) {
  const participants = await apiClient.get<any[]>(`/api/events/${eventId}/export`);
  // Preguntas configurables del evento (Sí/No + lista): una columna por pregunta.
  let customQuestions: ReturnType<typeof getCustomQuestions> = [];
  let ticketsEnabled = participants.some((p) => !!p.ticketDelivery);
  try {
    const event = await apiClient.get<any>(`/api/events/${eventId}`);
    customQuestions = getCustomQuestions(event?.registrationConfig);
    ticketsEnabled = ticketsEnabled || Number(event?.registrationConfig?.tickets?.maxPerParticipant) > 0;
  } catch { /* si no se puede leer la config, se exporta sin esas columnas */ }

  // Máximo de invitados con nombre entre todos los participantes: define cuántos
  // bloques de columnas (Invitado N …) lleva la hoja. Todas las filas comparten las
  // mismas columnas (vacías donde no haya invitado) para que el Excel quede parejo.
  const maxGuests = participants.reduce((m, p) => Math.max(m, (p.guests || []).length), 0);

  const partRows = participants.map((p) => {
    const schedules = p.schedules || [];
    const fechas = schedules.map(scheduleLabel).join(' ; ');
    const lugares = Array.from(new Set(schedules.map((s: any) => s.location).filter(Boolean))).join(' ; ');
    const guests = p.guests || [];

    // Respuesta a cada pregunta configurable del evento.
    const customCols: Record<string, string> = {};
    for (const q of customQuestions) {
      const a = (p.customData && typeof p.customData === 'object') ? p.customData[q.key] : null;
      customCols[q.label] = a ? answerText(a) : '';
    }

    // Un bloque de columnas por invitado (nombre · dieta · fecha), hasta maxGuests.
    const guestCols: Record<string, string | number> = {};
    for (let i = 0; i < maxGuests; i++) {
      const g = guests[i];
      guestCols[`Invitado ${i + 1}`] = g ? `${g.firstName} ${g.lastName || ''}`.trim() : '';
      guestCols[`Edad invitado ${i + 1}`] = g?.age ?? '';
      guestCols[`Dieta invitado ${i + 1}`] = g ? dietaryLabel(g.dietaryPreference) : '';
      guestCols[`Fecha invitado ${i + 1}`] = g ? guestFechas(g, p) : '';
      guestCols[`Estado inscripción invitado ${i + 1}`] = g ? (guestRegistrationSchedules(g, p).length ? 'Inscrito' : 'Sin inscripción') : '';
      // El check-in del invitado es independiente del titular y de la fecha elegida.
      guestCols[`Acreditado invitado ${i + 1}`] = g ? (g.isAccredited ? 'Sí' : 'No') : '';
      guestCols[`Fecha y hora de acreditación invitado ${i + 1}`] = g ? fmtDateTime(g.accreditedAt) : '';
    }

    return {
      'Nombre': p.firstName || '',
      'Apellido': p.lastName || '',
      'RUT / Documento': p.documentNumber || '',
      'Correo': p.email || '',
      'Teléfono': p.phone || '',
      'Empresa': p.company || '',
      'Cargo': p.position || '',
      'Código SAP': p.numeroSap || '',
      'Estado': schedules.length > 0 ? 'Inscrito' : 'Precargado',
      'Acreditado': p.isAccredited ? 'Sí' : 'No',
      'Hora de acreditación': fmtDateTime(p.accreditedAt),
      'Fecha(s)': fechas,
      'Ubicación(es)': lugares,
      'Requerimiento alimentario': dietaryFull(p.dietaryPreference, p.dietaryComments),
      'Premiado': p.isAwarded ? 'Sí' : 'No',
      'Motivo premio': p.awardReason || '',
      'Invitados inscritos (suma de fechas)': guests.reduce((n: number, g: any) => n + guestRegistrationSchedules(g, p).length, 0) +
        schedules.reduce((n: number, s: any) => n + numericGuestsForDate({ ...p, eventId: p.eventId || eventId }, s.id), 0),
      'Invitados numéricos declarados en ficha': Number(p.guestCount) || 0,
      'Invitados precargados sin inscripción': guests.filter((g: any) => guestRegistrationSchedules(g, p).length === 0).length,
      'Invitados acreditados (suma de fechas)': Number(p.accreditedGuestCount) || 0,
      'Acompañante': p.guestCompanion ? 'Sí' : (Number(p.guestLoads) > 0 ? 'No' : ''),
      'Cargas': Number(p.guestLoads) > 0 ? p.guestLoads : '',
      ...guestCols,
      ...(ticketsEnabled ? {
        'Tickets entregados': p.ticketDelivery?.quantity ?? 0,
        'Fecha y hora entrega tickets': fmtDateTime(p.ticketDelivery?.deliveredAt),
        'ID usuario entrega tickets': p.ticketDelivery?.deliveredBy || '',
      } : {}),
      ...customCols,
    };
  });

  const guestRows: any[] = [];
  participants.forEach((p) => {
    (p.guests || []).forEach((g: any) => {
      guestRows.push({
        'Participante': `${p.firstName} ${p.lastName || ''}`.trim(),
        'RUT participante': p.documentNumber || '',
        'Invitado': g.firstName || '',
        'Apellido invitado': g.lastName || '',
        'Tipo': guestTypeLabel(g.guestType),
        'RUT invitado': g.documentNumber || '',
        'Edad': g.age ?? '',
        'Acreditado': g.isAccredited ? 'Sí' : 'No',
        'Hora de acreditación': fmtDateTime(g.accreditedAt),
        'Requerimiento alimentario': dietaryLabel(g.dietaryPreference),
        'Fecha': guestFechas(g, p),
        'Estado inscripción': guestRegistrationSchedules(g, p).length ? 'Inscrito' : 'Sin inscripción',
      });
    });
  });

  // Cada fecha cuenta titulares y solo invitados seleccionados; el adulto sin nombre
  // se incluye en el resumen, sin inventarle una identidad en la hoja Invitados.
  const summary = new Map<string, any>();
  const ensureDate = (date: any) => {
    if (!summary.has(date.id)) summary.set(date.id, {
      'Fecha': scheduleLabel(date), 'Participantes inscritos': 0,
      'Invitados con nombre inscritos': 0, 'Invitados numéricos inscritos': 0,
      'Total invitados inscritos': 0, 'Total personas inscritas': 0, 'ID fecha': date.id,
    });
    return summary.get(date.id);
  };
  for (const p of participants) {
    for (const date of p.schedules || []) {
      const row = ensureDate(date);
      row['Participantes inscritos']++;
      row['Invitados numéricos inscritos'] += numericGuestsForDate({ ...p, eventId: p.eventId || eventId }, date.id);
    }
    for (const guest of p.guests || []) {
      for (const date of guestRegistrationSchedules(guest, p)) ensureDate(date)['Invitados con nombre inscritos']++;
    }
  }
  const summaryRows = Array.from(summary.values()).map(row => {
    row['Total invitados inscritos'] = row['Invitados con nombre inscritos'] + row['Invitados numéricos inscritos'];
    row['Total personas inscritas'] = row['Participantes inscritos'] + row['Total invitados inscritos'];
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(partRows.length ? partRows : [{ 'Sin participantes': '' }]), 'Participantes');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(guestRows.length ? guestRows : [{ 'Sin invitados': '' }]), 'Invitados');

  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows.length ? summaryRows : [{ 'Sin inscripciones': '' }]), 'Resumen por fecha');

  const safe = (eventName || 'evento').replace(/[^a-z0-9áéíóúñ ]/gi, '').trim().replace(/\s+/g, '_') || 'evento';
  // Descarga con Blob + enlace (método confiable en todos los navegadores). Antes se usaba
  // XLSX.writeFile, que en algunos navegadores NO dispara la descarga (el toast decía
  // "éxito" pero el archivo no bajaba). XLSX.write(type:'array') genera el .xlsx en memoria.
  const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `participantes_${safe}.xlsx`;
  document.body.appendChild(a);
  a.click();
  window.URL.revokeObjectURL(url);
  document.body.removeChild(a);
}
