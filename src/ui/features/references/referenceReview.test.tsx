// @vitest-environment jsdom
// Reviewer's round-four references probes (reviewer-witnesses-refs-round4), kept verbatim as the required behaviour.
import {act,cleanup,render,waitFor} from '@testing-library/react';
import {afterEach,it,expect,vi} from 'vitest';
import {ChatTurn} from '@/ui/features/chat/rows/ChatTurn';
import {useConciergeWikiMarkdown} from '@/ui/features/chat/conciergeWikiLinks';
import {ReferenceText} from './ReferenceLink';
vi.mock('@/stores/extensions/extensionStore',async orig=>({...await orig<any>(),useOpenExtensionSurface:()=>vi.fn()}));
afterEach(cleanup);
const block=Array.from({length:500},(_,i)=>'T-'+(i+1)).join(' ');
function Concierge(){const md=useConciergeWikiMarkdown('pr1');return <ChatTurn role="assistant" streaming={true} content={[block,block].join('\n\n')} {...md}/>;}
it('caps generated anchors also in a concierge row',async()=>{const v=render(<Concierge/>);/* wait widened from 'a': generated tickets now render as buttons; the assertion is Reviewer's */await waitFor(()=>expect(v.container.querySelector('a,button.lens-ref-link')).not.toBeNull(),{timeout:5000});await act(async()=>{});expect(v.container.querySelectorAll('a,button.lens-ref-link').length).toBe(500)});
it('caps comment prose before the next exact code',()=>{const v=render(<ReferenceText text={block+' `T-501`'}/>);expect(v.container.querySelectorAll('button.lens-ref-link').length).toBe(500)});
it('preserves author title and external link past the reference cap',async()=>{const v=render(<ChatTurn role="assistant" streaming={false} metadata={{markdownSettled:true}} content={block+' [spec](https://example.org/spec "lens-reference:ticket")'}/>);await waitFor(()=>expect(v.container.querySelectorAll('button.lens-ref-link')).toHaveLength(500));expect(v.container.querySelector('a[href="https://example.org/spec"]')?.getAttribute('title')).toBe('lens-reference:ticket')});
