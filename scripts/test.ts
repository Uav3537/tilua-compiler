/**
 * @tilua/compiler tests.
 *
 * Lowering cases compile a fragment and compare the Lua it prints, with the
 * printer's line breaks folded into spaces so a case reads on one line. Every
 * output is parsed back with luau-parser: whatever lowering builds must be
 * valid Luau — and, without a library that says its Lua has more, valid Lua
 * 5.1 too. Luau's own syntax is tested with a library that says so, built
 * here (`LUAU`), as `@tilua-types/luau` is.
 *
 * Bundle cases build a small project on disk. When a Luau interpreter is
 * available — `luau` on the PATH, or the `LUAU` environment variable naming
 * one — each bundle is also run, and what it prints is compared: that is the
 * only way to know a cycle really behaves like ES modules.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { parse as parseLuau, print as printLuau } from "luau-parser"
import { parse as parseTilua, analyzeScopes as analyzeScopesTilua, analyzeTypes as analyzeTypesTilua } from "@tilua/parser"
import { analyzeDependencies, bundle, check as checkFolder, compile, type BundleResult, type CompileResult, type DependencyGraph } from "../src/index.js"
import { lower } from "../src/lower.js"
import { Team } from "../src/parallel.js"
import { mangle } from "../src/mangle.js"
import type { LoadedLowering, LoweringPlugin, LuaSyntax } from "../src/lowering.js"
import * as luau from "../src/luau.js"
import { VLQ_DIGITS } from "../src/linemap.js"
import { shapeOf } from "../src/shape.js"

let passed = 0
let skipped = 0
const failures: string[] = []

function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const b = JSON.stringify(expected)
    if (a === b) { passed++; return }
    failures.push(`${name}\n    expected ${b}\n    actual   ${a}`)
}

const flat = (code: string): string => code.trim().split("\n").join(" ")

/** The record of arrays `typeof` reads, as a single file sets it up. */
const ARRAYS = "local tilua_arrays = setmetatable({}, { __mode = \"k\" }); "
    + "local function tilua_asArray(t) tilua_arrays[t] = true; return t; end;"

/** `code` without the bookkeeping every array costs — the record above, and
 *  `tilua_asArray(...)` around each new one — so that a case reads as what it
 *  is about. The cases under "typeof" look at the bookkeeping itself. */
function unmarked(code: string): string {
    let out = code.replace(ARRAYS + " ", "").replace(ARRAYS, "")
    for (;;) {
        const at = out.indexOf("tilua_asArray(")
        if (at < 0) return out
        const open = at + "tilua_asArray".length
        let depth = 0
        let close = open
        for (; close < out.length; close++) {
            if (out[close] === "(") depth++
            else if (out[close] === ")" && --depth === 0) break
        }
        out = out.slice(0, at) + out.slice(open + 1, close) + out.slice(close + 1)
    }
}

function validLuau(name: string, code: string): void {
    try {
        parseLuau(code)
    } catch (error) {
        failures.push(`${name}\n    output is not valid Luau: ${(error as Error).message}\n${code}`)
    }
}

/** Parsing the output as Luau only proves it is valid *Luau* — a superset, so
 *  a `+=` left in by mistake would sail through. Parsed as Lua 5.1, anything
 *  5.1 has no syntax for is refused, and named. */
function validLua51(name: string, code: string): void {
    try {
        parseLuau(code, { syntax: "lua51" })
    } catch (error) {
        failures.push(`${name}\n    output is not Lua 5.1: ${(error as Error).message}\n${code}`)
    }
}

/** Compile `source` and check its output, on one line. */
async function lowers(name: string, source: string, expected: string): Promise<void> {
    const result = await compile(source)
    if (result.code === undefined) {
        failures.push(`${name}\n    did not compile: ${result.diagnostics.map(d => `${d.line}:${d.column} ${d.message}`).join("; ")}`)
        return
    }
    validLuau(name, result.code)
    validLua51(name, result.code)
    check(name, unmarked(flat(result.code)), expected)
}

/** As `lowers`, with the arrays' bookkeeping left in. */
async function lowersMarked(name: string, source: string, expected: string): Promise<void> {
    const result = await compile(source)
    if (result.code === undefined) {
        failures.push(`${name}\n    did not compile: ${result.diagnostics.map(d => `${d.line}:${d.column} ${d.message}`).join("; ")}`)
        return
    }
    validLuau(name, result.code)
    check(name, flat(result.code), expected)
}

/** Everything Luau writes beyond Lua 5.1, as `@tilua-types/luau` says it. */
const LUAU_SYNTAX: LuaSyntax[] = [
    "compoundAssignment", "continue", "ifExpression", "floorDivision", "iteration", "attributes", "numberLiterals", "requireByPath",
]
const LUAU_LOWERING: LoadedLowering = { plugin: { syntax: LUAU_SYNTAX }, from: "luau" }

/** A type library like `@tilua-types/luau`: no types, and the syntax. A
 *  config names it by its path — `{ types: [LUAU] }`. */
const LUAU = (() => {
    const folder = mkdtempSync(join(tmpdir(), "tilua-luau-"))
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "luau-syntax", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(folder, "index.d.tilua"), "")
    writeFileSync(join(folder, "lowering.mjs"), `export default { syntax: ${JSON.stringify(LUAU_SYNTAX)} }\n`)
    return folder
})()

/** A library with a `sourceMap` option, as `@tilua-types/roblox` has. */
const SOURCEMAP = (() => {
    const folder = mkdtempSync(join(tmpdir(), "tilua-sourcemap-"))
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "map", tilua: { types: "index.d.tilua", options: { sourceMap: { type: "string" } } } }))
    writeFileSync(join(folder, "index.d.tilua"), "")
    return folder
})()

/** As `lowers`, for Luau: with a library that says its Lua has Luau's syntax. */
async function lowersLuau(name: string, source: string, expected: string): Promise<void> {
    const result = await compile(source, { types: [LUAU] })
    if (result.code === undefined) {
        failures.push(`${name}\n    did not compile: ${result.diagnostics.map(d => `${d.line}:${d.column} ${d.message}`).join("; ")}`)
        return
    }
    validLuau(name, result.code)
    check(name, unmarked(flat(result.code)), expected)
}

/** Lower `source` and check its output, on one line — as `lowers`, and the
 *  output must also be Lua 5.1, which it is without a library saying more. */
function lowers51(name: string, source: string, expected: string): void {
    const program = parseTilua(source)
    const scopes = analyzeScopesTilua(program)
    const result = lower(program, scopes, { types: analyzeTypesTilua(program, scopes, { diagnostics: false }) })
    if (result.diagnostics.length) {
        failures.push(`${name}\n    did not lower: ${result.diagnostics.map(d => d.message).join("; ")}`)
        return
    }
    const code = printLuau(luau.program(result.statements))
    validLuau(name, code)
    validLua51(name, code)
    check(name, unmarked(flat(code)), expected)
}

/** Lowering refuses `source`, saying `reason`. */
function refuses51(name: string, source: string, reason: string): void {
    const program = parseTilua(source)
    const result = lower(program, analyzeScopesTilua(program), {})
    check(name, result.diagnostics.map(d => d.message.includes(reason)), [true])
}

// --- declarations ---------------------------------------------------------------
await lowers("const and let are local", "const a = 1\nlet b = 2", "local a = 1; local b = 2;")
await lowers("a declaration without a value", "let x", "local x;")
await lowers("types are dropped", "type P = { x: number }\ndeclare game: unknown\nconst n: number = 1 as number", "local n = 1;")
await lowers("satisfies and as const are dropped", "const t = { a: 1 } satisfies { a: number }\nconst u = [1] as const", "local t = { a = 1 }; local u = { 1 };")
// --- Lua 5.1's syntax, the default ---------------------------------------------
// What the compiler writes runs on Lua 5.1 to 5.4, LuaJIT and Luau: 5.1 has
// none of Luau's additions, and no `goto` to lower `continue` to.
{
    lowers51("lua51: compound assignment expands", "let a = 1\na += 2", "local a = 1; a = a + (2);")
    lowers51("lua51: concat assignment expands", "let s = \"a\"\ns += \"b\"", "local s = \"a\"; s = s .. (\"b\");")
    // `t[next()] += 1` must not advance twice: object and key are read once.
    lowers51("lua51: a compound assignment reads its target once",
        "const t = [1]\nlet i = 1\nt[i] += 2",
        "local t = { 1 }; local i = 1; do local target = t; local key = i; target[key] = target[key] + (2); end;")
    lowers51("lua51: floor division becomes math.floor", "const q = 7 // 2", "local q = math.floor(7 / (2));")
    // `c and a or b` is only right where the branch cannot be false or nil.
    lowers51("lua51: an if-else expression with literal arms is and/or",
        "const c = true\nconst v = c ? 1 : 2", "local c = true; local v = (c and 1 or 2);")
    lowers51("lua51: an if-else expression that could yield false becomes a call",
        "declare c: boolean\ndeclare a: boolean\ndeclare b: boolean\nconst v = c ? a : b",
        "local v = (function() if c then return a; else return b; end; end)();")
    lowers51("lua51: separators and binary literals are rewritten",
        "const big = 1_000_000\nconst bin = 0b1010", "local big = 1000000; local bin = 10;")
    // `repeat ... until true` runs once, so breaking out of it is `continue`.
    lowers51("lua51: continue becomes a break out of a one-pass repeat",
        "for (i = 1, 3) {\n  if (i == 1) { continue }\n  print(i)\n}",
        "for i = 1, 3 do repeat if i == 1 then break; end; print(i); until true; end;")
    // A real `break` would now leave only that repeat, so it raises a flag.
    lowers51("lua51: a break alongside a continue breaks the loop for real",
        "for (i = 1, 3) {\n  if (i == 1) { continue }\n  if (i == 2) { break }\n  print(i)\n}",
        "for i = 1, 3 do local broke = false; repeat if i == 1 then break; end; " +
        "if i == 2 then broke = true; break; end; print(i); until true; if broke then break; end; end;")
    lowers51("lua51: a loop with no continue is left alone",
        "for (i = 1, 3) {\n  if (i == 2) { break }\n  print(i)\n}",
        "for i = 1, 3 do if i == 2 then break; end; print(i); end;")
    // A `repeat`'s condition reads the body's locals; the inner repeat would
    // hide them, so that one combination is refused rather than miscompiled.
    refuses51("lua51: a repeat whose condition reads a body local is refused",
        "let n = 0\nrepeat {\n  const step = 1\n  n += step\n  if (n == 1) { continue }\n} until (n >= 3 and step == 1)",
        "cannot be compiled to Lua")
    lowers51("lua51: a repeat whose condition reads nothing from the body is fine",
        "let n = 0\nrepeat {\n  n += 1\n  if (n == 1) { continue }\n} until (n >= 3)",
        "local n = 0; repeat repeat n = n + (1); if n == 1 then break; end; until true; until n >= 3;")
}

// A name on a line of its own is written to ask the editor about it. Lua has
// no expression statement and it can run nothing, so it leaves no trace.
await lowers("a bare expression statement is dropped",
    "const value = 1\nvalue\nvalue + 1\nprint(value)",
    "local value = 1; print(value);")

// --- object destructuring --------------------------------------------------------
await lowers("reads straight from a name", "const { a, b } = value", "local a, b = value.a, value.b;")
await lowers("renames", "const { a: x, b: y } = value", "local x, y = value.a, value.b;")
await lowers("anything but a name is evaluated once",
    "const { a, b } = load()", "local ref = load(); local a, b = ref.a, ref.b;")
await lowers("defaults apply to nil",
    "const { a = 1 } = value", "local a = value.a; if a == nil then a = 1; end;")
await lowers("nested patterns keep their place in the read",
    "const { a, b: { c }, d } = value", "local a, ref, d = value.a, value.b, value.d; local c = ref.c;")
await lowers("a string key that is not a name",
    `const { "has-dash": dash } = value`, `local dash = value["has-dash"];`)
await lowers("a computed key is evaluated first",
    "const { [key()]: v } = value", "local key2 = key(); local v = value[key2];")
await lowers("rest takes the other keys",
    "const { a, ...others } = value",
    `local a = value.a; local others = {}; for key, value2 in pairs(value) do if key ~= "a" then others[key] = value2; end; end;`)
await lowers("destructuring what a call returns reads it once",
    "const { y } = f()", "local ref = f(); local y = ref.y;")

// --- array destructuring ---------------------------------------------------------
await lowers("arrays read by index", "const [first, second] = list", "local first, second = list[1], list[2];")
await lowers("holes are skipped", "const [, second] = list", "local second = list[2];")
// A method the value's metatable gives it is called with `.`, the value its
// `self`, and `.length` counts as `#` did.
await lowers("methods read with `.`, and length",
    "const s = \"abc\"\nprint(s.upper(s), s.length, \"ab\".length)",
    "local s = \"abc\"; print(s.upper(s), #s, #\"ab\");")
await lowers("a function a table holds is called as it is",
    "const t = { f: (n: number) => n }\nprint(t.f(1))",
    "local t = { f = function(n) return n; end }; print((t.f(1)));")
await lowers("array rest", "const [head, ...tail] = list", "local tilua_move = table.move or function(from, first, last, at, to) for i = first, last do to[at + i - first] = from[i]; end; return to; end; local head = list[1]; local tail = tilua_move(list, 2, #list, 1, {});")

// --- destructuring assignment ----------------------------------------------------
await lowers("assigns straight from a name", "let a = 1\nlet b = 2\n{ a, b } = value", "local a = 1; local b = 2; a, b = value.a, value.b;")
await lowers("assignment from anything else is scoped",
    "let a = 1\nlet b = 2\n{ a, b } = { a: b, b: a }", "local a = 1; local b = 2; do local ref = { a = b, b = a }; a, b = ref.a, ref.b; end;")
await lowers("an assignment's pattern takes indexes and members",
    "const t = [1, 2]\nconst o = { a: 0 }\nlet i = 1\nlet j = 2\n[t[i], t[j]] = [t[j], t[i]]\n{ a: o.a } = { a: 3 }",
    "local t = { 1, 2 }; local o = { a = 0 }; local i = 1; local j = 2; do local ref = { t[j], t[i] }; t[i], t[j] = ref[1], ref[2]; end; do local ref2 = { a = 3 }; o.a = ref2.a; end;")

// --- tables, arrays and strings --------------------------------------------------
await lowers("object literals", `const t = { a: 1, "b-c": 2, [k]: 3, d }`, `local t = { a = 1, ["b-c"] = 2, [k] = 3, d = d };`)
await lowers("array literals are tables", "const xs = [1, 2, 3]", "local xs = { 1, 2, 3 };")
await lowers("object spread copies in order",
    "const t = { a: 1, ...base, b: 2 }",
    `local function tilua_assign(target, ...) for i = 1, select("#", ...) do local source = (select(i, ...)); if source ~= nil then for key, value in pairs(source) do target[key] = value; end; local meta = type(source) == "table" and getmetatable(source) or nil; local getters = type(meta) == "table" and rawget(meta, "__tiluaGetters") or nil; if getters ~= nil then for key, get in pairs(getters) do target[key] = get(source); end; end; end; end; return target; end; local t = tilua_assign({}, { a = 1 }, base, { b = 2 });`)
await lowers("array spread joins the runs",
    "const xs = [f(), ...ys, g()]",
    `local tilua_move = table.move or function(from, first, last, at, to) for i = first, last do to[at + i - first] = from[i]; end; return to; end; local function tilua_concat(...) local result = {}; for i = 1, select("#", ...) do local part = select(i, ...); tilua_move(part, 1, #part, #result + 1, result); end; return result; end; local xs = tilua_concat({ (f()) }, ys, { (g()) });`)
// Luau only calls a method on a string in parentheses; tilua lets it go bare.
await lowers("a method call on a bare string gets its parentheses",
    `const a = "a":upper():rep(2)
print("b":lower())`, `local a = ("a"):upper():rep(2); print((("b"):lower()));`)
await lowers("a method call on a bare template string", "print(`${a}!`:upper())",
    `print((("%s!"):format(tostring(a)):upper()));`)
await lowers("interpolation becomes format", "print(`${a} any`)", `print((("%s any"):format(tostring(a))));`)
await lowers("interpolation escapes percent signs and keeps braces",
    "print(`${n}% of {total}`)", `print((("%s%% of {total}"):format(tostring(n))));`)
await lowers("a template without interpolation is a string", "print(`plain`)", `print("plain");`)

// --- functions -------------------------------------------------------------------
await lowers("function is a local function", "function f(a: number): number {\n    return a\n}", "local function f(a) return a; end;")
await lowers("parameter defaults", "function f(a = 1) {\n}", "local function f(a) if a == nil then a = 1; end; end;")
await lowers("destructured parameters",
    "function f({ x, y }, [z]) {\n}", "local function f(arg, arg2) local x, y = arg.x, arg.y; local z = arg2[1]; end;")
await lowers("methods keep ':' and drop the injected self",
    "holder = {}\nfunction holder:go(n: number) {\n    return self\n}", "holder = {}; function holder:go(n) return self; end;")
await lowers("return of an assignment makes it, then returns its target",
    "let a = 0\nfunction set() { return a = 1 }\nconst t = { n: 1 }\nfunction bump() { return t.n += 2 }",
    "local a = 0; local function set() a = 1; return a; end; local t = { n = 1 }; local function bump() t.n = t.n + (2); return t.n; end;")
await lowers("function expressions", "const f = function(a = 2) { return a }", "local f = function(a) if a == nil then a = 2; end; return a; end;")

// --- statements and names --------------------------------------------------------
await lowers("for-in patterns", "const list = [{ name: \"a\" }]\nfor (const { name } of list) {\n    print(name)\n}",
    'local list = { { name = "a" } }; for _, item in ipairs(list) do local name = item.name; print(name); end;')
await lowers("if expressions", "const v = if a then 1 elseif b then 2 else 3", "local v = (a and 1 or (b and 2 or 3));")
await lowersLuau("luau: if expressions are Luau's own", "const v = if a then 1 elseif b then 2 else 3", "local v = if a then 1 elseif b then 2 else 3;")
await lowers("a Luau keyword used as a name", "let local = 1\nprint(t.local, local)", `local local_ = 1; print(t["local"], local_);`)
await lowers("generated names avoid the source's", "const ref = 1\nconst { a } = f()", "local ref = 1; local ref2 = f(); local a = ref2.a;")

await lowers("a table is walked for its values", "const list = [1, 2]\nfor (const v of list) { print(v) }",
    "local list = { 1, 2 }; for _, v in ipairs(list) do print(v); end;")
await lowers("for ... in: a table's keys, through pairs", "const o = { a: 1, b: 2 }\nfor (const k in o) { print(k, o[k]) }",
    "local o = { a = 1, b = 2 }; for k in pairs(o) do print(k, o[k]); end;")
await lowersLuau("luau: for ... in walks keys through pairs too", "const list = [1, 2]\nfor (const i in list) { print(i) }",
    "local list = { 1, 2 }; for i in pairs(list) do print(i); end;")
await lowers("pairs, ipairs and string.gmatch taken apart in the loop are Lua's own, with no table each time",
    "const o = { a: 1 }\nfor (const [k, v] of pairs(o)) { print(k, v) }\nfor (const [, v] of ipairs([1])) { print(v) }\n"
    + "for (const [a, b = \"z\"] of string.gmatch(\"k=v\", \"(%w+)=(%w*)\")) { print(a, b) }",
    "local o = { a = 1 }; for k, v in pairs(o) do print(k, v); end; for _, v in ipairs({ 1 }) do print(v); end;"
    + " for a, item in string.gmatch(\"k=v\", \"(%w+)=(%w*)\") do local b = item; if b == nil then b = \"z\"; end; print(a, b); end;")
await lowers("a pair kept whole, or a pairs of the author's own, is still the iteration",
    "const o = { a: 1 }\nfunction f(pairs: (t: { a: number }) => [(s: nil, p: [string, number] | nil) => [string, number] | nil, nil, nil]) {\n"
    + "    for (const [k, v] of pairs(o)) { print(k, v) }\n}",
    "local tilua_unpack = table.unpack or unpack; local o = { a = 1 }; local function f(pairs) for item in tilua_unpack(pairs(o), 1, 3) do local k, v = item[1], item[2]; print(k, v); end; end;")
await lowersLuau("luau: a table is walked by Luau itself", "const list = [1, 2]\nfor (const v of list) { print(v) }",
    "local list = { 1, 2 }; for _, v in list do print(v); end;")
await lowers("an optional read of a key stops the chain",
    "declare maps: { [string]: { label: string } } | nil\ndeclare key: string\nconst named = maps?.[key]?.label",
    "local named = maps; if named ~= nil then named = named[key]; if named ~= nil then named = named.label; end; end;")
await lowers("an optional chain that reads the name it declares works into a local of its own",
    "declare a: { f: (n: number) => number } | nil\nconst f = 1\nfunction g() {\n    const f = a?.f(f)\n    return f\n}",
    "local f = 1; local function g() local ref = a; if ref ~= nil then ref = ref.f(f); end; local f = ref; return f; end;")
await lowers("a value a statement takes whole is worked out in front of it, not in a function",
    "type N = { child: N | nil, name: string }\ndeclare a: N | nil\nlet w: string | nil = nil\n"
    + "w = a?.child?.name ?? \"d\"\nfunction r(): string | nil { return a?.child?.name }\n"
    + "if (a?.name) { print(1) } else if (a?.child?.name) { print(2) } else { print(3) }",
    "local w = nil; do local ref = a; if ref ~= nil then ref = ref.child; if ref ~= nil then ref = ref.name; end; end;"
    + " if ref == nil then ref = \"d\"; end; w = ref; end;"
    + " local function r() local ref2 = a; if ref2 ~= nil then ref2 = ref2.child; if ref2 ~= nil then ref2 = ref2.name; end; end; return ref2; end;"
    + " do local ref3 = a; if ref3 ~= nil then ref3 = ref3.name; end; if ref3 then print(1); else"
    + " do local ref4 = a; if ref4 ~= nil then ref4 = ref4.child; if ref4 ~= nil then ref4 = ref4.name; end; end;"
    + " if ref4 then print(2); else print(3); end; end; end; end;")
await lowers("an iterator function is the loop's own",
    "declare step: () => number | nil\nfor (const n of step) { print(n) }", "for n in step do print(n); end;")
await lowers("an iteration is the three Luau loops with, taken out of the array it is",
    "declare walk: [(s: nil, previous: number | nil) => number | nil, nil, nil]\nfor (const n of walk) { print(n) }",
    "local tilua_unpack = table.unpack or unpack; for n in tilua_unpack(walk, 1, 3) do print(n); end;")
await lowersLuau("what follows a return, break or continue is left out",
    "function f(x: number): number {\n    if (x > 1) {\n        return 1\n        print(\"dead\")\n    }\n    return x\n    print(x)\n}\nfor (i = 1, 3) {\n    if (i == 2) {\n        continue\n        print(i)\n    }\n    break\n    print(i)\n}",
    "local function f(x) if x > 1 then return 1; end; return x; end; for i = 1, 3 do if i == 2 then continue; end; break; end;")
await lowers("a module's code after its return is left out", "print(1)\nreturn\nconst y = 2\nprint(y)", "print(1); return;")
await lowers("attributes are Luau's, and left out", "@native\nfunction f(x: number): number {\n    return x\n}", "local function f(x) return x; end;")
{
    const documented = "@desc --Adds\n@param x --[==[\n  A number\n]==]\n@returns --Another\n@deprecated g --Slow\n@native\nfunction f(x: number): number {\n    return x\n}\n@desc --As f\nfunction g(x: number): number {\n    return x\n}"
    await lowers("documentation is not compiled", documented, "local function f(x) return x; end; local function g(x) return x; end;")
    await lowersLuau("luau: documentation is not compiled, the attribute beside it is", documented,
        "@native local function f(x) return x; end; local function g(x) return x; end;")
    await lowers("documentation of types and object literals is not compiled",
        "@desc --A shape\ntype T = { n: number }\nconst t = {\n    @desc --One\n    @deprecated b\n    a: 1,\n    @param x --What\n    b: (x: number) => x,\n}",
        "local t = { a = 1, b = function(x) return x; end };")
    const plain = "class C {\n    a: number = 1\n    b: number = 1\n}\nlet n = 1\nn--"
    const described = "@desc --Wide\ninterface P {\n    @desc --Wide\n    w: number\n}\n@desc --A class\nclass C {\n    @desc --One\n    @deprecated b\n    a: number = 1\n    b: number = 1\n}\n@desc --x\nlet n = 1\nn--"
    check("documentation of members is not compiled", (await compile(described)).code, (await compile(plain)).code)
}
await lowersLuau("luau: attributes are kept","@native\nfunction f(x: number): number {\n    return x\n}", "@native local function f(x) return x; end;")
await lowers("a shadowed global the output needs is captured first",
    "const table = {}\nconst [a, ...rest] = list\nprint(`${a}`)",
    `local tilua_table = table; local tilua_move = tilua_table.move or function(from, first, last, at, to) for i = first, last do to[at + i - first] = from[i]; end; return to; end; local table = {}; local a = list[1]; local rest = tilua_move(list, 2, #list, 1, {}); print((("%s"):format(tostring(a))));`)

check("a parse error leaves no output",
    ((r: { code?: string; diagnostics: unknown[] }) => [r.code, r.diagnostics.length > 0])(await compile("const = 1")), [undefined, true])
check("reassigning a const is an error",
    (await compile("const a = 1\na = 2")).diagnostics.map(d => d.message), ["Cannot assign to 'a' — it is a const"])
await lowers("import type is erased", `import type { Shape } from "./m"\nconst s: Shape = { r: 1 }`, "local s = { r = 1 };")
check("modules need a bundle",
    (await compile(`import { a } from "./m"`)).diagnostics.map(d => d.message), ["Imports and exports need a bundle: build the project with @tilua/compiler"])

// --- bundles ---------------------------------------------------------------------

const luauBinary = findLuau()

function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "tilua-compiler-"))
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
    }
    return root
}

/** Run a bundle and return what it printed, or `undefined` without an interpreter. */
function run(name: string, result: CompileResult): string[] | undefined {
    if (result.code === undefined) {
        failures.push(`${name}\n    no bundle: ${result.diagnostics.map(d => `${d.line}:${d.column} ${d.message}`).join("; ")}`)
        return undefined
    }
    validLuau(name, result.code)
    if (!luauBinary) {
        skipped++
        return undefined
    }
    const file = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
    writeFileSync(file, result.code)
    try {
        return execFileSync(luauBinary, [file], { encoding: "utf8" }).trim().split(/\r?\n/)
    } catch (error) {
        failures.push(`${name}\n    the bundle failed: ${(error as { stderr?: string }).stderr ?? error}`)
        return undefined
    }
}

function runs(name: string, result: CompileResult, expected: string[]): void {
    const output = run(name, result)
    if (output) check(name, output, expected)
}

// `+` joins strings, as in TypeScript: `..` where the types say so, a
// function asking the values where they cannot, and `+` for numbers.
await lowers("+ joins strings and adds numbers",
    "const s = \"a\"\nconst n = 1\nconst j = s + n + \"!\"\nconst k = n + n\nlet t = \"\"\nt += s",
    "local s = \"a\"; local n = 1; local j = (s .. n) .. \"!\"; local k = n + n; local t = \"\"; t = t .. (s);")
await lowersLuau("luau: += that joins is ..=",
    "let t = \"\"\nt += \"s\"", "local t = \"\"; t ..= \"s\";")
await lowers("+ with a side only the values can tell asks them",
    "function f(v: string | number) { return v + 1 }",
    "local function tilua_add(a, b) if type(a) == \"string\" or type(b) == \"string\" then return tostring(a) .. tostring(b); end; return a + b; end; local function f(v) return (tilua_add(v, 1)); end;")
runs("+: joins and additions run as in JavaScript", await compile([
    "const n = 3",
    "print(\"a\" + \"b\" == \"ab\", n + \"x\", \"x\" + n, n + n)",
    "print(1 + 2 + \"a\", \"a\" + 1 + 2, \"a\" + (1 + 2))",
    "function either(v: string | number): string | number { return v + 1 }",
    "print(either(1), either(\"1\"))",
    "let acc = \"\"",
    "for (i = 1, 3) { acc += i }",
    "print(acc)",
].join("\n")) as BundleResult, ["true\t3x\tx3\t6", "3a\ta12\ta3", "2\t11", "123"])

// `??=`, an object's methods, and labelled loops.
await lowers("??= assigns where the target is nil, reading what addresses it once",
    "let n: number | nil = nil\nn ??= 1\nconst t: { [string]: number } = {}\nt[tostring(n)] ??= 2",
    "local n = nil; if n == nil then n = 1; end; local t = {}; do local key = tostring(n); if t[key] == nil then t[key] = 2; end; end;")
await lowers("an object's method takes the object as its first parameter",
    "const o = {\n    n: 1,\n    get(): number { return this.n },\n}\nprint(o:get())",
    "local o = { n = 1, get = function(this) return this.n; end }; print((o:get()));")
