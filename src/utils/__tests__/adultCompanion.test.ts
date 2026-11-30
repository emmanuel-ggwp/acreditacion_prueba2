import { ADULT_COMPANIONS_KEY as KEY, adultCompanionEnabled, adultCompanionAnswers, adultCompanionForDate, addAdultCompanionDates, numericGuestsForDateSql, numericGuestsForDate } from '../adultCompanion';
import { guestsConfigSchema } from '../validators/eventSchemas';
describe('Acompañante nativo por fecha',()=>{
 test('es opcional y solo aplica a invitados con nombre',()=>{
  expect(adultCompanionEnabled({})).toBe(false);
  expect(adultCompanionEnabled({guests:{mode:'count',adultCompanionEnabled:true}})).toBe(false);
  expect(adultCompanionEnabled({guests:{mode:'named',adultCompanionEnabled:true}})).toBe(true);
 });
 test('guarda Sí y No por separado sin reemplazar fechas ni preguntas anteriores',()=>{
  const value=addAdultCompanionDates({q:{enabled:true},[KEY]:{a:true}},['a','b'],{a:false,b:false});
  expect(value).toEqual({q:{enabled:true},[KEY]:{a:true,b:false}});
  expect(adultCompanionForDate(value,'a')).toBe(true);
  expect(adultCompanionForDate(value,'b')).toBe(false);
  expect(adultCompanionForDate(value,'c')).toBe(null);
 });
 test('no interpreta cadenas o números como respuestas',()=>{
  expect(adultCompanionAnswers({[KEY]:{a:'false',b:1,c:false}})).toEqual({c:false});
 });
 test('la configuración conserva el mensaje y limita su longitud',()=>{
  const config=guestsConfigSchema.parse({title:'¿Asiste con acompañante?',helpText:'Solo si su pareja no está en la nómina.',adultCompanionEnabled:true});
  expect(config.adultCompanionEnabled).toBe(true);expect(config.helpText).toContain('pareja');
  expect(guestsConfigSchema.safeParse({helpText:'x'.repeat(1501)}).success).toBe(false);
 });
 test('la consulta usa la respuesta de cada fecha y conserva el valor antiguo como fallback',()=>{
  expect(numericGuestsForDateSql('p','ps.schedule_id')).toContain("jsonb_typeof");
  expect(numericGuestsForDateSql('p','ps.schedule_id')).toContain('COALESCE(p.guest_count,0)');
 });
});

const CENTINELA = 'd2da5e1c-affb-4418-8569-e32b16e56deb';
describe('Centinela: un solo adulto por cónyuge seleccionado', () => {
  const person = (extra: any = {}) => ({ eventId: CENTINELA, guestCount: 1, guestLoads: 1, guestCompanion: true, customData: {}, schedules: [{id:'a'},{id:'b'}], guests: [], ...extra });
  test.each(['Conyuge','Cónyuge','Convivient','Conviviente'])('reconoce %s solo en la fecha seleccionada', type => {
    const p = person({ guests: [{guestType:type,schedules:[{id:'a'}]}] });
    expect(numericGuestsForDate(p,'a')).toBe(0); expect(numericGuestsForDate(p,'b')).toBe(1);
    expect(p.guestCount).toBe(1); expect(p.guestLoads).toBe(1);
  });
  test('respeta el legado confirmado, el parentesco, y excluye precargados sin seleccionar', () => {
    expect(numericGuestsForDate(person({guests:[{guestType:'Carga',relationship:'Cónyuge',confirmed:true}]}),'a')).toBe(0);
    expect(numericGuestsForDate(person({guests:[{guestType:'Conyuge',confirmed:false}]}),'a')).toBe(1);
    expect(numericGuestsForDate(person({guests:[{guestType:'Hijo',confirmed:true}]}),'a')).toBe(1);
  });
  test('conserva otros eventos y los adultos numéricos sin cónyuge', () => {
    expect(numericGuestsForDate(person(),'a')).toBe(1);
    expect(numericGuestsForDate(person({eventId:'otro',guests:[{guestType:'Conyuge',confirmed:true}]}),'a')).toBe(1);
    expect(numericGuestsForDate(person({guestCount:3,guests:[{guestType:'Conyuge',confirmed:true}]}),'a')).toBe(2);
  });
  test('la respuesta No no borra una declaración numérica almacenada; la selección evita duplicarla', () => {
    const p=person({customData:{q_tt2xyrl:{enabled:false}},guests:[{guestType:'Conyuge',confirmed:true}]});
    expect(numericGuestsForDate(p,'a')).toBe(0);
    expect(numericGuestsForDate({...p,guests:[]},'a')).toBe(1);
  });
});
