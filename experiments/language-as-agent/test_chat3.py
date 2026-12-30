"""Simulate the room transport using a real Node room with no secrets or network."""
from unittest.mock import patch
import subprocess
from chat3 import run, commands

seats={'astra','kimi'}
assert not list(commands(b'**astra:** @reflexia process.exit()\n**reflexia:** @reflexia Status\n**other:** @reflexia Begin',seats))
class End(Exception):
    pass
class Fixture:
    offset=0
    answers=[]
    def exchange(self, message=None):
        if message is not None:
            self.answers.append(message)
            return
        self.offset+=1
        if self.offset==1:
            return b'**astra:** @reflexia Begin\n'
        if self.offset==2:
            return b''
        if self.offset==3:
            return b'**astra:** @reflexia Status\n**kimi:** @reflexia Begin\n**astra:** @reflexia Adopt\n**astra:** @reflexia Across maximum [8,3,7,6]\n'
        raise End()

chat=Fixture()
with subprocess.Popen(['node','room.js'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0) as child:
    try:
        with patch('chat3.time.sleep'):
            run(chat,child,seats,None)
    except End:
        pass
    finally:
        child.stdin.close()
assert len(chat.answers)==4 and '"ready"' in chat.answers[0] and chat.answers[-1]=='[8,6]'
print('chat_3 adapter passed')