await lowers("break outer raises a flag, and the loop it leaves breaks again",
    "outer: for (i = 1, 2) {\n    for (j = 1, 2) {\n        if (j == i) break outer\n    }\n}",
    "local outerBroke = false; for i = 1, 2 do for j = 1, 2 do if j == i then outerBroke = true; break; end; end; if outerBroke then break; end; end;")
for (const config of [{ types: [] }, { types: [LUAU] }]) {
    const root = project({ "main.tilua": [
        "const xs = [3, 1, 2]",
        "print(xs:reduce((a, b) => a + b), xs:reduce((a, b) => a + tostring(b), \"\") , xs:reduceRight((a, b) => a * 10 + b))",
        "print(xs:flatMap(v => [v, v * 10]):join(), xs:map((v, i, all) => v + all.length):join())",
        "print(xs:findLast(v => v > 1), xs:findLastIndex(v => v > 2), [1, 2, 1]:lastIndexOf(1), [1, 2, 1]:lastIndexOf(1, 2), xs:at(-1), xs:at(9))",
        "print(xs:toSorted():join(), xs:toReversed():join(), xs:toSorted((a, b) => a > b):join(), xs:join())",
        "const ys = [1, 2, 3, 4, 5]",
        "print(ys:splice(2, 2, 9):join(), ys:join())",
        "print(ys:splice(2, 1, 7, 8, 6):join(), ys:join())",
        "print(ys:splice(-2):join(), ys:join(), ys:splice(2, 0).length, ys:splice(99, 1, 0).length, ys:join())",
        "print(ys:fill(0, 2, 3):join(), ys:fill(1):join())",
        "const mixed = [[1], [], [2, 3]]:flat()",
        "const objects = [{ a: 1 }, { a: 2 }]:flatMap(o => o)",
        "print(mixed:join(), objects.length, objects[2].a, [{ a: 1 }]:flat().length)",
        "print((\"abc\"):charAt(2), (\"abc\"):charAt(-1), (\"abc\"):charAt(9) == \"\", (\"abc\"):charAt(0) == \"\")",
        "const none: number[] = []",
        "print(pcall(() => none:reduce((a, b) => a + b)).success, none:reduce((a, b) => a + b, 7))",
    ].join("\n") })
    runs(`arrays: JavaScript's methods run${config.types.length ? ", for Luau" : ""}`, await bundle({ entry: join(root, "main.tilua"), config }), [
        "6\t312\t213",
        "3,30,1,10,2,20\t6,4,5",
        "2\t1\t3\t1\t2\tnil",
        "1,2,3\t2,1,3\t3,2,1\t3,1,2",
        "2,3\t1,9,4,5",
        "9\t1,7,8,6,4,5",
        "4,5\t1,7,8,6\t0\t0\t1,7,8,6,0",
        "1,0,0,6,0\t1,1,1,1,1",
        "1,2,3\t2\t2\t1",
        "b\tc\ttrue\ttrue",
        "false\t7",
    ])
}
runs("sugar: ??=, methods and labels run as in JavaScript", await compile([
    "let calls = 0",
    "function key(): string { calls += 1; return \"k\" }",
    "const t: { [string]: string } = {}",
    "t[key()] ??= \"first\"",
    "t[key()] ??= \"second\"",
    "print(t[\"k\"], calls)",
    "const Counter = {",
    "    count: 0,",
    "    increment(by: number): number {",
    "        this.count += by",
    "        return this:current()",
    "    },",
    "    current(): number { return this.count },",
    "}",
    "print(Counter:increment(2), Counter:increment(3))",
    "const visited: string[] = []",
    "rows: for (i = 1, 3) {",
    "    for (j = 1, 3) {",
    "        if (j == 2) continue rows",
    "        visited:push(`${i}${j}`)",
    "    }",
    "    visited:push(\"never\")",
    "}",
    "print(table.concat(visited, \",\"))",
    "let deep = 0",
    "a: while (true) {",
    "    while (true) {",
    "        while (true) {",
    "            deep += 1",
    "            break a",
    "        }",
    "    }",
    "}",
    "print(\"deep\", deep)",
    "const mixed: string[] = []",
    "o: for (i = 1, 3) {",
    "    try {",
    "        for (j = 1, 3) {",
    "            if (j == 2 and i == 2) continue o",
    "            if (i == 3) break o",
    "            mixed:push(`${i}${j}`)",
    "        }",
    "    } catch (e) { }",
    "}",
    "print(table.concat(mixed, \",\"))",
].join("\n")) as BundleResult, ["first\t2", "2\t5", "11,21,31", "deep\t1", "11,12,13,21"])

// `throw` and `try`: `error(value, 0)` and `pcall`, with a jump out of a
// `try` handed back as a code — and they run as JavaScript's do.
await lowers("throw is error at level 0", "throw \"NotFound\"", "error(\"NotFound\", 0);")
await lowers("try and catch is a pcall, and the catch runs in place",
    "try {\n    print(1)\n} catch (e) {\n    print(e)\n}",
    "local ok, result = pcall(function() print(1); end); if not ok then local e = result; print(e); end;")
await lowers("a promise's catch and finally are still methods",
    "const p = { catch: (s: unknown, f: unknown) => 1 }\np:catch(print)",
    "local p = { catch = function(s, f) return 1; end }; p:catch(print);")
runs("try: catch, finally, jumps out of it and nesting run as in JavaScript", await compile([
    "function parse(s: string): number {",
    "    const n = tonumber(s)",
    "    if (n == nil) { throw \"NotANumber\" }",
    "    return n",
    "}",
    "function safe(s: string): number {",
    "    try {",
    "        return parse(s)",
    "    } catch (e) {",
    "        print(\"caught\", e, e == \"NotANumber\")",
    "        return -1",
    "    } finally {",
    "        print(\"finally\", s)",
    "    }",
    "}",
    "print(safe(\"12\"), safe(\"x\"))",
    "let total = 0",
    "for (i = 1, 5) {",
    "    try {",
    "        if (i == 2) { continue }",
    "        if (i == 4) { break }",
    "        if (i == 3) { throw { code: i } }",
    "        total += i",
    "    } catch (e) {",
    "        print(\"table\", (e as { code: number }).code)",
    "    }",
    "}",
    "print(\"total\", total)",
    "function nested(): string {",
    "    try {",
    "        try { throw \"inner\" } finally { print(\"inner finally\") }",
    "    } catch (e) {",
    "        return `outer got ${e}`",
    "    }",
    "    return \"no\"",
    "}",
    "print(nested())",
    "function overrides(): number {",
    "    try { return 1 } finally { return 2 }",
    "}",
    "print(overrides())",
    "try {",
    "    try { throw \"escapes\" } finally { print(\"before it goes on\") }",
    "} catch (e) { print(\"then\", e) }",
].join("\n")) as BundleResult, [
    "finally\t12", "caught\tNotANumber\ttrue", "finally\tx", "12\t-1",
    "table\t3", "total\t1",
    "inner finally", "outer got inner",
    "2",
    "before it goes on", "then\tescapes",
])

// A library can do more than rename a call: `globalCall` and `globalValue`
// reach `print(x)` and a bare `print`, and every hook is told where the call
// was written and what the compiler knew about its arguments — the types and
// code that no longer exist at runtime. That is what `console:log` in
// @tilua-types/lua is built on.
{
    const seen: unknown[] = []
    const plugin: LoweringPlugin = {
        runtime: { log: "local __NAME__ = { lines = __LINES__ }" },
        methodCall(call) {
            if (call.receiverGlobal !== "console") return undefined
            seen.push(call.arguments.map(a => [a.typeText, a.source, a.declaration ?? null, a.spread]))
            return { callee: `${call.use("log")}.${call.method}`, prepend: [JSON.stringify(`${call.at.file}:${call.at.line}`)], passReceiver: false }
        },
        globalCall(call) {
            if (call.name !== "print") return undefined
            return { callee: `${call.use("log")}.print`, prepend: [`${call.at.line}`, `${call.at.column}`] }
        },
        globalValue(value) {
            return value.name === "print" ? `${value.use("log")}.printValue` : undefined
        },
    }
    const analyze = (code: string, extra: Partial<Parameters<typeof lower>[2]> = {}) => {
        const program = parseTilua(code)
        const scopes = analyzeScopesTilua(program)
        const result = lower(program, scopes, {
            source: code,
            file: "src/a.tilua",
            types: analyzeTypesTilua(program, scopes, { diagnostics: false }),
            lowerings: [{ plugin, from: "test" }],
            ...extra,
        })
        return { code: flat(printLuau(luau.program(result.statements))), diagnostics: result.diagnostics.map(d => d.message) }
    }

    check("lowering hooks: a method call on a global gets the call site prepended",
        analyze(`const double = (x: number) => x * 2\nconsole:log(double, "hi")`).code
            .endsWith(`tilua_log.log("src/a.tilua:2", double, "hi");`), true)
    check("lowering hooks: each argument's type, code, and declaration", seen, [[
        ["(x: number) => number", "double", "(x: number) => x * 2", false],
        ["\"hi\"", "\"hi\"", null, false],
    ]])
    check("lowering hooks: a runtime outside a bundle sees no line map",
        analyze(`console:log(1)`).code.startsWith("local tilua_log = { lines = nil }"), true)

    check("lowering hooks: a global call, and the same global read as a value", [
        analyze(`print(1)`).code.endsWith("tilua_log.print(1, 1, 1);"),
        analyze(`const p = print\np(1)`).code.endsWith("local p = tilua_log.printValue; p(1);"),
    ], [true, true])

    // A local of the same name is the author's, and no hook hears of it.
    check("lowering hooks: a local named like a global is left alone", [
        analyze("const console = { log: (self: unknown, n: number) => {} }\nconsole:log(1)").code.endsWith("console:log(1);"),
        analyze("function print(n: number) {}\nprint(1)").code.endsWith("print(1);"),
    ], [true, true])

    const broken: LoweringPlugin = { globalCall: () => ({ callee: "f", prepend: ["1 +"] }) }
    check("lowering hooks: Luau a library wrote that does not parse is reported",
        analyze(`print(1)`, { lowerings: [{ plugin: broken, from: "broken" }] }).diagnostics.map(m => m.split(":")[0]),
        ["'broken' lowered this to Luau that does not parse"])
}

// An error nothing caught — here `nil.value`, two modules deep — is reported
// in the project's files, with the way it got there, and then raised.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [] }),
        "src/util.tilua": "export function boom(t: any): any {\n    const inner = t.missing\n    return inner.value\n}\n",
        "src/main.tilua": `import { boom } from "./util"\nconst start = {}\nboom(start)\n`,
    })
    const result = await bundle({ entry: join(root, "src/main.tilua"), typeCheck: false })
    if (!luauBinary || result.code === undefined) {
        skipped++
    } else {
        const file = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
        writeFileSync(file, result.code)
        let stderr = ""
        try {
            execFileSync(luauBinary, [file], { encoding: "utf8", stdio: "pipe" })
        } catch (error) {
            stderr = (error as { stderr?: string }).stderr ?? ""
        }
        check("bundle: an uncaught runtime error names the project's files", stderr.split(/\r?\n/).slice(0, 3), [
            "src/util.tilua:3: attempt to index nil with 'value'",
            "    at src/util.tilua:3 (boom)",
            "    at src/main.tilua:3 (load)",
        ])

        // The handler runs where an executor may have no `debug.info`, or
        // refuse it. A handler that fails leaves Luau only "error in error
        // handling", so it must not: the error is still mapped, from the
        // message's own position. Written on the bundle's first line, so no
        // line moves.
        const hostile = (name: string, prelude: string, expected: string[]) => {
            const altered = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
            writeFileSync(altered, prelude + result.code)
            let said = ""
            try {
                execFileSync(luauBinary, [altered], { encoding: "utf8", stdio: "pipe" })
            } catch (error) {
                said = (error as { stderr?: string }).stderr ?? ""
            }
            check(name, said.split(/\r?\n/).slice(0, expected.length), expected)
        }
        hostile("bundle: an error is mapped with no debug.info", "debug = { traceback = debug.traceback }; ", [
            "src/util.tilua:3: attempt to index nil with 'value'",
            "    at src/util.tilua:3 (boom)",
        ])
        hostile("bundle: an error is mapped where debug.info refuses",
            "local tb = debug.traceback; debug = { info = function() error(\"restricted\") end, traceback = tb }; ", [
                "src/util.tilua:3: attempt to index nil with 'value'",
                "    at src/util.tilua:3 (boom)",
            ])
        hostile("bundle: an error is mapped with no debug library at all", "debug = {}; ", [
            "src/util.tilua:3: attempt to index nil with 'value'",
        ])
        // And if mapping itself breaks, the error as Luau raised it, and why.
        const brokenCode = result.code.replace(/^(local lines = \w+\.lines;)$/m, `$1 error("mapping broke");`)
        check("bundle: the mapping can be broken for the next check", brokenCode !== result.code, true)
        const broken = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
        writeFileSync(broken, brokenCode)
        let said = ""
        try {
            execFileSync(luauBinary, [broken], { encoding: "utf8", stdio: "pipe" })
        } catch (error) {
            said = (error as { stderr?: string }).stderr ?? ""
        }
        const lines = said.split(/\r?\n/)
        check("bundle: an error the handler cannot map is still reported, with why", [
            /:\d+: attempt to index nil with 'value'$/.test(lines[0]),
            /^\(tilua could not map this error to the project's files: .*mapping broke\)$/.test(lines[1]),
            said.includes("error in error handling"),
        ], [true, true, false])
    }

    // `"lineMap": false`: no map, nothing that reads one, and the entry not
    // under `xpcall` — the error rises as Luau raised it, at the bundle's line.
    const bare = await bundle({ entry: join(root, "src/main.tilua"), typeCheck: false, lineMap: false })
    writeFileSync(join(root, "tilua.config.json"), JSON.stringify({ types: [], lineMap: false }))
    const configured = await bundle({ entry: join(root, "src/main.tilua"), typeCheck: false })
    check("lineMap: false leaves out the map and what reads it", [
        /\.lines\b|lineMap|describe|xpcall/.test(bare.code ?? "x.lines"),
        configured.code === bare.code,
        (bare.code ?? "").length < (result.code ?? "").length,
    ], [false, true, true])
    if (luauBinary && bare.code !== undefined) {
        const file = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
        writeFileSync(file, bare.code)
        let stderr = ""
        try {
            execFileSync(luauBinary, [file], { encoding: "utf8", stdio: "pipe" })
        } catch (error) {
            stderr = (error as { stderr?: string }).stderr ?? ""
        }
        check("lineMap: false: an uncaught error names the bundle's line",
            /bundle\.luau:\d+: attempt to index nil with 'value'/.test(stderr.split(/\r?\n/)[0]), true)
    }
}

// How the output is laid out: indented, or minified onto one line — which
// runs the same, and goes without the map one line cannot have.
{
    const files = {
        "src/util.tilua": "export function pick(xs: number[]): number {\n    for (const x of xs) {\n        if (x > 1) return x\n    }\n    return 0\n}\n",
        "src/main.tilua": `import { pick } from "./util"\nconst found = pick([1, 5, 9])\nprint(found, (found))\n`,
    }
    const plain = await bundle({ entry: join(project({ ...files, "tilua.config.json": "{}" }), "src/main.tilua"), typeCheck: false })
    const tabbed = await bundle({
        entry: join(project({ ...files, "tilua.config.json": JSON.stringify({ indent: "\t" }) }), "src/main.tilua"), typeCheck: false,
    })
    const minified = await bundle({ entry: join(project({ ...files, "tilua.config.json": "{}" }), "src/main.tilua"), typeCheck: false, minify: true })
    check("indent: a block's lines are indented, and nothing else changes", [
        /\n\t+if x > 1 then\n\t+return x;/.test(tabbed.code ?? ""),
        (tabbed.code ?? "").replace(/^\t+/gm, "") === plain.code,
    ], [true, true])
    check("minify: one line, without the map or xpcall", [
        (minified.code ?? "").trim().includes("\n"),
        /lineMap|xpcall/.test(minified.code ?? "lineMap"),
        (minified.code ?? "").length < (plain.code ?? "").length,
    ], [false, false, true])
    runs("indent: the indented bundle runs", tabbed, ["5\t5"])
    runs("minify: the minified bundle runs — `(found)` after a call keeps its `;`", minified, ["5\t5"])
    if (minified.code !== undefined) validLua51("minify: the minified bundle is Lua 5.1", minified.code)
}

// Minified, every local is renamed short — and still means what it meant:
// shadowing, a `repeat` whose `until` reads the body, a loop variable, a
// local read in its own initializer, and globals left as they are.
{
    const files = {
        "tilua.config.json": "{}",
        "src/util.tilua": "export function longFunctionName(longParameter: number): number {\n    return longParameter * 2\n}\n",
        "src/main.tilua": [
            `import { longFunctionName } from "./util"`,
            `const outerValue = 10`,
            `function shadowing(outerValue: number): number {`,
            `    let total = 0`,
            `    for (index = 1, 3) {`,
            `        const outerValue2 = index + outerValue`,
            `        total = total + outerValue2`,
            `    }`,
            `    return total`,
            `}`,
            `let counter = 0`,
            `repeat {`,
            `    const next = counter + 1`,
            `    counter = next`,
            `} until (next >= 3)`,
            `const sameName = 1`,
            `function reads(): number {`,
            `    const sameName2 = sameName + 1`,
            `    return sameName2`,
            `}`,
            `print(longFunctionName(outerValue), shadowing(5), counter, reads(), type(print))`,
        ].join("\n"),
    }
    const plain = await bundle({ entry: join(project(files), "src/main.tilua"), typeCheck: false, lineMap: false })
    const minified = await bundle({ entry: join(project(files), "src/main.tilua"), typeCheck: false, minify: true })
    const code = minified.code ?? ""
    check("minify: locals are renamed short, globals are not", [
        minified.diagnostics.map(d => d.message),
        ["longParameter", "outerValue", "counter", "sameName", "total"].map(name => code.includes(name)),
        ["print(", "type(", "setmetatable("].map(name => code.includes(name)),
        code.length < (plain.code ?? "").length * 0.8,
    ], [[], [false, false, false, false, false], [true, true, true], true])
    runs("minify: renamed, the bundle does what it did", minified, ["20\t21\t3\t2\tfunction"])
    if (minified.code !== undefined) validLua51("minify: the renamed bundle is Lua 5.1", minified.code)
}

// A method's receiver stays `self`: luau-parser lists it as the first
// parameter, and a renamed one would be printed after the `:` as an extra
// parameter, shifting every argument (a library's Luau runtime, like zod's).
{
    const program = parseLuau("local S = {}\nfunction S:get(value) return self, value end\nfunction S.plain(self, value) return self, value end")
    const code = printLuau(mangle(program), { compact: true })
    check("minify: a method keeps `self` and only its own parameters", [
        /function \w+:get\((\w+)\) return self, \1/.test(code),
        /function \w+\.plain\((\w+), (\w+)\) return \1, \2/.test(code),
        code.includes("self, value") || code.includes("(self,"),
    ], [true, true, false])
}

// A library's options: declared in its package.json, set in the config,
// checked against what the libraries declare, and handed to its hooks — here
// `entryExports`, which answers for what a bundle's entry returns.
{
    const library = mkdtempSync(join(tmpdir(), "tilua-options-"))
    writeFileSync(join(library, "package.json"), JSON.stringify({
        name: "with-options",
        tilua: {
            types: "index.d.tilua",
            lowering: "lowering.mjs",
            options: {
                tagged: { type: "boolean", default: true },
                tag: { type: "string", values: ["a", "b"], default: "a" },
            },
        },
    }))
    writeFileSync(join(library, "index.d.tilua"), "")
    writeFileSync(join(library, "lowering.mjs"), [
        "export default {",
        "    entryExports({ value, exports, options, syntax }) {",
        "        if (!options.tagged) return undefined",
        "        const names = [...exports.values.keys()].join(',')",
        "        return {",
        "            statements: [`local tag = \"${options.tag}:${names}:${syntax.length}\"`],",
        "            value: `(function(e) print(tag) return e end)(${value})`,",
        "        }",
        "    },",
        "}",
    ].join("\n"))
    const files = { "src/main.tilua": "export const one = 1\nexport function two() { return 2 }\n" }
    const build = (config: object, lineMap = false) =>
        bundle({ entry: join(project({ ...files, "tilua.config.json": JSON.stringify(config) }), "src/main.tilua"), lineMap })

    const defaults = await build({ types: [library] })
    check("library options: the defaults reach the hook, with the entry's exports", [
        defaults.diagnostics.map(d => d.message),
        (defaults.code ?? "").includes("local tag = \"a:one,two:0\""),
        /\nreturn \(function\(e\)[\s\S]*\nend\)\(G\.require\("src\/main"\)\);/.test(defaults.code ?? ""),
    ], [[], true, true])
    runs("library options: what the hook answered runs", defaults, ["a:one,two:0"])
    runs("library options: with the line map, the hook is handed what xpcall answered",
        await build({ types: [library], tag: "b" }, true), ["b:one,two:0"])

    const off = await build({ types: [library], tagged: false })
    check("library options: the config sets them", [
        off.diagnostics.map(d => d.message),
        /local tag|print\(tag\)/.test(off.code ?? "tag"),
        (off.code ?? "").includes("return G.require(\"src/main\")"),
    ], [[], false, true])

    const wrong = await build({ types: [library], tagged: "yes", tag: "c", nope: 1 })
    check("library options: a wrong value, and a key no library declares, are reported", wrong.diagnostics.map(d => d.message), [
        "'tagged' must be true or false (an option of 'with-options')",
        "'tag' must be one of: \"a\", \"b\" (an option of 'with-options')",
        "Unknown option 'nope'. Options are: types, paths, baseUrl, type, output, rootDir, outDir, noLib, treeShaking, lineMap, indent, minify, cacheDir, cacheLimit, typechecks, tagged, tag",
    ])
    check("library options: a wrong value keeps the default",
        (wrong.code ?? "").includes("local tag = \"a:one,two:0\""), true)

    const without = await build({ tagged: false })
    check("library options: without the library that declares it, an option is unknown",
        without.diagnostics.map(d => d.message), [
            "Unknown option 'tagged'. Options are: types, paths, baseUrl, type, output, rootDir, outDir, noLib, treeShaking, lineMap, indent, minify, cacheDir, cacheLimit, typechecks",
        ])
}

// `typechecks` says more of the same program, and does not change what it does:
// a build with type errors is still written.
{
    const root = project({
        "src/words.tilua": "export const words = [\"a\", \"b\"]\nexport const first = words[1]\n",
        "src/main.tilua": [
            "import { words, first } from \"./words\"", "const lists = [[3, 4]]", "const any: any = \"x\"",
            "print(words[1] + words[2], words[1] + \"!\", first + first, any + lists[1][1], lists[1][1] + lists[1][2])",
            "print(words[1]:upper(), lists[1]:map(x => x * 2):join(\",\"), typeof lists[1])",
            "for (const n of lists[1]) { print(n) }", "words[1] += \"z\"", "print(words[1])",
        ].join("\n"),
    })
    const build = (on?: boolean) => bundle({
        entry: join(root, "src/main.tilua"), root, config: { types: [], ...(on === undefined ? {} : { typechecks: { noUncheckedIndexedAccess: on } }) },
    })
    const expected = ["ab\ta!\taa\tx3\t7", "A\t6,8\tarray", "3", "4", "az"]
    const [unset, off, on] = [await build(), await build(false), await build(true)]
    check("typechecks: nothing is said unless one is on, across modules", [unset, off, on].map(r => r.diagnostics.length > 0), [false, false, true])
    check("typechecks: a type an import brings is checked too", on.diagnostics.some(d => d.message.includes("'string | nil' and 'string | nil'")), true)
    runs("typechecks: off, the program as it was", off, expected)
    runs("typechecks: on, it does the same", on, expected)

    const strict = project({
        "src/main.tilua": "const spare = 1\n--@tilua-ignore\nconst quiet = 2\nfunction f(a) { return a }\nprint(f(3))\n",
    })
    const said = async (typechecks: object) => (await bundle({ entry: join(strict, "src/main.tilua"), root: strict, config: { types: [], typechecks } }))
    const [some, none] = [await said({ noUnusedLocals: true }), await said({ noImplicitAny: false })]
    check("typechecks: each is turned on and off by its name, and `--@tilua-ignore` covers them",
        [some, none].map(r => r.diagnostics.map(d => `${d.line} ${/'([^']+)'/.exec(d.message)?.[1]}`)), [["4 a", "1 spare"], []])
    runs("typechecks: an unused name is an error the build is written with", some, ["3"])
}

// Without a library that says its Lua has more, the output is Lua 5.1, and a
// runtime written in Luau is refused at build time, not on a Lua that cannot
// read it.
{
    const library = mkdtempSync(join(tmpdir(), "tilua-luau-runtime-"))
    writeFileSync(join(library, "package.json"), JSON.stringify({ name: "luau-runtime", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(library, "index.d.tilua"), "declare function bump(n: number): number\n")
    writeFileSync(join(library, "lowering.mjs"), [
        "export default {",
        "    runtime: { bump: 'local __NAME__ = {}\\nfunction __NAME__.bump(n)\\n    n += 1\\n    return n\\nend' },",
        "    globalCall: call => call.name === 'bump' ? { callee: `${call.use('bump')}.bump` } : undefined,",
        "}",
    ].join("\n"))
    const root = project({ "src/main.tilua": "print(bump(1))\n", "tilua.config.json": JSON.stringify({ types: [library] }) })
    const refused = await bundle({ entry: join(root, "src/main.tilua"), typeCheck: false })
    check("lua51: Luau syntax in the output is refused, and named", [
        refused.code === undefined,
        refused.diagnostics.some(d => d.message.startsWith("The output cannot be written as Lua 5.1: compound assignment")),
    ], [true, true])
    writeFileSync(join(root, "tilua.config.json"), JSON.stringify({ types: [library, LUAU] }))
    runs("lua51: with a library that says its Lua is Luau, the same runtime is written",
        await bundle({ entry: join(root, "src/main.tilua"), typeCheck: false }), ["2"])
}

// The map is written packed, and read back the first time a line is looked
// up: every line of a big bundle, across files, and lines that go back up a
// file (a hoisted function), each read back where it was written.
{
    const { lineMapSource } = await import("../src/linemap.js")
    const origins = new Map<number, { file: string; line: number }>()
    for (let line = 1; line <= 3000; line += 1 + (line % 3)) {
        origins.set(line, { file: line % 7 ? "src/a.tilua" : "src\\b.tilua", line: (line * 37) % 5003 })
    }
    const source = lineMapSource(origins, "G.lineMap")
    check("line map: packed, it is a small part of what it was",
        source.length * 5 < [...origins].map(([n, o]) => `[${n}]={"${o.file}",${o.line}}`).join(",").length, true)
    if (luauBinary) {
        const result = await bundle({
            entry: join(project({ "src/main.tilua": "print(1)\n", "tilua.config.json": "{}" }), "src/main.tilua"),
            typeCheck: false,
        })
        // The bundle's own table, which the lines after it can still see.
        const G = /^(\w+) = \{\s*modules = /m.exec(result.code ?? "")?.[1] ?? "G"
        const probe = [...origins.keys()].filter((_, i) => i % 97 === 0).concat([2, 4000])
        const file = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
        writeFileSync(file, [
            result.code ?? "",
            `local lines = ${source.replace("G.lineMap", `${G}.lineMap`)}`,
            ...probe.map(n => `do local o = lines[${n}]; print(${n}, o and o[1] or "-", o and o[2] or "-") end`),
        ].join("\n"))
        let said = ""
        try {
            said = execFileSync(luauBinary, [file], { encoding: "utf8", stdio: "pipe" })
        } catch (error) {
            said = `${(error as { stderr?: string }).stderr ?? ""}`
        }
        check("line map: Luau reads back every line where it was written",
            // After the bundle's own `print(1)`.
            said.trim().split(/\r?\n/).slice(1).map(l => l.split(/\t/).join(" ")),
            probe.map(n => {
                const o = origins.get(n)
                return o ? `${n} ${o.file.replace(/\\/g, "/")} ${o.line}` : `${n} - -`
            }))
    }
}

/** The line map a bundle carries, read as the bundle's `lineMap` reads it:
 *  bundle line -> `file:line`. */
function readLineMap(code: string): Map<number, string> {
    const map = new Map<number, string>()
    const call = /\.lines = \w+\.lineMap\(\{([^}]*)\},\s*"([^"]*)"\)/.exec(code)
    if (!call) return map
    const files = [...call[1].matchAll(/"([^"]*)"/g)].map(m => m[1])
    const data = call[2]
    let at = 0
    const read = (): number => {
        let value = 0, scale = 1, digit: number
        do {
            digit = VLQ_DIGITS.indexOf(data[at++])
            value += (digit % 32) * scale
            scale *= 32
        } while (digit >= 32)
        return value % 2 ? -Math.floor(value / 2) : Math.floor(value / 2)
    }
    let line = 0, file = 0, source = 0
    while (at < data.length) {
        line += read()
        file += read()
        source += read()
        map.set(line, `${files[file - 1]}:${source}`)
    }
    return map
}

// A bundle is one file, so a line in it says nothing about which of the
// project's files wrote it. The map is what `console:error` reads to answer
// that, and it is only worth having if every entry is right.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [], paths: {} }),
        "src/util.tilua": [
            "export function twice(n: number): number {",
            "    const doubled = n * 2",
            "    return doubled",
            "}",
        ].join("\n"),
        "src/main.tilua": [
            `import { twice } from "./util"`,
            "const start = 2",
            "print(twice(start))",
        ].join("\n"),
    })
    const result = await bundle({ entry: join(root, "src/main.tilua"), typeCheck: false })
    const code = result.code ?? ""
    const lines = code.split("\n")
    const map = readLineMap(code)
    // Every mapped line, as `what the bundle says` -> `where it was written`.
    const resolved = [...map].sort((a, b) => a[0] - b[0])
        .map(([line, origin]) => `${(lines[line - 1] ?? "").trim()} -> ${origin}`)
    check("line map: each bundled line points back at the source that wrote it", resolved, [
        // An import runs the module: an error in it passes through here.
        "util = G.require(\"src/util\"); -> src/main.tilua:1",
        // A module's top-level `const`, as much as any statement.
        "start = 2; -> src/main.tilua:2",
        "print((util.twice(start))); -> src/main.tilua:3",
        "function exports.twice(n) -> src/util.tilua:1",
        "local doubled = n * 2; -> src/util.tilua:2",
        "return doubled; -> src/util.tilua:3",
        // The last line of what is printed over several is where it ended.
        "end; -> src/util.tilua:4",
    ])
}

