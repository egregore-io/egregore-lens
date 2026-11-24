// @vitest-environment jsdom
import { expect,it,vi } from 'vitest';
import {cleanup,fireEvent,render,waitFor} from '@testing-library/react';
import {AssistantMarkdown} from './ui/features/chat/rendering/xmlRenderers';
import {ChatListItemRepliesContext,LIST_ITEM_REPLY_COMPONENTS,ListItemReplyBlock,ListItemReplyScope} from './ui/features/chat/quotes/ListItemReply';
import {listItemMatches} from './ui/features/chat/quotes/listItemSource';
it("probe",async()=>{
for (const body of ['- parent\n  - first\n   - second','- first\r\n- second','<blockquote>\n\n- quoted excerpt\n\n</blockquote>','- parent\n  - child\n\n  Closing instruction','- parent\n\t- child','Intro\n\n- parent\n  - child','- incomplete *text']) {
 const replies={enabled:true,add:vi.fn(),isSelected:()=>false}; const {container}=render(<ChatListItemRepliesContext.Provider value={replies}><ListItemReplyScope messageId="m" visible={body} original={body}><AssistantMarkdown content={body} components={LIST_ITEM_REPLY_COMPONENTS} BlockComponent={ListItemReplyBlock}/></ListItemReplyScope></ChatListItemRepliesContext.Provider>);
 await waitFor(()=>expect(container.querySelector('li')).toBeTruthy());
 container.querySelectorAll('.lens-list-item-reply').forEach(b=>fireEvent.click(b));
 console.log(JSON.stringify([body, !!container.querySelector('blockquote li'),replies.add.mock.calls.map((c:any)=>[c[2].text,listItemMatches(body,c[2])])]));
 cleanup();
}
});
