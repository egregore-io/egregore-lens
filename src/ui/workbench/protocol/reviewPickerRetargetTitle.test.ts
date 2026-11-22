import {expect,it} from 'vitest';
import {convertSurface,createDefaultLayout,createIdFactory,openSurface} from './layoutReducer';
import {panePickerOpenInput,type PanePickerContribution} from './panePickerContribution';
const entry=(title:string,target:string):PanePickerContribution=>({id:`plugin:lens.test:${target}`,owner:'plugin:lens.test',title,open:{surfaceId:'viewer',defaultRegion:'right',params:{target}}});
it('retargeting through another declared picker entry must not retain the old subject title',()=>{
 const ids=createIdFactory();
 const a=openSurface(createDefaultLayout(ids),panePickerOpenInput(entry('Alice','alice')),ids);
 const picker=openSurface(a.state,{kind:'picker',title:'New pane',placement:'tab',regionAffinity:'right'},ids);
 const b=convertSurface(picker.state,picker.surfaceId,panePickerOpenInput(entry('Bravo','bravo')),ids);
 expect(b.surfaceId).toBe(a.surfaceId);
 expect(b.state.surfaces[b.surfaceId].params).toEqual({target:'bravo'});
 expect(b.state.surfaces[b.surfaceId].title).toBe('Bravo');
});
it('different chat bindings remain separate panes with their requested titles',()=>{
 const ids=createIdFactory();
 const input=(title:string)=>({...panePickerOpenInput(entry(title,title)),chatBinding:{resolverId:'test.resolver',target:{agent:title}}});
 const a=openSurface(createDefaultLayout(ids),input('Alice'),ids);
 const picker=openSurface(a.state,{kind:'picker',title:'New pane',placement:'tab',regionAffinity:'right'},ids);
 const b=convertSurface(picker.state,picker.surfaceId,input('Bravo'),ids);
 expect(b.surfaceId).not.toBe(a.surfaceId);
 expect(b.state.surfaces[b.surfaceId].title).toBe('Bravo');
 expect(b.state.surfaces[a.surfaceId].title).toBe('Alice');
});
