jest.mock('@/utils/apiClient',()=>({__esModule:true,default:{get:jest.fn()}}));
jest.mock('@/utils/generateReport',()=>({downloadEventAccreditedReport:jest.fn().mockResolvedValue(undefined)}));
jest.mock('@/components/ui/Toast',()=>({showToast:{error:jest.fn()}}));
jest.mock('recharts',()=>Object.fromEntries(['BarChart','Bar','XAxis','YAxis','CartesianGrid','Tooltip','Legend','ResponsiveContainer','LineChart','Line'].map(key=>[key,key])));
import React from 'react';
import EventReport from '../EventReport';
import EventReportBreakdowns from '../EventReportBreakdowns';
import apiClient from '@/utils/apiClient';
import { downloadEventAccreditedReport } from '@/utils/generateReport';
import { showToast } from '@/components/ui/Toast';
const nodes=(tree:any):any[]=>Array.isArray(tree)?tree.flatMap(nodes):tree&&typeof tree==='object'?[tree,...nodes(tree.props?.children)]:[];
const text=(tree:any):string=>Array.isArray(tree)?tree.map(text).join(''):tree==null||typeof tree==='boolean'?'':typeof tree==='object'?text(tree.props?.children):String(tree);
describe('Pantalla Reportes: descarga nueva y actualización',()=>{
  let state:any[],cursor:number,effects:any[];
  const data={eventInfo:{name:'Escondida'},participantStats:{totalRegistered:5,totalAccredited:5,registered:1,registeredGuests:4,accredited:1,accreditedGuests:4},scheduleStats:[],awardStats:{assigned:0,delivered:0}};
  const render=()=>{cursor=0;return EventReport({eventId:'e'});};
  beforeEach(()=>{
    jest.clearAllMocks();state=[data,[],false,null,false,null,false];effects=[];
    jest.spyOn(React,'useState').mockImplementation((()=>{const index=cursor++;return [state[index],(next:any)=>state[index]=typeof next==='function'?next(state[index]):next];}) as any);
    jest.spyOn(React,'useEffect').mockImplementation(effect=>{effects.push(effect);});
    (apiClient.get as jest.Mock).mockImplementation(async url=>url.includes('/export')?[]:data);
  });
  afterEach(()=>{jest.restoreAllMocks();jest.useRealTimers();});
  test('el botón descarga del servidor aunque no se haya cargado el padrón de dietas',async()=>{
    const button=nodes(render()).find(n=>n.type==='button'&&text(n).includes('Descargar acreditados'));
    expect(button.props.disabled).toBe(false);
    await button.props.onClick();
    expect(downloadEventAccreditedReport).toHaveBeenCalledWith('e','Escondida');
    expect(state[4]).toBe(false);
  });
  test('cuenta como precargados solo a los titulares sin horario inscrito', () => {
    state[1] = null;
    const count = () => text(nodes(render()).find(n => n.type === 'p' && n.props.className?.startsWith('text-3xl')));
    expect(count()).toBe('—');
    state[1] = [
      { schedules: [] },
      { schedules: [{ id: 'a' }] },
      { schedules: [{ id: 'a' }, { id: 'b' }] },
      { schedules: [], guests: [{ id: 'invitado' }] },
    ];
    expect(count()).toBe('2');
    expect(text(render())).not.toContain('Línea de tiempo de acreditaciones');
  });

  test('informa fallos de descarga y permite reintentar',async()=>{
    (downloadEventAccreditedReport as jest.Mock).mockRejectedValueOnce(new Error('red'));
    await nodes(render()).find(n=>n.type==='button'&&text(n).includes('Descargar acreditados')).props.onClick();
    expect(showToast.error).toHaveBeenCalled();expect(state[4]).toBe(false);
  });
  test('recarga periódicamente y deja de consultar al salir',async()=>{
    jest.useFakeTimers();render();const cleanup=effects[0]();
    await Promise.resolve();await Promise.resolve();await Promise.resolve();
    expect((apiClient.get as jest.Mock).mock.calls.filter(([url])=>url.includes('/api/reports/'))).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(20000);
    expect((apiClient.get as jest.Mock).mock.calls.filter(([url])=>url.includes('/api/reports/'))).toHaveLength(2);
    expect((apiClient.get as jest.Mock).mock.calls.filter(([url])=>url.includes('/export'))).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(40000);
    expect((apiClient.get as jest.Mock).mock.calls.filter(([url])=>url.includes('/export'))).toHaveLength(2);
    expect((apiClient.get as jest.Mock).mock.calls.filter(([url])=>url.includes('/api/reports/'))).toHaveLength(4);
    cleanup();await jest.advanceTimersByTimeAsync(20000);
    expect((apiClient.get as jest.Mock).mock.calls.filter(([url])=>url.includes('/api/reports/'))).toHaveLength(4);
  });
  test('oculta los desgloses si falla la primera carga del padrón', async () => {
    jest.useFakeTimers();
    (apiClient.get as jest.Mock).mockImplementation(async url => {
      if (url.includes('/export')) throw new Error('red');
      return data;
    });
    render();
    const cleanup = effects[0]();
    await jest.advanceTimersByTimeAsync(0);
    const tree = render();
    expect(text(tree)).toContain('No se pudieron actualizar los desgloses');
    expect(nodes(tree).some(n => n.type === EventReportBreakdowns)).toBe(false);
    cleanup();
  });

  test('un fallo del padrón avisa y conserva la última dieta cargada',async()=>{
    jest.useFakeTimers();
    const people=[{firstName:'Ana',dietaryPreference:'VEGETARIAN'}];
    (apiClient.get as jest.Mock).mockImplementation(async url=>url.includes('/export')?people:data);
    render();const cleanup=effects[0]();await jest.advanceTimersByTimeAsync(0);
    expect(state[1]).toEqual(people);
    (apiClient.get as jest.Mock).mockImplementation(async url=>{if(url.includes('/export'))throw Error('red');return data;});
    await jest.advanceTimersByTimeAsync(60000);
    expect(state[1]).toEqual(people);expect(state[6]).toBe(true);
    expect(text(render())).toContain('No se pudieron actualizar los desgloses');
    (apiClient.get as jest.Mock).mockImplementation(async url=>url.includes('/export')?[]:data);
    await jest.advanceTimersByTimeAsync(20000);expect(state[6]).toBe(false);
    cleanup();
  });
});
