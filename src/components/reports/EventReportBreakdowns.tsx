'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { guestRegistrationSchedules } from '@/utils/adultCompanion';
import { getCustomQuestions } from '@/utils/customQuestions';
import { dietaryLabel } from '@/utils/dietary';
import { getGuestFields } from '@/utils/formFields';
import { formatDateCL } from '@/utils/formatters';

type Schedule = { id: string; label?: string; scheduleName: string; startDateTime: string };
type Person = {
  id: string;
  firstName?: string;
  lastName?: string;
  schedules?: Schedule[];
  Accreditations?: { eventScheduleId?: string }[];
  dietaryPreference?: string;
  dietaryComments?: string;
};
type Guest = Person & { age?: number | null; confirmed?: boolean };
type Participant = Person & { guests?: Guest[]; customData?: Record<string, unknown> };
type DietEntry = { name: string; guest: boolean; detail: string };

function ageBand(age: Guest['age']) {
  if (typeof age !== 'number' || !Number.isInteger(age) || age < 0) return 'Sin edad registrada';
  if (age < 10) return '0–9 años';
  if (age < 18) return '10–17 años';
  return '18 años o más';
}

function matchesScope(person: Person, schedules: Schedule[], ids: Set<string>) {
  return schedules.some(s => ids.has(s.id)) ||
    person.Accreditations?.some(a => a.eventScheduleId && ids.has(a.eventScheduleId));
}