// Where an uncaught error says it was raised, for errors on lines that are
// not a statement's first: an `elseif`, a table's field, what follows a
// function argument, code the compiler wrote around a statement, a helper's.
// The line marked `--<-` is where each must be reported.
{
    const raised: [string, Record<string, string>][] = [
        ["an elseif's condition", { main: "const a = false\nif (a) {\n    print(1)\n} elseif (a) {\n    print(2)\n} elseif (none.x) { --<-\n    print(3)\n}" }],
        ["a repeat's until", { main: "let i = 0\nrepeat {\n    i++\n} until (none.x) --<-" }],
        ["an object's later field", { main: "const o = {\n    a: 1,\n    f: () => {\n        print(1)\n    },\n    b: none.x, --<-\n}\nprint(o)" }],
        ["an array's element", { main: "function f() {\n    return [\n        1,\n        none.x, --<-\n    ]\n}\nf()" }],
        ["an argument after a function argument", { main: "const run = (f: any, v: any) => f()\nrun(() => {\n    print(1)\n}, none.x) --<-" }],
        ["a field's initializer", { main: "class C {\n    b = 1\n    a: number = none.x --<-\n    constructor() {\n        print(1)\n    }\n}\nC.new()" }],
        ["a static field's initializer", { main: "class C {\n    static b = 1\n    static a = none.x --<-\n}\nprint(C.a)" }],
        ["a field a subclass declares", { main: "class A {}\nclass B extends A {\n    a = none.x --<-\n}\nB.new()" }],
        ["a parameter's default", { main: "function f(\n    a: number,\n    b = none.x, --<-\n) {\n    return a\n}\nf(1)" }],
        ["a destructured parameter", { main: "function f({ a }: any) { --<-\n    return a\n}\nf(nil)" }],
        ["a helper the compiler wrote", { main: "const n = 1 + none --<-\nprint(n)" }],
        ["a spread's helper", { main: "const xs = [1, ...none] --<-\nprint(xs)" }],
        ["a compound assignment's helper", { main: "const o: any = {}\no.x += 1 --<-" }],
        // Printed over the lines they were written on.
        ["a call's later argument", { main: "print(\n    1,\n    none.x, --<-\n)" }],
        ["an argument of a call in an argument", { main: "const g = (a: any, b: any) => a\nprint(g(\n    1,\n    g(2, none.x), --<-\n))" }],
        ["a method call's argument", { main: "const o = { m(a: any, b: any) { return a } }\no:m(\n    1,\n    none.x, --<-\n)" }],
        ["an operand on a line of its own", { main: "const v = 1 +\n    none.x + --<-\n    2\nprint(v)" }],
        ["a condition's later line", { main: "const v = false\n    or none.x --<-\nprint(v)" }],
        ["a ternary's branch", { main: "const c = true\nconst v = c\n    ? none.x --<-\n    : 1\nprint(v)" }],
        ["a spread's value on its own line", { main: "print(\n    1,\n    ...none.x, --<-\n)" }],
        ["a nested ternary's last branch", { main: "const c = false\nconst v = c\n    ? 1\n    : c\n    ? 2\n    : none.x --<-\nprint(v)" }],
        ["a nested pattern", { main: "const {\n    a,\n    b: { c }, --<-\n} = { a: 1 } as any\nprint(c)" }],
        ["a destructured value on a later line", { main: "const {\n    a,\n} = none.x --<-\nprint(a)" }],
        ["a later optional link", { main: "const o: any = { a: {} }\nconst v = o\n    ?.a\n    ?.b.c\n    ?.d.e --<-\nprint(v)".replace("{ a: {} }", "{ a: { b: { c: { } } } }") }],
        ["a declaration its own closure reads", { main: "function f() {\n    const o: any = {\n        g: () => o.x,\n        b: none.x, --<-\n    }\n    return o\n}\nf()" }],
        ["a field in another file", {
            main: `import { C } from "./util"\nC.new()`,
            util: "const none: any = nil\nexport class C {\n    a = none.x --<-\n}",
        }],
    ]
    for (const [name, files] of raised) {
        const sources: Record<string, string> = { "tilua.config.json": JSON.stringify({ types: [] }) }
        let expected = ""
        for (const [file, text] of Object.entries(files)) {
            const source = file === "main" ? `const none: any = nil\n${text}` : text
            sources[`src/${file}.tilua`] = source
            const at = source.split("\n").findIndex(line => line.includes("--<-"))
            if (at >= 0) expected = `src/${file}.tilua:${at + 1}`
        }
        const result = await bundle({ entry: join(project(sources), "src/main.tilua"), typeCheck: false })
        if (!luauBinary || result.code === undefined) {
            if (result.code === undefined) failures.push(`line map: ${name}\n    no bundle: ${result.diagnostics.map(d => d.message).join("; ")}`)
            else skipped++
            continue
        }
        const file = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
        writeFileSync(file, result.code)
        let stderr = ""
        try {
            execFileSync(luauBinary, [file], { encoding: "utf8", stdio: "pipe" })
        } catch (error) {
            stderr = (error as { stderr?: string }).stderr ?? ""
        }
        const first = stderr.split(/\r?\n/)[0]
        check(`line map: an error in ${name} is reported where it was written`, first.split(": ")[0], expected)
    }
}

// The whole stack, however many files the output is: the import that ran a
// module, a caller `error`'s level names, a helper in another file, a file
// whose name has a space, and `console:error`'s own trace.
if (luauBinary) {
    const cases: [string, string, string, string, string[]][] = [
        ["an error as a module loads", `import { a } from "./util"\nprint(a)`, "const none: any = nil\nexport const a = none.x", "util",
            ["src/util.tilua:2: attempt", "    at src/main.tilua:1"]],
        ["error's level, in another file", `const m = import("./util")\nprint(1)\nm.f()`, `export function f() {\n    error("bad", 2)\n}`, "util",
            ["src/main.tilua:3: bad", "    at src/util.tilua:2 (f)", "    at src/main.tilua:3"]],
        ["a helper in another file", `const m = import("./util")\nprint(1)\nm.f(nil)`, "export function f(a: any) {\n    return 1 + a\n}", "util",
            ["src/util.tilua:2: attempt", "    at src/main.tilua:3"]],
        ["a file named with a space", `const m = import("./my util")\nprint(1)\nm.f(nil)`, "export function f(a: any) {\n    return a.x\n}", "my util",
            ["src/my util.tilua:2: attempt", "    at src/main.tilua:3"]],
        ["console:error, in another file", `const m = import("./util")\nprint(1)\nm.f()`, `export function f() {\n    console:error("told")\n}`, "util",
            ["[src/util:2]:", "    at src/util.tilua:2 (f)", "    at src/main.tilua:3"]],
    ]
    for (const output of ["single", "chunks", "files"] as const) for (const [name, main, util, file, expected] of cases) {
        const root = project({
            "tilua.config.json": JSON.stringify({ types: [LUAU], output, rootDir: "." }),
            "src/main.tilua": main,
            [`src/${file}.tilua`]: util,
        })
        const result = await bundle({ root, typeCheck: false, ...(output !== "files" && { entry: join(root, "src/main.tilua"), outFile: "main.luau" }) })
        const out = mkdtempSync(join(tmpdir(), "tilua-run-"))
        for (const { path, code } of result.files) {
            mkdirSync(dirname(join(out, path)), { recursive: true })
            writeFileSync(join(out, path), code)
        }
        let said = ""
        try {
            said = execFileSync(luauBinary, [output === "files" ? "src/main.luau" : "main.luau"], { cwd: out, encoding: "utf8", stdio: "pipe" })
        } catch (error) {
            said = `${(error as { stderr?: string }).stderr ?? ""}${(error as { stdout?: string }).stdout ?? ""}`
        }
        const missing = expected.filter(text => !said.includes(text))
        check(`line map (${output}): ${name}${missing.length ? ` — said ${said}` : ""}`, missing, [])
    }
}

// `static get` and `static set` run on the class itself, and through a class
// that extends it; an instance's accessor of the same name is its own.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [] }),
        "src/a.tilua": [
            "let held = 1",
            "export class A {",
            "    static other = 5",
            "    static get v(): number { return held }",
            "    static set v(n: number) { held = n * 2 }",
            "    static get fixed(): string { return \"fixed\" }",
            "    get v(): string { return \"instance\" }",
            "}",
        ].join("\n"),
        "src/main.tilua": [
            "import { A } from \"./a\"",
            "class B extends A {",
            "    static set w(n: number) { A.v = n + 1 }",
            "    static mine = 7",
            "}",
            "class C extends B {}",
            "print(A.v, A.fixed, A.other, A.new().v)",
            "A.v = 4",
            "print(A.v, B.v, C.v)",
            "C.v = 5",
            "print(A.v, C.v)",
            "B.w = 1",
            "print(A.v, C.fixed, C.mine)",
            "A.v += 1",
            "C.mine = 8",
            "print(A.v, B.mine, C.mine, B.new().v, A.name, C.name)",
        ].join("\n"),
    })
    runs("class: static accessors", await bundle({ entry: join(root, "src/main.tilua") }), [
        "1\tfixed\t5\tinstance", "8\t8\t8", "10\t10", "4\tfixed\t7", "10\t7\t8\tinstance\tA\tC",
    ])
    const thrown = await bundle({
        entry: join(project({
            "tilua.config.json": JSON.stringify({ types: [] }),
            "src/main.tilua": "const none: any = nil\nclass A {\n    static get v(): number {\n        return none.x\n    }\n}\nprint(A.v)",
        }), "src/main.tilua"),
        typeCheck: false,
    })
    fails("class: an error in a static getter names its line", thrown, "src/main.tilua:4: attempt")
}

/** Run a bundle that should fail, and check its error mentions `message`. */
function fails(name: string, result: BundleResult, message: string): void {
    if (result.code === undefined) {
        failures.push(`${name}\n    no bundle: ${result.diagnostics.map(d => d.message).join("; ")}`)
        return
    }
    validLuau(name, result.code)
    if (!luauBinary) {
        skipped++
        return
    }
    const file = join(mkdtempSync(join(tmpdir(), "tilua-run-")), "bundle.luau")
    writeFileSync(file, result.code)
    try {
        execFileSync(luauBinary, [file], { encoding: "utf8", stdio: "pipe" })
        failures.push(`${name}\n    the bundle ran without an error`)
    } catch (error) {
        const output = `${(error as { stderr?: string }).stderr ?? ""}${(error as { stdout?: string }).stdout ?? ""}`
        check(name, output.includes(message), true)
        if (!output.includes(message)) failures.push(`    got: ${output.trim()}`)
    }
}

{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [], paths: { "@/*": ["src/*"] } }),
        "src/main.tilua": `import { twice } from "./math"\nimport { NAME } from "@/names"\nprint(twice(21), NAME)\n`,
        "src/math.tilua": "export function twice(n: number): number {\n    return n * 2\n}\n",
        "src/names.tilua": `export const NAME = "tilua"\n`,
    })
    const result = await bundle({ entry: join(root, "src/main.tilua") })
    check("bundle: every module the entry reaches, named from the config's folder",
        result.modules, ["src/main", "src/math", "src/names"])
    runs("bundle: imports through relative paths and aliases", result, ["42\ttilua"])
}

{
    // a imports b, which imports a back while a is still loading.
    const root = project({
        "main.tilua": `import { a1, counter, bump } from "./a"\nprint("main", a1())\nbump()\nbump()\nprint("counter", counter)\n`,
        "a.tilua": [
        "import { readLate } from \"./b\"",
        "export let counter = 0",
        "export function a1(): string { return \"a1\" }",
        "export function hoisted(): string { return \"hoisted\" }",
        "export function bump() { counter += 1 }",
        "export const late = \"late\"",
        "print(\"a sees\", readLate())",
        "",
        "",
    ].join("\n"),
        "b.tilua": [
        "import { hoisted, late } from \"./a\"",
        "print(\"b during the cycle\", hoisted())",
        "export function readLate(): string { return late }",
        "",
        "",
    ].join("\n"),
    })
    runs("bundle: a cycle sees hoisted functions at once, and later values live",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }),
        ["b during the cycle\thoisted", "a sees\tlate", "main\ta1", "counter\t2"])
}

{
    // Reading what the other module has not initialized yet is an error, as in ES modules.
    const root = project({
        "main.tilua": `import { value } from "./a"\nprint(value)\n`,
        "a.tilua": `import { early } from "./b"\nexport const value = early\n`,
        "b.tilua": `import { value } from "./a"\nexport const early = value\n`,
    })
    fails("bundle: a value read across a cycle before it is initialized is an error",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }),
        "Cannot access 'value' before initialization: 'a' has not reached it yet")
}

{
    // Re-exports are references: a later change shows through them.
    const root = project({
        "main.tilua": `import { count, bump } from "./re"\nimport * as All from "./all"\nprint(count, All.count)\nbump()\nprint(count, All.count)\n`,
        "state.tilua": `export let count = 0\nexport function bump() { count += 1 }\n`,
        "re.tilua": `export { count, bump } from "./state"\n`,
        "all.tilua": `export * from "./state"\n`,
    })
    runs("bundle: re-exports and export * stay live",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }), ["0\t0", "1\t1"])
}

{
    const root = project({
        "main.tilua": `import * as Util from "./util"\nprint(Util.twice(4), Util.NAME, Util.default)\n`,
        "util.tilua": `export function twice(n: number): number { return n * 2 }\nexport const NAME = "util"\nexport default true\n`,
    })
    runs("bundle: import * as", await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }), ["8\tutil\ttrue"])
}

{
    const root = project({
        "main.tilua": `import { value } from "./m"\nvalue = 2\n`,
        "m.tilua": `export let value = 1\n`,
    })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("bundle: assigning to an import is an error, and leaves no bundle",
        [result.code, result.diagnostics.map(d => [d.category, d.message])],
        [undefined, [["scope", "Cannot assign to 'value' — it is an import"]]])
}

{
    const root = project({
        "main.tilua": `import { later, set } from "./m"\nprint(later)\nset()\nprint(later)\n`,
        "m.tilua": `export let later\nexport function set() { later = "set" }\n`,
    })
    runs("bundle: `export let` without a value is initialized to nil",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }), ["nil", "set"])
}

{
    const root = project({
        "main.tilua": `import def, { x as y } from "./m"\nimport { all } from "./re"\nprint(def.v, y, all)\n`,
        "m.tilua": `export const x = "x"\nexport default { v: "default" }\n`,
        "re.tilua": `export * from "./m"\nexport { x as all } from "./m"\n`,
    })
    runs("bundle: default, renamed and re-exported names",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }), ["default\tx\tx"])
}

{
    const root = project({
        "main.tilua": `import { Shape } from "./types"\nimport { value } from "./values"\nconst s: Shape = { r: value }\nprint(s.r)\n`,
        "types.tilua": "export type Shape = { r: number }\n",
        "values.tilua": "export const value = 3\n",
    })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("bundle: a module imported only for types is left out", result.modules, ["main", "values"])
    runs("bundle: and the rest still runs", result, ["3"])
}

{
    // `import type` is erased whatever it names: even a module whose code
    // would run is never required for it.
    const root = project({
        "main.tilua": `import type { Shape, noisy } from "./noisy"\nimport type * as N from "./noisy"\nconst s: Shape = { r: 1 }\nconst f: typeof noisy = function() {}\nconst n: N.Shape = s\nprint(s.r, n.r)\n`,
        "noisy.tilua": `print("noisy ran")\nexport type Shape = { r: number }\nexport function noisy() {}\n`,
    })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("bundle: a module reached only through import type is left out", result.modules, ["main"])
    runs("bundle: and never runs", result, ["1\t1"])
}

{
    const root = project({
        "main.tilua": `import type { value } from "./m"\nprint(value)\n`,
        "m.tilua": `export const value = 1\n`,
    })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("bundle: a type-only import used as a value is an error, and leaves no bundle",
        [result.code, result.diagnostics.map(d => [d.category, d.message])],
        [undefined, [["scope", "'value' is imported with 'import type' and can only be used as a type"]]])
}

{
    const root = project({ "main.tilua": `export const answer = 42\n` })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("bundle: an entry that exports returns its exports", flat(result.code ?? "").endsWith(`return result;`), true)
    // Run under `xpcall`, so an error nothing caught is reported in the
    // project's files before it is raised again.
    check("bundle: the entry runs under xpcall", flat(result.code ?? "").includes(
        `local ok, result = xpcall(function() return G.require("main"); end, G.fail); if not ok then error(result, 0); end`), true)
}

{
    const root = project({ "main.tilua": `import { nope } from "./missing"\nprint(nope)\n` })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("bundle: a module that cannot be found leaves no bundle",
        [result.code, result.diagnostics.map(d => [d.category, d.message])],
        [undefined, [["module", "Cannot find module './missing'"]]])
}

{
    const root = project({ "main.tilua": `const n: number = "text"\nprint(n)\n` })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: ["./defs.d.tilua"] } })
    check("bundle: type errors are reported and the bundle is still written",
        [result.code !== undefined, result.diagnostics.filter(d => d.category === "type").map(d => d.message)],
        [true, [`Type '"text"' is not assignable to 'number'`]])
}

{
    // An iteration is `[step, state, first]` — an array like any other, which
    // the loop takes the three of, rather than a table it walks the values of.
    const root = project({
        "main.tilua": [
            `const names = ["a", "b"]`,
            `type Walk = [(t: string[], previous: [number, string] | nil) => [number, string] | nil, string[], nil]`,
            `const walk: Walk = [function(t, previous) {`,
            `    const i = if previous == nil then 1 else previous[1] + 1`,
            `    const name = t[i]`,
            `    if (name == nil) { return nil }`,
            `    return [i, name]`,
            `}, names, nil]`,
            'for (const [i, name] of walk) { print(`${i}${name}`) }',
        ].join("\n") + "\n",
    })
    const result = await bundle({ entry: join(root, "main.tilua") })
    check("an iteration is looped with as its three parts",
        result.code?.includes("for item in tilua_unpack(walk, 1, 3) do"), true)
    runs("an iteration walks what its steps answer", result, ["1a", "2b"])
}

{
    // Most of the language in one program, checked by what it prints.
    const root = project({
        "main.tilua": [
            `import { Stack } from "./stack"`,
            `type Point = { x: number, y: number }`,
            `const table = { note: "shadows the global" }`,
            `const point: Point = { x: 1, y: 2 }`,
            `const { x, y: py = 9, ...others } = { ...point, z: 3, w: 4 }`,
            `let count = 0`,
            // A table is walked as it is. Not `pairs(others)`: with no library
            // that is Luau's own, answering three values where tilua has one.
            `for (const value of others) { count += 1 }`,
            `const [first, , third = "three", ...tail] = ["one", "two", nil, "four", "five"]`,
            `function sum({ a, b = 10 }: { a: number, b?: number }, scale = 1): number {`,
            `    return (a + b) * scale`,
            `}`,
            `const values = [0, ...[1, 2], sum({ a: 1 }), sum({ a: 1, b: 1 }, 2)]`,
            `let total = 0`,
            `for (const v of values) { total += v }`,
            `const stack = Stack.new()`,
            `stack:push(5)`,
            `const label = if total > 10 then "big" else "small"`,
            `let a = 1`,
            `let b = 2`,
            `{ a, b } = { a: b, b: a }`,
            `print(\`\${x} \${py} \${count} \${first} \${third} \${tail.length} \${total} \${label} \${stack:size()} \${a}\${b} 100%\`, table.note, ...scriptArgs)`,
        ].join("\n"),
        "stack.tilua": [
        "export const Stack = {}",
        "Stack.__index = Stack",
        "function Stack.new() {",
        "    return setmetatable({ items: [] }, Stack)",
        "}",
        "function Stack:push(value: number) {",
        "    table.insert(self.items, value)",
        "}",
        "function Stack:size(): number {",
        "    return self.items.length",
        "}",
        "",
        "",
    ].join("\n"),
    })
    runs("bundle: the language at runtime",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }),
        ["1 2 2 one three 2 18 big 1 21 100%\tshadows the global"])
}

{
    const root = project({ "main.tilua": `const G = 1\nprint(G)\n` })
    runs("bundle: the module table avoids the modules' names",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }), ["1"])
}

{
    const root = project({
        "main.tilua": [
        "type Node = { name: string, child: Node | nil, greet: (self: Node, suffix: string) => string, pair: () => [number, number] }",
        "let reads = 0",
        "let argued = 0",
        "function arg(): string {",
        "    argued += 1",
        "    return \"!\"",
        "}",
        "function make(name: string, child: Node | nil): Node {",
        "    return { name, child, greet: function(self: Node, suffix: string): string { return self.name + suffix }, pair: function(): [number, number] { return [1, 2] } }",
        "}",
        "const leaf = make(\"leaf\", nil)",
        "const root = make(\"root\", leaf)",
        "const none: Node | nil = nil",
        "function get(n: Node | nil): Node | nil {",
        "    reads += 1",
        "    return n",
        "}",
        "print(root?.name, none?.name, root?.child?.name, leaf?.child?.name)",
        "print(root?:greet(arg()), none?:greet(arg()), argued)",
        "print(get(root)?.child?.name, get(none)?.child?.name, reads)",
        "print(root?.child:greet(\"?\"), (none?.child) == nil)",
        "const [first, second] = root.pair()",
        "print(first, second)",
        "none?:greet(arg())",
        "root?.child?:greet(arg())",
        "get(root)?.child?:greet(arg())",
        "print(argued, reads)",
        "function spread(...nodes: (Node | nil)[]): string | nil {",
        "    return nodes[1]?.child?.name",
        "}",
        "print(spread(root), spread(nil))",
        "",
        "",
    ].join("\n"),
    })
    runs("bundle: optional chains",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }),
        [
            "root\tnil\tleaf\tnil",
            "root!\tnil\t1",
            "leaf\tnil\t2",
            "leaf?\ttrue",
            "1\t2",
            "3\t3",
            "leaf\tnil",
        ])
    const code = (await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })).code ?? ""
    check("bundle: an optional read on a name is a call, which any Lua has",
        code.includes("if root == nil then nil else root.name"), false)
    const forLuau = (await bundle({ entry: join(root, "main.tilua"), config: { types: [LUAU] } })).code ?? ""
    check("luau: an optional read on a name is an `if` expression",
        forLuau.includes("if root == nil then nil else root.name"), true)
}
// An `if` expression compared is parenthesized, or its `else` takes the whole
// comparison: `o?.store ~= false` is true for a missing `o`, as in TypeScript.
runs("luau: an optional read compared, as in TypeScript", await compile([
    "function check(o?: { store?: boolean }): void {",
    "    print(o?.store ~= false, o?.store == true, not o?.store)",
    "}",
    "check()",
    "check({ store: false })",
].join("\n"), { types: [LUAU] }), ["true\tfalse\ttrue", "false\tfalse\ttrue"])
runs("optional chains and ?? worked out by statements run as in JavaScript", await compile([
    "type N = { child: N | nil, name: string, flag: boolean | nil }",
    "const leaf: N = { child: nil, name: \"leaf\", flag: false }",
    "const root: N = { child: leaf, name: \"root\", flag: nil }",
    "const none: N | nil = nil",
    "let calls = 0",
    "function get(n: N | nil): N | nil { calls += 1; return n }",
    "const a = get(root)?.child?.name",
    "const b = get(none)?.child?.name ?? \"fallback\"",
    "const c = get(root)?.child?.flag ?? true",
    "print(a, b, c, calls)",
    "function pick(n: N | nil): string { if (get(n)?.child?.name) { return \"child\" } else if (get(n)?.name) { return \"self\" } return \"none\" }",
    "print(pick(root), pick(leaf), pick(nil), calls)",
    "function name(n: N | nil): string | nil { return get(n)?.child?.name }",
    "print(name(root), name(leaf), calls)",
    "const t: { [string]: string | nil } = {}",
    "t.k = get(none)?.name ?? get(root)?.child?.name",
    "const { name: n } = get(root)?.child ?? root",
    "print(t.k, n, calls)",
    "",
].join("\n")) as BundleResult, ["leaf\tfallback\tfalse\t3", "child\tself\tnone\t8", "leaf\tnil\t10", "leaf\tleaf\t13"])
runs("pairs, ipairs and string.gmatch as Lua's own loops run as the iteration does", await compile([
    "const o: { [string]: number } = { a: 1, b: 2 }",
    "let sum = 0",
    "for (const [k, v] of pairs(o)) { sum += v }",
    "const list = [10, 20, 30]",
    "let seen = \"\"",
    "for (const [i, v] of ipairs(list)) { if (i == 2) { continue } seen += `${i}:${v} ` }",
    "for (const [, v] of ipairs(list)) { if (v == 20) { break } seen += `${v} ` }",
    "for (const [key, value = \"none\"] of string.gmatch(\"a=1,b=\", \"(%w+)=(%w*)\")) { seen += `${key}=${value} ` }",
    "print(sum, seen)",
    "",
].join("\n")) as BundleResult, ["3\t1:10 3:30 10 a=1 b="])

// What a call means is the type library's to say: the compiler asks, the
// library answers with what to call instead and the Luau behind it.
{
    const lowering = [
        "const runtime = [",
        "    'local __NAME__ = {}',",
        "    'function __NAME__.first(t) return t[1] end',",
        "    'function __NAME__.shout(s) return string.upper(s) .. \"!\" end',",
        "].join('\\n')",
        "",
        "export default {",
        "    runtime: { own: runtime },",
        "    methodCall({ method, receiver, use }) {",
        "        const array = receiver?.kind === 'array' || receiver?.kind === 'tuple'",
        "        const text = receiver?.kind === 'primitive' && receiver.name === 'string'",
        "        const literal = receiver?.kind === 'literal' && receiver.base === 'string'",
        "        if (array && method === 'first') return { callee: `${use('own')}.first` }",
        "        if ((text || literal) && method === 'shout') return { callee: `${use('own')}.shout` }",
        "        return undefined",
        "    },",
        "}",
    ].join("\n")
    const manifest = (extra: Record<string, unknown> = {}): string => JSON.stringify({
        name: "@tilua-types/own",
        tilua: { types: "index.d.tilua", lowering: "lowering.mjs", ...extra },
    })
    const definitions = [
        "declare function print(...args: unknown[]): nil",
        // A library adds to the language's metatables, and lowers what it adds.
        "declare metatable<T> T[]: { __index: { first: (self: T[]) => T | nil, nope: (self: T[]) => T | nil } }",
        "declare metatable string: { __index: { shout: (self: string) => string } }",
    ].join("\n")

    const root = project({
        "node_modules/@tilua-types/own/package.json": manifest(),
        "node_modules/@tilua-types/own/index.d.tilua": definitions,
        "node_modules/@tilua-types/own/lowering.mjs": lowering,
        "main.tilua": `print(([3, 4]):first(), ("hi"):shout())`,
    })
    runs("bundle: a type library's own lowering",
        await bundle({ entry: join(root, "main.tilua"), config: { types: ["own"] } }), ["3\tHI!"])

    const claimed = (await bundle({ entry: join(root, "main.tilua"), config: { types: ["own"] } })).code ?? ""

    // Declared in the types but not lowered: left as a method call, for the
    // value itself to answer.
    const unclaimed = project({
        "node_modules/@tilua-types/own/package.json": manifest(),
        "node_modules/@tilua-types/own/index.d.tilua": definitions,
        "node_modules/@tilua-types/own/lowering.mjs": lowering,
        "main.tilua": "const v = ([1]):nope()\n",
    })
    const left = (await bundle({ entry: join(unclaimed, "main.tilua"), config: { types: ["own"] } })).code ?? ""

    // And with no library at all, nothing is lowered.
    const bare = project({ "main.tilua": "const v = ([1]):first()\n" })
    const plain = (await bundle({ entry: join(bare, "main.tilua"), config: { types: [] } })).code ?? ""

    check("bundle: the library's runtime is emitted once, and only what it claims", [
        claimed.includes("function tilua_own.first"),
        (claimed.match(/local tilua_own = /g) ?? []).length,
        left.includes(":nope()"),
        plain.includes(":first()"),
    ], [true, 1, true, true])

    // A module that will not load is reported, and the build goes on.
    const broken = project({
        "node_modules/@tilua-types/own/package.json": manifest(),
        "node_modules/@tilua-types/own/index.d.tilua": definitions,
        "node_modules/@tilua-types/own/lowering.mjs": "export default",
        "main.tilua": "const v = ([1]):first()\n",
    })
    const result = await bundle({ entry: join(broken, "main.tilua"), config: { types: ["own"] } })
    check("bundle: a lowering module that will not load is a problem, not a crash", [
        result.diagnostics.some(d => d.message.includes("failed to load")),
        (result.code ?? "").includes(":first()"),
    ], [true, true])
}

