// No new synchronous work on the UI/IPC path. Treat unbounded JSON as potentially
// large, even when today's fixture is small. No timing guesses from source length.
const ts = require('typescript');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const root = require('node:path').resolve(__dirname, '..');
const ledger = 'scripts/check-hot-paths.baseline.json';
const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', maxBuffer: 32 << 20});
const digest = s => createHash('sha256').update(s).digest('hex').slice(0, 20);
const format = ts.createPrinter({removeComments:true});
const fsSync = /^(?:readFile|writeFile|readdir|appendFile|exec|execFile|spawn|stat|lstat|realpath|copyFile|rename|mkdir|rm|unlink|open|access|exists|read|write)Sync$/;

function scanJs(file, src) {
  const main = file.startsWith('electron/');
  const ast = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false);
  const found = [], aliases = new Map(), scopes = [];
  function visit(n) {
    const scope = ts.isFunctionLike(n) || ts.isClassDeclaration(n) || ts.isVariableDeclaration(n);
    if (scope && n.name) scopes.push(n.name.getText(ast));
    if ((ts.isImportSpecifier(n) || ts.isBindingElement(n)) && n.propertyName)
      aliases.set(n.name.text, n.propertyName.text);
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const key = callee.name?.text ?? callee.argumentExpression?.text ?? callee.text;
      const method = aliases.get(key) ?? key;
      const receiver = callee.expression?.getText(ast);
      const arg = n.arguments[0];
      let rule;
      if (main && fsSync.test(method)) rule = 'electron-sync';
      else if (method === 'sendSync' || method === 'invokeSync') rule = 'sync-ipc';
      else if (method === 'open' && n.arguments[2]?.kind === ts.SyntaxKind.FalseKeyword) rule = 'sync-xhr';
      else if ((!main || file.includes('preload')) && receiver === 'JSON' &&
        (method === 'parse' || method === 'stringify') && arg &&
        !(ts.isLiteralExpression(arg) && arg.getWidth(ast) < 4096)) rule = 'renderer-json';
      if (rule) found.push([file, ast.getLineAndCharacterOfPosition(n.getStart(ast)).line + 1,
        rule, method, scopes.join('.'), format.printNode(ts.EmitHint.Expression, n, ast)]);
    }
    ts.forEachChild(n, visit);
    if (scope && n.name) scopes.pop();
  }
  visit(ast);
  return found;
}

function scanPy(files) {
  const result = execFileSync('python3', ['-I', 'scripts/check-hot-paths.py'], {
    cwd: root, input: JSON.stringify(files), encoding:'utf8', maxBuffer: 32 << 20,
  });
  return result.trim() ? result.trim().split('\n').map(s => JSON.parse(s)) : [];
}

function scan() {
  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'src', 'plugins', 'electron', 'src-tauri/src-python').split('\0').filter(f => f &&
      !/(?:^|\/)(?:__tests__|tests?|fixtures|__fixtures__|node_modules|dist|vendor|workers)\/|\.(?:test|spec|worker|d)\.|\/(?:test_.*|conftest|.*_test)\.py$/.test(f)
      && fs.existsSync(f));
  const rows = scanPy(files.filter(f => f.endsWith('.py')));
  for (const f of files.filter(f => /\.[cm]?[jt]sx?$/.test(f)))
    rows.push(...scanJs(f, fs.readFileSync(f,'utf8')));
  return rows;
}

// Fingerprint the enclosing symbol + expression, never the line number. Multiset
// subtraction catches duplicates, substitutions and reintroductions after retirement.
function group(rows) {
  const groups = new Map();
  for (const [file, line, rule, method, scope, call] of rows) {
    const key = [file, rule, method, digest(scope + '\0' + call)].join(' ');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(line);
  }
  return groups;
}
function compare(current, baseline) {
  const added = [], retired = [];
  for (const [key, lines] of current)
    for (const line of lines.slice(baseline.get(key)?.length ?? 0)) added.push([key, line]);
  for (const [key, lines] of baseline)
    for (const line of lines.slice(current.get(key)?.length ?? 0)) retired.push([key, line]);
  return {added, retired};
}
function main() {
  process.chdir(root);
  const current = group(scan());
  const base = process.env.HOT_PATH_BASE_REF;
  if (base && !/^0+$/.test(base)) {
    if (!/^[a-f0-9]{40}$/.test(base)) throw Error('Expected full base commit SHA');
    git('cat-file', '-e', base+'^{commit}');
    if (git('ls-tree', base, '--', ledger)) {
      const locked = new Map(Object.entries(JSON.parse(git('show', base+':'+ledger))));
      if (compare(current,locked).added.length) {
        console.error('New findings exceed the base commit allowance.');
        process.exitCode = 1;
      }
    }
  }
  const baseline = new Map(Object.entries(JSON.parse(fs.readFileSync(ledger,'utf8'))));
  const {added, retired} = compare(current, baseline);
  const counts = {};
  for (const [key, lines] of current) {
    const [file,rule,method] = key.split(' ');
    counts[rule] = (counts[rule] ?? 0) + lines.length;
    if (process.argv.includes('--report')) console.log(file + ':' + lines.join(','), rule, method);
  }
  console.log('Hot paths', counts, 'added', added.length, 'retired', retired.length);
  for (const [key, line] of added) {
    const [file, rule, method] = key.split(' ');
    console.error(file+':'+line, rule, method, 'Use async IO or offload bounded work to a worker.');
  }
  if (added.length) process.exitCode = 1;
  else if (retired.length && process.argv.includes('--prune') && !process.exitCode)
    fs.writeFileSync(ledger, JSON.stringify(Object.fromEntries([...current].sort()), null, 2)+'\n');
  else if (retired.length) {
    console.error('Retire resolved findings with node scripts/check-hot-paths.cjs --prune');
    process.exitCode = 1;
  }
}

module.exports = {scanJs, scanPy, group, compare, scan};
if (require.main === module) main();
