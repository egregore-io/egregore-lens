"""Static checks for blocking calls on Lens request/async paths. Reads a JSON path list."""
import ast
import json
import pathlib
import sys

BLOCKING = {
    'time.sleep', 'os.system', 'os.popen', 'open', 'builtins.open', 'io.open',
    'sqlite3.connect', 'urllib.request.urlopen', 'urllib.request.urlretrieve',
    'socket.create_connection', 'subprocess.run', 'subprocess.Popen', 'subprocess.call',
    'subprocess.check_call', 'subprocess.check_output', 'os.listdir', 'os.scandir',
    'shutil.copy', 'shutil.copyfile', 'shutil.copytree', 'shutil.rmtree',
}
for mod in ('requests', 'httpx'):
    BLOCKING.update(f'{mod}.{verb}' for verb in ('get', 'put', 'post', 'request', 'patch', 'delete', 'head'))


class Scan(ast.NodeVisitor):
    def __init__(self, path):
        self.path = path
        self.aliases = {}
        self.active = False
        self.scope = []

    def visit_Import(self, node):
        for name in node.names:
            if name.asname:
                self.aliases[name.asname] = name.name

    def visit_ImportFrom(self, node):
        for name in node.names:
            self.aliases[name.asname or name.name] = f'{node.module}.{name.name}'

    def visit_FunctionDef(self, node):
        outer = self.active
        self.scope.append(node.name)
        self.active = (isinstance(node, ast.AsyncFunctionDef)
                       or node.name.startswith(('handle_', 'do_GET', 'do_POST'))
                       or any(ast.unparse(d).split('(')[0].split('.')[-1] in
                              ('command', 'handler', 'route', 'get', 'post', 'put', 'delete')
                              for d in node.decorator_list))
        for stmt in node.body:
            self.visit(stmt)
        self.scope.pop()
        self.active = outer

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Lambda(self, node):
        # Offloaded callbacks (asyncio.to_thread, run_in_executor) are not inline calls.
        pass

    def visit_Call(self, node):
        if self.active:
            name = ast.unparse(node.func)
            first, sep, rest = name.partition('.')
            name = self.aliases.get(first, first) + sep + rest
            method = name.split('.')[-1]
            if (name in BLOCKING or method in ('read_text', 'write_text', 'read_bytes', 'write_bytes')
                    or method in ('execute', 'executemany', 'executescript', 'fetchall', 'fetchone', 'commit')
                    and any(hint in name.lower() for hint in ('conn', 'db.', 'cur.', 'cursor', 'sqlite'))):
                print(json.dumps([self.path, node.lineno, 'python-blocking', method,
                                  '.'.join(self.scope), ast.dump(node)]))
        self.generic_visit(node)


for path in json.load(sys.stdin):
    Scan(path).visit(ast.parse(pathlib.Path(path).read_bytes(), filename=path))
