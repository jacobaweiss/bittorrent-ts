# Runs a command in a real pseudo-terminal, for checking that the dashboard
# gives the terminal back as it found it. Node can't open a pty without a
# native module, so this is Python's standard library.
#
# Usage: python3 -I run-in-pty.py '<steps json>' command [args...]
# Steps: [[seconds to wait, "keys to type" or "!SIGTERM"], ...]
# Prints one JSON object: exit code, output, and whether the terminal's
# settings after the command are the same as before it.
import json, os, pty, select, signal, struct, subprocess, sys, termios, time, fcntl

steps = json.loads(sys.argv[1])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
before = termios.tcgetattr(slave)
child = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)

output = b''
def read_for(seconds):
    global output
    deadline = time.time() + seconds
    while True:
        left = deadline - time.time()
        if left <= 0:
            return
        ready, _, _ = select.select([master], [], [], min(left, 0.1))
        if ready:
            try:
                output += os.read(master, 65536)
            except OSError:
                return
        elif child.poll() is not None:
            return

for wait, data in steps:
    read_for(wait)
    if child.poll() is not None:
        break
    if data.startswith('!'):
        child.send_signal(getattr(signal, data[1:]))
    else:
        os.write(master, data.encode())

deadline = time.time() + 20
while child.poll() is None and time.time() < deadline:
    read_for(0.2)
if child.poll() is None:
    child.kill()
read_for(0.3)
after = termios.tcgetattr(slave)
print(json.dumps({'code': child.wait(), 'restored': before == after, 'output': output.decode('utf-8', 'replace')}))
