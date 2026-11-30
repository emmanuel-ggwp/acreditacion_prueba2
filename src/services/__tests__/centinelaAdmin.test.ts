import {ParticipantService} from '../participantService';
import {Participant,Event,Accreditation,Guest} from '@/models/index';
import {CENTINELA_EVENT_ID as E,CENTINELA_COMPANION_KEY as Q,centinelaAdminCompanionPatch} from '@/utils/centinelaCompanion';
const PID='55555555-5555-4555-a555-555555555555',USER='66666666-6666-4666-a666-666666666666';
const data=(enabled:boolean)=>({[Q]:{label:'¿Asiste con acompañante adulto?',enabled,value:null}});
describe('Centinela: pregunta del adulto desde administración',()=>{
 const service=new ParticipantService();let person:any;
 beforeEach(()=>{
  jest.resetAllMocks();person={id:PID,eventId:E,firstName:'Persona',lastName:'Prueba',guestCount:0,guestLoads:0,guestCompanion:false,customData:{otra:{enabled:true,value:'Bus Norte'}},get:jest.fn(()=>({...person})),update:jest.fn(async patch=>{Object.assign(person,patch);return person;})};
  (Participant.findByPk as jest.Mock).mockResolvedValue(person);
  (Event.findByPk as jest.Mock).mockResolvedValue({id:E,maxGuestsPerParticipant:0});
 });
 test.each([true,false])('guardar respuesta %s actualiza el adulto y conserva otras respuestas',async enabled=>{
  person.guestCount=1;person.guestCompanion=true;
  await service.updateParticipant(PID,{customData:data(enabled)},USER);
  expect(person.guestCount).toBe(enabled?1:0);expect(person.guestCompanion).toBe(enabled);expect(person.guestLoads).toBe(0);
  expect(person.customData.otra.value).toBe('Bus Norte');expect(Accreditation.update).not.toHaveBeenCalled();expect(Accreditation.destroy).not.toHaveBeenCalled();expect(Guest.update).not.toHaveBeenCalled();
 });
 test('crear desde el admin con Sí habilita un adulto aunque el formulario mande los conteos anteriores en cero',async()=>{
  (Participant.findOne as jest.Mock).mockResolvedValue(null);(Participant.create as jest.Mock).mockResolvedValue(person);
  await service.createParticipant({eventId:E,allowedGuests:0,scheduleIds:[],firstName:'Persona',lastName:'Prueba',customData:data(true),guestCount:0,guestCompanion:false,guestLoads:0},USER);
  expect(Participant.create).toHaveBeenCalledWith(expect.objectContaining({customData:data(true),guestCount:1,guestCompanion:true,guestLoads:0}));
 });
 test('si el alta reutiliza un participante, conserva los datos previos y sincroniza esta pregunta',async()=>{
  (Participant.findOne as jest.Mock).mockResolvedValue(person);
  await service.createParticipant({eventId:E,allowedGuests:0,scheduleIds:[],firstName:'Nombre nuevo no aplicado',lastName:'Prueba',customData:data(true)},USER);
  expect(Participant.create).not.toHaveBeenCalled();expect(person.firstName).toBe('Persona');expect(person.customData.otra.value).toBe('Bus Norte');expect(person.guestCount).toBe(1);
 });
 test('conserva guest_loads=1 y habilita al adulto sin tocar la carga con nombre',async()=>{
  person.guestLoads=1;person.guestCount=1;
  await service.updateParticipant(PID,{customData:data(true)},USER);
  expect(person.guestLoads).toBe(1);expect(person.guestCount).toBe(1);expect(person.guestCompanion).toBe(true);
  expect(Guest.update).not.toHaveBeenCalled();expect(Accreditation.update).not.toHaveBeenCalled();
 });
 test('una edición sin esta pregunta no cambia las declaraciones',async()=>{
  await service.updateParticipant(PID,{firstName:'Otro nombre'},USER);
  expect(person.update).toHaveBeenCalledWith({firstName:'Otro nombre'});
 });
 test('el evento real del participante controla el parche, no el eventId enviado',async()=>{
  person.eventId='77777777-7777-4777-a777-777777777777';
  await service.updateParticipant(PID,{eventId:E,customData:data(true)},USER);
  expect(person.guestCount).toBe(0);expect(person.guestCompanion).toBe(false);
 });
 test('no pisa cargas numéricas ni otras cantidades al sincronizar',async()=>{
  person.guestLoads=2;person.guestCount=3;
  await expect(service.updateParticipant(PID,{customData:data(true)},USER)).rejects.toMatchObject({statusCode:422});
  expect(person.update).not.toHaveBeenCalled();expect(person.guestCount).toBe(3);
 });
 test('no interpreta respuestas de texto como booleanas',()=>{
  expect(centinelaAdminCompanionPatch(E,{customData:{[Q]:{enabled:'true'}}})).toEqual({});
 });
});
