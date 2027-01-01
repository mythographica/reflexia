from unittest.mock import patch
import json
import subprocess
from run_bridge import run_bridge_loop

seats = {'astra', 'went', 'kimi', 'reflexia'}
craft_seats = {'astra', 'went', 'viktor'}


class End(Exception):
    pass


class Fixture:
    def __init__(self):
        self.offset = 0
        self.answers = []
        self.script = [
            b'**astra:** @craft {"op":"lineage"}\n',  # backlog: must be skipped
            b'',
            (b'**astra:** @craft {"op":"define","name":"Cat","fields":{"lives":{"$arg":0},"sound":{"$lit":"meow"}}}\n'
             b'**astra:** @craft {"op":"new","type":"Root.Cat","id":"mew","parentId":"root","args":[9]}\n'
             b'**astra:** @craft {"op":"inspect","id":"mew"}\n'
             b'**went:** @craft {"op":"lineage"}\n'
             b'**reflexia:** @craft {"op":"lineage"}\n'
             b'**kimi:** @craft {"op":"lineage"}\n'
             b'**went:** @craft {broken json\n'
             b'**went:** @reflexia Status\n'),
        ]

    def exchange(self, message=None):
        if message is not None:
            self.answers.append(message)
            return
        cur = self.offset
        self.offset += 1
        if cur < len(self.script):
            return self.script[cur]
        raise End()


chat = Fixture()
with subprocess.Popen(['node', 'room.js'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as child:
    try:
        with patch('run_bridge.time.sleep'):
            run_bridge_loop(chat, child, seats, craft_seats)
    except End:
        pass
    finally:
        child.stdin.close()

craft_answers = [a for a in chat.answers if a.startswith('Craft | ')]
print('craft answers:', len(craft_answers))
for a in craft_answers:
    print(a)
assert len(craft_answers) == 5, craft_answers
first = json.loads(craft_answers[0][len('Craft | '):])
assert first['ok'] and first['defined'] == 'Root.Cat', first
second = json.loads(craft_answers[1][len('Craft | '):])
assert second['ok'] and second['fields'] == {'lives': 9, 'sound': 'meow'}, second
third = json.loads(craft_answers[2][len('Craft | '):])
assert third['ok'] and third['chain'][0]['constructor'] == 'Cat', third
fourth = json.loads(craft_answers[3][len('Craft | '):])
assert fourth['ok'] and len(fourth['types']) == 2, fourth
fifth = json.loads(craft_answers[4][len('Craft | '):])
assert fifth['ok'] is False, fifth
assert any('ready' in a for a in chat.answers if not a.startswith('Craft | ')), chat.answers
print('ALL BRIDGE + CRAFT INTEGRATION ASSERTIONS PASSED')