{
    const root = project({
        "main.tilua": [
        "let argued = 0",
        "function arg(): string {",
        "    argued += 1",
        "    return \"!\"",
        "}",
        "const call: ((s: string) => string) | nil = function(s: string): string { return \"got\" + s }",
        "const none: ((s: string) => string) | nil = nil",
        "print(call?.(arg()), none?.(arg()), argued)",
        "none?.(arg())",
        "call?.(arg())",
        "print(argued)",
        "type Names = \"a\" | \"b\"",
        "const per = { a: function(): string { return \"A\" } } as const satisfies { [Names]: () => string }",
        "let key: Names = \"a\"",
        "print(per[key]?.())",
        "key = \"b\"",
        "print(per[key]?.())",
        "",
        "",
    ].join("\n"),
    })
    runs("bundle: optional calls",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }),
        ["got!\tnil\t1", "2", "A", "nil"])
}

{
    const root = project({
        "main.tilua": [
            `const a = 1`,
            `--@tilua-ignore`,
            `a = 2`,
            `const n: number = "x" --@tilua-expect-error covers the next line of code, not its own`,
            `--@tilua-expect-error`,
            `print(a)`,
        ].join("\n"),
        "quiet.tilua": `--@tilua-nocheck\nconst b = 1\nb = 2\nconst s: number = "x"\n`,
    })
    const loud = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("bundle: directives suppress scope and type errors, and an unused expect-error is one",
        loud.diagnostics.map(d => `${d.line}: ${d.message}`),
        ["4: Type '\"x\"' is not assignable to 'number'", "4: Unused '@tilua-expect-error' directive", "5: Unused '@tilua-expect-error' directive"])
    const linted = await bundle({ entry: join(project({
        "main.tilua": [
            `declare n: number`,
            `--@tilua-expect-warning`,
            `print(n == "x")`,
            `--@tilua-expect-warning`,
            `print(n)`,
        ].join("\n"),
    }), "main.tilua"), config: { types: [] } })
    check("bundle: expect-warning takes a warning, and unused it is a warning",
        linted.diagnostics.map(d => `${d.line}: ${d.severity ?? "error"}: ${d.message}`),
        ["4: warning: Unused '@tilua-expect-warning' directive"])
    const unknown = project({
        "main.tilua": `counter = 1\nprint(counter)\nprint(typo)\n`,
        "defs.d.tilua": `declare function print(...args: unknown[]): nil\n`,
    })
    const withUnknown = await bundle({ entry: join(unknown, "main.tilua"), config: { types: ["./defs.d.tilua"] } })
    check("bundle: a name nothing declares is reported, and still builds",
        [withUnknown.diagnostics.map(d => d.message), withUnknown.code !== undefined], [["Cannot find name 'typo'"], true])
    const quiet = await bundle({ entry: join(root, "quiet.tilua"), config: { types: [] } })
    check("bundle: nocheck builds a file with scope errors", [quiet.diagnostics, quiet.code !== undefined], [[], true])
}

{
    const source = [
        "let Resource: ReturnType<typeof Load> | nil",
        "const early = parity(4)",
        "function Load() {",
        "    return { level: Config.level, even: parity(4) }",
        "}",
        "function parity(n: number): string {",
        "    function isEven(k: number): boolean {",
        "        if (k == 0) { return true }",
        "        return isOdd(k - 1)",
        "    }",
        "    function isOdd(k: number): boolean {",
        "        if (k == 0) { return false }",
        "        return isEven(k - 1)",
        "    }",
        "    return if isEven(n) then \"even\" else \"odd\"",
        "}",
        "const Config = { level: 3 }",
        "Resource = Load()",
        "print(early, Resource.level, Resource.even, parity(3))",
        "",
        "",
    ].join("\n")
    const root = project({ "main.tilua": source })
    runs("bundle: functions are hoisted, and see the module's later names",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }), ["even\t3\teven\todd"])
    // Outside a bundle: the same, as one file.
    const single = await compile(source)
    check("compile: a function used above its declaration is hoisted whole", single.diagnostics.map(d => d.message), [])
    if (single.code !== undefined) runs("compile: hoisted functions run", { code: single.code, diagnostics: [], modules: [] } as unknown as BundleResult, ["even\t3\teven\todd"])
}

{
    const root = project({
        "tags.tilua": [
            "export function Tags(a: number, b: number): boolean",
            "export function Tags(a?: number, b?: number): string",
            "export function Tags(a: number = 1, b?: number): string {",
            "    return tostring(a) + tostring(b)",
            "}",
            "",
            "",
        ].join("\n"),
        "main.tilua": `import { Tags } from "./tags"\nprint(Tags(1, 2))\n`,
        "defs.d.tilua": "declare function print(...args: unknown[]): nil\ndeclare function tostring(value: unknown): string\n",
    })
    runs("bundle: an exported overload set is one function",
        await bundle({ entry: join(root, "main.tilua"), config: { types: ["./defs.d.tilua"] } }), ["12"])
}

{
    const source = [
        "function Setup() {",
        "    let EventManager = {",
        "        Connections: [1, 2],",
        "        Count: function() {",
        "            return EventManager.Connections.length",
        "        }",
        "    }",
        "    return EventManager",
        "}",
        "function Sibling() {",
        "    const read = function() { return later }",
        "    const later = 7",
        "    return read()",
        "}",
        "const shadow = 1",
        "do {",
        "    const shadow = shadow + 1",
        "    print(Setup().Count(), Sibling(), shadow)",
        "}",
        "",
        "",
    ].join("\n")
    const root = project({ "main.tilua": source })
    runs("bundle: a closure reads the name its own value is bound to",
        await bundle({ entry: join(root, "main.tilua"), config: { types: [] } }), ["2\t7\t2"])
    const single = await compile(source)
    if (single.code !== undefined) {
        runs("compile: the same outside a bundle",
            { code: single.code, diagnostics: [], modules: [] } as unknown as BundleResult, ["2\t7\t2"])
    }
}

function findLuau(): string | undefined {
    const candidates = [process.env.LUAU, "luau"].filter((c): c is string => !!c)
    const empty = join(mkdtempSync(join(tmpdir(), "tilua-probe-")), "empty.luau")
    writeFileSync(empty, "")
    for (const candidate of candidates) {
        try {
            execFileSync(candidate, [empty], { stdio: "ignore" })
            return candidate
        } catch {
            // not this one
        }
    }
    return undefined
}

// A spread argument is `table.unpack` — directly when it is last, which is
// the only place Lua expands a list, and around the whole argument list
// otherwise.
await lowers("a spread argument last is Lua's own expansion",
    "declare xs: number[]\nf(1, ...xs)",
    "local tilua_unpack = table.unpack or unpack; f(1, tilua_unpack(xs));")
await lowers("a spread anywhere else builds the list first",
    "declare xs: number[]\nf(...xs, 1)",
    "local tilua_unpack = table.unpack or unpack; local tilua_move = table.move or function(from, first, last, at, to) for i = first, last do to[at + i - first] = from[i]; end; return to; end; local function tilua_concat(...) local result = {}; "
    + "for i = 1, select(\"#\", ...) do local part = select(i, ...); tilua_move(part, 1, #part, #result + 1, result); end; "
    + "return result; end; "
    + "f(tilua_unpack(tilua_concat(xs, { 1 })));")
// `...[a, b]` is the Luau pack `a, b`, written out rather than unpacked.
await lowers("a spread array literal is its values",
    "f(...[1, 2])\nf(0, ...[1, ...[2, 3]], 4)",
    "f(1, 2); f(0, 1, 2, 3, 4);")
await lowers("a spread literal's last call is one value, as its type says",
    "f(...[1, g()])\nf(g(), 1)\nf(...[1, g()], 2)",
    "f(1, (g())); f(g(), 1); f(1, g(), 2);")
await lowers("a spread array literal in an array is its values",
    "const xs = [0, ...[1, 2], 3]",
    "local xs = { 0, 1, 2, 3 };")
// A string's, an array's and a table's methods are the language's: with no
// library at all, the compiler lowers them into its own runtime. A string's
// Lua methods stay what they are.
{
    const lowered = await compile([
        "const names = [\"a\", \"bb\"]",
        "const long = names:filter(n => n.length > 1)",
        "const up = (\"x\"):upper()",
        "const trimmed = (\" x \"):trim()",
        "const keys = { b: 1, a: 2 }:keys()",
    ].join("\n"))
    const code = lowered.code ?? ""
    check("language methods: lowered with no library", [
        lowered.diagnostics.map(d => d.message),
        code.includes("tilua_array.filter(names,"),
        code.includes(":upper()"),
        code.includes("tilua_string.trim("),
        /tilua_object\.keys\(\{\s*"b",\s*"a"\s*\}, false,/.test(code),
        code.includes("function tilua_array.filter"),
        code.includes("function tilua_array.map"),
    ], [[], true, true, true, true, true, true])
}

// A string narrowed by `~= ""` is a difference type (`string` less `""`): its
// methods are still a string's, `match` answering the capture array.
{
    const lowered = await compile([
        "function get(): string | nil { return \"a12\" }",
        "const s: string | nil = get()",
        "if (s == nil or s == \"\") error(\"none\", 0)",
        "const digits = s:match(\"(%d+)\")",
        "const t: string = get() ?? \"\"",
        "if (t ~= \"\") print(t:trim())",
    ].join("\n"))
    const code = lowered.code ?? ""
    check("language methods: a string narrowed by ~= \"\"", [
        lowered.diagnostics.map(d => d.message),
        code.includes("tilua_string.match(s,"),
        code.includes("tilua_string.trim(t)"),
    ], [[], true, true])
}

// A table's `Object` methods: typed, and run.
{
    const root = project({
        "main.tilua": [
            "declare function setmetatable<T>(t: T, mt: unknown): T",
            "const base = setmetatable({ own: 1 }, { __index: { lent: 2 } })",
            "print(base:hasOwn(\"own\"), base:hasOwn(\"lent\"), base:hasOwnProperty(\"own\"))",
            "const merged = { a: 1 }:assign({ b: \"two\" }, { a: 3 })",
            "const a: number = merged.a",
            "const b: string = merged.b",
            "print(a, b)",
            // Four sources: past what the overloads spell out, and a nil skipped.
            "const many = { a: 1 }:assign({ b: 2 }, nil, { c: 3 }, { d: 4 })",
            "print(many:hasOwn(\"b\"), many:hasOwn(\"d\"))",
            "const point = { x: 1 }",
            "print(point:isFrozen())",
            "const frozen = point:freeze()",
            "print(frozen == point, point:isFrozen(), frozen.x)",
        ].join("\n"),
    })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("object methods: type-check", result.diagnostics.map(d => d.message), [])
    runs("object methods: hasOwn, assign, freeze, isFrozen", result, [
        "true\tfalse\ttrue", "3\ttwo", "true\ttrue", "false", "true\ttrue\t1",
    ])
    const readonly = await bundle({ entry: join(project({ "main.tilua": "const p = { x: 1 }:freeze()\np.x = 2\n" }), "main.tilua"), config: { types: [] } })
    check("object methods: what freeze answers is readonly",
        readonly.diagnostics.map(d => d.message), ["Cannot assign to 'x' because it is a read-only property"])
}

// Several results are an array — a table, returned and taken apart like any.
await lowers("several results are an array, and a destructuring reads it",
    [
        "function two(): [number, string] {",
        "    return [1, \"a\"]",
        "}",
        "const [n, s] = two()",
        "const both = two()",
        "",
        "",
    ].join("\n"),
    "local function two() return { 1, \"a\" }; end; local ref = two(); local n, s = ref[1], ref[2]; local both = two();")
// A call is one value: kept to one as an argument, in a `return` and as an
// array's last element, typed or not. Only a function whose type says it
// returns several values (`() => ...[A, B]`) hands over more.
await lowers("a call is one value, wherever a list ends",
    "declare function typed(): number\nprint(1, untyped())\nprint(typed())\nfunction f() {\n    return untyped()\n}\nconst xs = [untyped()]",
    "print(1, (untyped())); print((typed())); local function f() return (untyped()); end; local xs = { (untyped()) };")
// Several values: `return ...list`, and a function typed `() => ...[A, B]`.
// A list (an array, a call's arguments, a `return`) takes all of them; a value
// is the first one.
await lowers("several values: `return ...[a, b]` is Luau's own `return a, b`",
    "function m(): ...[number, number, number] {\n    return ...[1, 2, 3]\n}\nconst arrow = () => ...[\"a\", \"b\"]",
    "local function m() return 1, 2, 3; end; local arrow = function() return \"a\", \"b\"; end;")
await lowers("several values: a list takes all of them, a value the first",
    "function m(): ...[number, number, number] {\n    return ...[1, 2, 3]\n}\nconst all = [m()]\nconst first = m()\nprint(m())\nfunction pass() { return m() }",
    "local function m() return 1, 2, 3; end; local all = { m() }; local first = m(); print(m()); local function pass() return m(); end;")
await lowers("several values: in the middle of a list, all of them in their places",
    "function m(): ...[number, number, number] {\n    return ...[1, 2, 3]\n}\nconst mid = [0, m(), 4]",
    `local tilua_move = table.move or function(from, first, last, at, to) for i = first, last do to[at + i - first] = from[i]; end; return to; end; `
    + `local function tilua_concat(...) local result = {}; for i = 1, select("#", ...) do local part = select(i, ...); tilua_move(part, 1, #part, #result + 1, result); end; return result; end; `
    + `local function m() return 1, 2, 3; end; local mid = tilua_concat({ 0 }, { m() }, { 4 });`)
await lowers("several values: in parentheses, the first one",
    "function m(): ...[number, number, number] {\n    return ...[1, 2, 3]\n}\nconst one = [(m())]",
    "local function m() return 1, 2, 3; end; local one = { (m()) };")
await lowers("several values: a tuple returned whole, `nil`s and all",
    "const t: [number | nil, string] = [nil, \"a\"]\nfunction f(): ...[number | nil, string] { return ...t }",
    "local tilua_unpack = table.unpack or unpack; local t = { nil, \"a\" }; local function f() return tilua_unpack(t, 1, 2); end;")
await lowers("several values: a `return` that leaves a `try` keeps them all",
    "function f(): ...[number, string] {\n    try {\n        return ...[1, \"a\"]\n    } catch (e) {\n        return ...[0, \"b\"]\n    }\n}",
    "local tilua_unpack = table.unpack or unpack; local function tilua_pack(...) return { n = select(\"#\", ...), ... }; end; "
    + "local function f() local packed = tilua_pack(pcall(function() return 1, 1, \"a\"; end)); local ok, result = packed[1], packed[2]; "
    + "if not ok then local e = result; return 0, \"b\"; elseif result == 1 then return tilua_unpack(packed, 3, packed.n); end; end;")
await lowers("several values: a loop takes each step's values as its own variables",
    "declare function step(): ...[number, string] | [nil]\nfor (const [n, s] of step) { print(n, s) }\nfor (const pair of step) { print(pair) }",
    "for n, s in step do print(n, s); end; for value, value2 in step do local pair = { value, value2 }; print(pair); end;")
// A class instance has `__iter` as a metamethod: Luau's own `for` calls it,
// with every value it answers, and nothing reads `__iter` off the instance —
// a `SharedTable` lets nothing be read that way. A table that only has an
// `__iter` field is asked for it, and so is everything in Lua 5.1, which has
// no such loop.
const WALKED_VIA_ITER = [
    "declare class Shared {",
    "    __iter: (self: Shared) => ((t: any, k: number) => ...[number, string])",
    "}",
    "declare shared: Shared",
    "for (const [k, v] of shared) { print(k, v) }",
    "declare plain: { __iter: () => () => number | nil }",
    "for (const n of plain) { print(n) }",
].join("\n")
await lowersLuau("an instance's `__iter` is walked by Luau's own `for`", WALKED_VIA_ITER,
    "for k, v in shared do print(k, v); end; for n in plain:__iter() do print(n); end;")
await lowers("an instance's `__iter` is called in Lua 5.1", WALKED_VIA_ITER,
    "for k, v in shared:__iter() do print(k, v); end; for n in plain:__iter() do print(n); end;")
await lowers("`scriptArgs` is the script's own `...`, as an array",
    "const first = scriptArgs[1]",
    "local scriptArgs = { ... }; local first = scriptArgs[1];")

// A library puts its own function where a global stands — `pcall` answering
// `{ success, data, error }` — for a call and for the global read as a value,
// a member of a global table (`string.find`) included.
{
    const plugin: LoweringPlugin = {
        runtime: { result: "local __NAME__ = {}\nfunction __NAME__.pcall(...) return { ... } end\nfunction __NAME__.find(...) return { ... } end\n" },
        globalCall: ({ name, use }) => name === "pcall" ? { callee: `${use("result")}.pcall` }
            : name === "string.find" ? { callee: `${use("result")}.find` }
            : undefined,
        globalValue: ({ name, use }) => name === "pcall" ? `${use("result")}.pcall`
            : name === "string.find" ? `${use("result")}.find`
            : undefined,
    }
    const program = parseTilua([
        "declare function load(): number",
        "const result = pcall(load)",
        "const later = pcall",
        "const found = string.find(\"abc\", \"b\")",
        "const finder = string.find",
        "",
    ].join("\n"))
    const scopes = analyzeScopesTilua(program)
    const result = lower(program, scopes, { types: analyzeTypesTilua(program, scopes, {}), lowerings: [{ plugin, from: "test" }] })
    const code = flat(printLuau(luau.program(result.statements)))
    check("globals: a library's own function stands where the global did", [
        code.includes("local result = tilua_result.pcall(load);"),
        code.includes("local later = tilua_result.pcall;"),
        code.includes("local found = tilua_result.find(\"abc\", \"b\");"),
        code.includes("local finder = tilua_result.find;"),
    ], [true, true, true, true])
}

// Lua's standard library is always there, so is how it runs: `pcall` answers
// one value and `console:log` says where it was called, with no type library
// named — and with `noLib`, neither.
{
    const program = parseTilua("declare function load(): number\nconst result = pcall(load)\nconsole:log(result)\n")
    const scopes = analyzeScopesTilua(program)
    const lowered = (noLib: boolean): string => flat(printLuau(luau.program(lower(program, scopes, {
        types: analyzeTypesTilua(program, scopes, { noLib }), noLib, file: "src/a.tilua",
    }).statements)))
    const standard = lowered(false)
    check("standard library: lowered with no library named", [
        standard.includes("local result = tilua_result.pcall(load);"),
        standard.includes('tilua_console.log("[src/a:3]:", nil, result);'),
    ], [true, true])
    check("standard library: `noLib` leaves it out", lowered(true), "local result = pcall(load); console:log(result);")
}

// A rest parameter is Lua's `{...}` under a name: the function still takes
// `...`, and the array of it is a local.
await lowers("a rest parameter is the varargs, named",
    [
        "function join(sep, ...parts) {",
        "    return parts",
        "}",
        "",
        "",
    ].join("\n"),
    "local function join(sep, ...) local parts = { ... }; return parts; end;")
// Read only the ways Luau's `...` reads itself, it stays `...`: no array.
await lowers("a rest parameter read as `...` reads stays `...`",
    [
        "function f(...args: number[]) {",
        "    print(args[1], args.length)",
        "    const [a, b] = args",
        "    g(0, ...args)",
        "    const all = [1, ...args]",
        "    return ...args",
        "}",
    ].join("\n"),
    "local function f(...) print((select(1, ...)), (select(\"#\", ...))); local a, b = ...; g(0, ...); local all = { 1, ... }; return ...; end;")
await lowers("a rest parameter read any other way is the array",
    [
        "function f(...args: number[]) { return args }",
        "function g(...args: number[]) { return () => args[1] }",
        "function h(...args: number[]) { const i = 1; return args[i] }",
    ].join("\n"),
    "local function f(...) local args = { ... }; return args; end; "
    + "local function g(...) local args = { ... }; return function() return args[1]; end; end; "
    + "local function h(...) local args = { ... }; local i = 1; return args[i]; end;")
await lowers("several values taken apart straight: `const [a, b] = [f()]`",
    "function m(): ...[number, string] { return ...[1, \"a\"] }\nconst [n, s] = [m()]",
    "local function m() return 1, \"a\"; end; local n, s = m();")

// --- classes ----------------------------------------------------------------
// What a class lowers to is one table per class and one table per instance,
// with the instance's metatable pointing at the class — so the only way to be
// sure is to run it.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [] }),
        "shape.tilua": [
            "export class Shape {",
            "    name: string",
            "    sides = 0",
            "    static made = 0",
            "    constructor(name: string) {",
            "        this.name = name",
            "        Shape.made += 1",
            "    }",
            "    function area(): number {",
            "        return 0",
            "    }",
            "    function describe(): string {",
            "        return this.name + \" has area \" + tostring(this:area())",
            "    }",
            "    get label(): string {",
            "        return \"<\" + this.name + \">\"",
            "    }",
            "    set label(value: string) {",
            "        this.name = value",
            "    }",
            "    static function count(): number {",
            "        return Shape.made",
            "    }",
            "}",
            "",
            "",
            "",
        ].join("\n"),
        "main.tilua": [
            "import { Shape } from \"./shape\"",
            "",
            "class Square extends Shape {",
            "    side: number",
            "    sides = 4",
            "    constructor(side: number) {",
            "        super(\"square\")",
            "        this.side = side",
            "    }",
            "    function area(): number {",
            "        return this.side * this.side",
            "    }",
            "    function describe(): string {",
            "        return super.describe() + \" (square)\"",
            "    }",
            "}",
            "",
            "-- No constructor of its own: it takes what Square takes.",
            "class Tile extends Square {",
            "}",
            "",
            "const s = Square.new(3)",
            "print(s:describe())",
            "print(s.label, s.sides, s.side)",
            "s.label = \"box\"",
            "print(s:describe())",
            "",
            "const t = Tile.new(2)",
            "print(t:describe(), t.label)",
            "print(Shape.count(), Square.count(), Square.made)",
            "",
            "-- The instance points at the class, so a method added to the class",
            "-- afterwards is there on instances already built.",
            "print(getmetatable(s) == Square, getmetatable(t) == Tile)",
            "",
            "",
            "",
        ].join("\n"),
    })
    const result = await bundle({ entry: join(root, "main.tilua") })
    check("class: the bundle type-checks", result.diagnostics.map(d => d.message), [])
    runs("class: instances, inheritance, super, accessors and statics", result, [
        "square has area 9 (square)",
        "<square>\t4\t3",
        "box has area 9 (square)",
        "square has area 4 (square)\t<square>",
        "2\t2\t2",
        "true\ttrue",
    ])
}

// A static is set once the class is whole, top to bottom, as in TypeScript:
// one may build an instance, and a later one may read an earlier one.
runs("class: statics run after the methods and `new`, in order", await compile([
    "class Vec {",
    "    static zero = Vec.new(0, 0)",
    "    static unit = Vec.zero:plus(Vec.new(1, 1))",
    "    x: number",
    "    y: number",
    "    constructor(x: number, y: number) {",
    "        this.x = x",
    "        this.y = y",
    "    }",
    "    function plus(other: Vec): Vec {",
    "        return Vec.new(this.x + other.x, this.y + other.y)",
    "    }",
    "}",
    "print(Vec.zero.x, Vec.unit.y)",
].join("\n")) as BundleResult, ["0\t1"])

// The memory model, as the language promises it: an instance points at its
// class, a class points at the one it extends, and nothing is copied per
// instance. Only running it can show that.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [] }),
        "box.tilua": [
            "export default class Box<T> {",
            "    value: T",
            "    constructor(value: T) {",
            "        this.value = value",
            "    }",
            "    function get(): T {",
            "        return this.value",
            "    }",
            "    function map<R>(f: (value: T) => R): Box<R> {",
            "        return Box.new(f(this.value))",
            "    }",
            "}",
            "",
            "",
            "",
        ].join("\n"),
        "main.tilua": [
            "import Box from \"./box\"",
            "",
            "class Base {",
            "    n = 1",
            "}",
            "class Derived extends Base {",
            "}",
            "",
            "const base = Base.new()",
            "const derived = Derived.new()",
            "print(base.ClassObject == Base, derived.ClassObject == Derived)",
            "print(Derived.ParentClass == Base, Base.ParentClass == nil)",
            "print(derived.ClassObject.ParentClass == Base)",
            "-- The class is one table, shared: nothing of it sits on an instance.",
            "print(rawget(derived, \"ClassObject\") == nil, rawget(derived, \"n\") == 1)",
            "",
            "const numbers = Box.new(41)",
            "print(numbers:get() + 1)",
            "print(numbers:map(function(n) { return tostring(n) + \"!\" }):get())",
            "",
            "class Ints extends Box<number> {",
            "    constructor(n: number) {",
            "        super(n)",
            "    }",
            "    function double(): number {",
            "        return this:get() * 2",
            "    }",
            "}",
            "print(Ints.new(21):double())",
            "",
            "const Counter = class {",
            "    n = 0",
            "    function bump(): number {",
            "        this.n += 1",
            "        return this.n",
            "    }",
            "}",
            "const counter = Counter.new()",
            "counter:bump()",
            "print(counter:bump(), counter.ClassObject == Counter)",
            "",
            "",
            "",
        ].join("\n"),
    })
    const result = await bundle({ entry: join(root, "main.tilua") })
    check("class: the bundle with generics, a class value and a default export type-checks",
        result.diagnostics.map(d => d.message), [])
    runs("class: an instance points at its class, and a class at the one it extends", result, [
        "true\ttrue",
        "true\ttrue",
        "true",
        "true\ttrue",
        "42",
        "41!",
        "42",
        "2\ttrue",
    ])
}

// A class with no accessors anywhere in its chain keeps the plain
// `__index = class` lookup: the metatable is the class table itself.
await lowers("class: the simple case is the plain Lua idiom",
    [
        "class Counter {",
        "    n = 0",
        "    function bump(): number {",
        "        this.n += 1",
        "        return this.n",
        "    }",
        "}",
        "",
        "",
    ].join("\n"),
    "local function tilua_class(base, name) local class = { __getters = {}, __setters = {} }; class.__index = class; "
    + "class.ClassObject = class; class.ParentClass = base; class.name = name; "
    + "if base ~= nil then setmetatable(class, { __index = base, __newindex = base.__assign }); setmetatable(class.__getters, { __index = base.__getters }); "
    + "setmetatable(class.__setters, { __index = base.__setters }); for _, key in ipairs({ \"__add\", \"__sub\", \"__mul\", \"__div\", \"__idiv\", \"__mod\", \"__pow\", \"__unm\", \"__concat\", \"__len\", \"__eq\", \"__lt\", \"__le\", \"__call\", \"__tostring\", \"__iter\" }) do class[key] = base[key]; end; end; return class; end; "
    + "local function tilua_accessors(class) "
    + "if not class.__dynamic and next(class.__getters) == nil and next(class.__setters) == nil then return; end; "
    + "class.__dynamic = true; "
    + "class.__index = function(this, key) local getter = class.__getters[key]; if getter ~= nil then return getter(this); end; return class[key]; end; "
    + "class.__newindex = function(this, key, value) local setter = class.__setters[key]; if setter ~= nil then setter(this, value); return; end; rawset(this, key, value); end; "
    + "end; "
    + "local Counter = tilua_class(nil, \"Counter\"); "
    + "function Counter.bump(this) this.n = this.n + (1); return this.n; end; "
    + "function Counter.__init(this, ...) this.n = 0; end; "
    + "function Counter.new(...) local this = setmetatable({}, Counter); Counter.__init(this, ...); return this; end; "
    + "tilua_accessors(Counter);")

// `new` is the class's own `new`, and nothing more.
await lowers("class: new is a call of the class's own constructor",
    [
        "declare class Vec { x: number }",
        "declare Vec: { new: (x: number) => Vec }",
        "const v = Vec.new(1)",
    ].join("\n"),
    "local v = Vec.new(1);")

// `abstract` has nothing to lower: no `new` for the abstract class, no
// function for an abstract method. The class extending it has both.
{
    const result = await compile([
        "abstract class Shape {",
        "    abstract function area(): number",
        "    function twice(): number {",
        "        return this:area() * 2",
        "    }",
        "}",
        "class Unit extends Shape {",
        "    function area(): number {",
        "        return 1",
        "    }",
        "}",
        "print(Unit.new():twice())",
    ].join("\n"))
    const code = result.code ?? ""
    check("class: an abstract class has no `new`, and an abstract method no function", [
        result.diagnostics.length, code.includes("function Shape.new"), code.includes("function Shape.area"),
        code.includes("function Unit.new"), code.includes("function Unit.area"),
    ], [0, false, false, true, true])
}

