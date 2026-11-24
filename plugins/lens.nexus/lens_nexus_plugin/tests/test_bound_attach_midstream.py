import os, sys
sys.path.insert(0,os.path.join(os.getcwd(),"plugins/lens.nexus"))
import pytest
from lens_nexus_plugin.tests.test_occurrence_identity import frames,feed
from lens_nexus_plugin.tests.test_observe_recorder import _bound_reader,FakeRecorder

@pytest.mark.parametrize("channel",["TEXT","REASONING"])
def test_bound_attach_after_start_is_not_complete(channel):
    r=_bound_reader(FakeRecorder()); r._separate_recording=True
    events=frames(41,"lost prefix and tail",terminal=False)
    for e in events: e["type"]=e["type"].replace("TEXT",channel)
    feed(r,events[2:])
    assert len(r.tail())==1
    assert r.tail()[0]["text"]=="st prefix and tail"
    assert r.tail()[0].get("settled") is not True
