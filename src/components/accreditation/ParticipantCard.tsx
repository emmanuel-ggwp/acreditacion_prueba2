'use client';
import TicketDeliveryControl from './TicketDeliveryControl';
import AttendanceHistoryAlert from './AttendanceHistoryAlert';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import Participant from '@/models/Participant';
import Guest from '@/models/Guest';
import useAccreditationStore from '@/store/accreditationStore';
import useAuthStore from '@/store/authStore';
import { Check, X, User, Users, Award, Mail, FileText, Loader2, CalendarClock, Utensils, RotateCcw, Phone, Building2, Briefcase, Hash } from 'lucide-react';
import { dietaryFull, dietaryLabel } from '@/utils/dietary';
import { describeStoredAnswers } from '@/utils/customQuestions';
import { adultCompanionForDate } from '@/utils/adultCompanion';
import { hasCentinelaAdultCompanion } from '@/utils/centinelaCompanion';
import { showToast } from '@/components/ui/Toast';
import { formatDateCL, formatDateTimeCL } from '@/utils/formatters';

interface ParticipantCardProps {
  person: Participant | Guest;
  type: 'participant' | 'guest';
  scheduleId: string;
  scheduleLabel?: string;
  // Campos EXTRA a mostrar en la ficha (además de nombre/RUT/dieta/premiado/edad),
  // según lo que el organizador eligió en el evento. Ver getAccreditationFields.
  accreditationFields?: Record<string, boolean>;
  onAccredited?: () => void;
  // Cambia (incrementa) cuando el panel pide recargar el estado de la ficha, p. ej. al
  // tocar "Actualizar" en el modal, sin cambiar de persona.
  refreshKey?: number;
}

const fmtScheduleDate = (d?: string) => (d ? formatDateCL(d, { weekday: 'long', day: '2-digit', month: 'long' }) : '');

// Traduce los mensajes de error del backend (en inglés) a algo claro para la puerta.
const traducirError = (msg?: string): string => {
  const m = msg || '';
  if (m.includes('maximum capacity')) return 'Se alcanzó el aforo máximo (personas) de este horario.';
  if (m.includes('already been accredited')) return 'Esta persona ya está acreditada en este horario.';
  if (m.includes('not active')) return 'El evento o el horario no está activo.';
  if (m.includes('does not belong') || m.includes('not found or does not belong')) return 'La persona no pertenece a este evento.';
  if (m.includes('Event schedule not found')) return 'No se encontró el horario.';
  return m || 'Ocurrió un error.';
};

