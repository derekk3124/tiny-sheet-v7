import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Err = { e: string };
type Val = number | string | boolean | null | Err;

const isErr = (v: unknown): v is Err => typeof v === 'object' && v !== null && 'e' in v;
const err = (e: string): Err => ({ e });

const EPOCH = Date.UTC(1899, 11, 30) / 86400000;
const SERIAL_MIN = 61;
const SERIAL_MAX = 2958465;

interface Cell {
  ref: string;
  c: number;
  r: number;
  content: string;
  formula: boolean;
  val?: Val;
}

type Node =
  | { k: 'lit'; v: number | string | boolean }
  | { k: 'ref'; c: number; r: number }
  | { k: 'rng'; c1: number; r1: number; c2: number; r2: number }
  | { k: 'name'; v: string }
  | { k: 'un'; op: string; a: Node }
  | { k: 'pct'; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'fn'; name: string; args: Node[] };

const cellCoord = (s: string) => ({ c: s.charCodeAt(0) - 64, r: Number(s.slice(1)) });
const cellKey = (c: number, r: number) => r * 32 + c;

function parseConstant(s: string): Val {
  if (s.startsWith("'")) return s.slice(1);
  if (s === 'TRUE') return true;
  if (s === 'FALSE') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function tokenize(src: string) {
  const re = /\s*(?:(\d+(?:\.\d+)?)|("(?:[^"]|"")*")|(\$?[A-Z]\$?[1-9]\d{0,2}(?::\$?[A-Z]\$?[1-9]\d{0,2})?)(?![A-Za-z0-9_.(])|([A-Za-z_][A-Za-z0-9_.]*)|(<>|<=|>=|[-+*/^&=<>%(),]))/y;
  const out: { t: string; v: any }[] = [];
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new Error('Bad token at ' + i);
    i = re.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'str', v: m[2].slice(1, -1).replaceAll('""', '"') });
    else if (m[3] !== undefined) out.push({ t: 'ref', v: m[3].replaceAll('$', '') });
    else if (m[4] !== undefined) out.push({ t: 'word', v: m[4].toUpperCase() });
    else out.push({ t: 'op', v: m[5] });
  }
  return out;
}

function parseFormula(src: string): Node {
  const ts = tokenize(src);
  let i = 0;
  const isOp = (v: string) => ts[i]?.t === 'op' && ts[i].v === v;
  const bin = (next: () => Node, ops: string[]) => (): Node => {
    let a = next();
    while (ts[i]?.t === 'op' && ops.includes(ts[i].v)) {
      const op = ts[i++].v;
      a = { k: 'bin', op, a, b: next() };
    }
    return a;
  };
  const primary = (): Node => {
    const t = ts[i++];
    if (t.t === 'num' || t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'ref') {
      const [p, q] = (t.v as string).split(':');
      const a = cellCoord(p);
      if (!q) return { k: 'ref', ...a };
      const b = cellCoord(q);
      return { k: 'rng', c1: Math.min(a.c, b.c), r1: Math.min(a.r, b.r), c2: Math.max(a.c, b.c), r2: Math.max(a.r, b.r) };
    }
    if (t.t === 'word') {
      if (isOp('(')) {
        i++;
        const args: Node[] = [];
        if (!isOp(')')) {
          args.push(cmp());
          while (isOp(',')) {
            i++;
            args.push(cmp());
          }
        }
        i++;
        return { k: 'fn', name: t.v, args };
      }
      if (t.v === 'TRUE' || t.v === 'FALSE') return { k: 'lit', v: t.v === 'TRUE' };
      return { k: 'name', v: t.v };
    }
    const e = cmp();
    i++;
    return e;
  };
  const unary = (): Node => (isOp('-') || isOp('+') ? { k: 'un', op: ts[i++].v, a: unary() } : primary());
  const pct = (): Node => {
    let a = unary();
    while (isOp('%')) {
      i++;
      a = { k: 'pct', a };
    }
    return a;
  };
  const pow = bin(pct, ['^']);
  const mul = bin(pow, ['*', '/']);
  const add = bin(mul, ['+', '-']);
  const cat = bin(add, ['&']);
  const cmp = bin(cat, ['=', '<>', '<', '>', '<=', '>=']);
  return cmp();
}