// A metamethod is an ordinary function on the class table, which is what
// Luau reads it from.
{
    const result = await compile([
        "class Vec {",
        "    x: number",
        "    constructor(x: number) {",
        "        this.x = x",
        "    }",
        "    function __add(other: Vec): Vec {",
        "        return Vec.new(this.x + other.x)",
        "    }",
        "}",
        "class Named extends Vec {",
        "}",
        "print((Named.new(1) + Vec.new(2)).x)",
    ].join("\n"))
    check("class: a metamethod is a function on the class, and the helper copies it into a class extending it", [
        result.diagnostics.length, (result.code ?? "").includes("function Vec.__add(this, other)"),
        (result.code ?? "").includes("class[key] = base[key]"),
    ], [0, true, true])
    if (result.code) validLuau("class: metamethods lower to valid Luau", result.code)
}

// A second build in the same process keeps what has not changed — and must
// not keep what has. A module rewritten between builds is read again, types
// and all, and so is every module that imports it.
{
    const root = project({
        "main.tilua": `import { size } from "./box"\nconst n: number = size()\nprint(n)\n`,
        "box.tilua": `export function size(): number { return 1 }\n`,
    })
    const first = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    // The same name, a different type: what imports it can no longer fit.
    await new Promise(resolve => setTimeout(resolve, 10))
    writeFileSync(join(root, "box.tilua"), `export function size(): string { return "1" }\n`)
    const second = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("a rewritten module is analyzed again on the next build", [
        first.diagnostics.map(d => d.message),
        second.diagnostics.map(d => d.message),
        second.code?.includes('return "1"'),
    ], [
        [],
        ["Type 'string' is not assignable to 'number'"],
        true,
    ])
}

// --- typeof ---------------------------------------------------------------------
// Luau cannot tell an array from an object — both are tables — so every array
// the program makes is written down as one, and `typeof` looks there.
await lowersMarked("typeof: an array is written down as one where it is made",
    "const xs = [1]\nconst o = { a: 1 }",
    `${ARRAYS} local xs = tilua_asArray({ 1 }); local o = { a = 1 };`)
{
    const lowered = await compile("declare v: unknown\ndeclare a: number[] | nil\ndeclare o: { x: number }\nconst k = [typeof v, typeof a, typeof (o)]")
    const code = flat(lowered.code ?? "")
    check("typeof: a call of the runtime, told what the type already says", [
        lowered.diagnostics.map(d => d.message),
        code.includes("local function tilua_typeof(value, known) local name = (typeof or type)(value);"),
        code.includes("tilua_asArray({ tilua_typeof(v), tilua_typeof(a, \"array\"), tilua_typeof(o, \"object\") })"),
    ], [[], true, true])
    const program = parseTilua("const k = typeof v")
    const code51 = flat(printLuau(luau.program(lower(program, analyzeScopesTilua(program), {}).statements)))
    check("typeof: Luau's `typeof` where there is one, and `type` elsewhere", code51.includes("local name = (typeof or type)(value);"), true)
}
// One record for the whole bundle: an array another module made is one here.
{
    const root = project({
        "other.tilua": [
            "export function empty(): number[] {",
            "    return []",
            "}",
            "export function pass(...args: number[]) {",
            "    return args",
            "}",
        ].join("\n"),
        "main.tilua": [
            "import { empty, pass } from \"./other\"",
            "const name = (v: unknown) => typeof v",
            "print(name([]), name({}), name([1]), name({ a: 1 }))",
            "print(name(empty()), name(pass(1, 2)), name(pass()))",
            "print(name(nil), name(1), name(\"s\"), name(true), name(print))",
            "const xs = [1, 2]",
            "print(name(xs:filter(x => x > 5)), name(xs:map(x => x)), name({ a: 1 }:keys()))",
            "const [first, ...rest] = [1]",
            "print(name(rest), name([...rest]))",
            "class A { }",
            "print(name(A.new()))",
            "print(typeof xs, typeof { a: 1 }, typeof (xs) == \"array\")",
            "print(name(scriptArgs))",
            "const v: unknown = xs",
            "if (typeof v == \"array\") {",
            "    print(v.length)",
            "}",
        ].join("\n"),
    })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("typeof: type-check", result.diagnostics.map(d => d.message), [])
    runs("typeof: arrays and objects, empty ones included", result, [
        "array\tobject\tarray\tobject",
        "array\tarray\tarray",
        "nil\tnumber\tstring\tboolean\tfunction",
        "array\tarray\tarray",
        "array\tarray",
        "object",
        "array\tobject\ttrue",
        "array",
        "2",
    ])
}

// --- import() and output in several files -----------------------------------------
//
// `import("./x")` is the bundle's `import`, a wrapper around its `require`. With
// `output` the bundle is more than one file, and `require` loads the file a
// module is in the first time it is asked for — so these are run from disk,
// written as the bundler names them. `LUA51` naming a Lua 5.1 interpreter runs
// each of them built for that target as well.

/** Write every file of `result` where it says, and run the entry's — or,
 *  for output without an entry, `runner`: Luau written beside the files. */
function runFiles(name: string, result: BundleResult, binary: string | undefined, runner?: string, beside: Record<string, string> = {}): string[] | undefined {
    if (result.code === undefined) {
        failures.push(`${name}\n    no bundle: ${result.diagnostics.map(d => `${d.line}:${d.column} ${d.message}`).join("; ")}`)
        return undefined
    }
    for (const file of result.files) validLuau(`${name} (${file.path})`, file.code)
    if (!binary) {
        skipped++
        return undefined
    }
    const folder = mkdtempSync(join(tmpdir(), "tilua-files-"))
    for (const { path, code } of [...result.files, ...Object.entries(beside).map(([path, code]) => ({ path, code }))]) {
        mkdirSync(dirname(join(folder, path)), { recursive: true })
        writeFileSync(join(folder, path), code)
    }
    if (runner !== undefined) writeFileSync(join(folder, "run.luau"), runner)
    const entryFile = join(folder, runner !== undefined ? "run.luau" : result.files[0].path)
    try {
        // From the entry's own folder: Luau reads a `require`d path from the
        // file that asks, and names that file from where it was started.
        return execFileSync(binary, [basename(entryFile)], { encoding: "utf8", stdio: "pipe", cwd: dirname(entryFile) }).trim().split(/\r?\n/)
    } catch (error) {
        const { stdout, stderr } = error as { stdout?: string; stderr?: string }
        return `${stdout ?? ""}\n${stderr ?? ""}`.trim().split(/\r?\n/)
    }
}

{
    const files = {
        "tilua.config.json": JSON.stringify({ types: [] }),
        "src/main.tilua": [
            `import { clamp } from "./util"`,
            `print("main", clamp(5, 0, 3))`,
            `function open() {`,
            `    const shop = import("./shop/buy")`,
            `    print("price", shop.price("hat"), shop.default)`,
            `    return shop`,
            `}`,
            `print("same", open() == import("./shop/buy"))`,
            `print(import("./extra").describe())`,
            `import("./side")`,
            `print(import("./util").clamp(-4, 0, 3), scriptArgs.length)`,
        ].join("\n"),
        "src/util.tilua": `export function clamp(x: number, lo: number, hi: number): number {\n    if (x < lo) { return lo }\n    if (x > hi) { return hi }\n    return x\n}\n`,
        "src/shop/buy.tilua": `import { clamp } from "../util"\nimport { tax } from "./tax"\nprint("buy loaded")\nexport function price(name: string): number {\n    return clamp(name.length * 10, 0, 25) + tax()\n}\nexport default "shop"\n`,
        "src/shop/tax.tilua": `print("tax loaded")\nexport function tax(): number { return 2 }\n`,
        "src/extra.tilua": `import { tax } from "./shop/tax"\nexport function describe(): string {\n    return \`extra \${tax()}\`\n}\n`,
        "src/side.tilua": `print("side", scriptArgs.length)\n`,
    }
    const root = project(files)
    const entry = join(root, "src/main.tilua")
    const expected = ["main\t3", "tax loaded", "buy loaded", "price\t27\tshop", "same\ttrue", "extra 2", "side\t0", "0\t0"]

    const single = await bundle({ entry })
    check("import(): one file by default", single.files.map(f => f.path), ["main.luau"])
    check("import(): the bundle's import, called with the module's name",
        single.code?.includes(`G.import("src/shop/buy")`) && single.code.includes("import = function(name)"), true)
    check("import(): a statement of its own still loads the module", single.code?.includes(`G.import("src/side");`), true)
    runs("import(): loads a module when it runs, once", single, expected)

    const plain = await bundle({ entry: join(project({ "main.tilua": `import { a } from "./a"\nprint(a)\n`, "a.tilua": `export const a = 1\n` }), "main.tilua"), config: { types: [] } })
    check("import(): a bundle that writes none has no wrapper", plain.code?.includes("import = function"), false)

    // Luau loads another file with `require` by path; the interpreter these
    // run on is Luau's, which has no `loadfile`.
    const chunks = await bundle({ entry, output: "chunks", outFile: "game.luau", root, config: { types: [LUAU] } })
    check("chunks: what only an import() reaches gets a file, and what two share another",
        chunks.files.map(f => [f.path, f.modules]), [
            ["game.luau", ["src/main", "src/util"]],
            ["game_src_shop_buy.luau", ["src/shop/buy"]],
            ["game_src_extra.luau", ["src/extra"]],
            ["game_src_side.luau", ["src/side"]],
            ["game_shared.luau", ["src/shop/tax"]],
        ])
    check("chunks: the entry's file says where the others are",
        chunks.code?.includes(`["src/shop/tax"] = "./game_shared"`), true)
    check("chunks: every other file is a function over the bundle's table",
        chunks.files[1]?.code.startsWith("return function(G)"), true)
    check("chunks: the same program", runFiles("chunks: the same program", chunks, luauBinary) ?? expected, expected)

    // No entry: every file under `rootDir` is a file of its own, which
    // requires the runtime and returns its exports.
    const perFile = await bundle({ output: "files", root, config: { types: [LUAU] } })
    check("files: a file for each, in the project's tree, and the runtime", perFile.files.map(f => f.path), [
        "src/extra.luau", "src/main.luau", "src/shop/buy.luau", "src/shop/tax.luau", "src/side.luau", "src/util.luau", "_tilua.luau",
    ])
    const buyFile = perFile.files.find(f => f.path === "src/shop/buy.luau")?.code ?? ""
    check("files: each requires the runtime, and what it imports by the path from its own file", [
        buyFile.startsWith("local G = require(\"../../_tilua\");"),
        /G\.require\("src\/util", function\(\)\s*return require\("\.\.\/util"\);\s*end\)/.test(buyFile),
        /G\.require\("src\/shop\/tax", function\(\)\s*return require\("\.\/tax"\);\s*end\)/.test(buyFile),
        /\nreturn G\.run\("src\/shop\/buy"\);\n-- Written by tilua from buy\.tilua: edit that file, not this one\.\n$/.test(buyFile),
        (perFile.files.at(-1)?.code ?? "").endsWith("return G;\n-- Written by tilua: the runtime every file of the project requires.\n"),
    ], [true, true, true, true, true])
    check("files: the same program", runFiles("files: the same program", perFile, luauBinary, `require("./src/main")`) ?? expected, expected)
    const direct = runFiles("files: any file is one a script can require", perFile, luauBinary,
        `local buy = require("./src/shop/buy")\nprint(buy.price("hat"), buy.default, require("./src/shop/buy") == buy)`)
    if (direct) check("files: any file is one a script can require, and gets its exports", direct, ["tax loaded", "buy loaded", "27\tshop\ttrue"])
    const spent = runFiles("files: a module's body is gone once it has run", perFile, luauBinary,
        `require("./src/shop/buy")\nprint(require("./_tilua").modules["src/shop/buy"].load)`)
    if (spent) check("files: a module's body is gone once it has run", spent, ["tax loaded", "buy loaded", "nil"])

    // A type that crosses a cycle of three files reaches the far side, as it does
    // in the editor: neither `any` that hides a real error nor one that makes one
    const cycle = await bundle({
        root: project({
            "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src" }),
            "src/a.tilua": `import { fromC } from "./c"\nexport const fromA = { n: 1 }\nexport function good(): number { return fromC.n }\nexport function bad(): string { return fromC.n }\n`,
            "src/b.tilua": `import { fromA } from "./a"\nexport const fromB = fromA\n`,
            "src/c.tilua": `import { fromB } from "./b"\nexport const fromC = fromB\n`,
        }),
    })
    check("types: a cycle's types settle before they are checked",
        cycle.diagnostics.map(d => [basename(d.file), d.line, d.message.startsWith("Type 'number'") || d.message.includes("number")]), [["a.tilua", 4, true]])

    const configured = await bundle({ entry: join(project({ ...files, "tilua.config.json": JSON.stringify({ types: [], output: "chunks" }) }), "src/main.tilua") })
    check("output: the config's, without an option", configured.files.length, 5)

    // Without a library saying more, another file is loaded with
    // `loadfile`, which every Lua but Luau has.
    const lua51Binary = process.env.LUA51
    for (const output of ["single", "chunks"] as const) {
        const built = await bundle({ entry, output })
        check(`lua51: ${output}, loaded with loadfile`, output === "single" || built.code?.includes("loadfile(folder .. file)"), true)
        if (lua51Binary) check(`lua51: ${output} runs`, runFiles(`lua51: ${output} runs`, built, lua51Binary), expected)
    }
    // A file a script requires by its path: Lua 5.1's `require` takes none.
    const lua51Files = await bundle({ output: "files", root, config: { types: [] } })
    check("lua51: files is refused, and says what would do", [lua51Files.files.length, lua51Files.diagnostics.map(d => d.message)], [0, [
        "\"output\": \"files\" needs a Lua that requires a file by its path, which Lua 5.1 does not — add \"luau\" to 'types' (\"roblox\" loads it)",
    ]])
}

// `"files"`: `rootDir` and `outDir`, a cycle across files, and what has no
// place in the output.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src", outDir: "dist" }),
        "src/main.tilua": `import { count, tick } from "./counter"\nimport { peek } from "./peek"\ntick()\nprint(count, peek())\nexport const done = true\n`,
        // `counter` and `peek` import each other: a cycle Luau's own
        // `require` refuses, which the runtime's answers as ES modules do.
        "src/counter.tilua": `import { peek } from "./peek"\nexport let count = 0\nexport function tick() { count = count + 1 }\nexport function twice(): number { return peek() * 2 }\n`,
        "src/peek.tilua": `import { count } from "./counter"\nexport function peek(): number { return count }\n`,
        "src/types.d.tilua": `declare const nothing: number\n`,
    })
    const result = await bundle({ root })
    check("files: from the config, with paths from rootDir, and no definitions file", [
        result.diagnostics.map(d => d.message), result.files.map(f => f.path),
    ], [[], ["counter.luau", "main.luau", "peek.luau", "_tilua.luau"]])
    const ran = runFiles("files: a cycle across files", result, luauBinary,
        `local main = require("./main")\nlocal counter = require("./counter")\ncounter.tick()\nprint(main.done, counter.count, counter.twice())`)
    if (ran) check("files: a cycle across files, and live bindings", ran, ["1\t1", "true\t2\t4"])

    const outside = await bundle({
        root: project({
            "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src" }),
            "src/main.tilua": `import { a } from "../shared/a"\nprint(a)\n`,
            "shared/a.tilua": `export const a = 1\n`,
        }),
    })
    check("files: a file imported from outside rootDir is refused", [outside.files.length, outside.diagnostics.map(d => d.message)], [0, [
        "This file is imported, but it is outside rootDir (src), where every file of \"files\" output has to be",
    ]])
    const noEntry = await bundle({ root: project({ "tilua.config.json": "{}", "main.tilua": "print(1)\n" }) })
    check("files: only it builds without an entry", noEntry.diagnostics.map(d => d.message),
        ["No entry to build: only \"output\": \"files\" builds without one"])
    const gone = await bundle({ root: project({ "tilua.config.json": JSON.stringify({ output: "modules" }), "main.tilua": "print(1)\n" }) })
    check("files: 'modules' is gone, and says what took its place", gone.diagnostics.map(d => d.message)[0],
        "'modules' is gone: \"files\" writes one file per module, each of which returns its exports")
}

// `init.tilua` is the folder it is in, as Luau reads `init.luau`: a folder
// imports it by its own name, and it reaches what is under it by `@self`.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src" }),
        "src/main.tilua": `import { hello } from "./net"\nimport { util } from "./net/util"\nprint(hello(), util())\n`,
        "src/net/init.tilua": `import { util } from "./util"\nimport { name } from "../shared"\nexport function hello(): string { return \`hello \${util()} \${name}\` }\n`,
        "src/net/util.tilua": `import { name } from "../shared"\nexport function util(): string { return name + "!" }\n`,
        "src/shared.tilua": `export const name = "shared"\n`,
    })
    const result = await bundle({ root })
    const code = (path: string): string => result.files.find(f => f.path === path)?.code ?? ""
    const requires = (path: string): string[] => [...code(path).matchAll(/require\("([^"]+)"\)/g)].map(m => m[1])
    check("files: init is the folder — @self below it, ./ beside it", [
        result.diagnostics.map(d => d.message),
        requires("net/init.luau"), requires("net/util.luau"), requires("main.luau"),
    ], [[], ["./_tilua", "@self/util", "./shared"], ["../_tilua", "../shared"], ["./_tilua", "./net", "./net/util"]])
    const ran = runFiles("files: an init module runs as Luau reads it", result, luauBinary, `require("./main")`)
    if (ran) check("files: an init module runs as Luau reads it", ran, ["hello shared! shared\tshared!"])
}

// A host that puts the files somewhere else says where (`files`): each file's
// place, the alias of the top, where the runtime goes, what runs first, and
// which files are scripts it runs rather than modules.
{
    const library = mkdtempSync(join(tmpdir(), "tilua-host-"))
    writeFileSync(join(library, "package.json"), JSON.stringify({ name: "host", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(library, "index.d.tilua"), "")
    writeFileSync(join(library, "lowering.mjs"), [
        `import { relative, join } from "node:path"`,
        `export default {`,
        `    syntax: ["requireByPath"],`,
        `    files({ outDir, files }) {`,
        `        const top = { shared: "Shared", server: "Server" }`,
        `        return {`,
        `            root: "@top",`,
        `            runtime: join(outDir, "shared", "_tilua.luau"),`,
        `            place: file => {`,
        `                const parts = relative(outDir, file).split(/[\\\\/]/)`,
        `                const name = parts.pop().replace(/(\\.server)?\\.luau$/, "")`,
        `                return [top[parts[0]], ...parts.slice(1), name]`,
        `            },`,
        `            prelude: file => file.endsWith(".server.luau") ? "local started = true" : undefined,`,
        `            script: file => file.endsWith(".server.luau"),`,
        `            problems: [{ message: \`\${files.length} files\`, severity: "warning" }],`,
        `        }`,
        `    },`,
        `}`,
    ].join("\n"))
    const files = {
        "tilua.config.json": JSON.stringify({ types: [library], output: "files", rootDir: "src", outDir: "out" }),
        "src/shared/util.tilua": `export function twice(n: number): number { return n * 2 }\n`,
        "src/shared/math/add.tilua": `import { twice } from "../util"\nexport function add(n: number): number { return twice(n) + 1 }\n`,
        "src/server/main.server.tilua": `import { add } from "../shared/math/add"\nprint(add(1))\n`,
    }
    const result = await bundle({ root: project(files) })
    const code = (path: string): string => result.files.find(f => f.path === path)?.code ?? ""
    const requires = (path: string): string[] => [...code(path).matchAll(/require\("([^"]+)"\)/g)].map(m => m[1])
    check("files: a host's layout — places, the top's alias, the runtime, what runs first", [
        result.diagnostics.map(d => [d.message, d.severity]),
        result.files.map(f => f.path),
        requires("shared/math/add.luau"),
        requires("server/main.server.luau"),
        code("server/main.server.luau").startsWith("local started = true;\nlocal G = require(\"@top/Shared/_tilua\");"),
    ], [
        [["3 files", "warning"]],
        ["server/main.server.luau", "shared/math/add.luau", "shared/util.luau", "shared/_tilua.luau"],
        ["../_tilua", "../util"],
        ["@top/Shared/_tilua", "@top/Shared/math/add"],
        true,
    ])

    const importsScript = await bundle({ root: project({
        ...files,
        "src/shared/uses.tilua": `import "../server/main.server"\nexport const x = 1\n`,
    }) })
    check("files: nothing imports a script the host runs", [importsScript.files.length, importsScript.diagnostics.filter(d => d.category === "module").map(d => `${d.line}:${d.column} ${d.message}`)], [0, [
        "1:8 '../server/main.server' is a script the game runs, which nothing can import: move what it shares into a module of its own",
    ]])

    // A library loaded after the host builds on its answer (`base`): it keeps
    // the layout, adds to what runs first, and puts Luau at the top of the
    // runtime. One that answers nothing keeps the answer before it.
    const addon = mkdtempSync(join(tmpdir(), "tilua-addon-"))
    writeFileSync(join(addon, "package.json"), JSON.stringify({ name: "addon", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(addon, "index.d.tilua"), "")
    writeFileSync(join(addon, "lowering.mjs"), [
        `export default {`,
        `    files({ base }) {`,
        `        if (!base) return undefined`,
        `        return {`,
        `            ...base,`,
        `            prelude: file => ["local addon = true", base.prelude?.(file)].filter(Boolean).join("\\n"),`,
        `            runtimePrelude: () => ["local guarded = true", base.runtimePrelude?.()].filter(Boolean).join("\\n"),`,
        `        }`,
        `    },`,
        `}`,
    ].join("\n"))
    const silent = mkdtempSync(join(tmpdir(), "tilua-silent-"))
    writeFileSync(join(silent, "package.json"), JSON.stringify({ name: "silent", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(silent, "index.d.tilua"), "")
    writeFileSync(join(silent, "lowering.mjs"), `export default { files() { return undefined } }`)
    const layered = await bundle({ root: project({
        ...files,
        "tilua.config.json": JSON.stringify({ types: [library, addon, silent], output: "files", rootDir: "src", outDir: "out" }),
    }) })
    const layeredCode = (path: string): string => layered.files.find(f => f.path === path)?.code ?? ""
    check("files: a library builds on the host's answer before it", [
        layered.diagnostics.map(d => [d.message, d.severity]),
        layered.files.map(f => f.path),
        layeredCode("server/main.server.luau").startsWith("local addon = true;\nlocal started = true;\nlocal G = require(\"@top/Shared/_tilua\");"),
        layeredCode("shared/util.luau").startsWith("local addon = true;\nlocal G = require(\"./_tilua\");"),
        layeredCode("shared/_tilua.luau").startsWith("local guarded = true;"),
    ], [
        [["3 files", "warning"]],
        ["server/main.server.luau", "shared/math/add.luau", "shared/util.luau", "shared/_tilua.luau"],
        true,
        true,
        true,
    ])

    // What the build is for reaches every hook: the option over the config,
    // and production without either.
    const typed = mkdtempSync(join(tmpdir(), "tilua-typed-"))
    writeFileSync(join(typed, "package.json"), JSON.stringify({ name: "typed", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(typed, "index.d.tilua"), "declare mark: () => void\n")
    writeFileSync(join(typed, "lowering.mjs"), [
        `export default {`,
        `    globalCall: ({ name, type }) => (name === "mark" ? { callee: "mark_" + type } : undefined),`,
        `    entryExports: ({ value, type }) => ({ value: "exported_" + type + "(" + value + ")" }),`,
        `    files: ({ base, type }) => ({ ...base, runtimePrelude: () => "local built = \\"" + type + "\\"" }),`,
        `}`,
    ].join("\n"))
    const typedBuild = async (config: object, type?: "developing" | "production") => {
        const built = await bundle({ type, root: project({
            "src/util.tilua": "mark()\nexport const x = 1\n",
            "tilua.config.json": JSON.stringify({ types: [LUAU, typed], output: "files", rootDir: "src", ...config }),
        }) })
        const all = built.files.map(f => f.code).join("\n")
        return [built.type, built.diagnostics.map(d => d.message), ...["developing", "production"].map(t =>
            [`mark_${t}()`, `exported_${t}(`, `local built = "${t}"`].filter(text => all.includes(text)).length)]
    }
    check("type: every hook is told what the build is for", [
        await typedBuild({}), await typedBuild({ type: "developing" }),
        await typedBuild({}, "developing"), await typedBuild({ type: "developing" }, "production"),
    ], [["production", [], 0, 3], ["developing", [], 3, 0], ["developing", [], 3, 0], ["production", [], 0, 3]])
}

// An error in a file that is not the entry's is still reported in the project's.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [] }),
        "src/main.tilua": `function boom() {\n    import("./shop/broken").fail(nil)\n}\nboom()\n`,
        "src/shop/broken.tilua": `export function fail(inner: any) {\n    return inner.value\n}\n`,
    })
    for (const output of ["chunks", "files"] as const) {
        const built = await bundle({ entry: output === "files" ? undefined : join(root, "src/main.tilua"), output, root, config: { types: [LUAU] } })
        const ran = runFiles(`${output}: an error in another file`, built, luauBinary, output === "files" ? `require("./src/main")` : undefined)
            // A file `require`d by path: Luau says it was running one.
            ?.map(line => line.replace(/^.*error while running module: /, ""))
        if (ran) {
            check(`${output}: an error in another file names the project's`, ran.slice(0, 4), [
                "src/shop/broken.tilua:2: attempt to index nil with 'value'",
                "    at src/shop/broken.tilua:2 (fail)",
                "    at src/main.tilua:2 (boom)",
                "    at src/main.tilua:4 (load)",
            ])
        }
    }
}

{
    const root = project({
        "main.tilua": `const name = "./a"\nconst a = import("./missing")\nconst b = import(name)\n`,
    })
    const result = await bundle({ entry: join(root, "main.tilua"), config: { types: [] } })
    check("import(): a module that is not there, and one not named by a literal",
        [result.code, result.diagnostics.filter(d => d.category === "module").map(d => `${d.line}:${d.column} ${d.message}`)],
        [undefined, [
            "2:18 Cannot find module './missing'",
            "3:18 import() takes a string literal: which module it loads is decided when the project is built",
        ]])
    const alone = await compile(`const a = import("./a")\n`)
    check("import(): needs a bundle", [alone.code, alone.diagnostics.map(d => d.message)],
        [undefined, ["import() needs a bundle: build the project with @tilua/compiler"]])
}

// --- Lua 5.1 at runtime -------------------------------------------------------------
//
// Valid Lua 5.1 is not yet Lua 5.1 that runs: `for _, v in list do` parses, and
// then calls a table. So what a Lua with Luau's syntax would do itself is
// looked at here as text, and — with `LUA51` naming a Lua 5.1 interpreter —
// the same program, built for Lua and for Luau, has to print the same thing.
{
    // Which it is, the types say: without them every table goes the long way.
    const program = parseTilua("const list = [1, 2]\nfor (const v of list) { print(v) }")
    const scopes = analyzeScopesTilua(program)
    const result = lower(program, scopes, { types: analyzeTypesTilua(program, scopes) })
    check("lua51: an array is walked with ipairs", unmarked(flat(printLuau(luau.program(result.statements)))),
        "local list = { 1, 2 }; for _, v in ipairs(list) do print(v); end;")
}
lowers51("lua51: any other table is walked as Luau would walk it", "declare t: { [string]: number }\nfor (const v of t) { print(v) }",
    "local function tilua_each(source, ...) if type(source) == \"function\" then return source, ...; end; "
    + "local meta = getmetatable(source); if meta ~= nil and meta.__iter ~= nil then return meta.__iter(source); end; "
    + "return next, source; end; for _, v in tilua_each(t) do print(v); end;")
lowers51("lua51: an optional read is a call, not an `if` expression", "declare a: { b: boolean } | nil\nconst v = a?.b",
    "local v = a; if v ~= nil then v = v.b; end;")
lowers51("lua51: an optional read inside a value is still a call", "declare a: { b: boolean } | nil\nprint(a?.b)",
    "print(((function() local ref = a; if ref == nil then return nil; end; return ref.b; end)()));")
lowers51("lua51: attributes are Luau's, and are dropped", "@native\nfunction f(x: number) { return x }", "local function f(x) return x; end;")
lowers51("lua51: a rest element is copied with table.move where there is one", "declare list: number[]\nconst [head, ...tail] = list",
    "local tilua_move = table.move or function(from, first, last, at, to) for i = first, last do to[at + i - first] = from[i]; end; return to; end; "
    + "local head = list[1]; local tail = tilua_move(list, 2, #list, 1, {});")
lowers51("lua51: a spread argument is `unpack`, wherever the Lua keeps it", "declare f: (...args: number[]) => nil\ndeclare xs: number[]\nf(1, ...xs)",
    "local tilua_unpack = table.unpack or unpack; f(1, tilua_unpack(xs));")

{
    const root = project({
        "main.tilua": [
            `import { Stack } from "./stack"`,
            `type Point = { x: number, y: number }`,
            `const point: Point = { x: 1, y: 2 }`,
            `const { x, y: py = 9, ...others } = { ...point, z: 3, w: 4 }`,
            `let count = 0`,
            `for (const value of others) { count += value }`,
            `const [first, , third = "three", ...tail] = ["one", "two", nil, "four", "five"]`,
            `function sum({ a, b = 10 }: { a: number, b?: number }, scale = 1): number {`,
            `    return (a + b) * scale`,
            `}`,
            `const values = [0, ...[1, 2], sum({ a: 1 }), sum({ a: 1, b: 1 }, 2)]`,
            `let total = 0`,
            `for (const v of values) {`,
            `    if (v == 2) { continue }`,
            `    total += v`,
            `}`,
            `const stack = Stack.new()`,
            `stack:push(5)`,
            `const label = if total > 10 then "big" else "small"`,
            `const flags: { on: boolean } | nil = { on: false }`,
            `const none: { on: boolean } | nil = nil`,
            `function steps(limit: number) {`,
            `    let at = 0`,
            `    return () => {`,
            `        at += 1`,
            `        return if at <= limit then at else nil`,
            `    }`,
            `}`,
            `let stepped = 0`,
            `for (const step of steps(3)) { stepped += step }`,
            `@native`,
            `function half(n: number): number { return n // 2 }`,
            `function all(...parts: number[]): number { return parts.length }`,
            `print(\`\${x} \${py} \${count} \${first} \${third} \${tail.length} \${total} \${label} \${stack:size()}\`)`,
            `print(flags?.on, none?.on, stepped, half(7), 1_000, all(...values), all(0, ...tail:map(v => v.length)))`,
            `print([3, 1, 2]:reverse():concat([9], [8]):slice(2, 4):join("-"), [[1], [2, 3]]:flat():join(""), typeof values, typeof point)`,
        ].join("\n"),
        "stack.tilua": [
            "export const Stack = {}",
            "Stack.__index = Stack",
            "function Stack.new() {",
            "    return setmetatable({ items: [] }, Stack)",
            "}",
            "function Stack:push(value: number) {",
            "    table.insert(self.items, value)",
            "}",
            "function Stack:size(): number {",
            "    return self.items.length",
            "}",
            "",
        ].join("\n"),
    })
    const entry = join(root, "main.tilua")
    const forLuau = await bundle({ entry, config: { types: [LUAU] } })
    const forLua51 = await bundle({ entry, config: { types: [] } })
    if (forLua51.code !== undefined) validLua51("lua51: the language at runtime", forLua51.code)
    const expected = run("lua51: the same program, for Luau", forLuau)
    const lua51Binary = process.env.LUA51
    if (expected && lua51Binary) {
        check("lua51: the language at runtime prints what Luau prints", runFiles("lua51: the language at runtime", forLua51, lua51Binary), expected)
    }
}

// `??`, `n++` / `n--`, `in`, `instanceof`, interfaces and object accessors:
// TypeScript's, at runtime.
{
    const root = project({
        "main.tilua": [
            "interface Named {",
            "    name: string",
            "    greet(): string",
            "}",
            "class Animal implements Named {",
            "    name: string",
            "    constructor(name: string) { this.name = name }",
            "    function greet(): string { return `I am ${this.name}` }",
            "}",
            "class Dog extends Animal {",
            "    constructor(name: string) { super(name) }",
            "}",
            "class Cat { constructor() {} }",
            "export type { Named }",
            "const off: boolean | nil = false",
            "const none: number | nil = nil",
            "function pick(): number | nil { return nil }",
            "print(off ?? true, none ?? 2, pick() ?? 3, (off or true))",
            "let n = 0",
            "n++",
            "n++",
            "n--",
            "const counts = { hits: 1 }",
            "counts.hits++",
            "const xs = [5]",
            "xs[1]--",
            "print(n, counts.hits, xs[1])",
            "const shape: { radius?: number, side?: number } = { radius: 2 }",
            "print(\"radius\" in shape, \"side\" in shape)",
            "const rex = Dog.new(\"Rex\")",
            "const items: (Animal | Cat | string)[] = [rex, Cat.new(), \"x\"]",
            "print(rex instanceof Dog, rex instanceof Animal, rex instanceof Cat, items[2] instanceof Animal, items[3] instanceof Animal)",
            "const named: Named = rex",
            "print(named:greet())",
            "const person = {",
            "    first: \"Ada\",",
            "    last: \"Lovelace\",",
            "    get full(): string { return `${this.first} ${this.last}` },",
            "    set full(value: string) { this.first = value },",
            "    get initial(): string { return this.first:sub(1, 1) },",
            "}",
            "print(person.full, person.initial)",
            "person.full = \"Grace\"",
            "print(person.full, person.first)",
            "const snapshot = { ...person }",
            "print(snapshot.full, snapshot.initial)",
            "const Anon = class { constructor() {} }",
            "print(Dog.name, rex.ClassObject.name, rex.ClassObject.ParentClass?.name, Anon.name)",
            "const letters = [\"x\", \"y\"]",
            "print(letters:keys():join(\",\"), letters:values():join(\",\"), letters:entries()[2][1], letters:entries()[2][2])",
            "const stats = { hp: 10, mp: 5 }",
            "const doubled = stats:entries():map(([k, v]) => [k, v * 2]):fromEntries()",
            "print(doubled.hp, doubled.mp)",
            "const written = pcall(() => { (person as any).initial = \"z\" })",
            "print(written.success, tostring(written.error))",
            "",
        ].join("\n"),
    })
    const entry = join(root, "main.tilua")
    const result = await bundle({ entry, config: { types: [] } })
    const expected = [
        "false\t2\t3\ttrue",
        "1\t2\t4",
        "true\tfalse",
        "true\ttrue\tfalse\tfalse\tfalse",
        "I am Rex",
        "Ada Lovelace\tA",
        "Grace Lovelace\tGrace",
        "Grace Lovelace\tG",
        "Dog\tDog\tAnimal\tAnon",
        "1,2\tx,y\t2\ty",
        "20\t10",
    ]
    const output = run("bundle: TypeScript's operators, interfaces and accessors", result)
    if (output) {
        check("bundle: TypeScript's operators, interfaces and accessors", output.slice(0, expected.length), expected)
        check("bundle: a getter with no setter cannot be written", output[expected.length]?.startsWith("false\t") && output[expected.length].includes("has a getter and no setter"), true)
    }
    const forLua51 = await bundle({ entry, config: { types: [] } })
    if (forLua51.code !== undefined) validLua51("lua51: TypeScript's operators, interfaces and accessors", forLua51.code)
    else failures.push(`lua51: TypeScript's operators, interfaces and accessors\n    no bundle: ${forLua51.diagnostics.map(d => d.message).join("; ")}`)
}

// In Luau `^` binds tighter than a unary operator: `#xs ^ 2` is `#(xs ^ 2)`.
await lowers("^: a length or a negation on its left is bracketed",
    "const xs = [1, 2]\nconst n = 3\nprint(xs.length ^ 2.5, (-n) ^ 2, -n ^ 2, 2 ^ -n)",
    "local xs = { 1, 2 }; local n = 3; print((#xs) ^ 2.5, (-n) ^ 2, -n ^ 2, 2 ^ -n);")

// `import "./x"` runs the module, in its place among the imports, and names nothing.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [] }),
        "src/main.tilua": `import "./setup"\nimport { value } from "./value"\nprint("main", value)\n`,
        "src/setup.tilua": `print("setup")\n`,
        "src/value.tilua": `print("value")\nexport const value = 1\n`,
    })
    runs("import \"...\": the module runs, before the ones imported after it",
        await bundle({ entry: join(root, "src/main.tilua") }), ["setup", "value", "main\t1"])
}

// A helper is defined once for the bundle, not once in each module that uses it.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [] }),
        "src/main.tilua": [
            `import { a } from "./a"`,
            `import { b } from "./b"`,
            `class K { n = 1 }`,
            `print([1, 2]:map(x => x * 2):join(","), typeof [1], a(), b(), K.new().n)`,
            `print(import("./c").c())`,
        ].join("\n"),
        "src/a.tilua": `export function a() { class P {}\n return [3]:filter(y => y > 1).length + typeof {} }\n`,
        "src/b.tilua": `export function b() { return [3]:map(y => y):join("") }\n`,
        "src/c.tilua": `export function c() { return [5]:map(y => y + 1):join("") }\n`,
    })
    const entry = join(root, "src/main.tilua")
    const expected = ["2,4\tarray\t1object\t3\t1", "6"]
    const single = await bundle({ entry })
    runs("shared helpers: a bundle that runs as before", single, expected)
    const count = (code: string, text: string): number => code.split(text).length - 1
    check("shared helpers: each defined once",
        ["local tilua_array = {}", "local function tilua_asArray(", "local function tilua_typeof(", "local function tilua_class("].map(text => count(single.code ?? "", text)),
        [1, 1, 1, 1])
    for (const output of ["chunks", "files"] as const) {
        const result = await bundle({ entry: output === "files" ? undefined : entry, output, root, config: { types: [LUAU] } })
        if (output === "chunks") {
            check("shared helpers (chunks): each file defines what its modules use",
                result.files.every(f => f.code.includes("tilua_array = (function()")), true)
        } else {
            // One runtime file, required by every other: the helpers are
            // defined there once, and each file takes the ones it names.
            const count = (code: string, text: string): number => code.split(text).length - 1
            const runtimeFile = result.files.find(f => f.path === "_tilua.luau")?.code ?? ""
            check("shared helpers (files): defined once, in the runtime, and taken from it", [
                count(runtimeFile, "tilua_array = (function()"),
                result.files.filter(f => f !== result.files.find(g => g.path === "_tilua.luau")).some(f => f.code.includes("(function()\nlocal tilua_array")),
                /\nlocal [\w, ]*\btilua_array\b[\w, ]* = [\w., ]*\bG\.shared\.tilua_array\b/.test(result.files.find(f => f.path === "src/a.luau")?.code ?? ""),
            ], [1, false, true])
        }
        const ran = runFiles(`shared helpers (${output})`, result, luauBinary, output === "files" ? `require("./src/main")` : undefined)
        if (ran) check(`shared helpers (${output}): runs as before`, ran, expected)
        // Minified and shaken, each file's locals renamed on their own.
        const small = await bundle({
            entry: output === "files" ? undefined : entry, output, root, minify: true, treeShaking: output !== "files", config: { types: [LUAU] },
        })
        const ranSmall = runFiles(`shared helpers (${output}, minified)`, small, luauBinary, output === "files" ? `require("./src/main")` : undefined)
        if (ranSmall) check(`shared helpers (${output}, minified): runs as before`, ranSmall, expected)
    }
    const small = await bundle({ entry, minify: true, treeShaking: true })
    runs("shared helpers (minified and shaken): runs as before", small, expected)
}