export default function EventReportBreakdowns({ attendees, config, schedules }: {
  attendees: Participant[];
  config: unknown;
  schedules: Schedule[];
}) {
  const [scope, setScope] = useState('');
  const [opened, setOpened] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    if (opened && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [opened]);

  const dateLabel = (s: Schedule) => formatDateCL(s.startDateTime);
  const days = Array.from(new Set(schedules.map(dateLabel)));
  const ids = new Set(schedules.filter(s => scope === s.id || scope === 'dia:' + dateLabel(s)).map(s => s.id));
  const participants = new Map<string, Participant>();
  const guests = new Map<string, Guest>();
  for (const p of attendees) {
    if (!scope || matchesScope(p, p.schedules ?? [], ids)) participants.set(p.id, p);
    for (const g of p.guests ?? []) {
      if (!scope || matchesScope(g, guestRegistrationSchedules(g, p), ids)) guests.set(g.id, g);
    }
  }

  const diets = new Map<string, DietEntry[]>();
  function countDiet(person: Person, guest: boolean) {
    const pref = person.dietaryPreference?.trim();
    const [category, ...details] = pref && pref.toUpperCase() !== 'NONE' ? pref.split(':') : [];
    const detail = [details.join(':').trim(), person.dietaryComments?.trim()].filter(Boolean).join(' · ');
    if (!category && !detail) return;
    const label = category ? dietaryLabel(category.trim(), config) : 'Comentario alimentario';
    const key = Array.from(diets.keys()).find(k => k.toLocaleLowerCase('es') === label.toLocaleLowerCase('es')) ?? label;
    const entries = diets.get(key) ?? [];
    entries.push({ name: [person.firstName, person.lastName].filter(Boolean).join(' '), guest, detail });
    diets.set(key, entries);
  }
  participants.forEach(p => countDiet(p, false));
  guests.forEach(g => countDiet(g, true));
  const dietTotal = Array.from(diets.values()).reduce((sum, entries) => sum + entries.length, 0);
  const ageCounts = new Map(['0–9 años', '10–17 años', '18 años o más', 'Sin edad registrada'].map(label => [label, 0]));
  guests.forEach(g => {
    const band = ageBand(g.age);
    ageCounts.set(band, (ageCounts.get(band) ?? 0) + 1);
  });
  const showAge = getGuestFields(config).age?.enabled || attendees.some(p => p.guests?.some(g => ageBand(g.age) !== 'Sin edad registrada'));
  const questions = getCustomQuestions(config).map(q => {
    const choices = new Map(Array.from(new Set(q.options)).map(option => [option, 0]));
    const totals = { yes: 0, no: 0, missing: 0, missingOption: 0 };
    let multiple = false;
    participants.forEach(p => {
      const answer = p.customData?.[q.key];
      const fields = answer && typeof answer === 'object' && !Array.isArray(answer)
        ? answer as { enabled?: boolean; value?: unknown } : null;
      const value = fields ? fields.value : answer;
      const enabled = fields?.enabled ?? (typeof answer === 'boolean' ? answer : undefined);
      const selected = (Array.isArray(value) ? value : [value])
        .filter((option): option is string => typeof option === 'string' && !!option.trim())
        .map(option => option.trim());
      if (enabled === false) { totals.no++; return; }
      if (enabled !== true && !selected.length) { totals.missing++; return; }
      totals.yes++;
      if (!selected.length && q.options.length) totals.missingOption++;
      if (Array.isArray(value)) multiple = true;
      for (const option of Array.from(new Set(selected))) choices.set(option, (choices.get(option) ?? 0) + 1);
    });
    return { ...q, choices, totals, multiple };
  });
  const question = questions.find(q => opened === 'pregunta:' + q.key);
  const title = opened === 'dieta' ? 'Restricciones alimentarias' : opened === 'edad' ? 'Edad de invitados' : question?.label;
  const countRows = (entries: [string, number][], denominator?: number) => (
    <dl className="divide-y divide-gray-100">
      {entries.map(([label, count]) => (
        <div key={label} className="flex justify-between gap-3 py-2">
          <dt className="break-words min-w-0">{label}</dt>
          <dd className="shrink-0 tabular-nums font-semibold">
            {count}{denominator !== undefined && denominator > 0 && ' (' + Math.round(100 * count / denominator) + '%)'}
          </dd>
        </div>
      ))}
    </dl>
  );
  const card = (id: string, label: string, description: string) => (
    <button key={id} type="button" onClick={() => setOpened(id)} aria-haspopup="dialog"
      className="min-w-0 rounded-lg border border-gray-200 bg-gray-50 p-4 text-left hover:border-emerald-500 focus-visible:outline-emerald-600">
      <span className="block font-semibold text-gray-900 break-words">{label}</span>
      <span className="mt-1 block text-sm text-gray-600">{description}</span>
      <span className="mt-2 block text-sm font-medium text-emerald-700">Ver desglose</span>
    </button>
  );

  return (
    <section className="rounded-xl border border-gray-100 bg-white p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <h3 className="text-lg font-semibold text-gray-800">Desgloses del evento</h3>
        {schedules.length > 0 && (
          <label className="min-w-0 w-full sm:w-auto text-sm text-gray-700">
            Fecha u horario
            <select value={scope} onChange={e => setScope(e.target.value)}
              className="mt-1 block w-full max-w-full rounded-lg border border-gray-300 bg-white px-3 py-2">
              <option value="">Todo el evento</option>
              <optgroup label="Fechas">
                {days.map(day => <option key={day} value={'dia:' + day}>{day}</option>)}
              </optgroup>
              <optgroup label="Horarios">
                {schedules.map(s => <option key={s.id} value={s.id}>{dateLabel(s)} · {s.label || s.scheduleName}</option>)}
              </optgroup>
            </select>
          </label>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {card('dieta', 'Restricciones alimentarias', dietTotal + ' personas con requerimientos registrados')}
        {showAge && card('edad', 'Edad de invitados', (guests.size - (ageCounts.get('Sin edad registrada') ?? 0)) + ' de ' + guests.size + ' invitados con edad')}
        {questions.map(q => card('pregunta:' + q.key, q.label, (q.totals.yes + q.totals.no) + ' de ' + participants.size + ' titulares respondieron'))}
      </div>

      <dialog ref={dialog} aria-labelledby={titleId} onClose={() => setOpened(null)}
        className="m-auto max-h-[92dvh] w-[calc(100%_-_1rem)] max-w-xl overflow-auto rounded-xl bg-white p-4 text-gray-800 shadow-xl backdrop:bg-black/50 sm:p-6">
        <header className="mb-4 flex items-start justify-between gap-4">
          <h4 id={titleId} className="min-w-0 break-words text-lg font-semibold">{title}</h4>
          <form method="dialog"><button className="rounded border px-3 py-1 text-sm">Cerrar</button></form>
        </header>
        {opened === 'dieta' && (diets.size ? (
          <div className="space-y-2">
            {Array.from(diets, ([label, entries]) => (
              <details key={label} className="rounded-lg border border-gray-200 p-3">
                <summary className="cursor-pointer break-words font-medium">{label} · {entries.length}</summary>
                <p className="mt-2 text-sm text-gray-600">{entries.filter(p => !p.guest).length} titulares · {entries.filter(p => p.guest).length} invitados</p>
                <ul className="mt-2 divide-y divide-gray-100 text-sm">
                  {entries.map((person, index) => (
                    <li key={index} className="break-words py-1">
                      {person.name} ({person.guest ? 'Invitado' : 'Titular'}){person.detail && ' · ' + person.detail}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </div>
        ) : <p>No hay requerimientos alimentarios registrados para esta selección.</p>)}
        {opened === 'edad' && countRows(Array.from(ageCounts))}
        {question && (
          <>
            {countRows([['Sí', question.totals.yes], ['No', question.totals.no], ['Sin respuesta', question.totals.missing]], participants.size)}
            {question.choices.size > 0 && (
              <div className="mt-4 border-t pt-3">
                <h5 className="font-semibold">{question.selectLabel || 'Opciones registradas'}</h5>
                {question.multiple && <p className="text-sm text-gray-600">Una persona puede figurar en varias opciones.</p>}
                {countRows(Array.from(question.choices))}
                {question.totals.missingOption > 0 && <p className="text-sm">{question.totals.missingOption} respondieron Sí sin elegir una opción.</p>}
              </div>
            )}
          </>
        )}
      </dialog>
    </section>
  );
}