const ParticipantCard: React.FC<ParticipantCardProps> = ({ person, type, scheduleId, scheduleLabel, accreditationFields = {}, onAccredited, refreshKey }) => {
  const [guestsToAccredit, setGuestsToAccredit] = useState<string[]>([]);
  const [accreditationStatus, setAccreditationStatus] = useState<{isAccredited: boolean, accreditation?: any}>({ isAccredited: false });
  // Invitados que llegaron (modos numéricos count/companion).
  const [arrivedGuests, setArrivedGuests] = useState(0);
  const [editingCount, setEditingCount] = useState(false);
  // Estado de acreditación de cada invitado con nombre (para poder corregir su asistencia).
  const [guestStatuses, setGuestStatuses] = useState<Record<string, boolean>>({});
  // Guardia anti-doble-envío (doble toque en celular): el ref corta antes de que React re-renderice.
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);

  const { verifyAccreditation, accreditParticipant, accreditGuest, unaccredit, setGuestCount, loading } = useAccreditationStore();
  const { user } = useAuthStore();

  // Guardia de secuencia: al cambiar de persona rápido, solo aplica la recarga MÁS
  // nueva; una verificación lenta anterior no debe pisar el estado del actual.
  const reloadSeqRef = useRef(0);
  // Carga el estado del participante y, si está acreditado, el de cada invitado.
  const reloadStatus = useCallback(async () => {
    if (!person || !scheduleId) return;
    const mySeq = ++reloadSeqRef.current;
    const status = await verifyAccreditation(type, person.id, scheduleId);
    if (mySeq !== reloadSeqRef.current) return; // llegó una recarga más nueva
    setAccreditationStatus(status);
    const guests = (type === 'participant' ? (person as any)?.guests : []) || [];
    if (status.isAccredited && guests.length) {
      const entries = await Promise.all(
        guests.map(async (g: any) => [g.id, (await verifyAccreditation('guest', g.id, scheduleId)).isAccredited] as const)
      );
      if (mySeq !== reloadSeqRef.current) return;
      setGuestStatuses(Object.fromEntries(entries));
    } else {
      setGuestStatuses({});
    }
  }, [person, scheduleId, verifyAccreditation, type]);

  useEffect(() => {
    reloadStatus();
    setGuestsToAccredit([]);
    setArrivedGuests(Number((person as any)?.guestCount) || 0);
    setEditingCount(false);
  }, [reloadStatus]);

  // Recarga el estado cuando el panel lo pide (botón "Actualizar"), sin cambiar de
  // persona. Se omite el primer render (el efecto de arriba ya cargó al montar).
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) { didMountRef.current = true; return; }
    reloadStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const handleGuestToggle = (guestId: string) => {
    setGuestsToAccredit(prev => 
      prev.includes(guestId) ? prev.filter(id => id !== guestId) : [...prev, guestId]
    );
  };

  const isParticipant = type === 'participant';
  const participant = isParticipant ? (person as Participant) : null;
  const guest = !isParticipant ? (person as Guest) : null;

  const name = isParticipant ? `${participant?.firstName} ${participant?.lastName}` : `${guest?.firstName} ${guest?.lastName}`;
  const email = isParticipant ? participant?.email : 'N/A';
  const documentNumber = person.documentNumber;

  // Aviso: el participante se inscribió en otra(s) fecha(s) distinta(s) a la que se está acreditando.
  const registeredSchedules: any[] = isParticipant ? ((participant as any)?.schedules || []) : [];
  const registeredHere = registeredSchedules.some((s) => s.id === scheduleId);
  const showOtherDateWarning = isParticipant && registeredSchedules.length > 0 && !registeredHere;
  const otherDatesText = registeredSchedules
    .map((s) => `${s.scheduleName || s.label || 'Fecha'}${s.startDateTime ? ` (${fmtScheduleDate(s.startDateTime)})` : ''}`)
    .join(', ');

  // Requerimiento alimentario de la persona (para mostrarlo al acreditar).
  const dietaryText = dietaryFull((person as any).dietaryPreference, (person as any).dietaryComments);
  const hasDietary = !!dietaryText && dietaryText !== 'Ninguna';

  // Invitados en modos numéricos (count/companion): cantidades, no filas individuales.
  const namedGuests: any[] = isParticipant ? ((participant as any)?.guests || []) : [];
  const nativeAdult = showOtherDateWarning && typeof (participant as any)?.accreditationAdultCompanion === 'boolean'
    ? (participant as any).accreditationAdultCompanion
    : isParticipant ? adultCompanionForDate((participant as any)?.customData, scheduleId) : null;
  const gCompanion = nativeAdult !== null ? nativeAdult : isParticipant && !!(participant as any)?.guestCompanion;
  const gLoads = nativeAdult !== null ? 0 : isParticipant ? (Number((participant as any)?.guestLoads) || 0) : 0;
  const declaredGuestCount = nativeAdult !== null ? (nativeAdult ? 1 : 0) : isParticipant ? (Number((participant as any)?.guestCount) || 0) : 0;
  const hasAdultCompanion = isParticipant && (nativeAdult === true || hasCentinelaAdultCompanion(participant));
  const hasNumericGuests = isParticipant && (namedGuests.length === 0 || hasAdultCompanion) && (declaredGuestCount > 0 || gCompanion || gLoads > 0);
  const companionSummary = hasAdultCompanion ? '1 acompañante adulto' : gCompanion || gLoads > 0
    ? `${gCompanion ? '1 acompañante' : 'Sin acompañante'}${gLoads > 0 ? ` + ${gLoads} carga${gLoads === 1 ? '' : 's'}` : ''}`
    : '';

  const handleAccredit = async () => {
    if (!user) {
      showToast.error('Debes iniciar sesión para acreditar.');
      return;
    }
    // Anti-doble-toque: si ya hay un envío en curso, no dispares otro.
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);

    const failedGuests: string[] = [];
    try {
      if (type === 'participant') {
        await accreditParticipant(person.id, scheduleId, user.id, undefined, hasNumericGuests ? arrivedGuests : undefined);
        // Acreditar los invitados seleccionados. Si uno falla (cupo/ya acreditado),
        // seguimos con el resto: el participante YA quedó acreditado.
        for (const guestId of guestsToAccredit) {
          try {
            await accreditGuest(guestId, scheduleId, user.id);
          } catch {
            const g = namedGuests.find((x: any) => x.id === guestId);
            failedGuests.push(g ? `${g.firstName} ${g.lastName}`.trim() : 'invitado');
          }
        }
      } else {
        await accreditGuest(person.id, scheduleId, user.id);
      }

      // Refrescar SIEMPRE, aunque algún invitado haya fallado (la persona ya entró).
      await reloadStatus();
      setGuestsToAccredit([]);
      onAccredited?.();

      const okGuests = guestsToAccredit.length - failedGuests.length;
      if (failedGuests.length) {
        showToast.error(`${name.trim()} acreditado, pero no se pudo con ${failedGuests.length} invitado${failedGuests.length === 1 ? '' : 's'} (${failedGuests.join(', ')}). Márcalos con las casillas.`);
      } else {
        showToast.success(`${name.trim()} acreditado ✓${okGuests > 0 ? ` (+${okGuests} invitado${okGuests === 1 ? '' : 's'})` : ''}`);
      }
    } catch (e) {
      console.error(e);
      // Si el participante ya estaba acreditado (p. ej. doble toque), refrescamos para
      // que la tarjeta muestre el estado real en vez de "No Acreditado".
      await reloadStatus().catch(() => {});
      showToast.error('Error al acreditar: ' + traducirError((e as Error).message));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  // Des-acreditar al participante (y a sus invitados) — para corregir errores.
  const handleUnaccredit = async () => {
    if (!window.confirm(`¿Des-acreditar a ${name}? Se quitará su acreditación${namedGuests.length ? ' y la de sus invitados' : ''}.`)) return;
    try {
      await unaccredit('participant', person.id, scheduleId);
      await reloadStatus();
      onAccredited?.();
      showToast.success(`Se quitó la acreditación de ${name.trim()}`);
    } catch (e) {
      showToast.error('Error al des-acreditar: ' + traducirError((e as Error).message));
    }
  };

  // Corregir la asistencia de un invitado con nombre (marcar/desmarcar).
  const handleToggleGuestAttendance = async (guestId: string, currentlyAccredited: boolean) => {
    if (!user) return;
    try {
      if (currentlyAccredited) await unaccredit('guest', guestId, scheduleId);
      else await accreditGuest(guestId, scheduleId, user.id);
      await reloadStatus();
      onAccredited?.();
    } catch (e) {
      showToast.error('Error al actualizar el invitado: ' + traducirError((e as Error).message));
    }
  };

  // Guardar la corrección del número de invitados que llegaron (modos numéricos).
  const handleSaveGuestCount = async () => {
    try {
      await setGuestCount(person.id, scheduleId, arrivedGuests);
      setEditingCount(false);
      await reloadStatus();
      onAccredited?.();
    } catch (e) {
      showToast.error('Error al guardar: ' + traducirError((e as Error).message));
    }
  };

  const handleSelectAllGuests = () => {
    if (isParticipant && participant?.guests) {
      if (guestsToAccredit.length === participant.guests.length) {
        setGuestsToAccredit([]);
      } else {
        setGuestsToAccredit(participant.guests.map(g => g.id));
      }
    }
  };

  return (
    <div className="mt-6 bg-white border border-gray-200 rounded-lg shadow-sm">
      <div className="p-4 sm:p-6 border-b">
        <div className="flex flex-col sm:flex-row sm:justify-between sm:items-start gap-3">
          <div>
            <h2 className="text-xl sm:text-2xl font-bold break-words">{name}</h2>
            <p className="text-gray-500">{isParticipant ? 'Participante' : 'Invitado'}</p>
          </div>
          {accreditationStatus.isAccredited ? (
            <div className="flex flex-col items-start sm:items-end">
              <div className="flex items-center gap-2 text-green-600 bg-green-100 px-3 py-1 rounded-full">
                <Check size={20} />
                <span className="font-semibold">Acreditado</span>
              </div>
              {accreditationStatus.accreditation?.checkInTime && (
                <p className="text-xs text-gray-600 mt-1 sm:text-right flex items-center gap-1">
                  <CalendarClock size={12} /> {formatDateTimeCL(accreditationStatus.accreditation.checkInTime)}
                </p>
              )}
              {accreditationStatus.accreditation?.notes && (
                <p className="text-xs text-gray-500 mt-1 italic max-w-xs sm:text-right">"{accreditationStatus.accreditation.notes}"</p>
              )}
              <button
                onClick={handleUnaccredit}
                disabled={loading}
                className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-red-600 hover:text-red-800 hover:bg-red-50 border border-red-200 rounded-md px-2 py-1 disabled:opacity-50"
              >
                <RotateCcw size={13} /> Des-acreditar
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-yellow-600 bg-yellow-100 px-3 py-1 rounded-full">
              <X size={20} />
              <span className="font-semibold">No Acreditado</span>
            </div>
          )}
        </div>
      </div>
      
      <AttendanceHistoryAlert key={`history:${type}:${person.id}:${scheduleId}`} type={type} personId={person.id} scheduleId={scheduleId} refreshKey={refreshKey} accredited={accreditationStatus.isAccredited} />

      {showOtherDateWarning && !accreditationStatus.isAccredited && (
        <div className="mx-4 sm:mx-6 mt-4 p-3 sm:p-4 bg-amber-50 border border-amber-200 rounded-lg flex items-start gap-3">
          <CalendarClock className="h-5 w-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm text-amber-800">
            <p className="font-semibold">Se inscribió en otra fecha</p>
            <p className="mt-0.5">
              {name.trim()} se inscribió para <span className="font-medium">{otherDatesText}</span>
              {scheduleLabel ? <>, no para <span className="font-medium">{scheduleLabel}</span></> : null}.
              ¿Deseas acreditarla en esta fecha de todos modos? Se muestran sus invitados inscritos en otras fechas; marca únicamente a quienes llegaron hoy.
            </p>
          </div>
        </div>
      )}

      {hasDietary && (
        <div className="mx-4 sm:mx-6 mt-4 p-3 sm:p-4 bg-orange-50 border border-orange-200 rounded-lg flex items-start gap-3">
          <Utensils className="h-5 w-5 text-orange-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm text-orange-800">
            <p className="font-semibold">Requerimiento alimentario</p>
            <p className="mt-0.5">{dietaryText}</p>
          </div>
        </div>
      )}

      {isParticipant && (participant as any)?.isAwarded && (
        <div className="mx-4 sm:mx-6 mt-4 p-3 sm:p-4 bg-amber-50 border border-amber-200 rounded-lg flex items-start gap-3">
          <Award className="h-5 w-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm text-amber-800">
            <p className="font-semibold">Premiado</p>
            {(participant as any).awardReason
              ? <p className="mt-0.5">{(participant as any).awardReason}</p>
              : <p className="mt-0.5 text-amber-700/80">Sin motivo especificado.</p>}
          </div>
        </div>
      )}

      <div className="p-4 sm:p-6 grid grid-cols-1 md:grid-cols-2 gap-6">
        <div>
          <h3 className="font-semibold text-lg mb-3">Detalles</h3>
          <div className="space-y-2 text-gray-700">
            {/* Siempre: RUT y preferencia alimenticia. */}
            <p className="flex items-center"><FileText size={16} className="mr-2" /> {documentNumber || 'No proporcionado'}</p>
            <p className="flex items-center"><Utensils size={16} className="mr-2" /> <span className="text-gray-500 mr-1">Preferencia:</span> {dietaryText || 'Ninguna'}</p>
            {/* Extra: solo los campos que el evento eligió mostrar en la acreditación y que tienen valor. */}
            {isParticipant && accreditationFields.email && participant?.email && (
              <p className="flex items-center"><Mail size={16} className="mr-2" /> {participant.email}</p>
            )}
            {isParticipant && accreditationFields.phone && (participant as any)?.phone && (
              <p className="flex items-center"><Phone size={16} className="mr-2" /> {(participant as any).phone}</p>
            )}
            {isParticipant && accreditationFields.company && (participant as any)?.company && (
              <p className="flex items-center"><Building2 size={16} className="mr-2" /> {(participant as any).company}</p>
            )}
            {isParticipant && accreditationFields.position && (participant as any)?.position && (
              <p className="flex items-center"><Briefcase size={16} className="mr-2" /> {(participant as any).position}</p>
            )}
            {isParticipant && accreditationFields.numeroSap && (participant as any)?.numeroSap && (
              <p className="flex items-center"><Hash size={16} className="mr-2" /> <span className="text-gray-500 mr-1">SAP:</span> {(participant as any).numeroSap}</p>
            )}
            {isParticipant && describeStoredAnswers((participant as any)?.customData).filter((a) => a.key !== 'historial_asistencia_informativo').map((a) => (
              <p key={a.key} className="text-sm"><span className="text-gray-500">{a.label}:</span> <span className="font-medium">{a.text}</span></p>
            ))}
          </div>
        </div>
        {/* Premiación siempre visible (premiado y motivo deben verse al acreditar). */}
        <div>
          <h3 className="font-semibold text-lg mb-3">Premiación</h3>
          {isParticipant && (participant as any)?.isAwarded ? (
            <div className="flex items-start gap-2">
              <Award className="h-5 w-5 text-amber-500 flex-shrink-0 mt-0.5" />
              <div>
                <span className="inline-flex items-center text-sm font-medium text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full">Premiado</span>
                {(participant as any).awardReason && (
                  <p className="text-sm text-gray-600 mt-1 italic">&quot;{(participant as any).awardReason}&quot;</p>
                )}
              </div>
            </div>
          ) : (
            <p className="text-gray-500 text-sm">Sin premio.</p>
          )}
        </div>
      </div>

      {isParticipant && participant?.guests && participant.guests.length > 0 && (
        <div className="p-4 sm:p-6 border-t">
          <div className="flex justify-between items-center mb-3">
            <h3 className="font-semibold text-lg">Invitados</h3>
            {!accreditationStatus.isAccredited ? (
              <button
                onClick={handleSelectAllGuests}
                className="text-sm text-indigo-600 hover:text-indigo-800 font-medium"
              >
                {guestsToAccredit.length === participant.guests.length ? 'Deseleccionar Todos' : 'Seleccionar Todos'}
              </button>
            ) : (
              <span className="text-xs text-gray-500">Marca o desmarca si asistieron</span>
            )}
          </div>
          <div className="space-y-2">
            {participant.guests.map((g) => {
              const attended = !!guestStatuses[g.id];
              const selected = guestsToAccredit.includes(g.id);
              const isAcc = accreditationStatus.isAccredited;
              const checked = isAcc ? attended : selected;
              // Toda la cajita es un botón: al tocar cualquier parte se marca/desmarca.
              const toggle = () => {
                if (isAcc) { if (!loading) handleToggleGuestAttendance(g.id, attended); }
                else handleGuestToggle(g.id);
              };
              return (
              <div
                key={g.id}
                role="button"
                tabIndex={0}
                aria-pressed={checked}
                onClick={toggle}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}
                className={`flex items-center justify-between p-3 rounded-md gap-2 border cursor-pointer select-none transition ${checked ? 'bg-indigo-50 border-indigo-300' : 'bg-gray-50 border-transparent hover:bg-gray-100 active:bg-indigo-50'} ${isAcc && loading ? 'opacity-60 pointer-events-none' : ''}`}
              >
                <div className="min-w-0">
                  <span className="block truncate">
                    {g.firstName} {g.lastName}
                    {(g as any).guestType && (
                      <span className="ml-1 align-middle text-[10px] px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700">
                        {(g as any).guestType === 'CARGA' ? 'Carga' : (g as any).guestType === 'ACOMPANANTE' ? 'Acompañante' : (g as any).guestType}
                      </span>
                    )}
                    {((g as any).age != null && (g as any).age !== '') && (
                      <span className="ml-1 align-middle text-[10px] px-1.5 py-0.5 rounded-full bg-teal-100 text-teal-700">
                        {(g as any).age} años
                      </span>
                    )}
                  </span>
                  {showOtherDateWarning && (g as any).accreditationSourceSchedules?.length > 0 && <span className="block text-xs text-amber-800 mt-1">Inscrito para: {(g as any).accreditationSourceSchedules.map((s: any) => (s.label || s.scheduleName || 'Otra fecha') + (s.startDateTime ? ' (' + fmtScheduleDate(s.startDateTime) + ')' : '')).join(', ')}</span>}
                  {(g as any).documentNumber && (
                    <span className="block text-xs text-gray-600 truncate">RUT: {(g as any).documentNumber}</span>
                  )}
                  {(g as any).dietaryPreference && dietaryLabel((g as any).dietaryPreference) !== 'Ninguna' && (
                    <span className="mt-0.5 inline-flex items-center gap-1 text-xs text-orange-700">
                      <Utensils size={11} /> {dietaryLabel((g as any).dietaryPreference)}
                    </span>
                  )}
                </div>
                {isAcc ? (
                  <div className="flex items-center gap-2 text-xs whitespace-nowrap shrink-0">
                    <span className={attended ? 'text-green-700 font-medium' : 'text-gray-400'}>{attended ? 'Asistió' : 'No asistió'}</span>
                    <input type="checkbox" checked={attended} readOnly tabIndex={-1} className="h-5 w-5 rounded border-gray-300 text-indigo-600 pointer-events-none" />
                  </div>
                ) : (
                  <input type="checkbox" checked={selected} readOnly tabIndex={-1} className="h-5 w-5 rounded border-gray-300 text-indigo-600 pointer-events-none shrink-0" />
                )}
              </div>
              );
            })}
          </div>
        </div>
      )}

      {hasNumericGuests && (
        <div className="p-4 sm:p-6 border-t">
          <div className="rounded-xl border border-teal-200 bg-teal-50/40 p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="h-9 w-9 rounded-lg bg-teal-100 flex items-center justify-center shrink-0">
                  <Users size={18} className="text-teal-700" />
                </div>
                <h3 className="font-semibold text-gray-900">{hasAdultCompanion ? 'Acompañante adulto' : 'Invitados'}</h3>
              </div>
              <span className="inline-flex items-center text-sm font-medium text-teal-800 bg-teal-100 rounded-full px-3 py-1 whitespace-nowrap shrink-0">
                Declarados: {declaredGuestCount}
              </span>
            </div>
            {companionSummary && <p className="mt-1.5 text-xs text-teal-700/80">{companionSummary}</p>}

            {accreditationStatus.isAccredited ? (
              editingCount ? (
                <div className="mt-3">
                  <label className="block text-sm text-gray-700 mb-1.5">¿Cuántos llegaron?</label>
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="inline-flex items-center rounded-lg border border-gray-300 bg-white overflow-hidden">
                      <button type="button" onClick={() => setArrivedGuests(Math.max(0, arrivedGuests - 1))} aria-label="Menos" className="px-3.5 py-2 text-gray-600 hover:bg-gray-100 text-xl leading-none font-semibold">−</button>
                      <input type="number" min={0} max={hasAdultCompanion ? 1 : undefined} value={arrivedGuests} onChange={(e) => setArrivedGuests(Math.min(hasAdultCompanion ? 1 : Infinity, Math.max(0, parseInt(e.target.value, 10) || 0)))} className="w-14 text-center border-x border-gray-300 py-2 text-lg font-bold focus:outline-none" />
                      <button type="button" onClick={() => setArrivedGuests(hasAdultCompanion ? Math.min(1, arrivedGuests + 1) : arrivedGuests + 1)} aria-label="Más" className="px-3.5 py-2 text-gray-600 hover:bg-gray-100 text-xl leading-none font-semibold">+</button>
                    </div>
                    <button onClick={handleSaveGuestCount} disabled={loading} className="px-3 py-2 rounded-lg bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700 disabled:opacity-50">Guardar</button>
                    <button onClick={() => { setEditingCount(false); setArrivedGuests(Number(accreditationStatus.accreditation?.guestCount ?? 0)); }} className="px-3 py-2 rounded-lg border border-gray-300 text-gray-700 text-sm hover:bg-gray-100">Cancelar</button>
                  </div>
                </div>
              ) : (
                <div className="mt-3 flex items-center justify-between gap-3">
                  <p className="text-sm text-gray-700">Llegaron: <b className="text-base text-teal-700">{accreditationStatus.accreditation?.guestCount ?? 0}</b></p>
                  <button
                    onClick={() => { setArrivedGuests(Number(accreditationStatus.accreditation?.guestCount ?? 0)); setEditingCount(true); }}
                    className="text-xs font-medium text-indigo-600 hover:text-indigo-800 underline"
                  >
                    Editar
                  </button>
                </div>
              )
            ) : (
              <div className="mt-3">
                <label className="block text-sm text-gray-700 mb-1.5">{hasAdultCompanion ? '¿Llegó el acompañante adulto? (0 o 1)' : '¿Cuántos invitados llegaron?'}</label>
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="inline-flex items-center rounded-lg border border-gray-300 bg-white overflow-hidden">
                    <button type="button" onClick={() => setArrivedGuests(Math.max(0, arrivedGuests - 1))} aria-label="Menos" className="px-4 py-2.5 text-gray-600 hover:bg-gray-100 text-2xl leading-none font-semibold">−</button>
                    <input type="number" min={0} max={hasAdultCompanion ? 1 : undefined} value={arrivedGuests} onChange={(e) => setArrivedGuests(Math.min(hasAdultCompanion ? 1 : Infinity, Math.max(0, parseInt(e.target.value, 10) || 0)))} className="w-16 text-center border-x border-gray-300 py-2.5 text-xl font-bold focus:outline-none" />
                    <button type="button" onClick={() => setArrivedGuests(hasAdultCompanion ? Math.min(1, arrivedGuests + 1) : arrivedGuests + 1)} aria-label="Más" className="px-4 py-2.5 text-gray-600 hover:bg-gray-100 text-2xl leading-none font-semibold">+</button>
                  </div>
                  {declaredGuestCount > 0 && (
                    <button type="button" onClick={() => setArrivedGuests(declaredGuestCount)} className="px-3 py-2 rounded-lg bg-teal-100 text-teal-800 text-sm font-medium hover:bg-teal-200">
                      Todos ({declaredGuestCount})
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {isParticipant && (
        <TicketDeliveryControl key={`${person.id}:${scheduleId}`} participantId={person.id} scheduleId={scheduleId} accredited={accreditationStatus.isAccredited} refreshKey={refreshKey} />
      )}

      {!accreditationStatus.isAccredited && (
          /* Barra de acción: fija abajo en celular (siempre al alcance del pulgar). */
          <div className="p-3 sm:p-6 bg-white/95 backdrop-blur border-t sticky bottom-0 z-10 shadow-[0_-6px_16px_rgba(0,0,0,0.08)] sm:static sm:bg-gray-50 sm:shadow-none">
            <div className="sm:flex sm:justify-end">
              <button
                onClick={handleAccredit}
                disabled={loading || submitting}
                className="w-full sm:w-auto bg-green-600 text-white font-bold py-3.5 px-6 sm:px-8 rounded-xl hover:bg-green-700 active:bg-green-800 transition text-lg flex items-center justify-center gap-2 disabled:bg-green-400 shadow-lg shadow-green-600/20"
              >
                {(loading || submitting) && <Loader2 className="h-5 w-5 animate-spin" />}
                <Check size={22} />
                ACREDITAR{guestsToAccredit.length > 0 ? ` (+${guestsToAccredit.length})` : ''}
              </button>
            </div>
          </div>
      )}
    </div>
  );
};

export default ParticipantCard;