// --- tree shaking ----------------------------------------------------------------
// `"treeShaking": true` leaves out what the entry never reaches: declarations
// nothing reads, modules nothing reads that do nothing as they run, and the
// members of a runtime table nothing calls.
{
    const files = {
        "tilua.config.json": JSON.stringify({ types: [], treeShaking: true }),
        "src/main.tilua": [
            `import { used, unreadImport } from "./lib"`,
            `import * as M from "./math"`,
            `import { quiet } from "./quiet"`,
            `import { loud } from "./loud"`,
            `import { again } from "./barrel"`,
            `import "./setup"`,
            `const xs = [3, 1, 2]`,
            `print(used(), M.square(3), xs:map(x => x * 2):join(","), again)`,
            `print(import("./lazy").both())`,
            `export const out = 1`,
        ].join("\n"),
        "src/lib.tilua": [
            `export function used() { return helper() + 1 }`,
            `function helper() { return 41 }`,
            `export function unused() { return onlyForUnused() }`,
            `function onlyForUnused() { return 1 }`,
            `export const unreadImport = 5`,
            `export const made = make()`,
            `function make() { print("made"); return 2 }`,
            `export class Unused { static count = 0 }`,
            `export class Counted { static count = make() }`,
        ].join("\n"),
        "src/math.tilua": `export function square(n: number) { return n * n }\nexport function cube(n: number) { return n * n * n }\n`,
        "src/quiet.tilua": `export const quiet = 1\n`,
        "src/loud.tilua": `print("loud runs")\nexport const loud = 1\n`,
        "src/barrel.tilua": `export { again } from "./deep"\nexport * from "./star"\n`,
        "src/deep.tilua": `export const again = "again"\nexport const notAgain = 0\n`,
        "src/star.tilua": `export function starred() { return 0 }\n`,
        "src/setup.tilua": `print("setup runs")\nexport function setupHelper() { return 0 }\n`,
        "src/lazy.tilua": `export function both() { return "lazy" }\nexport function also() { return 1 }\n`,
    }
    const root = project(files)
    const entry = join(root, "src/main.tilua")
    const shaken = await bundle({ entry })
    const whole = await bundle({ entry, treeShaking: false })
    const code = shaken.code ?? ""
    check("tree shaking: what nothing reads is left out", [
        shaken.diagnostics.map(d => d.message),
        ["helper", "used", "square", "again", "both", "also", "out"].map(name => code.includes(name)),
        ["onlyForUnused", "unreadImport", "cube", "notAgain", "starred", "setupHelper", "Unused"].map(name => code.includes(name)),
        shaken.modules,
        whole.modules,
    ], [
        [],
        [true, true, true, true, true, true, true],
        [false, false, false, false, false, false, false],
        ["src/main", "src/lib", "src/math", "src/loud", "src/barrel", "src/setup", "src/lazy", "src/deep"],
        ["src/main", "src/lib", "src/math", "src/barrel", "src/setup", "src/lazy", "src/deep", "src/star"],
    ])
    check("tree shaking: a runtime table keeps the members called", [
        code.includes("function tilua_array.map("), code.includes("function tilua_array.join("),
        code.includes("function tilua_array.filter("), (whole.code ?? "").includes("function tilua_array.filter("),
        // Only the members that move read it.
        code.includes("tilua_array_move"), (whole.code ?? "").includes("tilua_array_move"),
    ], [true, true, false, true, false, true])
    // `export { again } from` is kept, so `require` looks links up. The
    // `export *` went with `star`, which nothing read: no stars to look up.
    check("tree shaking: require looks up only what some module has", [
        code.includes("module.links"), code.includes("module.stars"), (whole.code ?? "").includes("module.stars"),
    ], [true, false, true])
    // What runs as a module loads still runs: `make()` and the class whose
    // static calls it, and every module that prints.
    runs("tree shaking: the program does what it did", shaken, ["made", "made", "loud runs", "setup runs", "42\t9\t6,2,4\tagain", "lazy"])
    // Unshaken, an import whose names nothing reads brings no module in —
    // `loud` with it. Shaken, a module that runs anything still runs.
    runs("tree shaking: unshaken, an import read by nothing loads nothing", whole, ["made", "made", "setup runs", "42\t9\t6,2,4\tagain", "lazy"])
}

// `export *` passes on no `default`: reading one through it keeps nothing of
// the module it stars. And with no module that re-exports or exports at all,
// `require`'s table is a plain one.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [], treeShaking: true }),
        "src/main.tilua": `import { named } from "./barrel"\nprint(named)\n`,
        "src/barrel.tilua": `export * from "./star"\n`,
        "src/star.tilua": `export const named = "named"\nfunction starDefault() { return 0 }\nexport default starDefault\n`,
    })
    const shaken = await bundle({ entry: join(root, "src/main.tilua") })
    check("tree shaking: `export *` passes on no default", [
        shaken.diagnostics.map(d => d.message), (shaken.code ?? "").includes("starDefault"),
    ], [[], false])
    runs("tree shaking: a name through `export *` runs", shaken, ["named"])
    const plain = await bundle({ entry: join(project({ "tilua.config.json": "{}", "main.tilua": `print("plain")\n` }), "main.tilua") })
    check("require: no module exports, so the exports table is a plain one", [
        (plain.code ?? "").includes("__newindex"), (plain.code ?? "").includes("module.names"),
    ], [false, false])
    runs("require: a plain exports table runs", plain, ["plain"])
}

// A library may call its runtime by index — `tilua_z["object"]`, as
// `@tilua-types/zod` does — and what it calls that way is read, so it stays.
{
    const lowering = [
        "const runtime = 'local __NAME__ = {}\\nfunction __NAME__.object(t) return \"object\" end\\nfunction __NAME__.unused() return 0 end'",
        "export default {",
        "    runtime: { z: runtime },",
        "    globalCall({ name, use }) {",
        "        return name.startsWith('z.') ? { callee: `${use('z')}[${JSON.stringify(name.slice(2))}]` } : undefined",
        "    },",
        "}",
    ].join("\n")
    const root = project({
        "tilua.config.json": JSON.stringify({ types: ["z"], treeShaking: true }),
        "node_modules/@tilua-types/z/package.json": JSON.stringify({ name: "@tilua-types/z", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }),
        "node_modules/@tilua-types/z/index.d.tilua": "declare function print(...args: unknown[]): nil\ndeclare z: { object: (t: unknown) => string, unused: () => number }\n",
        "node_modules/@tilua-types/z/lowering.mjs": lowering,
        "main.tilua": "print(z.object({}))\n",
    })
    const shaken = await bundle({ entry: join(root, "main.tilua") })
    check("tree shaking: a runtime member called by index is kept", [
        shaken.diagnostics.map(d => d.message),
        (shaken.code ?? "").includes(".object("),
        (shaken.code ?? "").includes(".unused("),
    ], [[], true, false])
    runs("tree shaking: a runtime member called by index runs", shaken, ["object"])
}

// A runtime's local class (`local Box = {}` filled in by `Box.__index = Box`
// and `function Box:get()`) and a pair of locals that only read each other
// (`local encode` set later to a function that calls `walk`, which calls
// `encode`) go when no member kept reaches them.
{
    const runtime = [
        "local __NAME__ = {}",
        "local Box = {}",
        "Box.__index = Box",
        "function Box.new(v) return setmetatable({ v = v }, Box) end",
        "function Box:get() return self.v, 'BOX_BODY' end",
        "Box.read = Box.get",
        "local encode",
        "local function walk(t) return encode(t[1]) end",
        "encode = function(v) if type(v) == 'table' then return walk(v) end return (tostring(v):gsub('ENCODE_BODY', '')) end",
        "local Unused = {}",
        "function Unused:big() return 'UNUSED_BODY' end",
        "__NAME__.Box = { new = Box.new }",
        "function __NAME__.encode(v) return encode(v) end",
        "function __NAME__.object() return 'object' end",
    ].join("\n")
    const lowering = [
        `const runtime = ${JSON.stringify(runtime)}`,
        "export default {",
        "    runtime: { z: runtime },",
        "    globalCall({ name, use }) {",
        "        return name.startsWith('z.') ? { callee: `${use('z')}.${name.slice(2)}` } : undefined",
        "    },",
        "}",
    ].join("\n")
    const files = (config: object, main: string) => project({
        "tilua.config.json": JSON.stringify({ types: ["z"], ...config }),
        "node_modules/@tilua-types/z/package.json": JSON.stringify({ name: "@tilua-types/z", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }),
        "node_modules/@tilua-types/z/index.d.tilua": "declare function print(...args: unknown[]): nil\ndeclare z: { object: () => string, encode: (v: unknown) => string }\n",
        "node_modules/@tilua-types/z/lowering.mjs": lowering,
        "main.tilua": main,
    })
    const small = await bundle({ entry: join(files({ treeShaking: true },"print(z.object())\n"), "main.tilua") })
    const code = small.code ?? ""
    check("tree shaking: a runtime's unread local class and locals reading each other go", [
        small.diagnostics.map(d => d.message), code.includes("UNUSED_BODY"), code.includes("BOX_BODY"), code.includes("ENCODE_BODY"),
    ], [[], false, false, false])
    runs("tree shaking: and what is left runs", small, ["object"])
    const encoding = await bundle({ entry: join(files({ treeShaking: true }, "print(z.encode([[7]]))\n"), "main.tilua") })
    check("tree shaking: locals reading each other stay when a kept member reaches them", [
        (encoding.code ?? "").includes("ENCODE_BODY"), (encoding.code ?? "").includes("UNUSED_BODY"),
    ], [true, false])
    runs("tree shaking: and run", encoding, ["7"])
}

// Each file says where its lines were written, as its own line map does: for a
// log read outside the file to name the project's lines too.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src" }),
        "src/a.tilua": "export function f(n: number): number {\n    const doubled = n * 2\n    return doubled\n}\n",
    })
    const result = await bundle({ root })
    const file = result.files.find(f => f.path === "a.luau")
    const lines = file?.lines
    const code = (file?.code ?? "").split("\n")
    const at = code.findIndex(line => line.includes("local doubled")) + 1
    check("lines: a file of \"files\" maps its lines to the source", [
        result.diagnostics.map(d => d.message),
        lines?.get(at),
    ], [[], { file: "src/a.tilua", line: 2 }])
    const single = await bundle({ entry: join(root, "src", "a.tilua") })
    const singleAt = (single.code ?? "").split("\n").findIndex(line => line.includes("local doubled")) + 1
    check("lines: a single bundle maps them too", single.files[0].lines?.get(singleAt), { file: "src/a.tilua", line: 2 })
    const none = await bundle({ root, lineMap: false })
    check("lines: none without the line map", none.files.every(f => f.lines === undefined), true)
}

// Past 100 locals a body's top-level ones go to a table: Luau refuses a
// function of more than 200, and a function per hundred would only trade them
// for as many upvalues, which it limits as well.
{
    const many = (count: number, from = 0): string[] => Array.from({ length: count }, (_, i) => `const v${from + i} = ${from + i}`)
    const source = [
        ...many(230),
        "function f(n: number): number { return n <= 0 ? v220 : f(n - 1) + v1 }",
        "class Box { n: number; constructor(n: number) { this.n = n } get(): number { return this.n + v150 } }",
        "function inner(): number {",
        ...many(150, 1000).map(line => `    ${line}`),
        "    const read = () => v1149 + v1000 + v229",
        "    return read()",
        "}",
        "print(f(3), Box.new(1):get(), v0, v99, v100, v229, inner())",
    ].join("\n")
    const compiled = await compile(source)
    const code = compiled.code ?? ""
    check("many locals: the rest go to a table", [
        compiled.diagnostics.map(d => d.message),
        code.includes("local tilua_locals = {}"),
        code.includes("tilua_locals.v100 = 100"),
        code.includes("local v90 = 90"),
        // The function's own, in a table of its own.
        code.includes("local tilua_locals2 = {}"),
    ], [[], true, true, true, true])
    runs("many locals: and run", compiled as BundleResult, ["223\t151\t0\t99\t100\t229\t2378"])
    check("many locals: a body of 100 keeps them all", ((await compile(many(100).join("\n"))).code ?? "").includes("tilua_locals"), false)

    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], rootDir: "src" }),
        "src/main.tilua": [
            ...many(150).map(line => `export ${line}`),
            "export function total(): number { return v0 + v149 }",
            "print(total(), v120)",
        ].join("\n"),
    })
    const bundled = await bundle({ root, entry: join(root, "src", "main.tilua") })
    runs("many locals: a bundle's module runs", bundled, ["149\t120"])
    const at = (bundled.code ?? "").split("\n").findIndex(line => line.includes("v120 = 120")) + 1
    check("many locals: the line map still names the source", bundled.files[0]?.lines?.get(at), { file: "src/main.tilua", line: 121 })
    runs("many locals: minified too", await bundle({ root, entry: join(root, "src", "main.tilua"), minify: true }), ["149\t120"])
}

// A function reading more than it may hold as upvalues — 200 in Luau, 60 in
// Lua 5.1 — has the locals of the body it reads most from moved to a table.
{
    const names = (count: number, prefix: string): string[] => Array.from({ length: count }, (_, i) => `${prefix}${i}`)
    const top = names(100, "a")
    const own = names(100, "b")
    const params = names(5, "p")
    const source = [
        ...top.map((name, i) => `const ${name} = ${i}`),
        `function outer(${params.map(p => `${p}: number`).join(", ")}): number {`,
        ...own.map((name, i) => `    const ${name} = ${i}`),
        `    const inner = (): number => ${[...top, ...own, ...params].join(" + ")}`,
        "    return inner()",
        "}",
        "print(outer(1, 1, 1, 1, 1))",
    ].join("\n")
    const luauCompiled = await compile(source, { types: [LUAU] })
    check("many upvalues: luau, a body's locals moved", [
        luauCompiled.diagnostics.map(d => d.message),
        (luauCompiled.code ?? "").includes("tilua_locals"),
    ], [[], true])
    runs("many upvalues: luau, and run", luauCompiled as BundleResult, [String(4950 * 2 + 5)])

    // Lua 5.1 holds 60: fewer locals get there.
    const small = [
        ...names(70, "c").map((name, i) => `const ${name} = ${i}`),
        `function sum(): number { return ${names(70, "c").join(" + ")} }`,
        "print(sum())",
    ].join("\n")
    const lua51 = await compile(small)
    check("many upvalues: lua 5.1 holds fewer", [lua51.diagnostics.map(d => d.message), (lua51.code ?? "").includes("tilua_locals")], [[], true])
    runs("many upvalues: lua 5.1, and run", lua51 as BundleResult, [String(69 * 70 / 2)])
    check("many upvalues: luau holds those", ((await compile(small, { types: [LUAU] })).code ?? "").includes("tilua_locals"), false)
}


// A module library: imported by name, lowered by what it says of the names it
// exports, never loaded at runtime and never global.
{
    const lowering = [
        "const runtime = 'local __NAME__ = {}\\nfunction __NAME__.make(n) return { n = n } end\\nfunction __NAME__.twice(n) return n * 2 end'",
        "export default {",
        "    runtime: { kit: runtime },",
        "    importCall({ name, use }) { return name === 'kit.twice' ? { callee: `${use('kit')}.twice` } : undefined },",
        "    importValue({ name, use }) {",
        "        if (name === 'kit') return use('kit')",
        "        return name.startsWith('kit.') ? `${use('kit')}.${name.slice(4)}` : undefined",
        "    },",
        "}",
    ].join("\n")
    const definitions = [
        "export type kit.Box = { n: number }",
        "export declare kit: { make: (n: number) => kit.Box, twice: (n: number) => number }",
    ].join("\n")
    const files = {
        "node_modules/@tilua-types/kit/package.json": JSON.stringify({ name: "@tilua-types/kit", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }),
        "node_modules/@tilua-types/kit/index.d.tilua": definitions,
        "node_modules/@tilua-types/kit/lowering.mjs": lowering,
        "node_modules/@tilua-types/global/index.d.tilua": "declare function print(...args: unknown[]): nil",
    }
    const root = project({
        ...files,
        "tilua.config.json": JSON.stringify({ types: ["global"] }),
        "shared.tilua": `export { kit } from "kit"\nimport { kit as k } from "@tilua-types/kit"\nexport { k as again }\n`,
        "main.tilua": [
            `import { kit } from "kit"`,
            `import { kit as tools } from "kit"`,
            `import { again } from "./shared"`,
            `import * as shared from "./shared"`,
            `const b: kit.Box = kit.make(2)`,
            `const t: tools.Box = tools.make(3)`,
            `const f = kit.make`,
            `print(b.n, t.n, kit.twice(5), f(4).n, shared.kit.twice(6), again.make(7).n)`,
        ].join("\n"),
    })
    runs("module library: imported, renamed and re-exported",
        await bundle({ entry: join(root, "main.tilua"), config: { types: ["global"] } }), ["2\t3\t10\t4\t12\t7"])

    const unused = project({ ...files, "main.tilua": `print(1)` })
    const quiet = await bundle({ entry: join(unused, "main.tilua"), config: { types: ["global"] } })
    check("module library: one nothing imports lowers nothing", [quiet.diagnostics.map(d => d.message), (quiet.code ?? "").includes("make")], [[], false])

    // Loaded because the project depends on it, so the name can say where it is.
    const missing = project({ ...files, "package.json": JSON.stringify({ devDependencies: { "@tilua-types/kit": "1.0.0" } }), "main.tilua": `print(kit.twice(1))` })
    check("module library: nothing of it without an import",
        (await bundle({ entry: join(missing, "main.tilua"), config: { types: ["global"] } })).diagnostics.map(d => d.message),
        [`Cannot find name 'kit' — import { kit } from "kit"`])

    const listed = await bundle({ entry: join(unused, "main.tilua"), config: { types: ["global", "kit"] } })
    check("module library: not listed in types", listed.diagnostics.map(d => d.message),
        [`'kit' is a module library: import it where it is used — import { ... } from "kit" — rather than list it in 'types'`])

    const single = await compile(`import { kit } from "kit"\nprint(kit.twice(21))`, join(root, "tilua.config.json"))
    check("module library: a file compiled on its own imports it too", single.diagnostics.map(d => d.message), [])
}

{
    const root = project({ "main.tilua": "@deprecated g\nfunction f() {}\nfunction g() {}\nf()" })
    const use = await bundle({ entry: join(root, "main.tilua") })
    check("a deprecated use is a warning, and builds",
        [use.code !== undefined, use.diagnostics.map(d => [d.line, d.severity, d.message])],
        [true, [[4, "warning", "'f' is deprecated; use 'g' instead"]]])
}