function evaluateWorkbook(text: string): string {
  const cells: Cell[] = [];
  const map = new Map<number, Cell>();
  const asts = new Map<Cell, Node>();

  for (const line of text.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    const ref = line.slice(0, tab);
    const content = line.slice(tab + 1);
    const { c, r } = cellCoord(ref);
    const formula = content.startsWith('=');
    const cell: Cell = { ref, c, r, content, formula, val: formula ? undefined : parseConstant(content) };
    cells.push(cell);
    map.set(cellKey(c, r), cell);
    if (formula) asts.set(cell, parseFormula(content.slice(1)));
  }

  // Static reference graph & cycle detection
  const formulas = cells.filter((c) => c.formula);
  const deps = new Map<Cell, Cell[]>();
  const collectRefs = (n: Node, out: Set<Cell>) => {
    if (n.k === 'ref') {
      const g = map.get(cellKey(n.c, n.r));
      if (g?.formula) out.add(g);
    } else if (n.k === 'rng') {
      for (const g of formulas) if (g.c >= n.c1 && g.c <= n.c2 && g.r >= n.r1 && g.r <= n.r2) out.add(g);
    } else if (n.k === 'bin') {
      collectRefs(n.a, out);
      collectRefs(n.b, out);
    } else if (n.k === 'un' || n.k === 'pct') {
      collectRefs(n.a, out);
    } else if (n.k === 'fn') {
      for (const a of n.args) collectRefs(a, out);
    }
  };
  for (const f of formulas) {
    const out = new Set<Cell>();
    collectRefs(asts.get(f)!, out);
    deps.set(f, [...out]);
  }

  const circular = new Set<Cell>();
  const idx = new Map<Cell, number>();
  const low = new Map<Cell, number>();
  const st: Cell[] = [];
  const on = new Set<Cell>();
  let num = 0;
  const tarjan = (v: Cell) => {
    idx.set(v, num);
    low.set(v, num);
    num++;
    st.push(v);
    on.add(v);
    for (const w of deps.get(v)!) {
      if (!idx.has(w)) {
        tarjan(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: Cell[] = [];
      let w: Cell;
      do {
        w = st.pop()!;
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || deps.get(v)!.includes(v)) for (const x of comp) circular.add(x);
    }
  };
  for (const f of formulas) if (!idx.has(f)) tarjan(f);

  const fin = (x: number): Val => (Number.isFinite(x) ? x : err('#NUM!'));
  const toNum = (v: Val): number | Err => {
    if (typeof v === 'number') return v;
    if (v === null) return 0;
    if (isErr(v)) return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    const m = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(%?)\s*$/.exec(v);
    if (!m) return err('#VALUE!');
    return m[2] ? Number(m[1]) / 100 : Number(m[1]);
  };
  const toText = (v: Val): string | Err => {
    if (typeof v === 'string') return v;
    if (v === null) return '';
    if (isErr(v)) return v;
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    return v === 0 ? '0' : String(Number(v.toPrecision(15)));
  };
  const toBool = (v: Val): boolean | Err => {
    if (typeof v === 'boolean') return v;
    if (isErr(v)) return v;
    if (v === null) return false;
    if (typeof v === 'number') return v !== 0;
    const u = v.toUpperCase();
    return u === 'TRUE' ? true : u === 'FALSE' ? false : err('#VALUE!');
  };
  const rank = (v: Val) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2);
  const order = (a: Val, b: Val): number => {
    if (a === null && b === null) return 0;
    if (a === null) a = typeof b === 'number' ? 0 : typeof b === 'string' ? '' : false;
    else if (b === null) b = typeof a === 'number' ? 0 : typeof a === 'string' ? '' : false;
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra < rb ? -1 : 1;
    if (ra === 1) {
      const la = (a as string).toLowerCase();
      const lb = (b as string).toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    }
    return Number(a) < Number(b) ? -1 : Number(a) > Number(b) ? 1 : 0;
  };
  const cellVal = (c: number, r: number): Val => {
    const x = map.get(cellKey(c, r));
    if (!x) return null;
    if (!x.formula) return x.val!;
    if (circular.has(x)) return err('#CIRC!');
    if (x.val === undefined) {
      const v = ev(asts.get(x)!);
      x.val = v === null ? 0 : v;
    }
    return x.val;
  };
  const rectOf = (n: Node) => (n.k === 'rng' ? n : n.k === 'ref' ? { c1: n.c, r1: n.r, c2: n.c, r2: n.r } : null);
  const cellsOf = (q: { c1: number; r1: number; c2: number; r2: number }) => {
    const out: Val[] = [];
    for (let r = q.r1; r <= q.r2; r++) for (let c = q.c1; c <= q.c2; c++) out.push(cellVal(c, r));
    return out;
  };
  const numbers = (args: Node[]): number[] | Err => {
    const out: number[] = [];
    for (const a of args) {
      const q = rectOf(a);
      if (q) {
        for (const v of cellsOf(q)) {
          if (isErr(v)) return v;
          if (typeof v === 'number') out.push(v);
        }
      } else {
        const v = toNum(ev(a));
        if (isErr(v)) return v;
        out.push(v);
      }
    }
    return out;
  };
  const lookup = (v: Val, list: Val[], t: number): number => {
    let found = -1;
    for (let k = 0; k < list.length; k++) {
      const x = list[k];
      if (x === null || isErr(x) || rank(x) !== rank(v)) continue;
      const o = order(x, v);
      if (t === 0) {
        if (o === 0) return k;
      } else if (t === 1 ? o <= 0 : o >= 0) found = k;
      else break;
    }
    return found;
  };
  const trunc = (v: number | Err) => (isErr(v) ? v : Math.trunc(v));

  const FNS: Record<string, (args: Node[]) => Val> = {
    SUM: (args) => {
      const xs = numbers(args);
      return isErr(xs) ? xs : fin(xs.reduce((s, x) => s + x, 0));
    },
    AVERAGE: (args) => {
      const xs = numbers(args);
      if (isErr(xs)) return xs;
      return xs.length ? fin(xs.reduce((s, x) => s + x, 0) / xs.length) : err('#DIV/0!');
    },
    MIN: (args) => {
      const xs = numbers(args);
      return isErr(xs) ? xs : xs.length ? xs.reduce((m, x) => (x < m ? x : m)) : 0;
    },
    MAX: (args) => {
      const xs = numbers(args);
      return isErr(xs) ? xs : xs.length ? xs.reduce((m, x) => (x > m ? x : m)) : 0;
    },
    COUNT: (args) => {
      let n = 0;
      for (const a of args) {
        const q = rectOf(a);
        if (q) {
          for (const v of cellsOf(q)) if (typeof v === 'number') n++;
        } else {
          const v = ev(a);
          if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && !isErr(toNum(v)))) n++;
        }
      }
      return n;
    },
    IF: (args) => {
      if (args.length < 2 || args.length > 3) return err('#VALUE!');
      const c = toBool(ev(args[0]));
      if (isErr(c)) return c;
      return c ? ev(args[1]) : args.length === 3 ? ev(args[2]) : false;
    },
    VLOOKUP: (args) => {
      if (args.length < 3 || args.length > 4) return err('#VALUE!');
      const v = ev(args[0]);
      if (isErr(v)) return v;
      if (v === null) return err('#N/A');
      const q = rectOf(args[1]);
      if (!q) return err('#VALUE!');
      const col = trunc(toNum(ev(args[2])));
      if (isErr(col)) return col;
      const approx = args.length === 4 ? toBool(ev(args[3])) : true;
      if (isErr(approx)) return approx;
      if (col < 1) return err('#VALUE!');
      if (col > q.c2 - q.c1 + 1) return err('#REF!');
      const k = lookup(v, cellsOf({ c1: q.c1, r1: q.r1, c2: q.c1, r2: q.r2 }), approx ? 1 : 0);
      return k < 0 ? err('#N/A') : cellVal(q.c1 + col - 1, q.r1 + k);
    },
    INDEX: (args) => {
      if (args.length < 2 || args.length > 3) return err('#VALUE!');
      const q = rectOf(args[0]);
      if (!q) return err('#VALUE!');
      let row = trunc(toNum(ev(args[1])));
      if (isErr(row)) return row;
      let col: number | Err = 1;
      if (args.length === 3) {
        col = trunc(toNum(ev(args[2])));
        if (isErr(col)) return col;
      } else if (q.r1 === q.r2 && q.c2 > q.c1) {
        col = row;
        row = 1;
      }
      if (row < 1 || col < 1) return err('#VALUE!');
      if (row > q.r2 - q.r1 + 1 || col > q.c2 - q.c1 + 1) return err('#REF!');
      return cellVal(q.c1 + col - 1, q.r1 + row - 1);
    },
    MATCH: (args) => {
      if (args.length < 2 || args.length > 3) return err('#VALUE!');
      const v = ev(args[0]);
      if (isErr(v)) return v;
      if (v === null) return err('#N/A');
      const q = rectOf(args[1]);
      if (!q) return err('#VALUE!');
      let t: number | Err = 1;
      if (args.length === 3) {
        t = trunc(toNum(ev(args[2])));
        if (isErr(t)) return t;
        t = Math.sign(t);
      }
      if (q.r1 !== q.r2 && q.c1 !== q.c2) return err('#N/A');
      const k = lookup(v, cellsOf(q), t);
      return k < 0 ? err('#N/A') : k + 1;
    },
    CONCAT: (args) => {
      let s = '';
      for (const a of args) {
        const q = rectOf(a);
        for (const v of q ? cellsOf(q) : [ev(a)]) {
          const t = toText(v);
          if (isErr(t)) return t;
          s += t;
        }
      }
      return s;
    },
    LEFT: (args) => side(args, true),
    RIGHT: (args) => side(args, false),
    LEN: (args) => {
      if (args.length !== 1) return err('#VALUE!');
      const t = toText(ev(args[0]));
      return isErr(t) ? t : t.length;
    },
    DATE: (args) => {
      if (args.length !== 3) return err('#VALUE!');
      const y = trunc(toNum(ev(args[0])));
      if (isErr(y)) return y;
      const m = trunc(toNum(ev(args[1])));
      if (isErr(m)) return m;
      const d = trunc(toNum(ev(args[2])));
      if (isErr(d)) return d;
      if (y < 1900 || y > 9999) return err('#NUM!');
      const serial = Math.round(Date.UTC(y, m - 1, d) / 86400000 - EPOCH);
      return serial < SERIAL_MIN || serial > SERIAL_MAX ? err('#NUM!') : serial;
    },
    YEAR: (args) => datePart(args, 0),
    MONTH: (args) => datePart(args, 1),
    DAY: (args) => datePart(args, 2),
  };

  function side(args: Node[], left: boolean): Val {
    if (args.length < 1 || args.length > 2) return err('#VALUE!');
    const t = toText(ev(args[0]));
    if (isErr(t)) return t;
    const n = args.length === 2 ? trunc(toNum(ev(args[1]))) : 1;
    if (isErr(n)) return n;
    if (n < 0) return err('#VALUE!');
    return left ? t.slice(0, n) : n === 0 ? '' : t.slice(-n);
  }

  function datePart(args: Node[], k: number): Val {
    if (args.length !== 1) return err('#VALUE!');
    const n = toNum(ev(args[0]));
    if (isErr(n)) return n;
    const f = Math.floor(n);
    if (f < SERIAL_MIN || f > SERIAL_MAX) return err('#NUM!');
    const dt = new Date((f + EPOCH) * 86400000);
    return k === 0 ? dt.getUTCFullYear() : k === 1 ? dt.getUTCMonth() + 1 : dt.getUTCDate();
  }

  function ev(n: Node): Val {
    if (n.k === 'lit') return n.v;
    if (n.k === 'ref') return cellVal(n.c, n.r);
    if (n.k === 'rng') return err('#VALUE!');
    if (n.k === 'name') return err('#NAME?');
    if (n.k === 'un') {
      const v = ev(n.a);
      if (n.op === '+') return v;
      const x = toNum(v);
      return isErr(x) ? x : x === 0 ? 0 : -x;
    }
    if (n.k === 'pct') {
      const x = toNum(ev(n.a));
      return isErr(x) ? x : x / 100;
    }
    if (n.k === 'fn') {
      const fn = Object.hasOwn(FNS, n.name) ? FNS[n.name] : undefined;
      return fn ? fn(n.args) : err('#NAME?');
    }
    const a = ev(n.a);
    const b = ev(n.b);
    if (n.op === '&') {
      const s = toText(a);
      if (isErr(s)) return s;
      const t = toText(b);
      return isErr(t) ? t : s + t;
    }
    if (['=', '<>', '<', '>', '<=', '>='].includes(n.op)) {
      if (isErr(a)) return a;
      if (isErr(b)) return b;
      const o = order(a, b);
      return n.op === '=' ? o === 0 : n.op === '<>' ? o !== 0 : n.op === '<' ? o < 0 : n.op === '>' ? o > 0 : n.op === '<=' ? o <= 0 : o >= 0;
    }
    const x = toNum(a);
    if (isErr(x)) return x;
    const y = toNum(b);
    if (isErr(y)) return y;
    if (n.op === '+') return fin(x + y);
    if (n.op === '-') return fin(x - y);
    if (n.op === '*') return fin(x * y);
    if (n.op === '/') return y === 0 ? err('#DIV/0!') : fin(x / y);
    if (x === 0 && y === 0) return err('#NUM!');
    if (x === 0 && y < 0) return err('#DIV/0!');
    const p = Math.pow(x, y);
    return Number.isNaN(p) ? err('#NUM!') : fin(p);
  }

  const fmt = (v: Val): string => {
    if (isErr(v)) return v.e;
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'string') return JSON.stringify(v);
    if (v === null) return '0';
    return String(v === 0 ? 0 : v);
  };

  return formulas.map((f) => `${f.ref}\t${fmt(cellVal(f.c, f.r))}\n`).join('');
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const wb = readFileSync(join(I, id, 'workbook.txt'), 'utf8');
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'values.txt'), evaluateWorkbook(wb));
}
