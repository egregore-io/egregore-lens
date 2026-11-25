// @vitest-environment jsdom
// Bravo's round-five references probes (bravo-witnesses-refs-round5), verbatim.
import {expect,test,afterEach,vi} from 'vitest';
import {act,render,cleanup} from '@testing-library/react';
import {useLayoutEffect} from 'react';
import MD from './ui/features/chat/rendering/StreamdownMarkdown';
import {ReferenceText} from './ui/features/references/ReferenceLink';
import {useConciergeWikiMarkdown} from './ui/features/chat/conciergeWikiLinks';
import {LensRuntimeProvider} from './runtime/LensRuntimeProvider';
import {createTestRuntime} from './runtime/implementations/testRuntime';
vi.mock('@/stores/extensions/extensionStore',()=>({useOpenExtensionSurface:()=>()=>{}}));
afterEach(cleanup);
function Concierge({text}:{text:string}) {return <MD content={text} components={useConciergeWikiMarkdown('p').assistantMarkdownComponents}/>;}
test('the real concierge preserves an authored title',async()=>{const v=render(<Concierge text={'[spec](https://example.org/spec "lens-reference:ticket")'}/>);await act(async()=>{});expect(v.container.querySelector('a')?.title).toBe('lens-reference:ticket')});
/* Owner 2026-11-25 ("parser gets the links wrong if it has back ticks"): a ticket inside a longer backticked span links, inside the code. */test('a ticket inside a longer backticked comment span links, still code',()=>{const v=render(<ReferenceText text={'`see T-3 now`'}/>);const b=v.container.querySelectorAll('button');expect(b).toHaveLength(1);expect(b[0].textContent).toBe('T-3');expect(b[0].closest('code')?.textContent).toBe('see T-3 now')});
test('a streamed reference-style author link never opens a ticket action inside its label',async()=>{const v=render(<MD content={'Read [`T-25`][ref].\n\n[ref]: https://example.org/read'}/>);await act(async()=>{});expect(v.container.querySelectorAll('button.lens-ref-link')).toHaveLength(0)});
test('the first commit under a replacement runtime never exposes the retired path',async()=>{
const make=(home:string)=>createTestRuntime({workspace:{getUserHomePath:async()=>home} as any});
const a=make('/home/one'),b=make('/home/two');let seen:string|null=null;
function Observe({runtime}:{runtime:typeof a}){useLayoutEffect(()=>{if(runtime===b)seen=document.querySelector('a code')?.closest('a')?.getAttribute('href')??null},[runtime]);return <Concierge text={'`~/item.md`'}/>;}
const wrap=(runtime:typeof a)=><LensRuntimeProvider runtime={runtime}><Observe runtime={runtime}/></LensRuntimeProvider>;
/* The ~/ shorthand is back (Owner 2026-11-25): ~/item.md opens under the DRAWING runtime's home; the probe's point stands: the first commit under b never shows a's path. */const v=render(wrap(a));await act(async()=>{});expect(v.container.querySelector('a')?.getAttribute('href')).toBe('/home/one/item.md');v.rerender(wrap(b));await act(async()=>{});expect(seen).not.toBe('/home/one/item.md');expect(v.container.querySelector('a')?.getAttribute('href')).toBe('/home/two/item.md');
});
