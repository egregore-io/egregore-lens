from lens_nexus_plugin.admin_reads_commands import _proxy_activity
from lens_nexus_plugin.nexus_loops import _validate,merge_preserved_fields
from lens_nexus_plugin.loop_commands import LoopDraft

def test_unassigned():
    route=dict(sessionId='s1',agentId=None,agentName=None,harness='codex',accountRef=None,active=False,witnessed=True,startedAt=None,lastRequestAt=None,requestCount=1,errorCount=0)
    assert _proxy_activity(dict(requestsTotal=1,errorsTotal=0,points=[],routes=[route],proxyStatus='active')) is not None

def test_preset():
    old=dict(time_zone='Asia/Manila',weekdays=['mon','wed'],schedule='Mon, Wed at 09:00')
    draft=LoopDraft(name='Example',kind='reminder',delivery='quiet',schedule='daily',command='Hello').model_dump(exclude_unset=True)
    saved=merge_preserved_fields(_validate(draft),draft,old)
    assert (saved['time_zone'],saved['weekdays'])==(None,None)