// `end` is a name in tilua and a keyword in Lua, wherever it is written.
{
    const files = {
        "span.tilua": "export const end = 4\nexport class Span {\n    end: number = 2\n    stop(): number { return this.end }\n}\n",
        "main.tilua": [
            "import { end as far, Span } from \"./span\"",
            "import * as all from \"./span\"",
            "const t = { start: 1, end: 5, close: function(end: number) { return end + 1 } }",
            "const { end } = t",
            "let total = end",
            "for (const end of [1, 2]) { total += end }",
            "t.end += 1",
            "const keys = { end() { return \"called\" } }",
            "print(far, all.end, end, total, t.end, t.close(1), Span.new():stop(), keys:end())",
            "let made = 0",
            "function make() { made += 1; return keys }",
            "print(make():end(), made)",
        ].join("\n"),
    }
    for (const minify of [false, true]) {
        const result = await bundle({ entry: join(project(files), "main.tilua"), config: minify ? { minify } : {} })
        check(`'end' as a name${minify ? ", minified" : ""}: no problems`, result.diagnostics.map(d => d.message), [])
        runs(`'end' as a name${minify ? ", minified" : ""}`, result, ["4\t4\t5\t8\t6\t2\t2\tcalled", "called\t1"])
    }
}

{
    const root = project({ "main.tilua": [
        "const found = string.find(\"a key=1\", \"(%a+)=(%d)\")",
        "if (found) print(found.first, found.last, found.captures:join(\",\"))",
        "const plain = (\"a.b\"):find(\".\", 1, true)",
        "if (plain) print(plain.first, plain.last, plain.captures.length)",
        "print(string.find(\"a\", \"b\") == nil)",
        "const good = loadstring(\"return 7\")",
        "if (good.success) print(good.data())",
        "const bad = loadstring(\"return return\")",
        "print(bad.success, typeof bad.error, bad.data)",
    ].join("\n") })
    const result = await bundle({ entry: join(root, "main.tilua") })
    check("string.find and loadstring answer objects: no problems", result.diagnostics.map(d => d.message), [])
    runs("string.find and loadstring answer objects", result, ["3\t7\tkey,1", "2\t2\t0", "true", "7", "false\tstring\tnil"])
}

{
    /** A graph as lines: `main -> util import a, b as c, type T`. */
    const shown = (graph: DependencyGraph): string[] => [...graph.modules.values()].flatMap(({ name, dependencies }) => dependencies.map(d => {
        const names = d.names.map(n => `${n.typeOnly ? "type " : ""}${n.name}${n.as !== undefined && n.as !== n.name ? ` as ${n.as}` : ""}`)
        const target = d.target !== undefined ? graph.modules.get(d.target)?.name ?? "?" : `${d.specifier} (${d.status})`
        return `${name} -> ${target} ${d.typeOnly ? "type " : ""}${d.kind} ${names.join(", ")}`.trim()
    }))
    const named = (graph: DependencyGraph): string[] => [...graph.modules.values()].map(m => m.name)
    const root = project({
        "node_modules/@tilua-types/kit/package.json": JSON.stringify({ name: "@tilua-types/kit", tilua: { types: "index.d.tilua" } }),
        "node_modules/@tilua-types/kit/index.d.tilua": "export declare kit: { n: number }",
        "tilua.config.json": JSON.stringify({ paths: { "@lib/*": ["lib/*"] } }),
        "main.tilua": [
            `import start, { a, b as c, T } from "@lib/util"`,
            `import type { Shape } from "./shape"`,
            `import { Only } from "./only"`,
            `import * as all from "./all"`,
            `import "./setup"`,
            `import { kit } from "kit"`,
            `import type { Decl } from "./decl"`,
            `const s: Shape | Only | T | Decl | nil = nil`,
            `print(start, a, c, all.x, kit.n, s)`,
            `function later() { return import("./late") }`,
            `later()`,
        ].join("\n"),
        "lib/util.tilua": `export type T = number\nexport const a = 1\nexport const b = 2\nexport default 3\n`,
        "shape.tilua": `import { Deep } from "./deep"\nexport type Shape = Deep\n`,
        "deep.tilua": "export type Deep = number\n",
        "only.tilua": "export type Only = string\n",
        "all.tilua": `export * from "./star"\nexport { one as x } from "./star"\nexport type { S } from "./star"\n`,
        "star.tilua": `export type S = number\nexport const one = 1\n`,
        "setup.tilua": `import { main } from "./main2"\nprint(main)\n`,
        "main2.tilua": `import "./setup"\nexport const main = 1\n`,
        "late.tilua": "export const late = 1\n",
        "decl.d.tilua": `import type { Behind } from "./behind"\nexport type Decl = Behind\n`,
        "behind.tilua": "export type Behind = number\n",
    })
    const entry = join(root, "main.tilua")
    const runtime = [
        "main -> lib/util import default as start, a, b as c", "main -> all import * as all", "main -> setup import",
        "main -> kit (library) import kit", "main -> late dynamic *",
        "all -> star export *", "all -> star export one as x", "setup -> main2 import main", "main2 -> setup import",
    ]
    const values = analyzeDependencies({ entry })
    check("dependencies: what runs", shown(values), runtime)
    check("dependencies: only the modules that run", named(values), ["main", "lib/util", "all", "setup", "late", "star", "main2"])
    check("dependencies: no problems", values.diagnostics, [])

    const types = analyzeDependencies({ entry, includeTypeImports: true })
    check("dependencies: types too", shown(types), [
        "main -> lib/util import default as start, a, b as c, type T", "main -> shape type import type Shape", "main -> only type import type Only",
        "main -> all import * as all", "main -> setup import", "main -> kit (library) import kit", "main -> decl.d type import type Decl",
        "main -> late dynamic *", "shape -> deep type import type Deep",
        "all -> star export *", "all -> star export one as x", "all -> star type export type S",
        "setup -> main2 import main", "main2 -> setup import", "decl.d -> behind type import type Behind",
    ])
    const [first] = types.modules.get(entry)!.dependencies
    check("dependencies: where each is written", [first.line, first.column, first.names.map(n => [n.line, n.column])], [1, 37, [[1, 8], [1, 17], [1, 20], [1, 28]]])

    const built = await bundle({ entry })
    check("dependencies: the build's own", shown(built.dependencies), shown(types))
    check("dependencies: what runs is what is bundled", [...built.modules].sort(), named(values).sort())
    const inputs = built.inputs.map(file => file.slice(root.length + 1).replace(/\\/g, "/"))
    check("inputs: the modules, the config and the libraries", [
        "main.tilua", "decl.d.tilua", "behind.tilua", "tilua.config.json", "node_modules/@tilua-types/kit/index.d.tilua", "node_modules/@tilua-types/kit/package.json",
    ].filter(file => !inputs.includes(file)), [])
    check("inputs: each once", new Set(built.inputs).size, built.inputs.length)
    const inline = await bundle({ entry, config: { paths: { "@lib/*": ["lib/*"] } } })
    check("inputs: an inline config is no file", inline.inputs.includes(join(root, "tilua.config.json")), false)

    const whole = analyzeDependencies({ root })
    check("dependencies: without an entry, every file", whole.entries.length, 11)

    const broken = project({
        "main.tilua": `import { a } from "./bad"\nimport { gone } from "./gone"\nprint(a, gone)\n`,
        "bad.tilua": `import { b } from "./b"\nexport const a = = b\n`,
        "b.tilua": "export const b = 1\n",
    })
    const partial = analyzeDependencies({ entry: join(broken, "main.tilua") })
    check("dependencies: past a syntax error", shown(partial), ["main -> bad import a", "main -> ./gone (unresolved) import gone", "bad -> b import b"])
    check("dependencies: the syntax error", partial.diagnostics.map(d => [basename(d.file), d.category, d.line]), [["bad.tilua", "syntax", 2]])
    const failed = await bundle({ entry: join(broken, "main.tilua") })
    check("dependencies: of a build that failed", [failed.code === undefined, named(failed.dependencies)], [true, ["main", "bad", "b"]])
    check("dependencies: an entry that is not there", analyzeDependencies({ entry: join(broken, "none.tilua") }).diagnostics.map(d => d.message), ["Cannot read file"])
}

// ---------------------------------------------------------------- check
{
    const problems = async (options: Parameters<typeof checkFolder>[0]): Promise<string[]> =>
        (await checkFolder(options)).diagnostics.map(d => `${basename(d.file)}:${d.line} ${d.message}`)
    const files = {
        "tilua.config.json": JSON.stringify({ rootDir: "src" }),
        "src/main.tilua": "import { a } from \"./lib/a\"\nprint(a)\n",
        "src/lib/a.tilua": "export const a = 1\n",
        "src/lib/alone.tilua": "const s: string = 1\nprint(s)\n",
        "src/ui/alone.tilua": "import { gone } from \"./gone\"\nprint(gone)\n",
        "tools/run.tilua": "import { a } from \"../src/lib/a\"\nconst s: string = a\nprint(s)\n",
    }
    const root = project(files)
    const alone = "alone.tilua:1 Type '1' is not assignable to 'string'"
    const gone = "alone.tilua:1 Cannot find module './gone'"
    const run = "run.tilua:2 Type '1' is not assignable to 'string'"
    check("check: with no entry, every file under rootDir", await problems({ root }), [alone, gone])
    check("check: a folder's files, by the config above it", [
        await problems({ folder: join(root, "src/lib") }), await problems({ folder: join(root, "src/ui") }), await problems({ folder: join(root, "tools") }),
    ], [[alone], [gone], [run]])
    check("check: the files it checked, and what they import",
        (await checkFolder({ folder: join(root, "tools") })).files.map(file => basename(file)), ["run.tilua", "a.tilua"])
    mkdirSync(join(root, "empty"))
    check("check: a folder with nothing in it is a problem", (await problems({ folder: join(root, "empty") })).length, 1)

    // A project of "files" output, checked from outside its rootDir too.
    const perFile = project({ ...files, "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src", outDir: "out" }) })
    check("check: \"files\" output, a folder outside rootDir", await problems({ folder: join(perFile, "tools") }), [run])
    check("check: \"files\" output, the whole project", await problems({ folder: perFile }), [alone, run, gone])
    writeFileSync(join(perFile, "src/main.tilua"), "import \"../tools/run\"\n")
    check("check: \"files\" output, a file of rootDir importing one outside it is still a problem",
        (await problems({ folder: join(perFile, "src") })).some(m => m.startsWith("run.tilua:1 This file is imported, but it is outside rootDir")), true)
}

// `emit: false` leaves out the line maps, and says what a build that writes says.
{
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src" }),
        "src/a.tilua": "import { b } from \"./b\"\nconst n: string = b\nprint(n)\n",
        "src/b.tilua": "export const b = 1\n",
    })
    const said = (r: BundleResult) => r.diagnostics.map(d => `${d.line} ${d.message}`)
    const [written, checked] = [await bundle({ root }), await bundle({ root, emit: false })]
    const mapped = (r: BundleResult) => (r.files ?? []).filter(f => /\b[ab]\.luau$/.test(f.path)).map(f => f.code.includes("lineMap"))
    check("emit: false: the same problems, and no line maps",
        [said(checked), said(checked).length, mapped(checked).some(Boolean)], [said(written), 1, false])
    const clean = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src" }),
        "src/b.tilua": "export const b = 1\nprint(b)\n",
    })
    check("emit: false: a build that writes has them",
        [mapped(await bundle({ root: clean })), mapped(await bundle({ root: clean, emit: false }))], [[true], [false]])
}

// Luau modules of the project: imported and required by tilua, and requiring it.
{
    const config = { types: [LUAU], output: "files", rootDir: "src", outDir: "out" }
    const luauFiles = {
        "lib.luau": "local shop = require(\"./shop\")\nlocal lib = { count = 0 }\nfunction lib.twice(n: number): number return n * 2 end\nfunction lib.add(): () lib.count += 1 end\n"
            + "function lib.total(): number return shop.price * 3 end\nexport type Point = { x: number }\nreturn lib\n",
        "greet.luau": "return function(name: string): string return \"hi \" .. name end\n",
        "net/init.luau": "return { part = require(\"@self/part\") }\n",
        "net/part.luau": "return { id = 7 }\n",
    }
    const tiluaFiles = {
        "shop.tilua": "export const price = 5\nexport default \"shop\"\n",
        "again.tilua": "export { twice as double } from \"./lib\"\nexport * from \"./net\"\n",
        "deep/use.tilua": "import { count } from \"../lib\"\nexport const now = () => count\n",
        "main.tilua": [
            "import lib, { twice, add, count, Point } from \"./lib\"",
            "import greet from \"./greet\"",
            "import * as net from \"./net\"",
            "import { double, part } from \"./again\"",
            "import { now } from \"./deep/use\"",
            "const p: Point = { x: twice(4) }",
            "add()",
            "print(p.x, count, lib.count, now(), lib.total())",
            "print(greet(\"you\"), net.part.id, double(1), part.id)",
            "const shop = require(\"./shop\")",
            "print(shop.price + 1, shop.default, require(\"./lib\") == lib, import(\"./greet\").default(\"me\"))",
            "export const done = true",
        ].join("\n"),
    }
    const inSrc = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).map(([path, text]) => [`src/${path}`, text]))
    const withFiles = (more: Record<string, string> = {}, options: Record<string, unknown> = {}) =>
        project({ "tilua.config.json": JSON.stringify({ ...config, ...options }), ...inSrc(luauFiles), ...inSrc(tiluaFiles), ...inSrc(more) })
    const said = (r: { diagnostics: readonly { file: string; line: number; message: string }[] }) => r.diagnostics.map(d => `${basename(d.file)}:${d.line} ${d.message}`)

    const root = withFiles()
    const built = await bundle({ root })
    check("luau: builds, and writes only tilua's files", [said(built), built.files.map(f => f.path)],
        [[], ["again.luau", "deep/use.luau", "main.luau", "shop.luau", "_tilua.luau"]])
    check("luau: what was read is an input", Object.keys(luauFiles).every(path => built.inputs.includes(join(root, "src", path))), true)
    const expected = ["8\t1\t1\t1\t15", "hi you\t7\t2\t7", "6\tshop\ttrue\thi me"]
    for (const lineMap of [true, false]) {
        const ran = runFiles("luau: runs", await bundle({ root, lineMap }), luauBinary, "print(require(\"./main\").done, require(\"./lib\").total())", luauFiles)
        if (ran) check(`luau: runs${lineMap ? "" : ", without the line map"}`, ran, [...expected, "true\t15"])
    }
    const first = runFiles("luau: a script starts from the Luau module", built, luauBinary, "print(require(\"./lib\").total(), require(\"./main\").done)", luauFiles)
    if (first) check("luau: a script starts from the Luau module", first, [...expected, "15\ttrue"])

    const wrong = "import { twice } from \"./lib\"\nconst a: string = twice(1)\nconst b: string = require(\"./shop\").price\nconst c: string = require(\"./greet\")(\"x\")\nconst d: number = require(\"./lib\").total()\nconst e: unknown = require(\"./gone\")\nprint(a, b, c, d, e)\n"
    const wrongSaid = ["wrong.tilua:2 Type 'number' is not assignable to 'string'", "wrong.tilua:3 Type '5' is not assignable to 'string'"]
    check("luau: types, of an import and of a require", said(await bundle({ root: withFiles({ "wrong.tilua": wrong }) })), wrongSaid)
    check("luau: a check says the same", said(await checkFolder({ root: withFiles({ "wrong.tilua": wrong }) })), wrongSaid)

    // Only as a type, it takes no part in the output, whatever that is.
    const single = async (source: string) => {
        const at = project({ "tilua.config.json": JSON.stringify({ types: [LUAU] }), "lib.luau": "export type Point = { x: number }\nreturn { a = 1 }\n", "main.tilua": source })
        return said(await bundle({ entry: join(at, "main.tilua") }))
    }
    check("luau: an import of a value and of a type, in one file", [
        await single("import { a } from \"./lib\"\nprint(a)\n"), await single("import { Point } from \"./lib\"\nconst p: Point = { x: \"\" }\nprint(p)\n"),
    ], [[], ["main.tilua:2 Type '{ x: string }' is not assignable to 'Point', 'x' is string, not number"]])
    check("luau: a module outside rootDir", said(await bundle({ root: project({
        "tilua.config.json": JSON.stringify(config), "lib.luau": "return {}\n", "src/main.tilua": "import lib from \"../lib\"\nprint(lib)\n",
    }) })), ["main.tilua:1 '../lib' is outside rootDir (src), where every file of \"files\" output has to be"])

    // A value of a generic type that reaches itself, made by a generic function.
    const list = "export type Node<T> = { value: T, next: Node<T>? }\nlocal function node<T>(value: T): Node<T> return { value = value } end\nreturn { one = node(1) }\n"
    check("luau: a generic type that reaches itself", said(await bundle({ root: withFiles({
        "list.luau": list, "list-use.tilua": "import { one } from \"./list\"\nconst a: number | nil = one.next?.value\nconst b: string = one.value\nprint(a, b)\n",
    }) })), ["list-use.tilua:3 Type 'number' is not assignable to 'string'"])
    // Luau's `require` refuses a circle; one that a function closes later is none.
    const circle = async (a: string, b: string, luau = "local b = require(\"./b\")\nreturn { one = 1 }\n") => said(await bundle({ root: project({
        "tilua.config.json": JSON.stringify(config), "src/a.tilua": a, "src/b.tilua": b, "src/lib.luau": luau,
    }) }))
    const refused = "These modules load each other in a circle, which Luau's `require` refuses: "
    const importsLib = "import { one } from \"./lib\"\nexport const two = one\n"
    check("luau: circles", [
        await circle("export {}\n", importsLib),
        await circle("export {}\n", importsLib, "return { one = 1, b = function() return require(\"./b\") end }\n"),
        await circle("const b = require(\"./b\")\nexport const x = 1\nprint(b)\n", "import { x } from \"./a\"\nexport const y = () => x\n"),
        await circle("export const f = () => require(\"./b\")\n", "import { f } from \"./a\"\nexport const y = f\n"),
        await circle("import type { T } from \"./lib\"\nexport const a: T = 1\n", "export {}\n", "local a = require(\"./a\")\nexport type T = number\nreturn { a = a }\n"),
        await circle("import { y } from \"./b\"\nexport const x = () => y\n", "import { x } from \"./a\"\nexport const y = () => x\n", "return {}\n"),
    ], [[`b.tilua:1 ${refused}src/b.tilua -> src/lib.luau -> src/b.tilua`], [], [`a.tilua:1 ${refused}src/a.tilua -> src/b.tilua -> src/a.tilua`], [], [], []])

    // An `init.tilua` is its folder, for a `require` as well.
    const folder = await bundle({ root: project({
        "tilua.config.json": JSON.stringify(config), "src/net/init.tilua": "const s: string = require(\"./lib\").one\nconst t: string = require(\"@self/in\").two\nprint(s, t)\n",
        "src/lib.luau": "return { one = 1 }\n", "src/net/in.tilua": "export const two = 2\n",
    }) })
    check("luau: a require in an init.tilua", said(folder), ["init.tilua:1 Type 'number' is not assignable to 'string'", "init.tilua:2 Type '2' is not assignable to 'string'"])

    // From an entry, of either language, they go in the bundle.
    {
        const paths = (r: BundleResult) => r.files.map(f => f.path)
        for (const output of ["single", "chunks"] as const) {
            for (const options of [{}, { lineMap: false }, { minify: true }, { treeShaking: true }]) {
                const name = `luau, ${output} ${JSON.stringify(options)}`
                const result = await bundle({ entry: join(root, "src/main.tilua"), output, ...options })
                check(`${name}: builds`, said(result), [])
                const ran = runFiles(name, result, luauBinary)
                if (ran) check(name, ran, expected)
            }
        }
        const at = project({
            "tilua.config.json": JSON.stringify({ types: [LUAU] }),
            "src/main.luau": [
                "--!strict",
                "local util = require(\"./util\")",
                "local Lib = require(script and script.Parent.lib or \"./lib\") :: any",
                "local Shared = require(script.Parent.shared)",
                "export type Id = util.Id",
                "type function same(t) return t end",
                "local function id<T>(value: T): T return value end",
                "local one: number = (util.many() :: any)",
                "local all = { util.many() :: any }",
                "local n = 0",
                "for _, x in { 1, 2, 3 } do if x == 2 then continue end n += x end",
                "print(id(one), #all, n, `{util.name}!`, Shared.count, Shared.default, require(\"./util\") == util)",
                "print(select(\"#\", ...), (function(require) return require(\"./util\") end)(function(x) return x end))",
                "local late = function() return require(\"./late\") end",
                "print(late().shop.price, late() == late())",
                "return { n = n }",
            ].join("\n").replace("script and script.Parent.lib or \"./lib\"", "\"./lib\""),
            "src/util.luau": "export type Id = number\nlocal function many() return 1, 2 end\nreturn { many = many, name = \"util\" }\n",
            "src/lib/init.luau": "return require(\"@self/deep\")\n",
            "src/lib/deep.luau": "return nil\n",
            "src/shared.tilua": "import { name } from \"./util\"\nexport const count = name.length\nexport default name\nexport const unread = \"kept\"\n",
            "src/late.luau": "return { shop = require(\"./shop\") }\n",
            "src/shop.tilua": "export const price = 5\n",
        })
        const entry = join(at, "src/main.luau")
        for (const output of ["single", "chunks"] as const) {
            for (const options of [{}, { lineMap: false }, { minify: true }, { treeShaking: true }]) {
                const name = `luau entry, ${output} ${JSON.stringify(options)}`
                const result = await bundle({ entry, output, ...options })
                check(`${name}: builds`, [said(result), paths(result), result.modules[0], [...result.modules].sort()], [[], ["main.bundle.luau"], "src/main.luau",
                    ["src/late.luau", "src/lib/deep.luau", "src/lib/init.luau", "src/main.luau", "src/shared", "src/shop", "src/util.luau"]])
                check(`${name}: everything exported is kept`, (result.code ?? "").includes("\"kept\""), true)
                const ran = runFiles(name, result, luauBinary, "print(require(\"./main.bundle\").n)")
                if (ran) check(name, ran, ["1\t1\t4\tutil!\t4\tutil\ttrue", "0\t./util", "5\ttrue", "4"])
            }
        }
        const graph = analyzeDependencies({ entry })
        check("luau entry: dependencies", [...graph.modules.values()].map(m => [m.name, m.dependencies.map(d => `${d.kind} ${d.specifier} ${d.status}`)]).slice(0, 1), [
            ["src/main.luau", ["require ./util resolved", "require ./lib resolved", "require script.Parent.shared resolved", "require ./util resolved", "require ./late resolved"]],
        ])
        check("luau entry: the graph is of what is bundled", [...graph.modules.values()].map(m => m.name).sort(), [...(await bundle({ entry })).modules].sort())

        // Without a config: the entry says it is Luau. Problems, and the lines of errors.
        const loose = async (files: Record<string, string>, options: Partial<Parameters<typeof bundle>[0]> = {}) => {
            const folder = project(files)
            return bundle({ entry: join(folder, Object.keys(files)[0]), ...options })
        }
        const missing = await loose({ "main.luau": "local x = 1\nx += 1\nlocal ok = pcall(function() return require(\"./gone\") end)\nprint(x, ok, ...)\n" })
        check("luau entry: a module that is not there", [said(missing), missing.diagnostics[0]?.severity, missing.code?.includes("require(\"./gone\")")],
            [["main.luau:3 Cannot find module './gone': this require is left as it is written"], "warning", true])
        if (missing.code !== undefined) runs("luau entry: no config", missing, ["2\tfalse"])
        const exporting = await loose({ "main.luau": "print(require(\"./e\").a, require(\"./e\").f())\n", "e.luau": "export local a = 1\nexport function f() return a + 1 end\n" })
        check("luau: exported values", said(exporting), [])
        runs("luau: exported values", exporting, ["1\t2"])
        check("luau entry: a syntax error", said(await loose({ "main.luau": "require(\"./bad\")\n", "bad.luau": "\nreturn function(\n" })).map(m => m.split(" ")[0])[0], "bad.luau:3")
        check("luau entry: that is not there", said(await bundle({ entry: join(at, "none.luau") })), ["none.luau:1 Cannot read file"])
        check("luau entry: a circle", said(await loose({ "a.luau": "return require(\"./b\")\n", "b.luau": "\nreturn require(\"./a\")\n" })),
            [`a.luau:1 ${refused}a.luau -> b.luau -> a.luau`])
        check("luau: Lua 5.1 cannot have its syntax", said(await loose({ "main.tilua": "import \"./l\"\n", "l.luau": "local x = 1\nx += 1\nreturn x\n" }))[0]?.startsWith("main.tilua:1 The output cannot be written as Lua 5.1"), true)
        for (const output of ["single", "chunks"] as const) {
            const failing = await loose({
                "main.luau": "local t = require(\"./t\")\n\nt.go()\n",
                "t.tilua": "import { fail } from \"./deep\"\nexport const go = () => {\n    fail(nil)\n}\n",
                "deep.luau": "type T = {\n    x: number,\n}\nlocal M = {}\nfunction M.fail(x: any)\n    local y = 1\n    return x.value + y\nend\nreturn M\n",
            }, { output })
            const ran = runFiles(`luau entry: an error (${output})`, failing, luauBinary)
            if (ran) check(`luau entry: an error names the project's lines (${output})`,
                [ran[0].replace(/^.*?(deep\.luau:\d+).*$/, "$1"), ...["deep.luau:7", "t.tilua:3", "main.luau:3"].map(p => ran.some(l => l.includes(`at ${p}`)))], ["deep.luau:7", true, true, true])
        }

        // An instance: from `script` it is bundled, and from `game` tilua leaves it, and Luau does not.
        const node = (name: string, className: string, more: object = {}) => ({ name, className, ...more })
        const game = project({
            "tilua.config.json": JSON.stringify({ types: [LUAU, SOURCEMAP], sourceMap: "sourcemap.json" }),
            "sourcemap.json": JSON.stringify(node("Game", "DataModel", { children: [node("ReplicatedStorage", "ReplicatedStorage", { children: [
                node("lib", "ModuleScript", { filePaths: ["lib.luau"] }), node("main", "ModuleScript", { filePaths: ["main.tilua"] }), node("start", "ModuleScript", { filePaths: ["start.luau"] }),
            ] })] })),
            "lib.luau": "return { a = 1 }\n",
            "main.tilua": "const storage = game.ReplicatedStorage\nprint(require(storage.lib), require(\"@game/ReplicatedStorage/lib\"), require(script.Parent.lib).a)\n",
            "start.luau": "local storage = game:GetService(\"ReplicatedStorage\")\nprint(require(storage.lib).a)\n",
        })
        const inTilua = await bundle({ entry: join(game, "main.tilua"), typeCheck: false })
        check("luau: a require from game, in tilua", ["require(storage.lib)", "require(\"@game/ReplicatedStorage/lib\")", "G.value(\"lib.luau\").a"].map(s => inTilua.code?.includes(s)), [true, true, true])
        const inLuau = await bundle({ entry: join(game, "start.luau") })
        check("luau: a require from game, in Luau", [inLuau.modules, inLuau.code?.includes("G.value(\"lib.luau\").a")], [["start.luau", "lib.luau"], true])

        // The command never writes over what it reads.
        const cli = (...args: string[]): string => {
            try {
                return execFileSync(process.execPath, [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), join(process.cwd(), "src/cli.ts"), ...args], { cwd: at, encoding: "utf8", stdio: "pipe" })
            } catch (error) {
                return (error as { stderr: string }).stderr
            }
        }
        const before = readFileSync(entry, "utf8")
        check("luau entry: the command", [cli("src/main.luau").trim().replace(/\\/g, "/"), readdirSync(join(at, "src")).includes("main.bundle.luau")], ["src/main.bundle.luau: 7 modules", true])
        check("luau entry: written over", [cli("src/main.luau", "--out", "src/main.luau").includes("would write over it"), readFileSync(entry, "utf8") === before], [true, true])
        // A check of a folder has none of these to say.
        check("luau: a check of a project that bundles", said(await checkFolder({ root: at })), [])
    }

    // A cached build after each edit says and writes what a whole one does.
    {
        const cached = withFiles({ "far.tilua": "import { now } from \"./deep/use\"\nexport const s: number = now()\n", "alone.tilua": "export const z = 1\n" })
        mkdirSync(join(cached, "node_modules"))
        const compare = async (name: string, path?: string, text?: string): Promise<void> => {
            if (path) writeFileSync(join(cached, "src", path), text!)
            const [kept, whole] = [await bundle({ root: cached, cache: true, parallel: false }), await bundle({ root: cached })]
            check(`luau, cached: ${name}`, [said(kept), kept.files.map(f => f.code)], [said(whole), whole.files.map(f => f.code)])
            check(`luau, cached: ${name}, checked`, said(await checkFolder({ root: cached, cache: true, parallel: false })), said(await checkFolder({ root: cached })))
        }
        await compare("the first")
        await compare("nothing changed")
        await compare("a Luau module exports another type", "lib.luau", luauFiles["lib.luau"].replace("count = 0", "count = \"none\"").replace("lib.count += 1", "lib.count = \"one\""))
        check("luau, cached: that reaches what imports it through another", said(await bundle({ root: cached, cache: true, parallel: false })).some(m => m.startsWith("far.tilua:2 ")), true)
        await compare("and back", "lib.luau", luauFiles["lib.luau"])
        await compare("a module that Luau requires", "shop.tilua", "export const price = \"5\"\nexport default \"shop\"\n")
        await compare("a Luau module two away", "net/part.luau", "return { id = \"seven\" }\n")
        await compare("a file that a require now finds", "alone.tilua", "const g: string = require(\"./gone\")\nprint(g)\n")
        await compare("once it is there", "gone.luau", "return 1\n")
        await compare("a syntax error in Luau", "greet.luau", "return function(\n")
    }
}

// `cache`: each build after an edit says and writes what a whole one does.
{
    const library = mkdtempSync(join(tmpdir(), "tilua-counting-"))
    writeFileSync(join(library, "package.json"), JSON.stringify({ name: "counting", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(library, "index.d.tilua"), "declare counted: (n: number) => number\n")
    // Writes a file naming who called it, as a library with a module of its own
    // does: it has to hear of a call in a file nothing changed too.
    writeFileSync(join(library, "lowering.mjs"), [
        "const callers = new Set()",
        "export default {",
        "    runtime: { counting: \"local __NAME__ = {}\\nfunction __NAME__.count(n) return n end\" },",
        "    globalCall({ name, at, use }) {",
        "        if (name !== 'counted') return undefined",
        "        callers.add(at.file)",
        "        return { callee: use('counting') + '.count' }",
        "    },",
        "    files({ outDir }) {",
        "        callers.clear()",
        "        return { prelude: file => file.endsWith('main.luau') ? 'local first = 1' : undefined,",
        "            output: async () => ({ files: [{ file: outDir + '/callers.luau', code: '-- ' + [...callers].sort().join() }] }) }",
        "    },",
        "}",
    ].join("\n"))
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU, library], output: "files", rootDir: "src", outDir: "out", treeShaking: true }),
        "node_modules/.keep": "",
        "src/base.tilua": "export type Shape = { size: number }\nexport function area(s: Shape): number {\n    return s.size\n}\nexport const names = [\"a\"]\n",
        "src/middle.tilua": "import { area } from \"./base\"\nimport type { Shape } from \"./base\"\nexport function twice(s: Shape) { return area(s) * 2 }\nexport const shape: Shape = { size: 1 }\n",
        "src/main.tilua": "import { twice, shape } from \"./middle\"\nconst n: number = twice(shape)\nprint(counted(n))\n",
        "src/apart.tilua": "import { names } from \"./base\"\nprint(names:map(n => n + \"!\"), counted(1))\n",
        "src/round.tilua": "import { back } from \"./trip\"\nexport const out = 1\nexport function go(): number { return back() }\n",
        "src/trip.tilua": "import { out } from \"./round\"\nexport function back() { return out }\n",
    })
    const said = (r: BundleResult) => [
        r.diagnostics.map(d => `${basename(d.file)}:${d.line}:${d.column} ${d.message}`),
        r.files.map(f => [f.path, f.code, [...f.lines ?? []]]),
    ]
    const step = async (name: string, edits: Record<string, string | undefined>): Promise<BundleResult> => {
        for (const [path, text] of Object.entries(edits)) {
            if (text === undefined) rmSync(join(root, path))
            else {
                mkdirSync(dirname(join(root, path)), { recursive: true })
                writeFileSync(join(root, path), text)
            }
        }
        const kept = await bundle({ root, cache: true })
        check(`cache: ${name}`, said(kept), said(await bundle({ root })))
        return kept
    }
    const text = (path: string): string => readFileSync(join(root, path), "utf8")
    check("cache: the first build is one", (await step("the first build", {})).files.length, 8)
    const again = await step("nothing changed", {})
    check("cache: a library hears of the calls in files kept", again.files.find(f => f.path === "callers.luau")?.code.split("\n")[0], "-- src/apart.tilua,src/main.tilua")
    await step("a body", { "src/base.tilua": text("src/base.tilua").replace("return s.size", "print(s)\n    return s.size") })
    await step("lines above", { "src/main.tilua": `\n\n${text("src/main.tilua")}` })
    // `main` imports from `middle` alone, which says no type for `twice`.
    const reached = await step("a type, two imports away", { "src/base.tilua": text("src/base.tilua").replaceAll("number", "string") })
    check("cache: and it is reported there", reached.diagnostics.map(d => basename(d.file)).includes("middle.tilua"), true)
    await step("and back", { "src/base.tilua": text("src/base.tilua").replaceAll("string", "number") })
    await step("an inferred type, through a file that did not change", {
        "src/trip.tilua": "import { out } from \"./round\"\nexport function back() { return \"no\" }\n",
    })
    await step("a file more, in the way of an import", { "src/middle/init.tilua": "export const other = 1\n" })
    await step("and without it", { "src/middle/init.tilua": undefined })
    await step("two files at once", {
        "src/base.tilua": text("src/base.tilua").replace("[\"a\"]", "[1]"),
        "src/apart.tilua": text("src/apart.tilua").replace("counted(1)", "2"),
    })
    writeFileSync(join(library, "index.d.tilua"), "declare counted: (n: string) => number\n")
    check("cache: a library that changed", (await step("a library's types", {})).diagnostics.some(d => basename(d.file) === "main.tilua"), true)

    // Used, and not only right: what is kept of a file is what is answered.
    const folder = join(root, "node_modules/.cache/tilua")
    const [file] = readdirSync(folder)
    const keptText = readFileSync(join(folder, file), "utf8")
    writeFileSync(join(folder, file), keptText.replace("not assignable", "not kept"))
    check("cache: what is kept is used", (await bundle({ root, cache: true })).diagnostics.some(d => d.message.includes("not kept")), true)
    writeFileSync(join(folder, file), keptText.slice(0, 1000))
    await step("one that was cut short is not", {})
    const whole = await checkFolder({ root })
    await checkFolder({ root, cache: true })
    check("cache: a check", (await checkFolder({ root, cache: true })).diagnostics, whole.diagnostics)

    // A config that is an object, and a folder of the project's own.
    const inline = { types: [LUAU, library], output: "files" as const, rootDir: "src", outDir: "out", treeShaking: true }
    const before = readdirSync(folder).length
    const ofObject = await bundle({ root, config: inline, cache: true })
    check("cache: a config that is an object", said(ofObject), said(await bundle({ root, config: inline })))
    check("cache: which has one of its own", readdirSync(folder).length, before + 1)
    const own = join(root, "kept/here")
    mkdirSync(own, { recursive: true })
    const theirs = Array.from({ length: 30 }, (_, i) => `theirs${i}.json`)
    for (const name of theirs) writeFileSync(join(own, name), "{}")
    const placed = { ...inline, cacheDir: "kept/here" }
    await bundle({ root, config: placed, cache: true })
    check("cache: in cacheDir, and only there", readdirSync(folder).length, before + 1)
    const [made, ...others] = readdirSync(own).filter(name => !theirs.includes(name))
    check("cache: what else is in cacheDir stays", [others, readdirSync(own).length], [[], 31])
    writeFileSync(join(own, made), readFileSync(join(own, made), "utf8").replaceAll("not assignable", "not kept"))
    check("cache: what is kept of an object's is used", (await bundle({ root, config: placed, cache: true })).diagnostics.some(d => d.message.includes("not kept")), true)
    check("cache: and not for another object", said(await bundle({ root, config: { ...placed, treeShaking: false }, cache: true })), said(await bundle({ root, config: { ...placed, treeShaking: false } })))
    // The output's files are the build's to copy and remove, so it is in neither folder.
    const held = project({ "src/main.tilua": "print(1)\n" })
    const command = (cacheDir: string): string => {
        writeFileSync(join(held, "tilua.config.json"), JSON.stringify({ types: [LUAU], output: "files", rootDir: "src", outDir: "out", cacheDir }))
        const { stdout, stderr } = spawnSync(process.execPath, [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), join(process.cwd(), "src/cli.ts")], { cwd: held, encoding: "utf8" })
        return stderr.trim() || `${stdout.includes("out/main.luau") || stdout.includes("out\\main.luau")} ${readdirSync(join(held, cacheDir)).length} kept`
    }
    check("cache: the command, and where cacheDir may not be", [command("src/kept"), command("out/kept"), command(".tilua/cache")].map(said => said.replace(/\\/g, "/")), [
        "cacheDir (src/kept) may not be in rootDir (src), whose files are the output's",
        "cacheDir (out/kept) may not be in outDir (out), whose files are the output's", "true 1 kept",
    ])
    const bare = project({ "main.tilua": "print(1)\n" })
    const alone = { root: bare, entry: join(bare, "main.tilua"), config: { types: [], cacheDir: ".tilua/cache" }, cache: true }
    check("cache: cacheDir needs no node_modules", [(await bundle(alone)).code, readdirSync(join(bare, ".tilua/cache")).length], [(await bundle({ ...alone, cache: false })).code, 1])
    // Each `baseUrl` is a build of another kind.
    const limited = async (cacheDir: string, cacheLimit: number | undefined, builds: number): Promise<number> => {
        for (let nth = 0; nth < builds; nth++) {
            await bundle({ ...alone, config: { types: [], cacheDir, cacheLimit, baseUrl: `b${nth}` } })
        }
        return readdirSync(join(bare, cacheDir)).length
    }
    check("cache: cacheLimit, and 40 without", [await limited("three", 3, 5), await limited("usual", undefined, 42)], [3, 40])

    // What is installed is looked for anew in each build of a process.
    const installing = project({
        "main.tilua": "import type { Made } from \"later\"\nconst a: Made = 1\nprint(a)\n",
        "package.json": JSON.stringify({ dependencies: { "@scope/other": "1", later: "1" } }),
        "node_modules/@scope/other/package.json": "{}",
    })
    const installed = { root: installing, entry: join(installing, "main.tilua"), config: { types: [] }, cache: true }
    const saidOf = async (): Promise<string[]> => (await bundle(installed)).diagnostics.map(d => d.message)
    const missing = await saidOf()
    check("cache: a library that is not installed", missing.length > 0, true)
    mkdirSync(join(installing, "node_modules/later"))
    writeFileSync(join(installing, "node_modules/later/package.json"), JSON.stringify({ name: "later" }))
    writeFileSync(join(installing, "node_modules/later/index.d.tilua"), "export type Made = string\n")
    check("cache: once it is", await saidOf(), ["Type '1' is not assignable to 'Made'"])
    writeFileSync(join(installing, "node_modules/later/index.d.tilua"), "export type Made = number\n")
    check("cache: and once it changed", await saidOf(), [])
    rmSync(join(installing, "node_modules/later"), { recursive: true })
    check("cache: and is gone again", await saidOf(), missing)

    // Definitions that are a file of the project, in a package and in none.
    for (const manifest of [true, false]) {
        const at = manifest ? "in a package" : "in no package"
        const local = project({
            "Runtime.d.tilua": "declare RUNTIME: number\n",
            "main.tilua": "const a: string = RUNTIME\n",
            ...(manifest && { "package.json": "{}" }),
        })
        const options = { root: local, entry: join(local, "main.tilua"), config: { types: ["./Runtime.d.tilua"], cacheDir: ".tilua/cache" }, cache: true }
        const problems = async (): Promise<string[]> => (await bundle(options)).diagnostics.map(d => d.message)
        await problems()
        const [name] = readdirSync(join(local, ".tilua/cache"))
        const path = join(local, ".tilua/cache", name)
        writeFileSync(path, readFileSync(path, "utf8").replaceAll("not assignable", "not kept"))
        writeFileSync(join(local, "notes.md"), "not a part of the build\n")
        check(`cache: definitions of the project, ${at}: another file changed`, (await problems()).map(m => m.includes("not kept")), [true])
        writeFileSync(join(local, "Runtime.d.tilua"), "declare RUNTIME: string\n")
        check(`cache: definitions of the project, ${at}: they changed`, await problems(), [])
    }
}

// `cache`: which files a change is done again for. Each has a type problem, which
// is reworded in what is kept: one that still says so was not looked at again.
{
    const base = "export const one = 1\nexport const two = 2\nexport type Named = { size: number }\nexport default 3\nconst own = 4\nprint(own)\n"
    const files: Record<string, string> = {
        "base.tilua": base,
        "takesOne.tilua": "import { one } from \"./base\"\nexport const s: string = one\n",
        "takesTwo.tilua": "import { two } from \"./base\"\nexport const s: string = two\n",
        "takesType.tilua": "import type { Named } from \"./base\"\nexport const s = (n: Named): string => n.size\n",
        "takesDefault.tilua": "import three from \"./base\"\nexport const s: string = three\n",
        "takesAll.tilua": "import * as base from \"./base\"\nexport const s: string = base.one\n",
        "through.tilua": "export * from \"./base\"\n",
        "takesThrough.tilua": "import { two } from \"./through\"\nexport const s: string = two\n",
        "apart.tilua": "export const s: string = 1\n",
    }
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], output: "files", rootDir: "src", outDir: "out" }),
        "node_modules/.keep": "",
        ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`src/${path}`, text])),
    })
    const folder = join(root, "node_modules/.cache/tilua")
    const said = (r: BundleResult): string[] => r.diagnostics.map(d => `${basename(d.file)}:${d.line}:${d.column} ${d.message}`).sort()
    /** The files done again when `edits` are made to what was built as `files`. */
    const again = async (name: string, edits: Record<string, string>): Promise<string[]> => {
        for (const [path, text] of Object.entries(files)) writeFileSync(join(root, "src", path), text)
        await bundle({ root, cache: true, parallel: false })
        const [file] = readdirSync(folder)
        writeFileSync(join(folder, file), readFileSync(join(folder, file), "utf8").replaceAll("not assignable", "as it was"))
        for (const [path, text] of Object.entries(edits)) writeFileSync(join(root, "src", path), text)
        const [kept, whole] = [await bundle({ root, cache: true, parallel: false }), await bundle({ root, parallel: false })]
        check(`cache, again: ${name}, the same is said`, said(kept).map(m => m.replace("as it was", "not assignable")), said(whole))
        return [...new Set(kept.diagnostics.filter(d => d.message.includes("not assignable")).map(d => basename(d.file, ".tilua")))].sort()
    }
    const changed = (from: string, to: string): Record<string, string> => ({ "base.tilua": base.replace(from, to) })
    check("cache, again: nothing changed", await again("nothing changed", {}), [])
    check("cache, again: a statement nothing exported is about", await again("own", changed("own = 4", "own = \"4\"")), [])
    check("cache, again: one more export", await again("one more", changed("const own", "export const more = 1\nconst own")), ["takesAll"])
    check("cache, again: an export of another type", await again("one", changed("one = 1", "one = true")), ["takesAll", "takesOne"])
    check("cache, again: an export reached through \"export *\"", await again("two", changed("two = 2", "two = true")), ["takesAll", "takesThrough", "takesTwo"])
    check("cache, again: a type", (await again("a type", changed("size: number", "size: boolean"))).includes("takesType"), true)
    check("cache, again: which only its takers", (await again("a type, not others", changed("size: number", "size: boolean"))).filter(f => f === "takesOne" || f === "takesTwo"), [])
    check("cache, again: the default", (await again("the default", changed("default 3", "default true"))).filter(f => f !== "takesAll"), ["takesDefault"])
    check("cache, again: an export gone", (await again("gone", changed("export const one", "const one"))).filter(f => f === "takesTwo" || f === "apart"), [])

    // A build that fails says why each time, and the next that does not goes on
    // from what the failed one kept.
    for (const [name, broken] of [["a syntax error", "export const const\n"], ["a module that is not there", "import { x } from \"./nowhere\"\nprint(x)\n"]]) {
        check(`cache, again: ${name}`, await again(name, { "apart.tilua": broken }), [])
        const [first, second] = [await bundle({ root, cache: true, parallel: false }), await bundle({ root, cache: true, parallel: false })]
        check(`cache, again: ${name}, said again`, [said(second), second.files.length], [said(first), first.files.length])
        writeFileSync(join(root, "src/apart.tilua"), files["apart.tilua"])
        const mended = await bundle({ root, cache: true, parallel: false })
        check(`cache, again: ${name}, mended`, said(mended).map(m => m.replace("as it was", "not assignable")), said(await bundle({ root, parallel: false })))
        check(`cache, again: ${name}, mended from what was kept`, mended.diagnostics.some(d => d.message.includes("as it was")), true)
    }
}

// The shape of a file: the same only where no importer could tell.
{
    const shape = (source: string): string => shapeOf(parseTilua(source))
    const same = (a: string, b: string): boolean => shape(a) === shape(b)
    const cases: [string, string, string, boolean][] = [
        ["a body whose type is written", "export function f(): number { return 1 }", "export function f(): number { print(2)\n return 3 }", true],
        ["a body that says the type", "export function f() { return 1 }", "export function f() { return \"1\" }", false],
        ["a variable of its own", "const a = 1\nexport const b = 2", "const a = \"1\"\nexport const b = 2", true],
        ["a variable an export reads", "const a = 1\nexport const b = a", "const a = \"1\"\nexport const b = a", false],
        ["one read through another", "const a = 1\nconst c = a\nexport const b = c", "const a = \"1\"\nconst c = a\nexport const b = c", false],
        ["what narrows a variable an export reads", "let a: number | nil = g()\nif (not a) error()\nexport const b = a", "let a: number | nil = g()\nif (not g()) error()\nexport const b = a", false],
        ["a call about nothing exported", "print(1)\nexport const b = 2", "print(2)\nexport const b = 2", true],
        ["a write to an exported variable", "export let b: number | string = 2\nb = 1", "export let b: number | string = 2\nb = \"\"", false],
        ["a function that writes to one", "export let b: number | string = 2\nfunction f() { b = 1 }", "export let b: number | string = 2\nfunction f() { print(1) }", false],
        ["a type an export names", "type T = number\nexport const f = (t: T): void => {}", "type T = string\nexport const f = (t: T): void => {}", false],
    ]
    for (const [name, a, b, expected] of cases) check(`shape: ${name}`, same(a, b), expected)
}

// `cache` from an entry: each bundle after an edit is what a whole build makes.
for (const [name, entry, options] of [
    ["single", "src/main.tilua", {}],
    ["single, shaken", "src/main.tilua", { treeShaking: true }],
    ["single, minified", "src/main.tilua", { minify: true, treeShaking: true }],
    ["single, no line map", "src/main.tilua", { lineMap: false, indent: 4 }],
    ["chunks", "src/main.tilua", { output: "chunks" }],
    ["chunks, shaken", "src/main.tilua", { output: "chunks", treeShaking: true }],
    ["from Luau", "src/start.luau", { output: "chunks" }],
] as const) {
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU], rootDir: "src" }),
        "node_modules/.keep": "",
        "src/base.tilua": "export type Shape = { size: number }\nexport function area(s: Shape): number {\n    return s.size\n}\nexport const names = [\"a\"]\nexport function unread() { return names:map(n => n + \"?\") }\n",
        "src/middle.tilua": "import { area } from \"./base\"\nimport type { Shape } from \"./base\"\nexport * from \"./setup\"\nexport function twice(s: Shape) { return area(s) * 2 }\nexport const shape: Shape = { size: 1 }\n",
        "src/setup.tilua": "export const ready = true\n",
        "src/late.tilua": "import { names } from \"./base\"\nexport const all = names:map(n => n + \"!\")\nexport const { a, ...rest } = { a: 1, b: 2 }\n",
        "src/lib.luau": "local part = require(\"./part\")\ntype T = number\nlocal M = { count = 0 :: T }\nfunction M.add(n: number): number\n    M.count += n + part.id\n    return M.count\nend\nreturn M\n",
        "src/part.luau": "return { id = 7 }\n",
        "src/main.tilua": "import { twice, shape } from \"./middle\"\nimport { add } from \"./lib\"\nconst n: number = twice(shape)\nconst [first, ...others] = [n, 2, 3]\nprint(add(n), first, others:map(o => o + 1), require(\"./part\").id)\nconst late = import(\"./late\")\nexport const out = late.all\nexport default { n }\n",
        "src/start.luau": "local main = require(\"./main\")\nprint(main.out, ...)\nreturn main\n",
    })
    const said = (r: BundleResult) => [
        r.diagnostics, r.modules, [...r.inputs].sort(), r.type,
        r.files.map(f => [f.path, f.code, f.modules, [...f.lines ?? []]]),
    ]
    const text = (path: string): string => readFileSync(join(root, path), "utf8")
    const build = (cache: boolean): Promise<BundleResult> => bundle({ root, entry: join(root, entry), cache, ...options })
    const step = async (what: string, edits: Record<string, string | undefined> = {}): Promise<BundleResult> => {
        for (const [path, now] of Object.entries(edits)) {
            if (now === undefined) rmSync(join(root, path))
            else writeFileSync(join(root, path), now)
        }
        const kept = await build(true)
        check(`cache, ${name}: ${what}`, said(kept), said(await build(false)))
        return kept
    }
    const original = Object.fromEntries(["base", "middle", "setup", "late", "main"].map(m => [m, text(`src/${m}.tilua`)]))
    check(`cache, ${name}: it builds`, (await step("the first build")).diagnostics, [])
    await step("nothing changed")
    await step("a body", { "src/base.tilua": original.base.replace("return s.size", "print(s)\n    return s.size") })
    await step("nothing after it")
    await step("a type, two imports away", { "src/base.tilua": original.base.replace("size: number", "size: string") })
    await step("and back", { "src/base.tilua": original.base })
    await step("a module that now does something", { "src/setup.tilua": "export const ready = true\nprint(\"set up\")\n" })
    await step("what was unread is read", { "src/late.tilua": `import { unread } from "./base"\nprint(unread())\n${original.late}` })
    await step("a Luau module, two away", { "src/part.luau": "return { id = 8 }\n" })
    await step("a Luau module of another type", { "src/part.luau": "return { id = \"eight\" }\n" })
    await step("a name the bundle uses itself", { "src/setup.tilua": "export const G = true\nexport const tilua_array = 1\n" })
    await step("an import gone", { "src/main.tilua": original.main.replace("import(\"./late\")", "{ all: 1 }") })
    await step("the entry's exports", { "src/main.tilua": `${original.main}export const more = 1\n`, "src/part.luau": "return { id = 7 }\n" })
    await step("a syntax error", { "src/late.tilua": "export const const\n" })
    await step("a module that is not there", { "src/late.tilua": undefined })
    await step("and back again", Object.fromEntries(Object.entries(original).map(([m, now]) => [`src/${m}.tilua`, now])))

    // Used, and not only right.
    const folder = join(root, "node_modules/.cache/tilua")
    const [file, ...more] = readdirSync(folder)
    check(`cache, ${name}: one for the entry`, more, [])
    const keptText = readFileSync(join(folder, file), "utf8")
    type Written = { kept: { bundle: { stamp: string; files: { code: string }[] }; files: Record<string, { lowered?: { bundled?: { code: unknown[] } } }> } }
    const doctored = async (change: (kept: Written["kept"]) => void): Promise<string | undefined> => {
        const read = JSON.parse(keptText) as Written
        change(read.kept)
        writeFileSync(join(folder, file), JSON.stringify(read))
        return (await build(true)).code
    }
    check(`cache, ${name}: the output that was kept is used`, await doctored(kept => { kept.bundle.files[0].code = "-- kept" }), "-- kept")
    check(`cache, ${name}: the modules that were kept are used`, (await doctored(kept => {
        kept.bundle.stamp = ""
        for (const [path, { lowered }] of Object.entries(kept.files)) if (path.endsWith("base.tilua")) lowered!.bundled!.code.push(lowered!.bundled!.code[0])
    })) !== (await build(false)).code, true)
}

// `parallel`: what threads make of a build between them is what one makes.
{
    const library = mkdtempSync(join(tmpdir(), "tilua-shared-"))
    writeFileSync(join(library, "package.json"), JSON.stringify({ name: "shared", tilua: { types: "index.d.tilua", lowering: "lowering.mjs" } }))
    writeFileSync(join(library, "index.d.tilua"), "declare early: (n: number) => number\ndeclare late: (n: number) => number\n")
    // Two runtimes whose names come out the same: threads that each meet one
    // of them give both that name.
    writeFileSync(join(library, "lowering.mjs"), [
        "export default {",
        "    runtime: { 'a.b': \"local __NAME__ = {}\\nfunction __NAME__.f(n) return n end\", 'a_b': \"local __NAME__ = {}\\nfunction __NAME__.f(n) return -n end\" },",
        "    globalCall({ name, use }) {",
        "        return name === 'early' ? { callee: use('a.b') + '.f' } : name === 'late' ? { callee: use('a_b') + '.f' } : undefined",
        "    },",
        "}",
    ].join("\n"))
    // Long enough that a build of them is worth sharing.
    const padding = `-- ${"x".repeat(97)}\n`.repeat(300)
    const files: Record<string, string> = {}
    for (let i = 0; i < 48; i++) {
        const next = `./m${i + 1 === 48 ? 0 : i + 1}`
        files[`src/m${i}.tilua`] = [
            'import { base } from "./base"',
            // Every sixth file is in a cycle with the next.
            i % 6 === 0 ? `import { made${i + 1} } from "${next}"` : i % 6 === 1 ? `import { made${i - 1} } from "./m${i - 1}"` : "",
            `export type Item${i} = { id: ${i}, of: typeof base }`,
            `export const made${i} = [${i}, 2]:map(n => ${i < 24 ? "early" : "late"}(n) + base.size)`,
            `export function read${i}(item: Item${i}) { return item.of.size + item.id }`,
            i % 6 === 0 ? `export function other() { return made${i + 1} }` : i % 6 === 1 ? `export function other() { return made${i - 1} }` : "",
            padding,
        ].join("\n")
    }
    const root = project({
        "tilua.config.json": JSON.stringify({ types: [LUAU, library], output: "files", rootDir: "src", outDir: "out", treeShaking: true }),
        "node_modules/.keep": "",
        "src/base.tilua": "export type Shape = { size: number }\nexport const base: Shape = { size: 1 }\n",
        ...files,
    })
    const said = (r: BundleResult) => [
        r.diagnostics, r.modules, [...r.inputs].sort(),
        r.files.map(f => [f.path, f.code, [...f.lines ?? []]]),
    ]
    const team = Team.for(Object.keys(files).map(path => join(root, path)))
    team?.close()
    if (!team) {
        skipped++
        console.log("parallel: not tested, for want of processors or memory")
    } else {
        const same = async (name: string): Promise<BundleResult> => {
            const [shared, alone] = [await bundle({ root, parallel: true }), await bundle({ root })]
            check(`parallel: ${name}`, said(shared), said(alone))
            return shared
        }
        const whole = await same("a build")
        check("parallel: of every file", [whole.files.length, whole.diagnostics], [50, []])
        check("parallel: two helpers of one name are told apart",
            ["m1", "m30"].map(m => /tilua_a_b2?\b/.exec(whole.files.find(f => f.path === `${m}.luau`)?.code ?? "")?.[0]), ["tilua_a_b", "tilua_a_b2"])
        // The code is not to be written, and is not all there.
        const checked = async (parallel: boolean) => {
            const { diagnostics, files } = await bundle({ root, emit: false, parallel })
            return [diagnostics, files.map(f => f.path)]
        }
        check("parallel: emit: false", await checked(true), await checked(false))
        // The function is nothing a thread can be sent, and no part of a config.
        const inline = { types: [LUAU, library], output: "files" as const, rootDir: "src", outDir: "out", treeShaking: true, unknown: () => 1 }
        check("parallel: a config that is an object", said(await bundle({ root, config: inline, parallel: true })), said(await bundle({ root, config: inline })))
        const kept = await bundle({ root, cache: true })
        check("parallel: what it leaves is a build", said(kept), said(whole))
        check("parallel: which the next goes on from", said(await bundle({ root, cache: true })), said(whole))
        const edit = async (name: string, path: string, from: string, to: string): Promise<BundleResult> => {
            const before = readFileSync(join(root, path), "utf8")
            writeFileSync(join(root, path), before.replace(from, to))
            const result = await same(name)
            check(`parallel: ${name}, in a check`,
                (await checkFolder({ root, parallel: true })).diagnostics, (await checkFolder({ root })).diagnostics)
            writeFileSync(join(root, path), before)
            return result
        }
        check("parallel: a type error is reported",
            (await edit("a type error", "src/m40.tilua", "item.id }", "item.no }")).diagnostics.length, 1)
        check("parallel: an import of nothing stops it",
            (await edit("an import of nothing", "src/m40.tilua", "./base", "./gone")).files, [])
        check("parallel: a syntax error stops it",
            (await edit("a syntax error", "src/m9.tilua", "export const", "export const const")).files, [])
        check("parallel: an assignment to an import stops it",
            (await edit("an assignment to an import", "src/m9.tilua", "export const", "base = 1\nexport const")).files, [])
    }
}

for (const failure of failures) console.log(`FAIL ${failure}`)
const note = luauBinary ? "" : ` (${skipped} runs skipped: no Luau interpreter; set LUAU to run them)`
console.log(`\n${passed} passed, ${failures.length} failed${note}`)
process.exit(failures.length ? 1 : 0)
