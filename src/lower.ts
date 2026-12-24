/**
 * tilua AST -> Luau AST.
 *
 * Everything tilua adds over Luau is rewritten into plain Luau here; the
 * result is an ordinary luau-parser tree, printed by luau-parser's printer.
 *
 *   const { a, b } = value          local a, b = value.a, value.b
 *   const [x, y] = list             local x, y = list[1], list[2]
 *   { name: "n", count }            { name = "n", count = count }
 *   [...xs, 1]                      concat(xs, { 1 })
 *   `${a} any`                      ("%s any"):format(tostring(a))
 *   function f(n = 1) ... end       function f(n) if n == nil then n = 1 end ... end
 *   x as T / x satisfies T          x
 *
 * Types have no runtime meaning, so every annotation, alias and `declare` is
 * dropped: the output is untyped Luau.
 *
 * ## Modules
 *
 * In a bundle each file becomes a function that fills in its `exports` table
 * (see `bundle.ts`), and modules behave the way ES modules do:
 *
 *   - **Live bindings.** An exported binding lives on `exports` itself, so
 *     every read and write of it goes through `exports.name`. An imported name
 *     is read through the imported module's table (`util.clamp`), never
 *     copied — a value the other module sets later is still seen.
 *   - **Hoisting.** Every top-level name is declared before any code runs, and
 *     every top-level function is defined then too, ahead of the imports. In a
 *     cycle — `a` imports `b`, which imports `a` while `a` is still loading —
 *     `b` receives `a`'s partly filled table, and can already call its
 *     functions.
 */
import type * as T from "@tilua/parser"
import type { Binding, BindingId, BuildType, LuaSyntax, ScopeAnalysis, Type, TypeAnalysis } from "@tilua/parser"
import { analyzeScopes, formatType, parse, withoutNil } from "@tilua/parser"
import type * as L from "luau-parser"
import { parse as parseLuau, parseExpressionFromSource } from "luau-parser"
import * as luau from "./luau.js"
import { Names } from "./names.js"
import type { ArgumentInfo, CallSite, LoadedLowering } from "./lowering.js"
import { languageLowering } from "./language.js"
import { standardLowering } from "./standard.js"

/** What lowering a file as a module of a bundle needs. */
export interface ModuleContext {
    /** The bundle's name for this module. */
    readonly name: string
    /** The bundle's name for the module `specifier` imports, or `undefined`
     *  when there is no such module (reported). `dynamic` says an `import()`
     *  is asking: the module is needed when that runs, not before this one. */
    resolve(specifier: string, dynamic?: boolean): string | undefined
    /** The bundle's `require`: an expression that, called with a module's
     *  name, returns its exports table. */
    readonly require: L.Expression
    /** What `import("./x")` calls, with the module's name: the bundle's
     *  wrapper around its `require`. Default: `require` itself. */
    readonly import?: L.Expression
    /** Where a module is a file of its own: a function, passed after its
     *  name, that loads the file it is in — `function() return
     *  require("./shape") end`, with the path written out, for the tools that
     *  follow a `require`. `require` calls it only if the module is not
     *  already there. */
    loader?(name: string): L.Expression | undefined
    /** What a `require(...)` is in a bundle that has the module it loads;
     *  `undefined` for any other call, which is written as it is. */
    required?(call: T.CallExpression): L.Expression | undefined
    /** Luau reaching the bundle's line map — what a library's runtime reads,
     *  as `__LINES__`, to name the file a frame was written in. */
    readonly lines?: string
    /** Luau reaching the bundle's function from a chunk's name and a line in
     *  it to the place that wrote it, `"src/a.tilua:3"` — what a library's
     *  runtime reads, as `__PLACE__`. Unlike `lines`, it knows every file
     *  of the output. */
    readonly place?: string
    /** Luau reaching the bundle's error reporter — what a library's runtime
     *  reads, as `__FAIL__`, to report an error from a callback the way an
     *  error that reached the entry is reported. */
    readonly fail?: string
    /** Luau reaching the bundle's record of which tables are arrays, so that
     *  every module marks and reads the same one (`typeof`). */
    readonly arrays?: string
}

export interface LowerOptions {
    /** The build is `"output": "files"`, as a library is told. */
    readonly perFile?: boolean
    /** What the build is for, as a library is told. Default: `"production"`. */
    readonly type?: BuildType
    /** Lower the file as a module of a bundle. Without it, `import` and
     *  `export` are errors. */
    readonly module?: ModuleContext
    /** Names already taken beyond the file's own — a bundle's. */
    readonly names?: Names
    /** The file's types. They decide what `for x in t` means: over a table
     *  it yields the values, which in Luau needs a key variable before `x`.
     *  They also say what a method call is called on, which decides whether
     *  `methods` claims it. */
    readonly types?: TypeAnalysis
    /** What the project's type libraries lower, already loaded (see
     *  `loadLowerings`). The compiler lowers the language; a call written
     *  against a library's types is the library's to explain. */
    readonly lowerings?: readonly LoadedLowering[]
    /** The file's own text, so a library can be told the code an argument was
     *  written as (`console:log` shows a function that way). */
    readonly source?: string
    /** The file as a library's runtime names it — `src/shop/buy.tilua` —
     *  in the call sites it is handed. */
    readonly file?: string
    /** The project leaves Lua's standard library out (`"noLib": true`), so
     *  nothing of it is lowered either. */
    readonly noLib?: boolean
    /** The module library an import of `specifier` names — `"zod"` — as its
     *  index in the libraries the analyzer was given (`LoadedLowering.library`),
     *  with the values it exports; `undefined` for a module of the project or
     *  none. Nothing is loaded for it: what the file imports is what the
     *  library's lowering says (`importCall`, `importValue`). */
    libraryImport?(specifier: string): { readonly library: number; readonly values: ReadonlySet<string> } | undefined
    /** A bundle's helpers, shared by its modules: each module names the ones
     *  it uses, and the bundle defines each once. Without it a file defines
     *  its own. */
    readonly shared?: SharedRuntime
    /** Tree shaking (`treeShake`): what of the module is left out, and which
     *  of the modules it imports do something as they run. */
    readonly shaken?: {
        readonly removed: ReadonlySet<object>
        readonly dead: ReadonlySet<object>
        /** Does the module `specifier` names run anything as it loads? */
        runs(specifier: string): boolean
        /** Is the module `specifier` names needed at all? */
        needed(specifier: string): boolean
    }
}

/** The syntax beyond Lua 5.1's that the libraries say the output's Lua has
 *  (`LoweringPlugin.syntax`). With none, the output is Lua 5.1's syntax, and
 *  runs on Lua 5.1 to 5.4, LuaJIT and Luau alike. */
export function syntaxOf(lowerings: readonly LoadedLowering[] | undefined): ReadonlySet<LuaSyntax> {
    return new Set((lowerings ?? []).flatMap(l => l.plugin.syntax ?? []))
}

export interface LowerDiagnostic {
    readonly message: string
    readonly line: number
    readonly column: number
}

/** The first and last line, 1-based, of what a node was lowered from. */
export interface SourceLines {
    readonly start: number
    readonly end: number
}

export interface LowerResult {
    readonly statements: L.Statement[]
    /** In a module: the parameter the statements fill in with the exports. */
    readonly exportsName: string
    /** In a module: what the bundle's `require` needs to know about it. */
    readonly module: ModuleInfo
    readonly diagnostics: LowerDiagnostic[]
    /** The lines of the *source* file each emitted statement came from — and
     *  each `elseif` clause and expression, which the printer may put on lines
     *  of their own. With the file it was lowered from, this is what turns a
     *  line of the bundle back into a place someone can open. */
    readonly origins: WeakMap<object, SourceLines>
    /** The file reads `scriptArgs`: whatever runs it has to set it up, from
     *  the chunk's own `...` — this file, compiled alone, does it itself. */
    readonly usesScriptArgs: boolean
    /** With `shared`: the shared helpers the statements name. */
    readonly shared: readonly string[]
    /** What lowering it did beyond its own statements (`replay`). */
    readonly effects: LowerEffects
}

/** What lowering a file did to the rest of the build: the helpers it had the
 *  bundle define, and what the libraries were asked and answered — a library
 *  may count who calls it, to write a file of its own at the end. Plain data,
 *  so a build that keeps the file's output from an earlier one can do these
 *  again without the file (`replay`). */
export interface LowerEffects {
    readonly helpers: readonly Helper[]
    readonly asked: readonly LibraryAsked[]
}

/** A question a library answered, or reported a problem at. Not one about a
 *  method: what a library is told there is mostly types. */
export interface LibraryAsked {
    readonly hook: "globalCall" | "globalValue" | "importCall" | "importValue"
    /** The lowering's place among the file's. */
    readonly index: number
    readonly name: string
    readonly module?: string
    readonly at: CallSite
    /** The arguments, where the library read them, without their types. */
    arguments?: readonly Omit<ArgumentInfo, "type">[]
}

/**
 * The helpers of a bundle — `tilua_asArray`, the array methods, a library's
 * runtime — defined once for every module rather than once in each. A
 * project of forty files that all map over a list would otherwise carry the
 * array runtime forty times.
 *
 * A helper is shared by what it is: the same kind, or a runtime whose Luau
 * reads the same, gets the same name in every module. One whose Luau differs
 * from module to module — a runtime reading its own module's line map — is a
 * helper of its own in each.
 */
export class SharedRuntime {
    private readonly byKey = new Map<string, string>()
    /** Each group of names and the statements that declare them as locals,
     *  in the order they were first defined: each after what it uses. */
    private readonly definitions: { names: string[]; statements: L.Statement[] }[] = []
    private readonly defined = new Set<string>()

    constructor(private readonly names: Names) {}

    /** Every helper named so far, by its key. */
    named(): [key: string, name: string][] {
        return [...this.byKey]
    }

    /** Go on with the names an earlier build gave, so what it wrote with them
     *  still reads right. False when the project now uses one itself. */
    keep(named: readonly (readonly [key: string, name: string])[]): boolean {
        const added = named.filter(([key, name]) => this.byKey.get(key) !== name)
        if (added.some(([key, name]) => this.byKey.has(key) || this.names.has(name))) return false
        for (const [key, name] of added) {
            this.names.take(name)
            this.byKey.set(key, name)
        }
        return true
    }

    /** The name the helper `key` goes by, in every module. */
    name(key: string, base: string): string {
        let name = this.byKey.get(key)
        if (!name) {
            name = this.names.fresh(base)
            this.byKey.set(key, name)
        }
        return name
    }

    /** Has a module said what `name` is? */
    has(name: string): boolean {
        return this.defined.has(name)
    }

    /** `statements` declare `names`. Only the first module to say so is heard:
     *  the others' are the same. */
    define(names: string[], statements: L.Statement[]): void {
        if (names.every(name => this.defined.has(name))) return
        for (const name of names) this.defined.add(name)
        this.definitions.push({ names, statements })
    }

    /** Tree shaking: leave out of each runtime table the members nothing
     *  reads. `modules` is what each module reads (`helperReads`),
     *  and a member is read when one does, or a member read already names it:
     *  `tilua_array.filter(xs, f)` keeps `filter`, and whatever `filter`
     *  itself calls. A table used as anything but `table.member` — handed
     *  on, walked, indexed by what only the running program knows — keeps
     *  every member. */
    shake(modules: Iterable<HelperReads>): void {
        const names = new Set(this.definitions.flatMap(group => group.names))
        const read = new Map<string, Set<string> | "all">()
        for (const module of modules) for (const [name, keys] of module) {
            const now = read.get(name)
            if (keys === "all" || now === "all") read.set(name, "all")
            else read.set(name, new Set([...now ?? [], ...keys]))
        }
        const isRead = (name: string, key: string): boolean => {
            const now = read.get(name)
            return now === "all" || (now?.has(key) ?? false)
        }
        const scan = (value: unknown): void => scanHelperReads(value, names, read)
        /** The member a runtime's top-level statement defines: `function
         *  t.key()` or `t.key = value`. */
        const defines = (statement: L.Statement, own: readonly string[]): { name: string; key: string; value: unknown } | undefined => {
            if (statement.type === "FunctionDeclarationStatement") {
                const target = statement.target
                if (own.includes(target.base.name) && target.path.length === 1 && !target.method) {
                    return { name: target.base.name, key: target.path[0].name, value: statement.func }
                }
            }
            if (statement.type === "AssignmentStatement" && statement.targets.length === 1 && statement.values.length === 1) {
                const target = statement.targets[0] as { type: string; object?: { type?: string; name?: string }; property?: L.Identifier; index?: { type?: string; value?: unknown } }
                if (target.object?.type === "Identifier" && own.includes(target.object.name!)) {
                    if (target.type === "MemberExpression") return { name: target.object.name!, key: target.property!.name, value: statement.values[0] }
                    if (target.type === "IndexExpression" && target.index?.type === "StringLiteral") {
                        return { name: target.object.name!, key: String(target.index.value), value: statement.values[0] }
                    }
                }
            }
            return undefined
        }

        const scanned = new Set<L.Statement>()
        let more = true
        while (more) {
            more = false
            for (const group of this.definitions) {
                for (const statement of group.statements) {
                    if (scanned.has(statement)) continue
                    const definition = defines(statement, group.names)
                    if (definition && !isRead(definition.name, definition.key)) continue
                    scanned.add(statement)
                    more = true
                    scan(definition ? definition.value : statement)
                }
            }
        }
        for (const group of this.definitions) {
            group.statements = unusedLocalsDropped(group.statements.filter(statement => {
                const definition = defines(statement, group.names)
                return !definition || isRead(definition.name, definition.key)
            }), group.names)
        }
    }

    /** Luau setting up the helpers `used` for a chunk whose code names them:
     *  `declare` goes before that code, which reads each as an upvalue, and
     *  `define` after it — before any of it runs, and after what a helper
     *  reads as it is set up (the line map). Each definition runs in a
     *  function of its own, so what it keeps to itself stays there. */
    chunk(used: ReadonlySet<string>): { declare: L.Statement[]; define: L.Statement[] } {
        const groups = this.definitions.filter(group => group.names.some(name => used.has(name)))
        const all = groups.flatMap(group => group.names)
        const declare: L.Statement[] = []
        for (let i = 0; i < all.length; i += 100) declare.push(luau.local(all.slice(i, i + 100), []))
        const define = groups.map(group => luau.assign(
            group.names.map(name => luau.identifier(name)),
            [luau.call(luau.parenthesized(luau.functionExpression(luau.functionBody([], [
                ...group.statements,
                luau.returns(group.names.map(name => luau.identifier(name))),
            ]))), [])],
        ))
        return { declare, define }
    }
}

/** The members of the shared helpers some code reads, by helper: `"all"` for
 *  one used as anything but `helper.member`. */
export type HelperReads = ReadonlyMap<string, ReadonlySet<string> | "all">

/** What `code` reads of the helpers called `names`. */
export function helperReads(code: readonly L.Statement[], names: Iterable<string>): HelperReads {
    const read = new Map<string, Set<string> | "all">()
    scanHelperReads(code, new Set(names), read)
    return read
}

function scanHelperReads(code: unknown, names: ReadonlySet<string>, read: Map<string, Set<string> | "all">): void {
    const use = (name: string, key?: string): void => {
        const now = read.get(name)
        if (now === "all") return
        if (key === undefined) {
            read.set(name, "all")
            return
        }
        read.set(name, (now ?? new Set()).add(key))
    }
    const scan = (value: unknown): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) return void value.forEach(scan)
        const node = value as { type?: string; [key: string]: unknown }
        const object = node.object as { type?: string; name?: string } | undefined
        if (object?.type === "Identifier" && names.has(object.name!)) {
            if (node.type === "MemberExpression") return use(object.name!, (node.property as L.Identifier).name)
            if (node.type === "MethodCallExpression") {
                use(object.name!, (node.method as L.Identifier).name)
                return scan(node.arguments)
            }
            if (node.type === "IndexExpression") {
                const index = node.index as { type?: string; value?: unknown }
                if (index.type === "StringLiteral") return use(object.name!, String(index.value))
            }
        }
        if (node.type === "Identifier" && names.has(node.name as string)) return use(node.name as string)
        // `local function tilua_x()` declares the name; it does not read it.
        if (node.type === "LocalFunctionStatement") return scan(node.func)
        for (const key in node) {
            if (key !== "line" && key !== "column") scan(node[key])
        }
    }
    scan(code)
}

/** A runtime's top-level locals that nothing left reads — what only a member
 *  shaken out used, `tilua_array_move` without the members that move — left
 *  out, when making them runs nothing. `kept` are the names the runtime hands
 *  on, read whatever else does. A name counts as read wherever it is written,
 *  even where another local of that name is meant: never too few kept.
 *
 *  A local filled in by the statements after it — the Lua class idiom,
 *  `local Trove = {}`, `Trove.__index = Trove`, `function Trove:Add() end`,
 *  and a function declared ahead to recurse, `local encode` then `encode =
 *  function ... end` — is not read by its own filling: those statements go
 *  with it when nothing else reads it, as long as filling it calls nothing.
 *  What is kept is what is reached from `kept` and from the statements that
 *  stay whatever happens, so two locals that only read each other go
 *  together. */
function unusedLocalsDropped(statements: L.Statement[], kept: readonly string[]): L.Statement[] {
    const declares = (statement: L.Statement): string[] | undefined => {
        if (statement.type === "LocalFunctionStatement") return [statement.name.name]
        if (statement.type === "LocalStatement" && statement.init.every(quiet)) return statement.names.map(n => n.name)
        return undefined
    }
    const droppable = new Set(statements.flatMap(statement => declares(statement) ?? []))
    /** The local a statement only fills in — `function X.a()`, `function
     *  X:a()`, `X = value`, `X.a = value`, `X.a.b = value` — when filling it
     *  calls nothing. */
    const fills = (statement: L.Statement): string | undefined => {
        let name: string | undefined
        if (statement.type === "FunctionDeclarationStatement" && (statement.target.path.length > 0 || statement.target.method)) {
            name = statement.target.base.name
        } else if (statement.type === "AssignmentStatement" && statement.targets.length === 1 && statement.values.every(quiet)) {
            let target = statement.targets[0] as { type?: string; object?: unknown; index?: unknown; name?: string }
            while (target.type === "MemberExpression" || target.type === "IndexExpression") {
                if (target.type === "IndexExpression" && !quiet(target.index)) return undefined
                target = target.object as typeof target
            }
            if (target.type === "Identifier") name = target.name
        }
        return name !== undefined && droppable.has(name) ? name : undefined
    }
    /** The names each statement reads, its own declaration aside. */
    const reads = new Map(statements.map(statement => {
        const names = new Set<string>()
        const scan = (value: unknown): void => {
            if (!value || typeof value !== "object") return
            if (Array.isArray(value)) return value.forEach(scan)
            const node = value as Record<string, unknown>
            if (node.type === "Identifier") names.add(node.name as string)
            for (const key in node) if (key !== "line" && key !== "column") scan(node[key])
        }
        scan(statement.type === "LocalFunctionStatement" ? statement.func : statement)
        if (statement.type === "LocalFunctionStatement") names.delete(statement.name.name)
        const filled = fills(statement)
        if (filled !== undefined) names.delete(filled)
        return [statement, names]
    }))
    // The statements that make each local, and that fill it in
    const owned = new Map<string, L.Statement[]>()
    const own = (name: string, statement: L.Statement): void => {
        const list = owned.get(name)
        if (list) list.push(statement)
        else owned.set(name, [statement])
    }
    const always: L.Statement[] = []
    for (const statement of statements) {
        const names = declares(statement)
        const filled = fills(statement)
        if (names) names.forEach(name => own(name, statement))
        else if (filled !== undefined) own(filled, statement)
        else always.push(statement)
    }
    const live = new Set<string>()
    const pending: string[] = []
    const reach = (name: string): void => {
        if (live.has(name)) return
        live.add(name)
        pending.push(name)
    }
    kept.forEach(reach)
    for (const statement of always) reads.get(statement)!.forEach(reach)
    for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
        for (const statement of owned.get(name) ?? []) reads.get(statement)!.forEach(reach)
    }
    return statements.filter(statement => {
        const names = declares(statement)
        if (names) return names.some(name => live.has(name))
        const filled = fills(statement)
        return filled === undefined || live.has(filled)
    })
}

/** Does working out `expression` call nothing? A function's body runs when
 *  it is called, not here. */
function quiet(expression: unknown): boolean {
    if (!expression || typeof expression !== "object") return true
    if (Array.isArray(expression)) return expression.every(quiet)
    const node = expression as Record<string, unknown>
    if (node.type === "CallExpression" || node.type === "MethodCallExpression") return false
    if (node.type === "FunctionBody") return true
    for (const key in node) if (key !== "line" && key !== "column" && !quiet(node[key])) return false
    return true
}

/** How a module's exports behave at runtime, beyond what its code assigns. */
export interface ModuleInfo {
    /** Names the module itself exports. Reading one before the module has
     *  initialized it is an error, as in ES modules. */
    readonly names: string[]
    /** Names re-exported from another module — `export { x as y } from` —
     *  read from that module on every access, so they stay live.
     *  `imported` is `undefined` for the whole module (`import * as M; export { M }`). */
    readonly links: { name: string; module: string; imported?: string }[]
    /** `export * from` modules, consulted live for any other name. */
    readonly stars: string[]
    /** Whether the module exports anything. */
    exports: boolean
}

/** What `require` and `import` are called with for the module `name`: the
 *  name, and the function that loads its file where it has one. */
function moduleArguments(context: ModuleContext, name: string): L.Expression[] {
    const loader = context.loader?.(name)
    return loader ? [luau.string(name), loader] : [luau.string(name)]
}

export function lower(program: T.Program, scopes: ScopeAnalysis, options: LowerOptions = {}): LowerResult {
    const result = new Lowerer(program, scopes, options).run()
    dropUnreachable(result.statements)
    return result
}

const NOTHING = parse("")
const NO_SCOPES = analyzeScopes(NOTHING)

/** Do again what lowering a file did to the rest of the build, without the
 *  file. `options` are what it would be lowered with now. */
export function replay(effects: LowerEffects, options: LowerOptions): void {
    new Lowerer(NOTHING, NO_SCOPES, options).replay(effects)
}

/** The names a file's helpers and runtimes are given when nothing in the
 *  project has them: a file's own generated names keep off them all, whether
 *  or not it uses them. */
export function reservedNames(lowerings: readonly LoadedLowering[]): string[] {
    return [
        "tilua_class", "tilua_accessors", ...HELPER_KINDS.map(helperName),
        ...[languageLowering, standardLowering, ...lowerings].flatMap(l => Object.keys(l.plugin.runtime ?? {}).map(runtimeName)),
    ]
}

/** Statements after a `return`, `break` or `continue` never run. tilua lets
 *  them be written, as JavaScript does — an editor shows them dimmed — but
 *  Luau allows nothing after one in its block, so they are left out. */
function dropUnreachable(statements: L.Statement[]): void {
    const exit = statements.findIndex(s =>
        s.type === "ReturnStatement" || s.type === "BreakStatement" || s.type === "ContinueStatement")
    if (exit >= 0) statements.length = exit + 1
    for (const statement of statements) visitBlocks(statement)
}

function visitBlocks(node: unknown): void {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
        for (const item of node) visitBlocks(item)
        return
    }
    const record = node as Record<string, unknown>
    if (record.type === "Block" && Array.isArray(record.statements)) {
        dropUnreachable(record.statements as L.Statement[])
        return
    }
    for (const key in record) {
        if (key !== "line" && key !== "column") visitBlocks(record[key])
    }
}

/** A runtime helper the output needs, emitted once at the top of the file.
 *  `assign` and `concat` are the language's own (spreads); a `lowering` is a
 *  table a type library asked for, by the key it gave it. */
type Helper = HelperKind | "class" | { lowering: number; runtime: string }

const HELPER_KINDS = ["assign", "concat", "arrays", "array", "typeof", "move", "unpack", "each", "instanceof", "accessors", "statics", "add", "pack"] as const
type HelperKind = typeof HELPER_KINDS[number]

/** `tilua_array` is the array methods' own table. */
const helperName = (kind: HelperKind): string => `tilua_${kind === "array" ? "asArray" : kind}`
const runtimeName = (runtime: string): string => `tilua_${runtime.replace(/[^A-Za-z0-9_]/g, "_")}`

type Mode = "declare" | "assign"

class Lowerer {
    private readonly names: Names
    private readonly diagnostics: LowerDiagnostic[] = []
    private readonly helpers = new Map<HelperKind, string>()
    /** What `replay` does again (`LowerEffects`). */
    private readonly helpersAsked: Helper[] = []
    private readonly asked: LibraryAsked[] = []
    /** The shared helpers this file names. */
    private readonly sharedUsed = new Set<string>()
    /** While a shared helper is written: it is defined outside every module,
     *  where none of a module's own names shadows a global. */
    private rawGlobals = false
    /** The binding each declaration node creates. */
    private readonly bindingByDeclaration = new Map<object, Binding>()
    /** tilua names that are Luau keywords, and what they are called instead. */
    private readonly renamed = new Map<string, string>()
    /** Bindings read through something else: an export through `exports.x`,
     *  an import through its module's table. */
    private readonly rewrites = new Map<BindingId, () => L.Expression>()
    /** Rest parameters left as the function's `...` (see `restStaysVarargs`). */
    private readonly rawRests = new Set<BindingId>()
    /** Each name imported from a module library: the name the library
     *  exports it under, the library, and the name it was imported by. */
    private readonly libraryBindings = new Map<BindingId, LibraryName>()
    /** The imports and re-exports of module libraries, which load nothing. */
    private readonly libraryStatements = new Set<T.Statement>()

    /** Is `node` a rest parameter left as the function's own `...`? */
    private isRawRest(node: T.Expression): boolean {
        if (node.type !== "Identifier") return false
        const id = this.bindingIdOf(node)
        return id !== undefined && this.rawRests.has(id)
    }
    private readonly exportsName: string
    /** Globals generated code calls, renamed where the source shadows them. */
    private readonly builtins = new Map<string, string>()
    /** The `try` blocks being lowered in the current function, innermost
     *  last; see `tryStatement`. A function written inside one starts afresh. */
    private tryFrames: TryFrame[] = []
    /** The loops being lowered in the current function, innermost last. */
    private loops: LoopFrame[] = []
    /** What the output's Lua can write beyond Lua 5.1 (`syntaxOf`). */
    private readonly syntax: ReadonlySet<LuaSyntax>
    /** The source lines each emitted node came from. */
    readonly origins = new WeakMap<object, SourceLines>()

    constructor(
        private readonly source: T.Program,
        private readonly scopes: ScopeAnalysis,
        private readonly options: LowerOptions,
    ) {
        this.syntax = syntaxOf(options.lowerings)
        this.names = options.names ? options.names.fork() : Names.from(source)
        this.exportsName = this.names.fresh("exports")
        for (const binding of scopes.bindings.values()) {
            if (binding.declarationNode) this.bindingByDeclaration.set(binding.declarationNode, binding)
        }
        // What the file imports from module libraries: named, never loaded.
        for (const statement of source.body.statements) {
            if (statement.type !== "ImportStatement" && !(statement.type === "ExportNamedStatement" && statement.source)) continue
            const specifier = statement.source!.value
            const found = options.libraryImport?.(specifier)
            if (found === undefined) continue
            this.libraryStatements.add(statement)
            if (statement.type !== "ImportStatement" || statement.isTypeOnly) continue
            for (const s of statement.specifiers) {
                // A type the library exports is no value.
                if (!found.values.has(s.imported.name)) continue
                const binding = this.bindingByDeclaration.get(s.local)
                if (binding) this.libraryBindings.set(binding.id, { name: s.imported.name, library: found.library, module: specifier })
            }
        }
        // `const Counter = class { ... }`: a class with no name of its own is
        // known by what holds it, as JavaScript's `name` says.
        const visit = (value: unknown): void => {
            if (!value || typeof value !== "object") return
            if (Array.isArray(value)) return void value.forEach(visit)
            const node = value as { type?: string; name?: { type?: string; name?: string }; init?: { type?: string; expression?: unknown } }
            if (node.type === "VariableDeclaration" && node.name?.type === "IdentifierPattern" && node.name.name) {
                let init = node.init as { type?: string; expression?: unknown } | undefined
                while (init?.type === "ParenthesizedExpression") init = init.expression as typeof init
                if (init?.type === "ClassExpression") this.classExpressionNames.set(init as unknown as T.ClassExpression, node.name.name)
            }
            for (const [key, child] of Object.entries(value)) if (key !== "line" && key !== "column") visit(child)
        }
        visit(source.body)
    }

    /** The name each class written as a value is known by. */
    private readonly classExpressionNames = new WeakMap<T.ClassExpression, string>()

    run(): LowerResult {
        const body = this.options.module
            ? this.module(this.options.module)
            : this.topLevel(this.source.body.statements)
        // A file compiled on its own is the chunk: its `...` is what it was
        // started with. A bundle sets this up once, for every module.
        const scriptArgs = this.usesScriptArgs && !this.options.module
            ? [luau.local(["scriptArgs"], [this.array(luau.table([{ type: "TableFieldPositional", value: vararg() }]))])]
            : []
        this.rawGlobals = this.options.shared !== undefined
        const helpers = this.helperDefinitions()
        const classes = this.classRuntimeStatements()
        this.rawGlobals = false
        // Captured before any of the file's code runs — before its own `table`.
        const captured = [...this.builtins].map(([global, local]) => luau.local([local], [luau.identifier(global)]))
        return {
            statements: [...captured, ...helpers, ...scriptArgs, ...classes, ...body],
            exportsName: this.exportsName,
            module: this.info,
            diagnostics: this.diagnostics,
            origins: this.origins,
            usesScriptArgs: this.usesScriptArgs,
            shared: [...this.sharedUsed],
            effects: { helpers: this.helpersAsked, asked: this.asked },
        }
    }

    replay({ helpers, asked }: LowerEffects): void {
        // Before the libraries ask for theirs: the bundle defines them in the
        // order they are first named.
        for (const helper of helpers) {
            if (helper === "class") this.classRuntime()
            else if (typeof helper === "string") this.helper(helper)
            else this.loweringRuntime(helper.lowering, helper.runtime)
        }
        for (const { hook, index, arguments: args, ...said } of asked) {
            const { plugin, options } = this.lowerings[index]
            const asked = {
                ...said, options: options ?? {},
                perFile: this.options.perFile ?? false,
                type: this.options.type ?? "production",
                report: () => {},
                arguments: (args ?? []).map(argument => ({ ...argument, type: undefined })),
                use: (runtime: string) => this.loweringRuntime(index, runtime),
            }
            const module = said.module ?? ""
            if (hook === "globalCall") plugin.globalCall?.(asked)
            else if (hook === "globalValue") plugin.globalValue?.(asked)
            else if (hook === "importCall") plugin.importCall?.({ ...asked, module })
            else plugin.importValue?.({ ...asked, module })
        }
        if ([...this.sharedUsed].every(name => this.options.shared?.has(name))) return
        this.rawGlobals = true
        this.helperDefinitions()
        this.classRuntimeStatements()
    }

    /** `ask` a library, and note the question if it answers or reports. */
    private asking<A>(
        question: Omit<LibraryAsked, "arguments">,
        args: (() => ArgumentInfo[]) | undefined,
        report: (message: string) => void,
        ask: (args: () => ArgumentInfo[], report: (message: string) => void) => A | undefined,
    ): A | undefined {
        const asked: LibraryAsked = { ...question }
        let reported = false
        const answer = ask(
            () => {
                const info = args?.() ?? []
                asked.arguments ??= info.map(({ type: _type, ...rest }) => rest)
                return info
            },
            message => { reported = true; report(message) },
        )
        if (answer !== undefined || reported) this.asked.push(asked)
        return answer
    }

    /** Whether the file reads `scriptArgs`, the language's own global. */
    private usesScriptArgs = false

    private report(node: T.BaseNode, message: string): void {
        this.diagnostics.push({ message, line: node.line.start, column: node.column.start })
    }

    // --------------------------------------------------------
    // Names
    // --------------------------------------------------------

    /** A tilua name as Luau can write it: `local` and `end` are keywords there. */
    private name(name: string): string {
        if (!luau.LUAU_KEYWORDS.has(name)) return name
        let renamed = this.renamed.get(name)
        if (!renamed) {
            renamed = this.names.fresh(`${name}_`)
            this.renamed.set(name, renamed)
        }
        return renamed
    }

    private bindingIdOf(node: object): BindingId | undefined {
        return this.scopes.bindingOf.get(node as T.Identifier) ?? this.bindingByDeclaration.get(node)?.id
    }

    /** How Luau refers to a name: its own local, or what it was rewritten to. */
    private reference(node: T.Identifier | T.IdentifierPattern): L.Expression {
        const id = this.bindingIdOf(node)
        const library = id === undefined ? undefined : this.libraryBindings.get(id)
        if (library) return this.loweredLibraryValue(node, library)
        // A spread anywhere but last reads it as the array it is.
        if (id !== undefined && this.rawRests.has(id)) return this.array(luau.table([{ type: "TableFieldPositional", value: vararg() }]))
        const rewrite = id === undefined ? undefined : this.rewrites.get(id)
        return rewrite ? rewrite() : luau.identifier(this.name(node.name))
    }

    /** A global the generated code calls — `pairs`, `table`, ... — under a name
     *  the source cannot have shadowed. */
    private builtin(global: string): L.Identifier {
        if (this.rawGlobals) return luau.identifier(global)
        let local = this.builtins.get(global)
        if (!local) {
            const shadowed = [...this.scopes.bindings.values()].some(b => b.name === global && b.kind !== "global")
            if (!shadowed) return luau.identifier(global)
            local = this.names.fresh(`tilua_${global}`)
            this.builtins.set(global, local)
        }
        return luau.identifier(local)
    }

    /** `table.move`. Lua 5.1 has none, and gets a function that does the same. */
    private move(): L.Expression {
        return this.helper("move")
    }

    private helper(kind: HelperKind): L.Identifier {
        let name = this.helpers.get(kind)
        if (!name) {
            name = this.sharedName(`helper:${kind}`, helperName(kind))
            this.helpers.set(kind, name)
            this.helpersAsked.push(kind)
        }
        return luau.identifier(name)
    }

    /** A fresh name for a helper — in a bundle, the one every module calls
     *  that helper by. */
    private sharedName(key: string, base: string): string {
        const shared = this.options.shared
        if (!shared) return this.names.fresh(base)
        const name = shared.name(key, base)
        this.names.take(name)
        this.sharedUsed.add(name)
        return name
    }

    /** `statements` declare `names`: in this file, or once for the bundle. */
    private define(names: string[], statements: L.Statement[], out: L.Statement[]): void {
        if (this.options.shared) this.options.shared.define(names, statements)
        else out.push(...statements)
    }

    // `typeof v` tells an array from an object, which Luau cannot: both are
    // tables. So every array the program makes — `[a, b]`, a rest parameter,
    // what `:map` answers — is written down as one, in a table that holds its
    // keys weakly, and `typeof` looks there. A table nothing wrote down (one a
    // Lua library made) is told by its type where that says, and by its shape
    // where it does not.

    /** `value`, a new array, written down as one. */
    private array(value: L.Expression): L.Expression {
        const marked = luau.call(this.helper("array"), [value])
        this.marked.add(marked)
        return marked
    }

    /** The calls `array` made: each answers the one table it was given. */
    private readonly marked = new WeakSet<L.Expression>()

    /** Luau reaching the record of arrays: the bundle's, or this file's own. */
    private arrays(): string {
        return this.options.module?.arrays ?? this.helper("arrays").name
    }

    private typeofExpression(node: T.UnaryExpression): L.Expression {
        const known = this.options.types?.typeofTables.get(node)
        // `typeof (v)` is `typeof v`. Alone, the value is the call's last
        // argument, where a call would hand on everything it returns.
        let argument = node.argument
        while (argument.type === "ParenthesizedExpression") argument = argument.expression
        const value = this.expression(argument)
        return luau.call(this.helper("typeof"), known ? [value, luau.string(known)] : [this.keptToOne(value)])
    }

    /** The local a library's runtime table gets in this file, emitting it the
     *  first time something asks. Keyed by library and by the key the library
     *  itself chose, so two libraries' tables never collide. */
    private loweringRuntime(index: number, runtime: string): string {
        const key = `${index}:${runtime}`
        let name = this.loweringNames.get(key)
        if (!name) {
            // One that reads the line map reads its own module's.
            const lines = this.lowerings[index].plugin.runtime?.[runtime]?.includes("__LINES__") ? this.options.module?.lines : ""
            name = this.sharedName(`lowering:${key}:${lines}`, runtimeName(runtime))
            this.loweringNames.set(key, name)
            this.loweringUsed.push({ index, runtime, name })
            this.helpersAsked.push({ lowering: index, runtime })
        }
        return name
    }

    private readonly loweringNames = new Map<string, string>()
    private readonly loweringUsed: { index: number; runtime: string; name: string }[] = []

    /** What a name was declared as: the value of `const f = ...`, or the whole
     *  `function f() { ... }`. Built once, on the first call a library asks
     *  about — most files have none. */
    private declarationOf(argument: T.Expression): T.BaseNode | undefined {
        if (argument.type !== "Identifier") return undefined
        if (!this.declarations) {
            this.declarations = new Map()
            for (const node of allNodes(this.source.body)) {
                const statement = node as T.Statement
                if (statement.type === "VariableDeclaration") {
                    const target = statement.name
                    if (target.type !== "IdentifierPattern" || !statement.init) continue
                    const binding = this.bindingByDeclaration.get(target)
                    if (binding) this.declarations.set(binding.id, statement.init)
                } else if (statement.type === "FunctionDeclaration") {
                    const binding = this.bindingByDeclaration.get(statement.name)
                    if (binding) this.declarations!.set(binding.id, statement)
                }
            }
        }
        const id = this.scopes.bindingOf.get(argument)
        return id === undefined ? undefined : this.declarations.get(id)
    }

    private declarations?: Map<BindingId, T.BaseNode>

    /** The source `node` was written as, read straight out of the file. */
    private writtenSource(node: T.BaseNode): string {
        const source = this.options.source
        if (source === undefined) return ""
        const lines = source.split(/\r?\n/)
        if (node.line.start === node.line.end) {
            return (lines[node.line.start - 1] ?? "").slice(node.column.start - 1, node.column.end - 1)
        }
        const first = (lines[node.line.start - 1] ?? "").slice(node.column.start - 1)
        const middle = lines.slice(node.line.start, node.line.end - 1)
        const last = (lines[node.line.end - 1] ?? "").slice(0, node.column.end - 1)
        // Re-indented to the opening line, so a body printed into a log reads
        // as it does in the file rather than drifting right.
        const indent = /^\s*/.exec(lines[node.line.start - 1] ?? "")![0]
        const trim = (line: string): string => (line.startsWith(indent) ? line.slice(indent.length) : line)
        return [first, ...middle.map(trim), trim(last)].join("\n")
    }

    /** Where `node` was written, as a library is told it. */
    private callSite(node: T.BaseNode): CallSite {
        return { file: this.options.file, line: node.line.start, column: node.column.start }
    }

    /** What the compiler knows about each argument and the runtime cannot:
     *  its type, and the code it — or what it names — was written as. Built
     *  only if a library reads it. */
    private argumentInfo(args: readonly T.Expression[]): ArgumentInfo[] {
        return args.map(argument => {
            const declaration = this.declarationOf(argument)
            const type = this.options.types?.typeOf.get(argument)
            return {
                type,
                typeText: type ? formatType(type) : undefined,
                source: this.writtenSource(argument),
                declaration: declaration ? this.writtenSource(declaration) : undefined,
                spread: argument.type === "SpreadElement",
            }
        })
    }

    /** The name a global is read by at `node`, or `undefined` when `node` is
     *  not a global — a local of the same name is the author's. */
    /** What a library export `node` reads — `z`, `z.string` — by the
     *  names the library exports it under. */
    private libraryName(node: T.Expression): LibraryName | undefined {
        if (node.type === "MemberExpression" && !node.optional) {
            const base = this.libraryName(node.object)
            return base && { ...base, name: `${base.name}.${node.property.name}` }
        }
        if (node.type !== "Identifier") return undefined
        const id = this.scopes.bindingOf.get(node)
        return id === undefined ? undefined : this.libraryBindings.get(id)
    }

    /** The loaded lowerings of a library, by their place in `lowerings`. */
    private loweringsOf(library: number): number[] {
        return this.lowerings.flatMap((l, i) => (l.library === library ? [i] : []))
    }

    /** What the library a call's callee comes from says the call is. */
    private loweredLibraryCall(node: T.CallExpression, name: LibraryName): { callee: string; prepend: L.Expression[] } | undefined {
        const info = this.lazyArguments(node.arguments)
        for (const i of this.loweringsOf(name.library)) {
            const { plugin, options } = this.lowerings[i]
            const question = { hook: "importCall" as const, index: i, name: name.name, module: name.module, at: this.callSite(node.callee) }
            const answer = plugin.importCall && this.asking(question, info, message => this.report(node, message), (info, report) => plugin.importCall!({
                options: options ?? {},
                name: name.name,
                module: name.module,
                at: question.at,
                perFile: this.options.perFile ?? false,
                type: this.options.type ?? "production",
                report,
                get arguments() { return info() },
                use: runtime => this.loweringRuntime(i, runtime),
            }))
            if (answer) return { callee: answer.callee, prepend: this.prepended(answer.prepend, i, node) }
        }
        return undefined
    }

    /** What the library a name comes from says it is, read as a value. With
     *  no answer it cannot be built: there is no module to read it from. */
    private loweredLibraryValue(node: T.BaseNode, name: LibraryName): L.Expression {
        const called = this.readingCallee
        for (const i of this.loweringsOf(name.library)) {
            const { plugin, options } = this.lowerings[i]
            const question = { hook: "importValue" as const, index: i, name: name.name, module: name.module, at: this.callSite(node) }
            const said = (message: string): void => { if (!called) this.report(node, message) }
            const answer = plugin.importValue && this.asking(question, undefined, said, (_, report) => plugin.importValue!({
                options: options ?? {},
                name: name.name,
                module: name.module,
                at: question.at,
                perFile: this.options.perFile ?? false,
                type: this.options.type ?? "production",
                report,
                use: runtime => this.loweringRuntime(i, runtime),
            }))
            if (answer !== undefined) return this.libraryExpression(answer, i, node) ?? luau.nil()
        }
        // Called, the call is asked next, and says so if it has no answer.
        if (!called) this.report(node, `'${name.module}' says nothing of ${name.name} as a value: it cannot be read, only called as the library says`)
        return luau.nil()
    }

    private globalName(node: T.Expression): string | undefined {
        // `coroutine.resume`: a member of a global table is named by its path.
        if (node.type === "MemberExpression" && !node.optional) {
            const base = this.globalName(node.object)
            return base === undefined ? undefined : `${base}.${node.property.name}`
        }
        if (node.type !== "Identifier") return undefined
        const id = this.scopes.bindingOf.get(node)
        if (id === undefined) return node.name
        return this.scopes.bindings.get(id)?.kind === "global" ? node.name : undefined
    }

    /** The language's own lowering, then each library's, in load order. A
     *  runtime is named by its lowering's place here (`loweringRuntime`). */
    private get lowerings(): readonly LoadedLowering[] {
        return (this.allLowerings ??= [
            languageLowering,
            ...(this.options.noLib ? [] : [standardLowering]),
            ...(this.options.lowerings ?? []),
        ])
    }

    private allLowerings: readonly LoadedLowering[] | undefined

    /** What `receiver:method(...)` becomes, when Luau alone would not run it.
     *
     *  A method the receiver's metatable gave it — the analyzer says so, and
     *  whose metatable it was (`methodSources`) — is asked of whoever declared
     *  that metatable, and only them: the language lowers its own
     *  (`names:filter(f)` becomes a call into its runtime), a library its own,
     *  and one the program declared is taken at its word. Any other method is
     *  a member of the receiver's own, which a library may still claim
     *  (`console:log`), the last library loaded first. No answer leaves an
     *  ordinary Luau method call: `text:upper()` reaches Lua's own. */
    private loweredMethodCall(node: T.MethodCallExpression): { callee: string; prepend: L.Expression[]; passReceiver: boolean } | undefined {
        return this.loweredMethod(node.method.name, this.options.types?.methodSources.get(node), node.object, node.arguments, node.method, node)
    }

    /** `loweredMethodCall`, for a method named `method` of what `object`
     *  holds — called with `:` on it, or read off it with `.` and handed its
     *  `self` like any other argument. `args` are the arguments after the
     *  receiver; a read that is not called has none. */
    private loweredMethod(
        method: string,
        source: TypeAnalysis["methodSources"] extends ReadonlyMap<unknown, infer S> ? S | undefined : never,
        object: T.Expression,
        args: readonly T.Expression[],
        name: T.BaseNode,
        node: T.BaseNode,
    ): { callee: string; prepend: L.Expression[]; passReceiver: boolean } | undefined {
        const lowerings = this.lowerings
        const asked = source?.origin === "language" ? [0]
            : source?.origin === "library" ? lowerings.flatMap((l, i) => (l.library === source.library ? [i] : []))
            : source?.origin === "program" ? []
            : lowerings.map((_, i) => i).slice(1).reverse()
        if (!asked.some(i => lowerings[i].plugin.methodCall)) return undefined
        const receiver = this.options.types?.typeOf.get(object)
        const receiverGlobal = this.globalName(object)
        const info = this.lazyArguments(args)
        for (const i of asked) {
            const plugin = lowerings[i].plugin
            if (!plugin.methodCall) continue
            const answer = plugin.methodCall({
                options: lowerings[i].options ?? {},
                method,
                receiver,
                receiverGlobal,
                argumentCount: args.length,
                at: this.callSite(name),
                perFile: this.options.perFile ?? false,
                type: this.options.type ?? "production",
                report: message => this.diagnostics.push({ message, line: node.line.start, column: node.column.start }),
                get arguments() { return info() },
                use: runtime => this.loweringRuntime(i, runtime),
            })
            if (answer) {
                return {
                    callee: answer.callee,
                    prepend: this.prepended(answer.prepend, i, node),
                    passReceiver: answer.passReceiver !== false,
                }
            }
        }
        return undefined
    }

    /** What a library says a call to a global — `print(x)` — is. */
    private loweredGlobalCall(node: T.CallExpression): { callee: string; prepend: L.Expression[] } | undefined {
        const library = this.libraryName(node.callee)
        if (library) {
            const answer = this.loweredLibraryCall(node, library)
            if (!answer && this.libraryValueless(node.callee, library)) {
                this.report(node, `'${library.module}' says nothing of a call of ${library.name}`)
            }
            return answer
        }
        const lowerings = this.lowerings
        if (!lowerings?.some(l => l.plugin.globalCall)) return undefined
        const name = this.globalName(node.callee)
        if (name === undefined) return undefined
        const info = this.lazyArguments(node.arguments)
        for (let i = lowerings.length - 1; i >= 0; i--) {
            const plugin = lowerings[i].plugin
            if (!plugin.globalCall) continue
            const question = { hook: "globalCall" as const, index: i, name, at: this.callSite(node.callee) }
            const answer = this.asking(question, info, message => this.report(node, message), (info, report) => plugin.globalCall!({
                options: lowerings[i].options ?? {},
                name,
                at: question.at,
                perFile: this.options.perFile ?? false,
                type: this.options.type ?? "production",
                report,
                get arguments() { return info() },
                use: runtime => this.loweringRuntime(i, runtime),
            }))
            if (answer) return { callee: answer.callee, prepend: this.prepended(answer.prepend, i, node) }
        }
        return undefined
    }

    /** Would the callee of an unanswered call be read as nothing — no
     *  library said what it is as a value either? */
    private libraryValueless(callee: T.Expression, name: LibraryName): boolean {
        return !this.loweringsOf(name.library).some(i => this.lowerings[i].plugin.importValue?.({
            options: this.lowerings[i].options ?? {},
            name: name.name,
            module: name.module,
            at: this.callSite(callee),
            perFile: this.options.perFile ?? false,
            type: this.options.type ?? "production",
            report: () => {},
            use: runtime => runtime,
        }) !== undefined)
    }

    /** What a library says a global read as a value — `local p = print` — is. */
    private loweredGlobalValue(node: T.Identifier | T.MemberExpression): L.Expression | undefined {
        const library = this.libraryName(node)
        if (library) return this.loweredLibraryValue(node, library)
        const lowerings = this.lowerings
        if (!lowerings?.some(l => l.plugin.globalValue)) return undefined
        const name = this.globalName(node)
        if (name === undefined) return undefined
        const called = this.readingCallee
        for (let i = lowerings.length - 1; i >= 0; i--) {
            const { plugin, options } = lowerings[i]
            const question = { hook: "globalValue" as const, index: i, name, at: this.callSite(node) }
            const said = (message: string): void => { if (!called) this.report(node, message) }
            const answer = plugin.globalValue && this.asking(question, undefined, said, (_, report) => plugin.globalValue!({
                options: options ?? {},
                name,
                at: question.at,
                perFile: this.options.perFile ?? false,
                type: this.options.type ?? "production",
                report,
                use: runtime => this.loweringRuntime(i, runtime),
            }))
            if (answer !== undefined) return this.libraryExpression(answer, i, node)
        }
        return undefined
    }

    private lazyArguments(args: readonly T.Expression[]): () => ArgumentInfo[] {
        let info: ArgumentInfo[] | undefined
        return () => (info ??= this.argumentInfo(args))
    }

    private prepended(sources: readonly string[] | undefined, index: number, node: T.BaseNode): L.Expression[] {
        return (sources ?? []).flatMap(source => {
            const expression = this.libraryExpression(source, index, node)
            return expression ? [expression] : []
        })
    }

    /** Luau a library wrote as an expression. One that does not parse is the
     *  library's mistake, reported at the call it was written for. */
    private libraryExpression(source: string, index: number, node: T.BaseNode): L.Expression | undefined {
        try {
            return parseExpressionFromSource(source)
        } catch (error) {
            this.report(node, `'${this.lowerings[index].from}' lowered this to Luau that does not parse: `
                + `${JSON.stringify(source)} (${(error as Error).message})`)
            return undefined
        }
    }

    private helperDefinitions(): L.Statement[] {
        const out: L.Statement[] = []
        // A runtime that answers with a new array marks it (`__ARRAY__`), and
        // so does `concat`: read first, so the marker is defined above them.
        const runtimes = this.runtimeDefinitions()
        if (this.helpers.has("concat")) this.helper("array")
        if (this.helpers.has("concat")) this.move()
        const unpack = this.helpers.get("unpack")
        if (unpack) {
            // Lua 5.2 moved `unpack` into `table`; 5.1 has only the global.
            this.define([unpack], parseLuau(
                `local ${unpack} = ${this.builtin("table").name}.unpack or ${this.builtin("unpack").name}`).body.statements, out)
        }
        const packHelper = this.helpers.get("pack")
        if (packHelper) {
            // Every value a call hands back, with how many — `nil`s and all.
            this.define([packHelper], parseLuau(`
local function ${packHelper}(...)
	return { n = ${this.builtin("select").name}("#", ...), ... }
end`).body.statements, out)
        }
        const move = this.helpers.get("move")
        if (move) {
            this.define([move], parseLuau(`
local ${move} = ${this.builtin("table").name}.move or function(from, first, last, at, to)
	for i = first, last do
		to[at + i - first] = from[i]
	end
	return to
end`).body.statements, out)
        }
        const each = this.helpers.get("each")
        if (each) {
            // What Luau's `for _, v in t` does, for Lua 5.1: a table is
            // walked as `next` walks it unless its metatable says how, and
            // a function is already the iterator.
            this.define([each], parseLuau(`
local function ${each}(source, ...)
	if ${this.builtin("type").name}(source) == "function" then
		return source, ...
	end
	local meta = ${this.builtin("getmetatable").name}(source)
	if meta ~= nil and meta.__iter ~= nil then
		return meta.__iter(source)
	end
	return ${this.builtin("next").name}, source
end`).body.statements, out)
        }
        const marker = this.helpers.get("array")
        const typeOf = this.helpers.get("typeof")
        if (marker || typeOf) {
            const arrays = this.arrays()
            const own = this.helpers.get("arrays")
            if (own) {
                this.define([own], parseLuau(`local ${own} = ${this.builtin("setmetatable").name}({}, { __mode = "k" })`).body.statements, out)
            }
            if (marker) {
                this.define([marker], parseLuau(`
local function ${marker}(t)
	${arrays}[t] = true
	return t
end`).body.statements, out)
            }
            if (typeOf) {
                // `known`: what the value's type says a table is. With none,
                // a table the program made is in the record; an instance of a
                // class has a metatable; anything else is read by its shape.
                this.define([typeOf], parseLuau(`
local function ${typeOf}(value, known)
	local name = (${this.builtin("typeof").name} or ${this.builtin("type").name})(value)
	if name ~= "table" then
		return name
	end
	if known ~= nil then
		return known
	end
	if ${arrays}[value] then
		return "array"
	end
	if ${this.builtin("getmetatable").name}(value) ~= nil then
		return "object"
	end
	if #value > 0 then
		return "array"
	end
	return "object"
end`).body.statements, out)
            }
        }
        const add = this.helpers.get("add")
        if (add) {
            // `a + b` where only the values can say whether it joins strings
            // or adds numbers: as TypeScript does, a string on either side
            // makes it a join.
            this.define([add], parseLuau(`
local function ${add}(a, b)
	if ${this.builtin("type").name}(a) == "string" or ${this.builtin("type").name}(b) == "string" then
		return ${this.builtin("tostring").name}(a) .. ${this.builtin("tostring").name}(b)
	end
	return a + b
end`).body.statements, out)
        }
        const instanceOf = this.helpers.get("instanceof")
        if (instanceOf) {
            // `v instanceof C`: `v` names its class (`ClassObject`), and
            // each class the one it extends (`ParentClass`); `C` is on that
            // chain or it is not. Only a table can be an instance.
            this.define([instanceOf], parseLuau(`
local function ${instanceOf}(value, class)
	if ${this.builtin("type").name}(value) ~= "table" then
		return false
	end
	local current = value.ClassObject
	while current ~= nil do
		if current == class then
			return true
		end
		current = current.ParentClass
	end
	return false
end`).body.statements, out)
        }
        const statics = this.helpers.get("statics")
        if (statics) {
            // `static get`/`static set`: the class table's own metatable runs
            // them. A class that extends this one reads through its base, and
            // takes `__assign` as its `__newindex` (`tilua_class`), so a
            // write is handed the class it was made on.
            this.define([statics], parseLuau(`
local function ${statics}(class, getters, setters)
	local base = class.ParentClass
	local inherited = class.__assign
	class.__assign = function(target, key, value)
		local setter = setters[key]
		if setter ~= nil then
			setter(value)
		elseif inherited ~= nil then
			inherited(target, key, value)
		else
			${this.builtin("rawset").name}(target, key, value)
		end
	end
	${this.builtin("setmetatable").name}(class, {
		__index = function(_, key)
			local getter = getters[key]
			if getter ~= nil then
				return getter()
			end
			if base ~= nil then
				return base[key]
			end
			return nil
		end,
		__newindex = class.__assign,
	})
end`).body.statements, out)
        }
        const accessors = this.helpers.get("accessors")
        if (accessors) {
            // An object literal with `get` / `set` members: they live in its
            // metatable, never as keys of its own. A name with a getter and
            // no setter cannot be written.
            this.define([accessors], parseLuau(`
local function ${accessors}(target, getters, setters)
	return ${this.builtin("setmetatable").name}(target, {
		-- Read by a spread, which copies what the getters give.
		__tiluaGetters = getters,
		__index = function(self, key)
			local get = getters[key]
			if get ~= nil then
				return get(self)
			end
			return nil
		end,
		__newindex = function(self, key, value)
			local set = setters[key]
			if set ~= nil then
				set(self, value)
				return
			end
			if getters[key] ~= nil then
				${this.builtin("error").name}("Cannot assign to '" .. ${this.builtin("tostring").name}(key) .. "': it has a getter and no setter", 2)
			end
			${this.builtin("rawset").name}(self, key, value)
		end,
	})
end`).body.statements, out)
        }
        const assign = this.helpers.get("assign")
        if (assign) {
            // assign(target, ...sources): copy each source's keys into target,
            // in order. An object literal's getters live in its metatable, not
            // among its keys: a spread reads them, as JavaScript's does.
            this.define([assign], parseLuau(`
local function ${assign}(target, ...)
	for i = 1, ${this.builtin("select").name}("#", ...) do
		local source = (${this.builtin("select").name}(i, ...))
		if source ~= nil then
			for key, value in ${this.builtin("pairs").name}(source) do
				target[key] = value
			end
			local meta = ${this.builtin("type").name}(source) == "table" and ${this.builtin("getmetatable").name}(source) or nil
			local getters = ${this.builtin("type").name}(meta) == "table" and ${this.builtin("rawget").name}(meta, "__tiluaGetters") or nil
			if getters ~= nil then
				for key, get in ${this.builtin("pairs").name}(getters) do
					target[key] = get(source)
				end
			end
		end
	end
	return target
end`).body.statements, out)
        }
        for (const { names, statements } of runtimes) this.define(names, statements, out)
        const concat = this.helpers.get("concat")
        if (concat) {
            // concat(...parts): one array holding every part's elements, in order.
            this.define([concat], [luau.localFunction(concat, luau.functionBody([], [
                luau.local(["result"], [this.array(luau.table([]))]),
                luau.numericFor("i", luau.number(1), selectCount(this.builtin("select")), [
                    luau.local(["part"], [luau.call(this.builtin("select"), [luau.identifier("i"), vararg()])]),
                    luau.callStatement(luau.call(this.move(), [
                        luau.identifier("part"), luau.number(1), luau.unary("#", luau.identifier("part")),
                        luau.binary("+", luau.unary("#", luau.identifier("result")), luau.number(1)),
                        luau.identifier("result"),
                    ])),
                ]),
                luau.returns([luau.identifier("result")]),
            ], true))], out)
        }
        return out
    }

    /** The runtime tables the file's libraries were asked for. */
    private runtimeDefinitions(): { names: string[]; statements: L.Statement[] }[] {
        const out: { names: string[]; statements: L.Statement[] }[] = []
        for (const { index, runtime, name } of this.loweringUsed) {
            const { plugin, from } = this.lowerings[index]
            const source = plugin.runtime?.[runtime]
            if (source === undefined) {
                this.diagnostics.push({
                    message: `'${from}' asked for a runtime it does not have: '${runtime}'`,
                    line: 1, column: 1,
                })
                continue
            }
            // The map lives on the bundle's own table, so the expression that
            // reaches it comes from the bundler. Compiled as a single file
            // there is no bundle and no map: positions stay Luau's own.
            const lines = this.options.module?.lines ?? "nil"
            const fail = this.options.module?.fail ?? "nil"
            const place = this.options.module?.place ?? "nil"
            // Filled in every time, for the helpers it names are this file's too.
            const filled = source
                .replace(/__NAME__/g, name)
                .replace(/__LINES__/g, lines)
                .replace(/__FAIL__/g, fail)
                .replace(/__PLACE__/g, place)
                .replace(/__ARRAYS__/g, () => this.arrays())
                .replace(/__ARRAY__/g, () => this.helper("array").name)
                .replace(/__JSON__/g, () => this.loweringRuntime(0, "json"))
            const group = { names: [name], statements: this.options.shared?.has(name) ? [] : parseLuau(filled).body.statements }
            // The language's JSON goes above the runtimes that name it.
            if (index === 0 && runtime === "json") out.unshift(group)
            else out.push(group)
        }
        return out
    }

    // --------------------------------------------------------
    // Modules
    // --------------------------------------------------------

    private readonly info: ModuleInfo = { names: [], links: [], stars: [], exports: false }

    /** The module body, in the order an ES module runs:
     *
     *    local a, b, util          -- every top-level name, declared first
     *    function exports.f() ...  -- every top-level function, hoisted
     *    util = require("util")    -- the imports
     *    ...                       -- the rest, in source order */
    private module(context: ModuleContext): L.Statement[] {
        const shaken = this.options.shaken
        const statements = shaken ? this.source.body.statements.filter(s => !shaken.removed.has(s)) : this.source.body.statements
        const exportsTable = (): L.Identifier => luau.identifier(this.exportsName)
        const { names, links, stars } = this.info
        const locals: string[] = []
        const requires: L.Statement[] = []
        /** Required modules, one local each however many statements import them. */
        const moduleLocals = new Map<string, string>()
        /** Where each imported binding comes from, for re-exporting it live. */
        const importedFrom = new Map<BindingId, { module: string; imported?: string }>()

        const resolve = (source: T.StringLiteral): string | undefined => {
            const key = context.resolve(source.value)
            if (key === undefined) this.report(source, `Cannot find module '${source.value}'`)
            return key
        }
        /** A local holding the module's exports, required where imports run. */
        const moduleLocal = (key: string, node: T.BaseNode): string => {
            let local = moduleLocals.get(key)
            if (!local) {
                local = this.names.fresh(moduleName(key))
                moduleLocals.set(key, local)
                locals.push(local)
                requires.push(this.from(luau.assign([luau.identifier(local)], [luau.call(context.require, moduleArguments(context, key))]), node))
            }
            return local
        }
        /** Loaded for its place in the order only: its exports are linked, not read here. */
        const load = (key: string, node: T.BaseNode): void => {
            if (!moduleLocals.has(key)) requires.push(this.from(luau.callStatement(luau.call(context.require, moduleArguments(context, key))), node))
        }

        /** A library's value, exported: what its lowering says it is. */
        const exportLibraryValue = (node: T.Identifier, library: LibraryName, exported: string): void => {
            names.push(exported)
            requires.push(this.from(luau.assign([luau.member(exportsTable(), exported)], [this.loweredLibraryValue(node, library)]), node))
        }

        const exportBinding = (node: object | undefined, exported: string): void => {
            const binding = node && this.bindingByDeclaration.get(node)
            if (!binding) return
            const existing = this.rewrites.get(binding.id)
            if (existing) {
                // Exported again under another name: the same value, read live.
                const first = memberChain(existing())
                links.push({ name: exported, module: context.name, imported: first?.[first.length - 1] })
                return
            }
            names.push(exported)
            this.rewrites.set(binding.id, () => luau.member(exportsTable(), exported))
        }

        // Imports first: an export may name an imported binding.
        for (const statement of statements) {
            // `import type` exists for the type checker alone: no module is
            // required for it, whatever it names.
            if (statement.type !== "ImportStatement" || statement.isTypeOnly) continue
            if (this.libraryStatements.has(statement)) continue
            // `import "./setup"` names nothing: the module runs, here.
            if (!statement.defaultImport && !statement.namespaceImport && !statement.specifiers.length) {
                const key = resolve(statement.source)
                if (key !== undefined) load(key, statement)
                continue
            }
            const specifiers = [
                ...(statement.defaultImport ? [{ local: statement.defaultImport, imported: "default" as string | undefined }] : []),
                ...(statement.namespaceImport ? [{ local: statement.namespaceImport, imported: undefined }] : []),
                ...statement.specifiers.map(s => ({ local: s.local, imported: s.imported.name as string | undefined })),
            ]
            // A binding read nowhere — say, a type — needs no module.
            const used = specifiers.filter(s => (this.bindingByDeclaration.get(s.local)?.references ?? [])
                .some(reference => !shaken?.dead.has(reference)))
            if (!used.length) {
                // Shaken, a module imported for nothing it exports still
                // runs, as an ES module does — if it does anything.
                if (shaken?.runs(statement.source.value)) {
                    const key = resolve(statement.source)
                    if (key !== undefined) load(key, statement)
                }
                continue
            }
            const key = resolve(statement.source)
            if (key === undefined) continue
            const local = moduleLocal(key, statement)
            for (const s of used) {
                const binding = this.bindingByDeclaration.get(s.local)!
                importedFrom.set(binding.id, { module: key, imported: s.imported })
                const imported = s.imported
                this.rewrites.set(binding.id, imported === undefined
                    ? () => luau.identifier(local)
                    : () => luau.member(luau.identifier(local), imported))
            }
        }

        // Then what the module exports.
        for (const statement of statements) {
            switch (statement.type) {
                case "ExportStatement": {
                    const declaration = statement.declaration
                    if (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") {
                        exportBinding(declaration.name, declaration.name.name)
                    } else for (const pattern of identifierPatterns(declaration.name)) exportBinding(pattern, pattern.name)
                    break
                }
                case "ExportDefaultStatement":
                    names.push("default")
                    break
                case "ExportNamedStatement": {
                    // `export type { A }` names types: nothing exists at runtime.
                    if (statement.typeOnly) break
                    // `export { z } from "zod"`: what the library says `z` is.
                    if (this.libraryStatements.has(statement)) {
                        const found = this.options.libraryImport!(statement.source!.value)!
                        for (const s of statement.specifiers) {
                            if (!found.values.has(s.local.name)) continue
                            exportLibraryValue(s.local, { name: s.local.name, library: found.library, module: statement.source!.value }, s.exported.name)
                        }
                        break
                    }
                    if (statement.source) {
                        const key = resolve(statement.source)
                        if (key === undefined) break
                        load(key, statement)
                        for (const s of statement.specifiers) links.push({ name: s.exported.name, module: key, imported: s.local.name })
                        break
                    }
                    for (const s of statement.specifiers) {
                        const declaration = topLevelDeclaration(statements, s.local.name)
                        const binding = declaration && this.bindingByDeclaration.get(declaration.node)
                        const from = binding && importedFrom.get(binding.id)
                        const library = binding && this.libraryBindings.get(binding.id)
                        if (library) exportLibraryValue(s.local, library, s.exported.name)
                        else if (from) links.push({ name: s.exported.name, ...from })
                        else if (declaration?.type === "Declaration") exportBinding(declaration.node, s.exported.name)
                        // Otherwise it names a type: nothing exists at runtime.
                    }
                    break
                }
                case "ExportAllStatement": {
                    // Shaken, an `export *` nothing reads through brings nothing in.
                    if (shaken && !shaken.needed(statement.source.value)) break
                    const key = resolve(statement.source)
                    if (key === undefined) break
                    load(key, statement)
                    stars.push(key)
                    break
                }
            }
        }
        this.info.exports = names.length > 0 || links.length > 0 || stars.length > 0

        // Every other top-level name is a local of the module function,
        // declared up front so hoisted functions can see it.
        for (const statement of statements) {
            const declaration = statement.type === "ExportStatement" ? statement.declaration : statement
            if (declaration.type === "VariableDeclaration") {
                for (const pattern of identifierPatterns(declaration.name)) {
                    if (!this.isRewritten(pattern)) locals.push(this.name(pattern.name))
                }
            } else if ((declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") &&
                !this.isRewritten(declaration.name)) {
                locals.push(this.name(declaration.name.name))
            }
        }

        const hoisted: L.Statement[] = []
        const body: L.Statement[] = []
        for (const statement of statements) {
            const declaration = statement.type === "ExportStatement" ? statement.declaration : statement
            if (declaration.type === "FunctionDeclaration") {
                // `function exports.f()` / `function f()`: assigns the export, or
                // the local declared above, and keeps attributes such as `@native`.
                hoisted.push(this.from(this.functionStatement(this.reference(declaration.name), declaration,
                    this.functionBody(declaration.func), false), declaration))
                continue
            }
            if (declaration.type === "ClassDeclaration") {
                // The class table is built where it is written — its
                // initializers and its base class have to have run — but the
                // name is already declared, so anything above it can reach it.
                body.push(...this.classDeclaration(declaration, "assign").map(s => this.from(s, declaration)))
                continue
            }
            switch (declaration.type) {
                // Stamped with where they were written, as any statement is:
                // an error in a top-level `const` names its line.
                case "VariableDeclaration":
                    body.push(...this.variableDeclaration(declaration, "assign").map(s => this.from(s, declaration)))
                    break
                case "ExportDefaultStatement": {
                    // `export default class Name ... end` builds the class
                    // under its name, then exports that.
                    const exported = declaration.declaration
                    if (exported.type === "ClassDeclaration") {
                        body.push(...this.classDeclaration(exported, "assign").map(s => this.from(s, exported)))
                        body.push(this.from(luau.assign([luau.member(exportsTable(), "default")], [this.reference(exported.name)]), declaration))
                    } else {
                        body.push(this.from(luau.assign([luau.member(exportsTable(), "default")], [this.expression(exported)]), declaration))
                    }
                    break
                }
                case "ReturnStatement":
                    // An early `return` stops the module; a value has nowhere to go.
                    if (declaration.argument || declaration.assignment) this.report(declaration, "A module cannot return a value; export it instead")
                    body.push(luau.returns([]))
                    break
                case "ImportStatement":
                case "ExportNamedStatement":
                case "ExportAllStatement":
                    break
                default:
                    body.push(...this.statement(declaration))
            }
        }

        const declarations: L.Statement[] = []
        for (let i = 0; i < locals.length; i += 100) declarations.push(luau.local(locals.slice(i, i + 100), []))
        return [...declarations, ...hoisted, ...requires, ...body]
    }

    /** `import("./x")`: the bundle's `import`, called with the module's name.
     *  It answers the module's exports table — what `import * as` names. */
    private importExpression(node: T.ImportExpression): L.Expression {
        const context = this.options.module
        if (!context) {
            this.report(node, "import() needs a bundle: build the project with @tilua/compiler")
            return luau.nil()
        }
        const source = node.source
        if (source.type !== "StringLiteral") {
            this.report(source, "import() takes a string literal: which module it loads is decided when the project is built")
            return luau.nil()
        }
        // A library has no module to load: the type checker says so.
        if (this.options.libraryImport?.(source.value)) return luau.nil()
        const key = context.resolve(source.value, true)
        if (key === undefined) {
            this.report(source, `Cannot find module '${source.value}'`)
            return luau.nil()
        }
        return luau.call(context.import ?? context.require, moduleArguments(context, key))
    }

    private isRewritten(node: object): boolean {
        const binding = this.bindingByDeclaration.get(node)
        return binding !== undefined && this.rewrites.has(binding.id)
    }

    // --------------------------------------------------------
    // Statements
    // --------------------------------------------------------

    private block(block: T.Block, prelude: L.Statement[] = []): L.Block {
        return luau.block([...prelude, ...this.blockStatements(block.statements)])
    }

    // --------------------------------------------------------
    // Hoisting
    // --------------------------------------------------------
    //
    // A function declaration is visible to its whole block. Luau's
    // `local function f` is not, so a function something above it refers to is
    // declared as a local at the top of the block and assigned where it is
    // written: another function's body can call it once the block has run
    // that far. (Calling it straight away, above its declaration, is an error
    // scope analysis reports.) A bundle's module and a file's top level hoist
    // the whole function instead.

    /** Declarations in `statements` that something before them reads: a
     *  function called above it, or a value a closure in its own initializer
     *  reads (`local t = { f = function() return t end }`). Lua's `local`
     *  starts after its statement, so those names are declared at the top of
     *  the block and assigned where they are written. */
    private referencedAhead(statements: readonly T.Statement[]): {
        functions: Set<T.FunctionDeclaration>
        classes: Set<T.ClassDeclaration>
        variables: Set<T.VariableDeclaration>
        names: string[]
    } {
        const functions = new Set<T.FunctionDeclaration>()
        const classes = new Set<T.ClassDeclaration>()
        const variables = new Set<T.VariableDeclaration>()
        const names: string[] = []
        const before = (node: T.BaseNode, line: number, column: number): boolean =>
            line < node.line.start || (line === node.line.start && column < node.column.start)
        for (const statement of statements) {
            if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
                const binding = this.bindingByDeclaration.get(statement.name)
                if (binding?.references.some(r => before(statement.name, r.line.start, r.column.start))) {
                    if (statement.type === "ClassDeclaration") classes.add(statement)
                    else functions.add(statement)
                    names.push(this.name(statement.name.name))
                }
                continue
            }
            if (statement.type !== "VariableDeclaration") continue
            const patterns = identifierPatterns(statement.name)
            // A read from inside the statement's own value counts: it runs
            // later, when the name is there.
            const end = { line: { start: statement.line.end }, column: { start: statement.column.end } } as T.BaseNode
            const needed = patterns.some(pattern => {
                const binding = this.bindingByDeclaration.get(pattern)
                return binding?.references.some(r => before(end, r.line.start, r.column.start))
            })
            if (!needed) continue
            variables.add(statement)
            for (const pattern of patterns) names.push(this.name(pattern.name))
        }
        return { functions, classes, variables, names }
    }

    private blockStatements(statements: readonly T.Statement[]): L.Statement[] {
        const ahead = this.referencedAhead(statements)
        if (!ahead.names.length) return statements.flatMap(s => this.statement(s))
        return [
            luau.local(ahead.names, []),
            ...statements.flatMap(s => {
                if (s.type === "FunctionDeclaration" && ahead.functions.has(s)) {
                    return [this.from(this.functionStatement(this.reference(s.name), s, this.functionBody(s.func), false), s)]
                }
                if (s.type === "VariableDeclaration" && ahead.variables.has(s)) {
                    return this.variableDeclaration(s, "assign").map(made => this.from(made, s))
                }
                if (s.type === "ClassDeclaration" && ahead.classes.has(s)) {
                    return this.classDeclaration(s, "assign").map(made => this.from(made, s))
                }
                return this.statement(s)
            }),
        ]
    }

    /** A file's statements outside a bundle. A function used above its
     *  declaration is hoisted whole, as in a module: every top-level name is
     *  declared first, then the functions are defined, then the rest runs. */
    private topLevel(statements: readonly T.Statement[]): L.Statement[] {
        if (!this.referencedAhead(statements).names.length) return statements.flatMap(s => this.statement(s))
        const locals: string[] = []
        const hoisted: L.Statement[] = []
        const body: L.Statement[] = []
        for (const statement of statements) {
            if (statement.type === "VariableDeclaration") {
                for (const pattern of identifierPatterns(statement.name)) locals.push(this.name(pattern.name))
                body.push(...this.variableDeclaration(statement, "assign").map(s => this.from(s, statement)))
            } else if (statement.type === "FunctionDeclaration") {
                locals.push(this.name(statement.name.name))
                hoisted.push(this.from(this.functionStatement(this.reference(statement.name), statement,
                    this.functionBody(statement.func), false), statement))
            } else if (statement.type === "ClassDeclaration") {
                // The name is declared up front; the table itself is built
                // where the class is written, once its base class exists.
                locals.push(this.name(statement.name.name))
                body.push(...this.classDeclaration(statement, "assign").map(s => this.from(s, statement)))
            } else {
                body.push(...this.statement(statement))
            }
        }
        const declarations: L.Statement[] = []
        for (let i = 0; i < locals.length; i += 100) declarations.push(luau.local(locals.slice(i, i + 100), []))
        return [...declarations, ...hoisted, ...body]
    }

    /** Where each emitted statement came from. A bundle is one Luau file, so
     *  a line in it says nothing about which of the project's files wrote it;
     *  this is what lets a traceback be read back into the source. Statements
     *  are the unit because lines are; an `elseif` and a table's fields, which
     *  the printer also starts lines with, are stamped too (`mark`).
     *
     *  Only statements built without a span of their own are stamped — the few
     *  that carry one already kept a more exact position. */
    private statement(node: T.Statement): L.Statement[] {
        const emitted = this.statementOf(node)
        for (const s of emitted) {
            if (!s.line.start) {
                s.line = { ...node.line }
                s.column = { ...node.column }
            }
            this.mark(s, node)
        }
        return emitted
    }

    /** Stamps a statement built outside `statement` — a hoisted function, an
     *  assignment the module wrapper makes — with where it was written. */
    private from<S extends L.Statement>(statement: S, node: T.BaseNode): S {
        if (!statement.line.start) {
            statement.line = { ...node.line }
            statement.column = { ...node.column }
        }
        return this.mark(statement, node)
    }

    /** Records where `emitted` came from, unless something more exact did. */
    private mark<N extends object>(emitted: N, node: T.BaseNode): N {
        if (!this.origins.has(emitted) && node.line?.start) {
            this.origins.set(emitted, { start: node.line.start, end: node.line.end })
        }
        return emitted
    }

    /** `mark`, for a node made of parts of what was written. */
    private markLines<N extends object>(emitted: N, start: number, end: number): N {
        if (!this.origins.has(emitted) && start) this.origins.set(emitted, { start, end })
        return emitted
    }

    /** A statement; a loop with what its labels need around it.
     *
     *  Luau has no labels, and no `goto` to stand in for them. `break outer`
     *  in a loop inside `outer` sets a flag `outer` declares and breaks the
     *  loop it is in; right after that loop, the flag is checked, and the
     *  check breaks again — or, once it is `outer` that would be left, does
     *  what was asked of `outer` itself. `continue outer` is the same, with
     *  `continue` done there and the flag lowered for the next time round. */
    private statementOf(node: T.Statement): L.Statement[] {
        if (!LOOPS.has(node.type)) return this.statementKind(node)
        const loop: LoopFrame = {
            label: (node as { label?: T.Identifier }).label?.name,
            tryDepth: this.tryFrames.length,
            leaving: new Set(),
        }
        this.loops.push(loop)
        let lowered: L.Statement[]
        try {
            lowered = this.statementKind(node)
        } finally {
            this.loops.pop()
        }
        const flags = [loop.breakFlag, loop.continueFlag].filter((f): f is string => f !== undefined)
        const out: L.Statement[] = [...(flags.length ? [luau.local(flags, flags.map(() => luau.boolean(false)))] : []), ...lowered]
        const enclosing = this.loops[this.loops.length - 1]
        for (const target of loop.leaving) {
            if (target === enclosing) {
                if (target.breakFlag) out.push(luau.ifThen(luau.identifier(target.breakFlag), this.jump("break", undefined)))
                if (target.continueFlag) {
                    out.push(luau.ifThen(luau.identifier(target.continueFlag), [
                        luau.assign([luau.identifier(target.continueFlag)], [luau.boolean(false)]),
                        ...this.jump("continue", undefined),
                    ]))
                }
                continue
            }
            enclosing?.leaving.add(target)
            const raised = [target.breakFlag, target.continueFlag]
                .filter((f): f is string => f !== undefined)
                .map(f => luau.identifier(f) as L.Expression)
                .reduce((a, b) => luau.binary("or", a, b))
            out.push(luau.ifThen(raised, this.jump("break", undefined)))
        }
        return out
    }

    private statementKind(node: T.Statement): L.Statement[] {
        switch (node.type) {
            // Types, and what exists only for them.
            case "TypeAliasStatement":
            case "ExportTypeAliasStatement":
            case "DeclareStatement":
            case "DeclareClassStatement":
            case "DeclareMetatableStatement":
            case "ErrorStatement":
                return []

            case "VariableDeclaration":
                return this.variableDeclaration(node, "declare")

            case "FunctionDeclaration":
                return [{ ...luau.localFunction(this.name(node.name.name), this.functionBody(node.func)), attributes: this.syntax.has("attributes") ? node.attributes : undefined }]

            case "FunctionDeclarationStatement":
                return [this.functionDeclarationStatement(node)]

            case "ClassDeclaration":
                return this.classDeclaration(node, "declare")

            case "AssignmentStatement":
                return this.assignment(node)

            case "CompoundAssignmentStatement": {
                if (node.operator === "??=") return this.nullishAssignment(node)
                // `s += "x"` joins: `s ..= "x"`.
                const join = node.operator === "+=" ? this.options.types?.joins.get(node) : undefined
                if (join === "dynamic") return this.dynamicAddition(node)
                const operator = join === "concat" ? "..=" : node.operator
                if (!this.syntax.has("compoundAssignment")) return this.compoundAssignment51(node, operator)
                return [{
                    type: "CompoundAssignmentStatement",
                    operator,
                    target: this.expression(node.target),
                    value: this.expression(node.value),
                    ...spanOf(node),
                }]
            }

            case "CallStatement": {
                const chain = optionalChain(node.expression)
                if (chain) return [this.optionalCallStatement(chain)]
                const expression = this.callValues(node.expression)
                if (expression.type !== "CallExpression" && expression.type !== "MethodCallExpression") {
                    this.report(node, "A statement must be a call")
                    return []
                }
                return [luau.callStatement(expression)]
            }

            // `value` on a line of its own: written to ask the editor about a
            // name, and worth nothing once the file is compiled. It cannot be
            // kept — Lua has no expression statement — and it cannot run
            // anything, since a call is a `CallStatement` instead, so dropping
            // it changes nothing but the noise.
            case "ExpressionStatement": {
                // `import("./setup")` on a line of its own does run something:
                // the module, the first time anything asks for it.
                let expression = node.expression
                while (expression.type === "ParenthesizedExpression") expression = expression.expression
                if (expression.type !== "ImportExpression") return []
                const call = this.importExpression(expression)
                return call.type === "CallExpression" ? [this.from(luau.callStatement(call), node)] : []
            }

            case "DoStatement":
                return [{ type: "DoStatement", body: this.block(node.body), ...spanOf(node) }]

            case "WhileStatement":
                return [{ type: "WhileStatement", condition: this.expression(node.condition), body: this.loopBody51(this.block(node.body)), ...spanOf(node) }]

            case "RepeatStatement": {
                const body = this.block(node.body)
                const condition = this.expression(node.condition)
                // A `repeat`'s condition can read the locals its body declares.
                // Standing in for `continue` puts the body inside a second
                // `repeat`, which would shut those locals away from the
                // condition — and it would read a nil global instead, quietly.
                // Say so rather than compile something that does not mean what
                // it says.
                if (!this.syntax.has("continue") && hasOwnJump(body.statements, "ContinueStatement")) {
                    const hidden = declaredNames(body.statements).filter(name => mentions(condition, name))
                    if (hidden.length) {
                        this.report(node, `'continue' in a 'repeat' whose 'until' reads ${hidden.map(n => `'${n}'`).join(", ")} ` +
                            "cannot be compiled to Lua, which has no 'continue' to lower it to. " +
                            "Move what the condition reads out of the loop body, or use a 'while' loop — " +
                            "or load a library whose Lua has 'continue' (\"luau\").")
                    }
                }
                return [{ type: "RepeatStatement", body: this.loopBody51(body), condition, ...spanOf(node) }]
            }

            case "IfStatement":
                return this.ifStatement(node)

            case "NumericForStatement":
                return [{
                    type: "NumericForStatement",
                    variable: { type: "TypedIdentifier", name: this.name(node.variable.name), ...spanOf(node.variable) },
                    start: this.expression(node.start),
                    end: this.expression(node.end),
                    step: node.step && this.expression(node.step),
                    body: this.loopBody51(this.block(node.body)),
                    ...spanOf(node),
                }]

            case "GenericForStatement": {
                const native = this.nativeLoop(node)
                if (native) return native
                const several = this.severalValuesLoop(node)
                if (several) return several
                // `for (const [a, b] of pairs(t))`: one value each time, which
                // a pattern takes apart at the top of the body.
                const prelude: L.Statement[] = []
                const variable = declared(node.variable)
                let item: string
                if (variable.type === "IdentifierPattern") {
                    item = this.name(variable.name)
                } else {
                    item = this.names.fresh("item")
                    prelude.push(...this.destructure(variable, luau.identifier(item), "declare"))
                }
                // How the source is walked is the type analysis's call — it
                // binds the item's type from the same choice, so the name and
                // its type cannot drift apart.
                const form = this.options.types?.loops.get(node)
                    ?? { walks: node.over === "keys" ? "keys" as const : "values" as const, viaIter: false }
                let source = this.expression(node.iterator)
                // `for (const key in t)`: the keys `pairs` gives, the values
                // left behind — the same in Luau and in Lua 5.1, and never
                // through an `__iter`, which hands out values.
                if (form.walks === "keys") {
                    return [luau.genericFor([item], [luau.call(this.builtin("pairs"), [source])],
                        this.loopBody51(this.block(node.body, prelude)).statements)]
                }
                // An object that says how to walk itself hands over its
                // iterator, or its iteration, from `__iter`.
                if (form.viaIter) source = this.walkedVia(node, form, source)
                const variables = form.walks === "values" ? [this.names.fresh("_"), item] : [item]
                // An iteration is `[step, state, first]`: the three Luau loops
                // with, taken out of the array they are.
                let iterators = form.walks === "iteration"
                    ? [luau.call(this.helper("unpack"), [source, luau.number(1), luau.number(3)])]
                    : [source]
                // Luau walks a table handed to `for` itself. Lua 5.1 calls
                // what it is handed: an array goes through `ipairs`, and
                // anything else through a function that does what Luau does.
                if (!this.syntax.has("iteration") && form.walks === "values") {
                    const walked = form.viaIter ? [] : withoutNil(this.options.types?.typeOf.get(node.iterator))
                    const list = walked.length === 1 && (walked[0].kind === "array" || walked[0].kind === "tuple")
                    iterators = [luau.call(list ?this.builtin("ipairs") : this.helper("each"), [source])]
                }
                return [luau.genericFor(variables, iterators,
                    this.loopBody51(this.block(node.body, prelude)).statements)]
            }

            case "ReturnStatement": {
                // `return a = 1`: the assignment, then what its target holds —
                // a name or a member of one, so reading it runs nothing again.
                if (node.assignment) {
                    const target = node.assignment.target as T.Expression
                    return [...this.statement(node.assignment), ...this.jump("return", [this.keptToOne(this.expression(target))], node)]
                }
                const argument = node.argument
                // `return ...list`: the list's values, as a call's arguments
                // are laid out. `return f()` of a function returning several
                // values hands every one of them on.
                if (argument?.type === "SpreadElement") return this.jump("return", this.arguments([argument]), node)
                if (argument && this.isPackCall(argument)) return this.jump("return", [this.expression(argument)], node)
                // A `return` is the last statement of its block: what it
                // needs worked out can go right in front of it.
                if (argument && this.needsStatements(argument)) {
                    const { at, statements } = this.hoisted(argument)
                    return [...statements, ...this.jump("return", [at], node)]
                }
                // One value — an array is one table.
                return this.jump("return", argument && [this.keptToOne(this.expression(argument))], node)
            }

            case "BreakStatement":
                return this.jump("break", undefined, node, node.label?.name)

            case "ContinueStatement":
                return this.jump("continue", undefined, node, node.label?.name)

            // Level 0: what is thrown is what a `catch` is handed, with no
            // position put in front of a string.
            case "ThrowStatement":
                return [luau.callStatement(luau.call(this.builtin("error"),
                    [this.keptToOne(this.expression(node.argument)), luau.number(0)]))]

            case "TryStatement":
                return this.tryStatement(node)

            case "ImportStatement":
                // Types only: erased like every other type. A library's
                // names are what its lowering says, with nothing to load.
                if (node.isTypeOnly || this.libraryStatements.has(node)) return []
                this.report(node, this.options.module
                    ? "Imports and exports belong at the top level of a module"
                    : "Imports and exports need a bundle: build the project with @tilua/compiler")
                return []
            case "ExportStatement":
            case "ExportDefaultStatement":
            case "ExportNamedStatement":
            case "ExportAllStatement":
                this.report(node, this.options.module
                    ? "Imports and exports belong at the top level of a module"
                    : "Imports and exports need a bundle: build the project with @tilua/compiler")
                return []
        }
    }

    /** `for (const [k, v] of pairs(t))` as Lua's own `for k, v in pairs(t)`.
     *
     *  As a value, `pairs(t)` is the standard library's iteration, whose step
     *  hands out each pair as a new array — a table each time round. Taken
     *  apart straight away into names, the pair is never seen whole: Lua's
     *  `pairs`, `ipairs` and `string.gmatch` hand over the same values, as
     *  values, and the loop ends where the iteration would. Only where no
     *  library after the standard one says what the call is instead. */
    private nativeLoop(node: T.GenericForStatement): L.Statement[] | undefined {
        const pattern = declared(node.variable)
        if (pattern.type !== "ArrayPattern" || pattern.rest || !pattern.elements.some(e => e)) return undefined
        if (node.over === "keys") return undefined
        const call = unwrapped(node.iterator)
        if (call.type !== "CallExpression" || (call as { optional?: boolean }).optional) return undefined
        if (call.arguments.some(a => a.type === "SpreadElement")) return undefined
        const name = this.globalName(call.callee)
        if (name === undefined || !NATIVE_ITERATORS.has(name)) return undefined
        const lowerings = this.lowerings
        const standard = lowerings.indexOf(standardLowering)
        if (standard < 0) return undefined
        for (let i = lowerings.length - 1; i > standard; i--) {
            const answer = lowerings[i].plugin.globalCall?.({
                options: lowerings[i].options ?? {},
                name,
                at: this.callSite(call.callee),
                perFile: this.options.perFile ?? false,
                type: this.options.type ?? "production",
                report: () => {},
                get arguments() { return [] },
                use: runtime => runtime,
            })
            if (answer) return undefined
        }

        const { variables, prelude, used } = this.loopVariables(pattern)
        const [head, ...path] = name.split(".")
        const callee = path.reduce<L.Expression>((value, key) => luau.member(value, key), this.builtin(head))
        return [luau.genericFor(variables.slice(0, used), [luau.call(callee, this.arguments(call.arguments))],
            this.loopBody51(this.block(node.body, prelude)).statements)]
    }

    /** `for (const [k, v] of step)` where `step` hands out several values
     *  each time (`() => ...[K, V]`): Luau's own `for k, v in step`, the
     *  values taken by the loop's variables. A loop that keeps them whole,
     *  `for (const pair of step)`, makes the array of them in the body. */
    private severalValuesLoop(node: T.GenericForStatement): L.Statement[] | undefined {
        const form = this.options.types?.loops.get(node)
        if (form?.walks !== "function" || form.values === undefined) return undefined
        let source = this.expression(node.iterator)
        if (form.viaIter) source = this.walkedVia(node, form, source)
        const pattern = declared(node.variable)
        if (pattern.type === "ArrayPattern" && !pattern.rest) {
            const { variables, prelude, used } = this.loopVariables(pattern)
            const taken = variables.slice(0, Math.max(used, 1))
            if (!taken.length) taken.push(this.names.fresh("_"))
            return [luau.genericFor(taken, [source], this.loopBody51(this.block(node.body, prelude)).statements)]
        }
        const count = typeof form.values === "number" ? Math.max(form.values, 1) : 1
        const variables = Array.from({ length: count }, () => this.names.fresh("value"))
        const whole = luau.table(variables.map(v => ({ type: "TableFieldPositional", value: luau.identifier(v) })))
        const prelude: L.Statement[] = []
        if (pattern.type === "IdentifierPattern") {
            prelude.push(luau.local([this.name(pattern.name)], [this.array(whole)]))
        } else {
            const item = this.names.fresh("item")
            prelude.push(luau.local([item], [this.array(whole)]))
            prelude.push(...this.destructure(pattern, luau.identifier(item), "declare"))
        }
        return [luau.genericFor(variables, [source], this.loopBody51(this.block(node.body, prelude)).statements)]
    }

    /** What a loop over an object with `__iter` walks. A class instance has
     *  it as a metamethod — a tilua class's, or one a definitions file
     *  declares, such as Roblox's `SharedTable` — and Luau's own `for x in
     *  object` calls it, taking every value it answers (`step, state,
     *  first`); the instance need not let `__iter` be read off it, which a
     *  `SharedTable` does not. Anything else, and an `__iter` that answers an
     *  iteration array, or Lua 5.1, which has no such loop: `object:__iter()`. */
    private walkedVia(node: T.GenericForStatement, form: { walks: string }, source: L.Expression): L.Expression {
        if (form.walks === "function" && this.syntax.has("iteration")) {
            const t = this.options.types?.typeOf.get(node.iterator)
            const members = !t ? [] : (t.kind === "union" ? t.types : [t]).filter(m => !(m.kind === "primitive" && m.name === "nil"))
            if (members.length && members.every(m => m.kind === "object" && m.class !== undefined)) return source
        }
        return luau.methodCall(source, "__iter", [])
    }

    /** A loop's own variables for the places of `pattern`, and what the body
     *  does first with the ones that need more than a name. */
    private loopVariables(pattern: T.ArrayPattern): { variables: string[]; prelude: L.Statement[]; used: number } {
        const prelude: L.Statement[] = []
        const variables: string[] = []
        let used = 0
        pattern.elements.forEach((element, i) => {
            if (!element) {
                variables.push(this.names.fresh("_"))
                return
            }
            used = i + 1
            const value = declared(element.value)
            // A loop's own variables are left as Lua hands them over (the
            // first steers the loop, and Lua 5.4 has them constant): a default
            // or a nested pattern is a local of its own, in the body.
            if (value.type === "IdentifierPattern" && !element.default) {
                variables.push(this.name(value.name))
                return
            }
            const variable = this.names.fresh("item")
            variables.push(variable)
            if (value.type === "IdentifierPattern") {
                const local = this.name(value.name)
                prelude.push(luau.local([local], [luau.identifier(variable)]))
                prelude.push(this.defaultValue(luau.identifier(local), element.default!))
                return
            }
            let source = variable
            if (element.default) {
                source = this.names.fresh("ref")
                prelude.push(luau.local([source], [luau.identifier(variable)]))
                prelude.push(this.defaultValue(luau.identifier(source), element.default))
            }
            prelude.push(...this.destructure(value, luau.identifier(source), "declare"))
        })
        return { variables, prelude, used }
    }

    /** A `return`, `break` or `continue`. Inside a `try` that it leaves, it
     *  is the `try`'s function returning a code saying which — and the value
     *  — for the code after the `pcall` to do it there. */
    private jump(kind: Jump, values: L.Expression[] | undefined, node?: T.BaseNode, label?: string): L.Statement[] {
        const at = node ? spanOf(node) : {}
        const frame = this.tryFrames[this.tryFrames.length - 1]
        const target = kind === "return" ? undefined
            : label === undefined ? this.loops[this.loops.length - 1]
            : this.loops.findLast(loop => loop.label === label)
        // Out of the `try` it is in: its function returns a code for it.
        if (frame && (kind === "return" || (target && target.tryDepth < this.tryFrames.length))) {
            const key = `${kind}:${label ?? ""}`
            let exit = frame.exits.get(key)
            if (!exit) {
                exit = { kind, label, code: kind === "return" ? 1 : frame.exits.size + 2 }
                frame.exits.set(key, exit)
            }
            if (values?.length) frame.returnsValue = true
            // Not exactly one value: the code after the `pcall` takes them
            // all, however many.
            if (values && (values.length !== 1 || (expandsToMany(values[0]) && !this.marked.has(values[0])))) frame.returnsMany = true
            return [luau.returns([luau.number(exit.code), ...(values ?? [])])]
        }
        if (kind === "return") return [{ ...luau.returns(values ?? []), ...at }]
        const plain = (): L.Statement => kind === "break"
            ? { ...luau.breakStatement(), ...at }
            : { ...luau.breakStatement(), type: "ContinueStatement", ...at } as L.Statement
        const innermost = this.loops[this.loops.length - 1]
        if (!target || target === innermost) return [plain()]
        // `break outer` from a loop inside it: raise its flag, and leave the
        // loop this is in. What follows that loop takes it from there.
        const flag = kind === "break"
            ? target.breakFlag ??= this.names.fresh(`${target.label}Broke`)
            : target.continueFlag ??= this.names.fresh(`${target.label}Continued`)
        innermost.leaving.add(target)
        return [luau.assign([luau.identifier(flag)], [luau.boolean(true)]), { ...luau.breakStatement(), ...at }]
    }

    /** `try { a } catch (e) { b } finally { c }`:
     *
     *      local ok, result, value = pcall(function() a end)
     *      if not ok then
     *          ok, result, value = pcall(function(e) b end, result)
     *      end
     *      do c end
     *      if not ok then error(result, 0) end
     *      if result == 1 then return value elseif ... end
     *
     *  Without a `finally`, the `catch` runs in place of the second `pcall`:
     *  nothing has to run after it. A `return`, `break` or `continue` that
     *  leaves the `try` cannot be written inside its function; it returns a
     *  code instead (see `jump`), and the last `if` does what it says. */
    private tryStatement(node: T.TryStatement): L.Statement[] {
        const ok = this.names.fresh("ok")
        const result = this.names.fresh("result")
        const value = this.names.fresh("value")
        // One for the block and the `catch`: the codes they return are read
        // by one `if`.
        const frame: TryFrame = { exits: new Map(), returnsValue: false, returnsMany: false }
        const guarded = (block: T.Block, params: string[], args: L.Expression[]): L.Expression => {
            this.tryFrames.push(frame)
            let statements: L.Statement[]
            try {
                statements = this.block(block).statements
            } finally {
                this.tryFrames.pop()
            }
            const passesVarargs = statements.some(usesVararg)
            const func = luau.functionExpression(luau.functionBody(params, statements, passesVarargs))
            return luau.call(this.builtin("pcall"), [func, ...args, ...(passesVarargs ? [vararg()] : [])])
        }
        const attempt = guarded(node.block, [], [])
        const param = node.handler?.param && this.name(node.handler.param.name)
        // Without a `finally` the `catch` runs in place; with one, it is
        // guarded too, so the `finally` runs however the `catch` ends.
        const inPlace = node.handler && !node.finalizer
            ? this.block(node.handler.body, param ? [luau.local([param], [luau.identifier(result)])] : [])
            : undefined
        const caught = node.handler && node.finalizer
            ? guarded(node.handler.body, [param ?? "_"], [luau.identifier(result)])
            : undefined
        const finalizer = node.finalizer && this.block(node.finalizer)
        const returnsValue = frame.returnsValue

        // Only what is read is named: `value` for a `return` with one, and
        // `result` for the error or the jump.
        const usesResult = returnsValue || frame.exits.size > 0 || !!param || !!node.finalizer
        // A `return` of several values, or of a number not known: every
        // answer of the `pcall` is kept, the values from the third on.
        const packed = frame.returnsMany ? this.names.fresh("packed") : undefined
        const names = [ok, ...(usesResult ? [result] : []), ...(returnsValue && !packed ? [value] : [])]
        const failed = (): L.Expression => luau.unary("not", luau.identifier(ok))
        const answers = (call: L.Expression, declare: boolean): L.Statement[] => {
            if (!packed) return [declare ? luau.local(names, [call]) : luau.assign(names.map(luau.identifier), [call])]
            const at = (i: number): L.Expression => luau.index(luau.identifier(packed), luau.number(i))
            const read = names.map((_, i) => at(i + 1))
            return declare
                ? [luau.local([packed], [luau.call(this.helper("pack"), [call])]), luau.local(names, read)]
                : [luau.assign([luau.identifier(packed)], [luau.call(this.helper("pack"), [call])]), luau.assign(names.map(luau.identifier), read)]
        }
        const [first, ...rest] = answers(attempt, true)
        const out: L.Statement[] = [this.from(first, node), ...rest]
        const clauses: L.IfClause[] = []
        if (inPlace) clauses.push({ type: "IfClause", condition: failed(), body: inPlace, ...spanOf(node.handler!) })
        if (caught) out.push(luau.ifThen(failed(), answers(caught, false)))
        if (finalizer) {
            out.push(luau.doBlock(finalizer.statements))
            out.push(luau.ifThen(failed(), [luau.callStatement(luau.call(this.builtin("error"), [luau.identifier(result), luau.number(0)]))]))
        }
        for (const exit of [...frame.exits.values()].sort((a, b) => a.code - b.code)) {
            clauses.push({
                type: "IfClause",
                condition: luau.binary("==", luau.identifier(result), luau.number(exit.code)),
                body: luau.block(this.jump(exit.kind, exit.kind !== "return" || !returnsValue ? undefined
                    : packed ? [luau.call(this.helper("unpack"), [luau.identifier(packed), luau.number(3), luau.member(luau.identifier(packed), "n")])]
                    : [luau.identifier(value)], undefined, exit.label)),
                ...spanOf(node),
            })
        }
        if (clauses.length) out.push({ type: "IfStatement", clauses, ...spanOf(node) } as L.IfStatement)
        return out
    }

    private functionDeclarationStatement(node: T.FunctionDeclarationStatement): L.FunctionDeclarationStatement {
        // `function util.helper()` where `util` is rewritten to `exports.util`:
        // the base becomes `exports`, and the rest of the path follows.
        const statement = this.functionStatement(this.reference(node.target.base), node, this.functionBody(node.func), node.isMethod, node.target.path.map(p => p.name))
        if (!node.target.method) return statement
        return { ...statement, target: { ...statement.target, method: luau.identifier(node.target.method.name) } }
    }

    /** `function a.b.c()`, for a target written as an expression. */
    // ============================================================
    // `class ... end`
    // ------------------------------------------------------------
    // The shape is Lua's own, and the memory model the language
    // promises: one table per class holding its methods and its
    // statics, and one table per instance whose metatable points at
    // it. An instance reaches its class directly — nothing is copied
    // per instance, and there is no prototype chain of its own.
    //
    //     local Dog = __class(Animal)
    //     function Dog.__init(this, name)
    //         Animal.__init(this, name)      -- super(name)
    //         this.breed = "corgi"           -- a field initializer
    //     end
    //     function Dog.new(...)
    //         local this = setmetatable({}, Dog)
    //         Dog.__init(this, ...)
    //         return this
    //     end
    //     function Dog.speak(this) ... end
    //
    // `Dog.new(x)` builds one, `dog:speak()` passes the instance
    // as `this`, and `super.speak()` is `Animal.speak(this)` — the
    // base's own function, run on this instance.
    // ============================================================

    /** The locals the file's classes are built with, named once. */
    private classHelpers?: { build: string; accessors: string }

    private classRuntime(): { build: string; accessors: string } {
        if (!this.classHelpers) {
            this.classHelpers = {
                build: this.sharedName("class:build", "tilua_class"),
                accessors: this.sharedName("class:accessors", "tilua_accessors"),
            }
            this.helpersAsked.push("class")
        }
        return this.classHelpers
    }

    /** The helpers, as Luau — emitted only in a file that declares a class.
     *  `__getters`/`__setters` chain to the base's, so a derived class sees
     *  the accessors it inherits; `__index` only becomes a function for a
     *  class that has some, which leaves every other class on the plain
     *  `__index = class` fast path.
     *
     *  `ClassObject` and `ParentClass` are the links the memory model
     *  promises: an instance reads `ClassObject` through its metatable and
     *  lands on its own class, and a class reads `ParentClass` and lands on
     *  the one it extends. Both live on the class table, so an instance
     *  carries neither. */
    private classRuntimeStatements(): L.Statement[] {
        if (!this.classHelpers) return []
        const { build, accessors } = this.classHelpers
        // Luau finds a metamethod with `rawget` on the metatable — the class
        // table — never through its `__index`. So what a class inherits
        // through `__index` it does not inherit as an operator: the base's
        // are copied in when the class is made, and one the class writes
        // itself then replaces the copy.
        const metamethods = `{ ${CLASS_METAMETHODS.map(name => `"${name}"`).join(", ")} }`
        const out: L.Statement[] = []
        this.define([build, accessors], parseLuau(`
local function ${build}(base, name)
    local class = { __getters = {}, __setters = {} }
    class.__index = class
    class.ClassObject = class
    class.ParentClass = base
    class.name = name
    if base ~= nil then
        setmetatable(class, { __index = base, __newindex = base.__assign })
        setmetatable(class.__getters, { __index = base.__getters })
        setmetatable(class.__setters, { __index = base.__setters })
        for _, key in ipairs(${metamethods}) do
            class[key] = base[key]
        end
    end
    return class
end
local function ${accessors}(class)
    if not class.__dynamic and next(class.__getters) == nil and next(class.__setters) == nil then
        return
    end
    class.__dynamic = true
    class.__index = function(this, key)
        local getter = class.__getters[key]
        if getter ~= nil then
            return getter(this)
        end
        return class[key]
    end
    class.__newindex = function(this, key, value)
        local setter = class.__setters[key]
        if setter ~= nil then
            setter(this, value)
            return
        end
        rawset(this, key, value)
    end
end
`).body.statements, out)
        return out
    }

    /** The class being lowered, so `super` knows what to name. */
    private classContext?: T.ClassLike

    /** A class written where a value goes. Building it takes statements, and
     *  an expression has no room for them, so they go in a function that runs
     *  where the class is written and hands the class table back. */
    private classExpression(node: T.ClassExpression): L.Expression {
        const local = this.names.fresh(node.name ? this.name(node.name.name) : "class")
        const statements = this.classStatements(node, luau.identifier(local), local)
        return luau.call(luau.parenthesized(luau.functionExpression(
            luau.functionBody([], [...statements, luau.returns([luau.identifier(local)])]))), [])
    }

    private classDeclaration(node: T.ClassDeclaration, mode: Mode): L.Statement[] {
        const name = this.name(node.name.name)
        return mode === "declare"
            ? this.classStatements(node, luau.identifier(name), name)
            : this.classStatements(node, this.reference(node.name))
    }

    /** `declare` names the local the class table goes in; without it the
     *  table is assigned to `self`, which a module has already declared. */
    private classStatements(node: T.ClassLike, self: L.Expression, declare?: string): L.Statement[] {
        const { build, accessors } = this.classRuntime()
        // What it is called: `Dog.name`. One written as a value with no name
        // of its own takes the name of what holds it, as JavaScript's does.
        const called = node.name?.name ?? (node.type === "ClassExpression" ? this.classExpressionNames.get(node) : undefined) ?? ""
        const create = luau.call(luau.identifier(build), [
            node.superclass ? this.reference(node.superclass) : luau.nil(),
            luau.string(called),
        ])
        const out: L.Statement[] = [declare !== undefined
            ? luau.local([declare], [create])
            : luau.assign([self], [create])]

        // The statics are set once the class is whole, top to bottom, as in
        // TypeScript: `static zero = Vec.new(0, 0)` needs `new` already there.
        const statics: L.Statement[] = []
        const staticAccessors: T.ClassAccessor[] = []
        const previous = this.classContext
        this.classContext = node
        try {
            for (const member of node.members) {
                switch (member.type) {
                    case "ClassField":
                        // Only a static holds a value here; an instance field
                        // is assigned per instance, in `__init`.
                        if (member.isStatic) {
                            statics.push(this.from(luau.assign([luau.member(self, member.name.name)],
                                [member.init ? this.expression(member.init) : luau.nil()]), member))
                        }
                        break
                    case "ClassMethod":
                        // An abstract method is a promise, not a function.
                        if (member.isAbstract) break
                        out.push(this.from(this.functionStatement(luau.member(self, member.name.name), member,
                            this.classFunctionBody(member.func), false), member))
                        break
                    case "ClassAccessor":
                        if (member.isStatic) {
                            staticAccessors.push(member)
                            break
                        }
                        out.push(this.from(luau.assign(
                            [luau.index(luau.member(self, member.kind === "get" ? "__getters" : "__setters"),
                                luau.string(member.name.name))],
                            [luau.functionExpression(this.classFunctionBody(member.func))]), member))
                        break
                    case "ClassConstructor":
                        break
                }
            }
            out.push(this.classInit(node, self))
            // An abstract class is only ever built as part of one extending it,
            // through its `__init`; it has no `new` of its own.
            if (!node.isAbstract) out.push(this.classNew(node, self))
            out.push(luau.callStatement(luau.call(luau.identifier(accessors), [self])))
            if (staticAccessors.length) {
                const table = (kind: "get" | "set"): L.Expression => luau.table(staticAccessors.filter(m => m.kind === kind)
                    .map(m => luau.field(m.name.name, this.mark(luau.functionExpression(this.classFunctionBody(m.func)), m))))
                out.push(luau.callStatement(luau.call(this.helper("statics"), [self, table("get"), table("set")])))
            }
            out.push(...statics)
        } finally {
            this.classContext = previous
        }
        return out
    }

    /** `Class.__init(this, ...)` — what every instance of the class runs.
     *  Kept apart from `new` so `super(...)` can run the base's on the
     *  instance already being built rather than making a second one. */
    private classInit(node: T.ClassLike, self: L.Expression): L.Statement {
        const instance = this.thisName()
        const initializers = node.members
            .filter((m): m is T.ClassField => m.type === "ClassField" && !m.isStatic && m.init !== undefined)
            .map(field => this.from(luau.assign(
                [luau.member(luau.identifier(instance), field.name.name)], [this.expression(field.init!)]), field))

        const constructor = node.members.find((m): m is T.ClassConstructor => m.type === "ClassConstructor")
        if (!constructor) {
            // No constructor of its own: take what the base takes, pass it on.
            const body = luau.functionBody([instance], [
                ...(node.superclass
                    ? [luau.callStatement(luau.call(luau.member(this.reference(node.superclass), "__init"),
                        [luau.identifier(instance), vararg()]))]
                    : []),
                ...initializers,
            ], true)
            return this.functionStatement(luau.member(self, "__init"), node, body, false)
        }

        const body = this.classFunctionBody(constructor.func)
        // The fields go in after `super(...)`, which is what fills in
        // everything the base contributes, and before the constructor can use
        // them. With no base there is nothing to wait for.
        const statements = body.body.statements
        const afterSuper = node.superclass ? statements.findIndex(isSuperInit) + 1 : 0
        statements.splice(Math.max(afterSuper, 0), 0, ...initializers)
        return this.from(this.functionStatement(luau.member(self, "__init"), constructor, body, false), constructor)
    }

    /** `Class.new(...)`: the instance, its metatable, its constructor. */
    private classNew(node: T.ClassLike, self: L.Expression): L.Statement {
        const instance = this.thisName()
        const body = luau.functionBody([], [
            luau.local([instance], [luau.call(this.builtin("setmetatable"), [luau.table([]), self])]),
            luau.callStatement(luau.call(luau.member(self, "__init"), [luau.identifier(instance), vararg()])),
            luau.returns([luau.identifier(instance)]),
        ], true)
        return this.functionStatement(luau.member(self, "new"), node, body, false)
    }

    /** What `this` is called in emitted code. */
    private thisName(): string {
        return this.name("this")
    }

    /** A class method keeps its receiver as a written parameter: `:` supplies
     *  it at the call site, but the declaration spells it out so `super` and
     *  `new` can pass it by hand. */
    private classFunctionBody(func: T.FunctionBody): L.FunctionBody {
        return this.functionBody(func.isMethod ? { ...func, isMethod: false } : func)
    }

    /** `super(...)` / `super.m(...)` — the base class, by the name this file
     *  knows it under. */
    private superClassReference(node: T.BaseNode): L.Expression {
        const superclass = this.classContext?.superclass
        if (!superclass) {
            this.report(node, "'super' is only available inside a class that extends another")
            return luau.nil()
        }
        return this.reference(superclass)
    }

    private functionStatement(
        target: L.Expression,
        node: T.BaseNode & { attributes?: string[] },
        func: L.FunctionBody,
        isMethod: boolean,
        path: string[] = [],
    ): L.FunctionDeclarationStatement {
        const chain = memberChain(target)
        if (!chain) this.report(node, "This function name cannot be written in Luau")
        const [root, ...prefix] = chain ?? ["_"]
        return {
            type: "FunctionDeclarationStatement",
            target: {
                type: "FunctionName",
                base: luau.identifier(root),
                path: [...prefix, ...path].map(luau.identifier),
                ...spanOf(node),
            },
            isMethod,
            func,
            // `@native` and the like are Luau's.
            attributes: this.syntax.has("attributes") ? node.attributes : undefined,
            ...spanOf(node),
        }
    }

    /** `const a = x`, `const { a, b } = x`. In "assign" mode — a module's top
     *  level, where every name is declared up front — nothing is declared,
     *  only assigned. */
    private variableDeclaration(node: T.VariableDeclaration, mode: Mode): L.Statement[] {
        const target = declared(node.name)
        if (!node.init) {
            const names = identifierPatterns(target)
            if (mode === "declare") return [luau.local(names.map(p => this.name(p.name)), [])]
            // `export let x`: the export exists from here on, holding nil.
            const exported = names.filter(p => this.isRewritten(p))
            return exported.length ? [luau.assign(exported.map(p => this.reference(p)), exported.map(() => luau.nil()))] : []
        }
        const straight = this.valuesTakenApart(target, node.init, mode)
        if (straight) return straight
        if (this.needsStatements(node.init)) {
            if (target.type !== "IdentifierPattern") {
                const { at, statements } = this.hoisted(node.init)
                return [...statements, ...this.destructure(target, at, mode)]
            }
            // `local x = a; if x ~= nil then x = x.b end`: the new local itself
            // holds what the chain has so far — unless the value reads a name
            // it would shadow, which Lua's `local x = x.b` still reads.
            if (mode === "declare" && !mentionsName(node.init, target.name)) {
                return this.hoisted(node.init, this.name(target.name)).statements
            }
            const { at, statements } = this.hoisted(node.init)
            return mode === "declare"
                ? [...statements, luau.local([this.name(target.name)], [at])]
                : [luau.doBlock([...statements, luau.assign([this.reference(target)], [at])])]
        }
        const value = this.expression(node.init)
        if (target.type === "IdentifierPattern") {
            return mode === "declare"
                ? [luau.local([this.name(target.name)], [value])]
                : [luau.assign([this.reference(target)], [value])]
        }
        // `const { a, b } = value` reads straight from `value` when it is a plain
        // name; anything else is evaluated once, into a local.
        if (value.type === "Identifier") return this.destructure(target, value, mode)
        const temp = this.names.fresh("ref")
        return [this.from(luau.local([temp], [value]), node.init), ...this.destructure(target, luau.identifier(temp), mode)]
    }

    /** `const [a, b] = [f()]` of a function returning several values, or
     *  `const [a, b] = rest` of a rest parameter left as `...`: Luau's own
     *  `local a, b = f()`, with no array in between. Only for names with no
     *  default; anything more is taken apart from an array as usual. */
    private valuesTakenApart(target: T.IdentifierPattern | T.ObjectPattern | T.ArrayPattern, init: T.Expression, mode: Mode): L.Statement[] | undefined {
        if (target.type !== "ArrayPattern" || target.rest || !target.elements.length) return undefined
        const values = this.isRawRest(init) ? [vararg()]
            : init.type === "ArrayExpression" && init.elements.length === 1 && this.isPackCall(init.elements[0]) ? [this.expression(init.elements[0])]
            : undefined
        if (!values) return undefined
        const names: T.IdentifierPattern[] = []
        for (const element of target.elements) {
            const value = element && declared(element.value)
            if (!element || element.default || value?.type !== "IdentifierPattern") return undefined
            names.push(value)
        }
        if (mode === "declare") return [luau.local(names.map(n => this.name(n.name)), values)]
        return [luau.assign(names.map(n => this.reference(n)), values)]
    }

    private assignment(node: T.AssignmentStatement): L.Statement[] {
        const target = node.target
        // Worked out in front, into a local, where nothing the target is
        // addressed by could be read out of turn: a name, or a field of a
        // name at a name or a literal.
        if (this.needsStatements(node.value) && plainTarget(target)) {
            const { at, statements } = this.hoisted(node.value)
            if (target.type === "ObjectPattern" || target.type === "ArrayPattern") {
                return [luau.doBlock([...statements, ...this.destructure(target, at, "assign")])]
            }
            return [luau.doBlock([...statements, luau.assign([this.expression(target)], [at])])]
        }
        const value = this.expression(node.value)
        if (target.type !== "ObjectPattern" && target.type !== "ArrayPattern") {
            return [luau.assign([this.expression(target)], [value])]
        }
        if (value.type === "Identifier") {
            const statements = this.destructure(target, value, "assign")
            return statements.some(s => s.type === "LocalStatement") ? [luau.doBlock(statements)] : statements
        }
        // The value is read once, into a local, before any target takes its
        // part: `[a, b] = [b, a]` swaps.
        const temp = this.names.fresh("ref")
        return [luau.doBlock([this.from(luau.local([temp], [value]), node.value), ...this.destructure(target, luau.identifier(temp), "assign")])]
    }

    // --------------------------------------------------------
    // Destructuring
    // --------------------------------------------------------

    /** Bind (or assign) every name in `pattern` from `source`, which must be a
     *  plain name so that reading it repeatedly has no side effects.
     *
     *  The reads share one statement, in the pattern's order —
     *  `local a, b = source.a, source.b` — with a temporary standing in for a
     *  nested pattern. Defaults, nested patterns and rest follow it. */
    private destructure(pattern: T.ObjectPattern | T.ArrayPattern, source: L.Identifier, mode: Mode): L.Statement[] {
        /** Computed keys, evaluated before anything is read. */
        const keys: { name: string; value: L.Expression }[] = []
        const reads: { name: string; target: L.Expression; value: L.Expression; temp: boolean }[] = []
        const after: L.Statement[] = []

        const bind = (target: T.BindingTarget, value: L.Expression, fallback: T.Expression | undefined): void => {
            if (target.type === "MemberExpression" || target.type === "IndexExpression") {
                // Only an assignment's: `[t[i], t[j]] = [t[j], t[i]]`.
                const reference = this.expression(target)
                reads.push({ name: "", target: reference, value, temp: false })
                if (fallback) after.push(this.defaultValue(reference, fallback))
                return
            }
            if (target.type === "IdentifierPattern") {
                const name = this.name(target.name)
                const reference = mode === "declare" ? luau.identifier(name) : this.reference(target)
                reads.push({ name, target: reference, value, temp: false })
                if (fallback) after.push(this.defaultValue(reference, fallback))
                return
            }
            const name = this.names.fresh("ref")
            reads.push({ name, target: luau.identifier(name), value, temp: true })
            if (fallback) after.push(this.defaultValue(luau.identifier(name), fallback))
            after.push(...this.destructure(target, luau.identifier(name), mode).map(s => this.from(s, target)))
        }

        if (pattern.type === "ObjectPattern") {
            const taken: L.Expression[] = []
            for (const property of pattern.properties) {
                let key: L.Expression
                if (!property.computed && (property.key.type === "Identifier" || property.key.type === "StringLiteral")) {
                    const name = property.key.type === "Identifier" ? property.key.name : property.key.value
                    key = luau.string(name)
                    bind(property.value, luau.member(source, name), property.default)
                } else {
                    // A computed key is evaluated once; rest needs it again.
                    const name = this.names.fresh("key")
                    keys.push({ name, value: this.expression(property.key as T.Expression) })
                    key = luau.identifier(name)
                    bind(property.value, luau.index(source, key), property.default)
                }
                taken.push(key)
            }
            if (pattern.rest) {
                // `...rest`: a new table of every key the pattern did not name.
                const rest = this.restTarget(pattern.rest, luau.table([]), mode, after)
                const key = this.names.fresh("key")
                const value = this.names.fresh("value")
                const kept = taken.reduce<L.Expression | undefined>((condition, k) => {
                    const differs = luau.binary("~=", luau.identifier(key), k)
                    return condition ? luau.binary("and", condition, differs) : differs
                }, undefined)
                const copy = luau.assign([luau.index(rest.target, luau.identifier(key))], [luau.identifier(value)])
                after.push(luau.genericFor([key, value], [luau.call(this.builtin("pairs"), [source])], kept ? [luau.ifThen(kept, [copy])] : [copy]))
                after.push(...rest.then)
            }
        } else {
            pattern.elements.forEach((element, i) => {
                if (element) bind(element.value, luau.index(source, luau.number(i + 1)), element.default)
            })
            if (pattern.rest) {
                // `...rest`: a new array of the elements after the named ones.
                const elements = luau.call(this.move(), [
                    source, luau.number(pattern.elements.length + 1), luau.unary("#", source), luau.number(1), this.array(luau.table([])),
                ])
                const rest = this.restTarget(pattern.rest, elements, mode, after)
                after.push(...rest.then)
            }
        }

        const out: L.Statement[] = []
        if (keys.length) out.push(luau.local(keys.map(k => k.name), keys.map(k => k.value)))
        if (mode === "declare") {
            if (reads.length) out.push(luau.local(reads.map(r => r.name), reads.map(r => r.value)))
        } else {
            // Assigning: the temporaries are still new locals.
            const temps = reads.filter(r => r.temp)
            const targets = reads.filter(r => !r.temp)
            if (temps.length) out.push(luau.local(temps.map(r => r.name), temps.map(r => r.value)))
            if (targets.length) out.push(luau.assign(targets.map(r => r.target), targets.map(r => r.value)))
        }
        return [...out, ...after]
    }

    /** Where a rest element's new table goes: straight into its name, or into
     *  a temporary that a nested pattern then destructures (`then`). The
     *  statement creating it is pushed onto `after`. */
    private restTarget(
        target: T.BindingTarget,
        initial: L.Expression,
        mode: Mode,
        after: L.Statement[],
    ): { target: L.Expression; then: L.Statement[] } {
        if (target.type === "MemberExpression" || target.type === "IndexExpression") {
            const reference = this.expression(target)
            after.push(luau.assign([reference], [initial]))
            return { target: reference, then: [] }
        }
        if (target.type === "IdentifierPattern") {
            if (mode === "declare") {
                const name = this.name(target.name)
                after.push(luau.local([name], [initial]))
                return { target: luau.identifier(name), then: [] }
            }
            const reference = this.reference(target)
            after.push(luau.assign([reference], [initial]))
            return { target: reference, then: [] }
        }
        const name = this.names.fresh("rest")
        after.push(luau.local([name], [initial]))
        return { target: luau.identifier(name), then: this.destructure(target, luau.identifier(name), mode) }
    }

    /** `if target == nil then target = fallback end` */
    private defaultValue(target: L.Expression, fallback: T.Expression): L.Statement {
        return this.from(luau.ifThen(luau.binary("==", target, luau.nil()), [luau.assign([target], [this.expression(fallback)])]), fallback)
    }

    // --------------------------------------------------------
    // Functions
    // --------------------------------------------------------

    private functionBody(func: T.FunctionBody): L.FunctionBody {
        // A function's `return` is its own, whatever `try` it is written in,
        // and no loop around it is one its `break` can leave.
        const frames = this.tryFrames
        const loops = this.loops
        this.tryFrames = []
        this.loops = []
        try {
            return this.functionBodyIn(func)
        } finally {
            this.tryFrames = frames
            this.loops = loops
        }
    }

    private functionBodyIn(func: T.FunctionBody): L.FunctionBody {
        // `function T:m()` has an injected `self`; Luau's `:` supplies it.
        const params = func.isMethod ? func.params.slice(1) : func.params
        const prelude: L.Statement[] = []
        const names: string[] = []
        for (const p of params) {
            // `...rest: T[]` is Lua's own `{...}`: the function still takes
            // `...`, and the array of it is a local the body reads by name.
            if (p.rest) {
                // Read only where Luau's `...` itself can be read — spread,
                // indexed by a number, counted, taken apart — it stays `...`,
                // and no array is made. Anything else reads the array.
                const binding = this.bindingByDeclaration.get(p)
                if (binding && restStaysVarargs(func.body, binding, this.options.types)) {
                    this.rawRests.add(binding.id)
                    continue
                }
                prelude.push(this.from(luau.local([this.name(p.name)], [this.array(luau.table([{ type: "TableFieldPositional", value: vararg() }]))]), p))
                continue
            }
            const name = p.pattern ? this.names.fresh("arg") : this.name(p.name)
            if (p.default) prelude.push(this.from(this.defaultValue(luau.identifier(name), p.default), p))
            if (p.pattern) prelude.push(...this.destructure(p.pattern, luau.identifier(name), "declare").map(s => this.from(s, p)))
            names.push(name)
        }
        return { ...luau.functionBody(names, [], func.hasVarargs), body: this.block(func.body, prelude) }
    }

    // --------------------------------------------------------
    // Expressions
    // --------------------------------------------------------

    /** Marked with where it was written: the printer starts a line with each
     *  of a table's fields, and an error there is the field's. */
    private expression(node: T.Expression): L.Expression {
        return this.mark(this.expressionOf(node), node)
    }

    private expressionOf(node: T.Expression): L.Expression {
        // `super` is the base class table, and what is read through it is
        // run on this instance: `super(a)` is `Base.__init(this, a)` and
        // `super.m(a)` is `Base.m(this, a)`. Handled before the chain cases,
        // which would otherwise take `super` for an ordinary object.
        if (node.type === "CallExpression") {
            const callee = node.callee
            const through = callee.type === "SuperExpression" ? "__init"
                : callee.type === "MemberExpression" && callee.object.type === "SuperExpression" ? callee.property.name
                : undefined
            if (through !== undefined) {
                return luau.call(luau.member(this.superClassReference(node), through), [
                    luau.identifier(this.thisName()),
                    ...this.arguments(node.arguments),
                ])
            }
        }
        switch (node.type) {
            case "Identifier":
                if (node.name === "scriptArgs" && this.isLanguageGlobal(node)) {
                    this.usesScriptArgs = true
                    return luau.identifier("scriptArgs")
                }
                return this.loweredGlobalValue(node) ?? this.reference(node)
            case "NilLiteral": return luau.nil()
            case "BooleanLiteral": return luau.boolean(node.value)
            case "NumberLiteral": return luau.number(node.value, this.numberRaw(node))
            case "StringLiteral": return luau.string(node.value)
            // Only a recovering parse makes one, and a syntax error stops the build.
            case "ErrorExpression":
                this.report(node, "Syntax error")
                return luau.nil()
            case "InterpolatedStringExpression": return this.interpolatedString(node)

            // An object's method, `{ m() { ... } }`, keeps its `this` as the
            // first parameter written out: a function value has no `:`.
            case "FunctionExpression":
                return luau.functionExpression(this.classFunctionBody(node.func))

            case "TableExpression": return this.tableExpression(node)
            case "ArrayExpression": return this.arrayExpression(node)

            case "BinaryExpression": {
                if (node.operator === "??") return this.nullish(node)
                const left = this.expression(node.left)
                const right = this.expression(node.right)
                // `"key" in t` asks whether `t` holds something there: in
                // Lua a key whose value is nil is a key that is not there.
                if (node.operator === "in") {
                    return luau.parenthesized(luau.binary("~=", luau.index(this.keptToOne(right), this.keptToOne(left)), luau.nil()))
                }
                if (node.operator === "instanceof") {
                    return luau.call(this.helper("instanceof"), [this.keptToOne(left), this.keptToOne(right)])
                }
                // `+` joins strings, as in TypeScript: Luau's `..` where the
                // types say it does, and a function that asks the values
                // where they cannot.
                if (node.operator === "+") {
                    const join = this.options.types?.joins.get(node)
                    if (join === "concat") return luau.binary("..", left, right)
                    if (join === "dynamic") return luau.call(this.helper("add"), [this.keptToOne(left), this.keptToOne(right)])
                }
                // Lua 5.1 has no `//`.
                if (!this.syntax.has("floorDivision") && node.operator === "//") return this.floorDivide(left, right)
                return luau.binary(node.operator, left, right)
            }

            case "UnaryExpression":
                if (node.operator === "typeof") return this.typeofExpression(node)
                return luau.unary(node.operator, this.expression(node.argument))

            case "SuperExpression":
                return this.superClassReference(node)

            case "SpreadElement":
                // Only an argument list and an array literal accept one, and
                // both lower it themselves; the parser produces none elsewhere.
                this.report(node, "'...' can only spread into a call's arguments or an array")
                return luau.nil()

            case "ClassExpression":
                return this.classExpression(node)

            case "CallExpression":
            case "MethodCallExpression":
                return this.callValues(node)

            case "MemberExpression":
            case "IndexExpression": {
                const chain = optionalChain(node)
                if (chain) return this.optionalChainExpression(chain)
                // `string.find` read as a value is whatever the library says
                // `string.find` is — the same function its calls get.
                const global = node.type === "MemberExpression" ? this.loweredGlobalValue(node) : undefined
                if (global) return global
                return this.link(node, this.expression(linkObject(node)))
            }

            case "ParenthesizedExpression":
                return luau.parenthesized(this.expression(node.expression))

            case "ImportExpression":
                return this.importExpression(node)

            // Types only: the value is the expression itself.
            case "TypeAssertionExpression":
            case "SatisfiesExpression":
            case "AsConstExpression":
                return this.expression(node.expression)

            case "IfElseExpression":
                if (!this.syntax.has("ifExpression")) return this.ifElse51(node)
                return {
                    type: "IfElseExpression",
                    clauses: node.clauses.map(c => ({ condition: this.expression(c.condition), body: this.expression(c.body) })),
                    alternate: this.expression(node.alternate),
                    ...spanOf(node),
                }
        }
    }

    /** A call. */
    private callValues(node: T.CallExpression | T.MethodCallExpression): L.Expression {
        const chain = optionalChain(node)
        if (chain) return this.optionalChainExpression(chain)
        // `super(a)` and `super.m(a)` run on this instance; `expression` is
        // what knows that. Taken through the chain below, `super` would be an
        // ordinary object and `super(a)` a call of the base class table.
        if (node.type === "CallExpression" && (node.callee.type === "SuperExpression" ||
            (node.callee.type === "MemberExpression" && node.callee.object.type === "SuperExpression"))) {
            return this.expression(node)
        }
        // A name that is called is not read as a value: `print(x)` is
        // `globalCall`'s to answer, and asking `globalValue` about the
        // `print` in it would emit a runtime nothing then uses.
        const object = linkObject(node)
        if (node.type === "CallExpression" && object.type === "Identifier") {
            return this.link(node, this.reference(object))
        }
        // `bridge.send(x)` is asked of `globalValue` on its way to `globalCall`,
        // which then answers instead: that read is no read of the value.
        const callee = node.type === "CallExpression" && node.callee === object
        const reading = this.readingCallee
        this.readingCallee = callee
        const lowered = this.expression(object)
        this.readingCallee = reading
        return this.link(node, lowered)
    }

    private readingCallee = false

    /** Is `node` a call of a function that returns several values (`() =>
     *  ...[A, B]`)? In a list it hands over all of them. */
    private isPackCall(node: T.Expression): boolean {
        return this.options.types?.packs.has(node) ?? false
    }

    /** A list's items with every call that returns several values written as
     *  the spread of an array of it, `...[f()]`: what `packs` lays out as
     *  Luau's own list of values where the call ends the list, and builds
     *  and spreads anywhere else. */
    private spreadPacks(list: readonly T.Expression[]): T.Expression[] {
        return list.map(item => this.isPackCall(item)
            ? { type: "SpreadElement", argument: { type: "ArrayExpression", elements: [item], ...spanOf(item) }, ...spanOf(item) } as T.SpreadElement
            : item)
    }

    /** A call is one value in tilua, and Luau would hand on every value one
     *  returns in the last place of an argument list or a `return`: it is
     *  kept to one there, `f((g()))`. Every value is taken only where the
     *  program asks for them, as an array's last element: `[g()]`. */
    private keptToOne(value: L.Expression): L.Expression {
        return expandsToMany(value) && !this.marked.has(value) ? luau.parenthesized(value) : value
    }

    /** Is this `scriptArgs` the language's own, not a name the file declared? */
    private isLanguageGlobal(node: T.Identifier): boolean {
        const id = this.bindingIdOf(node)
        return id === undefined || this.scopes.bindings.get(id)?.kind === "global"
    }

    /** A call's arguments. `f(a, ...xs)` is Lua's own last-value expansion,
     *  `f(a, table.unpack(xs))`; a spread anywhere else cannot be, since only
     *  the last value of a list expands, so the whole list is built as an
     *  array first and that is what expands. A call written last is one
     *  value — see `keptToOne`. */
    private arguments(written: readonly T.Expression[]): L.Expression[] {
        const { items: list, many } = packs(this.spreadPacks(written), e => this.isPackCall(e))
        const spreads = list.filter(a => a.type === "SpreadElement")
        if (!spreads.length) {
            const lowered = list.map(a => this.expression(a))
            const last = list.length - 1
            return lowered.length && !many.has(list[last])
                ? [...lowered.slice(0, -1), this.keptToOne(lowered[last])]
                : lowered
        }
        const last = list[list.length - 1]
        const unpack = (value: L.Expression): L.Expression =>
            this.mark(luau.call(this.helper("unpack"), [value]), spreads.length === 1 && last.type === "SpreadElement" ? last : list[0])
        if (spreads.length === 1 && last.type === "SpreadElement") {
            // A tuple's places are known: every one of them, `nil` or not.
            const held = this.options.types?.typeOf.get(last.argument)
            const places = held?.kind === "tuple" && !held.rest && !held.elements.some(e => e.kind === "spread") ? held.elements.length : undefined
            if (this.isRawRest(last.argument)) return [...list.slice(0, -1).map(a => this.expression(a)), vararg()]
            const value = this.expression(last.argument)
            return [...list.slice(0, -1).map(a => this.expression(a)),
                places === undefined ? unpack(value) : this.mark(luau.call(this.helper("unpack"), [value, luau.number(1), luau.number(places)]), last)]
        }
        return [unpack(this.arrayExpression({
            type: "ArrayExpression", elements: [...list], ...spanOf(list[0]),
        } as T.ArrayExpression))]
    }

    /** One link of an access chain, read from `object`. */
    private link(node: Link, object: L.Expression): L.Expression {
        switch (node.type) {
            case "MemberExpression": {
                // `xs.length`, `text.length`: Luau counts with `#`. A rest
                // parameter left as `...` is counted by `select`.
                if (this.options.types?.lengths.has(node) && this.isRawRest(node.object)) return selectCount(this.builtin("select"))
                if (this.options.types?.lengths.has(node)) return luau.unary("#", object)
                // `names.filter` read as a value: no Lua array has one, so it
                // is the function the method really is, taking its `self`
                // first as it always does.
                const source = this.options.types?.methodReads.get(node)
                const lowered = source && this.loweredMethod(node.property.name, source, node.object, [], node.property, node)
                if (lowered) {
                    const forwarded = luau.call(calleePath(lowered.callee), [...lowered.prepend, vararg()])
                    return luau.functionExpression(luau.functionBody(lowered.passReceiver ? [] : ["_"], [luau.returns([forwarded])], true))
                }
                return luau.member(object, node.property.name)
            }
            case "IndexExpression":
                if (this.isRawRest(node.object)) {
                    return luau.parenthesized(luau.call(this.builtin("select"), [this.expression(node.index), vararg()]))
                }
                return luau.index(object, this.expression(node.index))
            case "CallExpression": {
                const required = this.options.module?.required?.(node)
                if (required) return required
                const method = this.methodCalled(node)
                if (method) return method
                const lowered = this.loweredGlobalCall(node)
                const args = this.arguments(node.arguments)
                if (!lowered) return luau.call(object, args)
                return luau.call(calleePath(lowered.callee), [...lowered.prepend, ...args])
            }
            case "MethodCallExpression": {
                const lowered = this.loweredMethodCall(node)
                const args = this.arguments(node.arguments)
                if (lowered) {
                    return luau.call(calleePath(lowered.callee), [
                        ...lowered.prepend,
                        ...(lowered.passReceiver ? [object] : []),
                        ...args,
                    ])
                }
                if (!luau.isLuauName(node.method.name)) {
                    return this.keywordMethodCall(object, node.method.name, args)
                }
                return luau.methodCall(object, node.method.name, args)
            }
        }
    }

    /** `t:end(x)`, which Luau cannot write: `t["end"](t, x)`. A receiver that
     *  is more than a name goes through a function, so it is read once. */
    private keywordMethodCall(object: L.Expression, method: string, args: L.Expression[]): L.Expression {
        if (object.type === "Identifier") return luau.call(luau.member(object, method), [object, ...args])
        const self = luau.identifier("self")
        const call = luau.call(luau.member(self, method), [self, vararg()])
        const through = luau.functionExpression(luau.functionBody(["self"], [luau.returns([call])], true))
        return luau.call(luau.parenthesized(through), [object, ...args])
    }

    /** `names.filter(names, f)`: a method of the value's metatable, read with
     *  `.` and handed its `self` as the first argument. Written as a call of
     *  the function the method really is — `array.filter(names, f)` — where
     *  whoever declared the metatable says so; `undefined` leaves an ordinary
     *  call, which is right for a string's Lua methods (`text.upper(text)`
     *  reaches Lua's own `string.upper`). */
    private methodCalled(node: T.CallExpression): L.Expression | undefined {
        const callee = node.callee
        if (callee.type !== "MemberExpression") return undefined
        const source = this.options.types?.methodReads.get(callee)
        if (!source) return undefined
        // The receiver has to be written out first, as itself: a spread
        // there, or one in the middle that packs the list, is called as it is.
        const spreads = node.arguments.map((a, i) => (a.type === "SpreadElement" ? i : -1)).filter(i => i >= 0)
        if (!node.arguments.length || spreads.includes(0) ||
            spreads.some(i => i !== node.arguments.length - 1)) return undefined
        const lowered = this.loweredMethod(callee.property.name, source, callee.object, node.arguments.slice(1), callee.property, node)
        if (!lowered) return undefined
        const [self, ...rest] = this.arguments(node.arguments)
        return luau.call(calleePath(lowered.callee), [...lowered.prepend, ...(lowered.passReceiver ? [self] : []), ...rest])
    }

    // --------------------------------------------------------
    // Optional chains
    // --------------------------------------------------------
    //
    // `a?.b.c` is nil when `a` is, and then neither `.b` nor `.c` runs. Each
    // `?.` tests what the chain holds so far, once: the value is kept in a
    // local rather than read again.

    /** The links of a chain from `?.` onwards, split into segments that each
     *  start at a `?.` / `?:`. */
    private segments(chain: Chain): Link[][] {
        const out: Link[][] = []
        for (const link of chain.links) {
            if ((link as { optional?: boolean }).optional || !out.length) out.push([link])
            else out[out.length - 1].push(link)
        }
        return out
    }

    /** A statement that reads `segment`, marked with the line its `?.` is
     *  on: a link's own span starts where the whole chain does. */
    private atSegment<S extends L.Statement>(statement: S, segment: Link[]): S {
        const [link] = segment
        const line = link.type === "MemberExpression" ? link.property.line.start
            : link.type === "MethodCallExpression" ? link.method.line.start
            : link.type === "IndexExpression" ? link.index.line.start
            : link.callee.line.end
        return this.markLines(statement, line, segment[segment.length - 1].line.end)
    }

    private applySegment(segment: Link[], object: L.Expression): L.Expression {
        return segment.reduce((value, link) => this.link(link, value), object)
    }

    /** `a?.b:m()` as a statement:
     *  `do local ref = a if ref ~= nil then ref.b:m() end end` */
    private optionalCallStatement(chain: Chain): L.Statement {
        const segments = this.segments(chain)
        const base = this.expression(chain.base)
        // A name is only read, so a single test can use it as it is.
        const ref = base.type === "Identifier" && segments.length === 1 ? base.name : this.names.fresh("ref")
        const at = luau.identifier(ref)

        const nest = (i: number): L.Statement[] => {
            const value = this.applySegment(segments[i], at)
            if (i === segments.length - 1) {
                return [this.atSegment(luau.callStatement(value as L.CallExpression | L.MethodCallExpression), segments[i])]
            }
            return [this.atSegment(luau.assign([at], [value]), segments[i]), luau.ifThen(luau.binary("~=", at, luau.nil()), nest(i + 1))]
        }
        const test = luau.ifThen(luau.binary("~=", at, luau.nil()), nest(0))
        if (base.type === "Identifier" && base.name === ref) return test
        return luau.doBlock([luau.local([ref], [base]), test])
    }

    /** `a?.b` as a value. The one-test form on a name is an `if` expression;
     *  anything else runs in a function, so every link is evaluated at most
     *  once and in order. */
    private optionalChainExpression(chain: Chain): L.Expression {
        const segments = this.segments(chain)
        const base = this.expression(chain.base)
        const last = chain.links[chain.links.length - 1]
        // An `if` expression gives one value; a call may give more, as it
        // would without the `?`.
        // Lua 5.1 has no `if` expression, and `a and b or nil` would lose a
        // `false`: there the function below is the only form.
        if (this.syntax.has("ifExpression") && base.type === "Identifier" && segments.length === 1 && last.type !== "CallExpression" && last.type !== "MethodCallExpression") {
            return {
                type: "IfElseExpression",
                clauses: [{ condition: luau.binary("==", base, luau.nil()), body: luau.nil() }],
                alternate: this.applySegment(segments[0], base),
                line: base.line,
                column: base.column,
            }
        }

        const ref = this.names.fresh("ref")
        const at = luau.identifier(ref)
        const statements: L.Statement[] = [luau.local([ref], [base])]
        segments.forEach((segment, i) => {
            statements.push(luau.ifThen(luau.binary("==", at, luau.nil()), [luau.returns([luau.nil()])]))
            const value = this.applySegment(segment, at)
            statements.push(this.atSegment(i === segments.length - 1 ? luau.returns([value]) : luau.assign([at], [value]), segment))
        })
        const passesVarargs = statements.some(usesVararg)
        const func = luau.functionExpression(luau.functionBody([], statements, passesVarargs))
        return luau.call(luau.parenthesized(func), passesVarargs ? [vararg()] : [])
    }

    // A value worked out by statements
    //
    // As a value, a chain or `??` that cannot be one `if` expression runs in
    // a function made and called on the spot: a closure each time it is read.
    // Where a statement takes the value whole — a `const`, an assignment, a
    // `return`, an `if`'s condition — it is worked out by statements in front
    // of it instead, into a local, and the statement reads the local.

    /** Would `node` as a value be a function called on the spot? */
    private needsStatements(node: T.Expression): boolean {
        const inner = unwrapped(node)
        const chain = optionalChain(inner)
        if (chain) return !this.chainIsExpression(chain)
        if (inner.type === "BinaryExpression" && inner.operator === "??") {
            return !(this.syntax.has("ifExpression") && unwrapped(inner.left).type === "Identifier")
                || this.needsStatements(inner.right)
        }
        return false
    }

    /** Can `chain` be one `if` expression? (`optionalChainExpression`) */
    private chainIsExpression(chain: Chain): boolean {
        const last = chain.links[chain.links.length - 1]
        return this.syntax.has("ifExpression") && unwrapped(chain.base).type === "Identifier"
            && this.segments(chain).length === 1 && last.type !== "CallExpression" && last.type !== "MethodCallExpression"
    }

    /** Statements that leave `node`'s value in `at`, the first of them
     *  always `at = ...`. Each link of a chain and each side of a `??` is
     *  read at most once and in order, as in the function form. */
    private into(at: L.Identifier, node: T.Expression): L.Statement[] {
        const inner = unwrapped(node)
        const chain = optionalChain(inner)
        if (chain) {
            const segments = this.segments(chain)
            const nest = (i: number): L.Statement[] => [
                this.atSegment(luau.assign([at], [this.applySegment(segments[i], at)]), segments[i]),
                ...(i + 1 < segments.length ? [luau.ifThen(luau.binary("~=", at, luau.nil()), nest(i + 1))] : []),
            ]
            const base = this.into(at, chain.base)
            return [...base, luau.ifThen(luau.binary("~=", at, luau.nil()), nest(0))]
        }
        if (inner.type === "BinaryExpression" && inner.operator === "??") {
            const left = this.into(at, inner.left)
            return [...left, luau.ifThen(luau.binary("==", at, luau.nil()), this.into(at, inner.right))]
        }
        return [luau.assign([at], [this.expression(node)])]
    }

    /** `node` worked out into a new local, named `name` or a fresh one:
     *  `local ref = a; if ref ~= nil then ref = ref.b end`. */
    private hoisted(node: T.Expression, name = this.names.fresh("ref")): { at: L.Identifier; statements: L.Statement[] } {
        const at = luau.identifier(name)
        const [first, ...rest] = this.into(at, node)
        const value = (first as L.AssignmentStatement).values[0]
        return { at, statements: [luau.local([name], [value]), ...rest] }
    }

    /** An `if`, with a condition that needs statements worked out in front
     *  of its clause. An `elseif` has no room in front of it: from there on
     *  the clauses go under an `else`. */
    private ifStatement(node: T.IfStatement): L.Statement[] {
        const from = (start: number): L.Statement[] => {
            const clauses: L.IfClause[] = []
            let prelude: L.Statement[] = []
            let alternate: L.Block | undefined
            for (let i = start; i < node.clauses.length && !alternate; i++) {
                const clause = node.clauses[i]
                let condition: L.Expression
                if (this.needsStatements(clause.condition)) {
                    if (clauses.length) {
                        alternate = luau.block(from(i))
                        break
                    }
                    const hoisted = this.hoisted(clause.condition)
                    prelude = hoisted.statements
                    condition = hoisted.at
                } else {
                    condition = this.expression(clause.condition)
                }
                clauses.push(this.mark({ type: "IfClause", condition, body: this.block(clause.body), ...spanOf(clause) }, clause))
            }
            if (!alternate && node.alternate) alternate = this.block(node.alternate)
            const statement: L.IfStatement = { type: "IfStatement", clauses, alternate, ...spanOf(node) }
            return prelude.length ? [luau.doBlock([...prelude, statement])] : [statement]
        }
        return from(0)
    }

    /** `a ?? b`: `a`, or `b` where `a` is nil — read only then. A `false`
     *  stays, which is what sets it apart from `a or b`. A name is tested
     *  in place; anything else is read once, into a local. */
    private nullish(node: T.BinaryExpression): L.Expression {
        const left = this.keptToOne(this.expression(node.left))
        const right = this.keptToOne(this.expression(node.right))
        if (this.syntax.has("ifExpression") && left.type === "Identifier") {
            return {
                type: "IfElseExpression",
                clauses: [{ condition: luau.binary("~=", left, luau.nil()), body: left }],
                alternate: right,
                line: left.line,
                column: left.column,
            }
        }
        const ref = this.names.fresh("value")
        const at = luau.identifier(ref)
        const statements: L.Statement[] = [
            luau.local([ref], [left]),
            luau.ifThen(luau.binary("~=", at, luau.nil()), [luau.returns([at])]),
            luau.returns([right]),
        ]
        const passesVarargs = statements.some(usesVararg)
        const func = luau.functionExpression(luau.functionBody([], statements, passesVarargs))
        return luau.call(luau.parenthesized(func), passesVarargs ? [vararg()] : [])
    }

    /** `` `${a} any` `` -> `("%s any"):format(tostring(a))` */
    private interpolatedString(node: T.InterpolatedStringExpression): L.Expression {
        let format = ""
        let text = ""
        const args: L.Expression[] = []
        for (const part of node.parts) {
            if (part.kind === "string") {
                format += part.value.replace(/%/g, "%%")
                text += part.value
            } else {
                format += "%s"
                args.push(luau.call(this.builtin("tostring"), [this.expression(part.expression)]))
            }
        }
        if (!args.length) return luau.string(text)
        return luau.methodCall(luau.parenthesized(luau.string(format)), "format", args)
    }

    /** `t ??= v`: `if t == nil then t = v end`, which no Luau has an
     *  operator for. `v` is read only where `t` is nil. As in `a += b` for
     *  Lua 5.1, what addresses the target is read once: an object or key
     *  that is not a plain name goes into a local first. */
    private nullishAssignment(node: T.CompoundAssignmentStatement): L.Statement[] {
        const { before, target } = this.targetOnce(node.target)
        const statement = luau.ifThen(luau.binary("==", target, luau.nil()), [luau.assign([target], [this.expression(node.value)])])
        return before.length ? [luau.doBlock([...before, statement])] : [statement]
    }

    /** `t += v` where only the values can say whether it joins or adds:
     *  `t = tilua_add(t, v)`, with what addresses `t` read once. */
    private dynamicAddition(node: T.CompoundAssignmentStatement): L.Statement[] {
        const { before, target } = this.targetOnce(node.target)
        const statement = luau.assign([target], [luau.call(this.helper("add"), [target, this.keptToOne(this.expression(node.value))])])
        return before.length ? [luau.doBlock([...before, statement])] : [statement]
    }

    /** An assignment's target, as an expression that may be read and written
     *  freely: an object or key that is not a plain name goes into a local
     *  first, so that `t[next()]` advances once. */
    private targetOnce(node: T.Expression): { before: L.Statement[]; target: L.Expression } {
        const before: L.Statement[] = []
        const once = (expression: L.Expression, name: string): L.Expression => {
            if (expression.type === "Identifier" || expression.type === "StringLiteral" || expression.type === "NumberLiteral") return expression
            const local = this.names.fresh(name)
            before.push(luau.local([local], [expression]))
            return luau.identifier(local)
        }
        let target: L.Expression
        if (node.type === "MemberExpression") {
            target = luau.member(once(this.expression(node.object), "target"), node.property.name)
        } else if (node.type === "IndexExpression") {
            const object = once(this.expression(node.object), "target")
            target = luau.index(object, once(this.expression(node.index), "key"))
        } else {
            target = this.expression(node)
        }
        return { before, target }
    }

    /** `a += b` for Lua 5.1, which has no compound assignment: `a = a + b`.
     *
     *  The target has to be read and written, and writing it out twice would
     *  evaluate whatever addresses it twice — `t[next()] += 1` would advance
     *  twice and add to the wrong slot. So anything but a plain name has its
     *  object and key taken into locals first, and both halves use those. */
    private compoundAssignment51(node: T.CompoundAssignmentStatement, written: string = node.operator): L.Statement[] {
        // `..=` is `..`, `+=` is `+`: the operator without its `=`.
        const operator = written.slice(0, -1)
        const before: L.Statement[] = []

        // The target, as an expression that may be read and written freely.
        let target: L.Expression
        if (node.target.type === "MemberExpression" || node.target.type === "IndexExpression") {
            const object = this.expression(node.target.object)
            const key = node.target.type === "IndexExpression" ? node.target.index : undefined
            // `this.n += 1`: a name and a fixed key read the same each time.
            if (object.type === "Identifier" && (key === undefined || key.type === "StringLiteral" || key.type === "NumberLiteral")) {
                target = key === undefined
                    ? luau.member(object, (node.target as T.MemberExpression).property.name)
                    : luau.index(object, this.expression(key))
            } else {
                const objectName = this.names.fresh("target")
                before.push(luau.local([objectName], [object]))
                if (node.target.type === "MemberExpression") {
                    target = luau.member(luau.identifier(objectName), node.target.property.name)
                } else {
                    const keyName = this.names.fresh("key")
                    before.push(luau.local([keyName], [this.expression(node.target.index)]))
                    target = luau.index(luau.identifier(objectName), luau.identifier(keyName))
                }
            }
        } else {
            target = this.expression(node.target)
        }

        const value = this.expression(node.value)
        const combined = operator === "//"
            ? this.floorDivide(target, value)
            : luau.binary(operator as L.BinaryExpression["operator"], target, luau.parenthesized(value))
        const statement = luau.assign([target], [combined])
        return before.length ? [luau.doBlock([...before, statement])] : [statement]
    }

    /** A loop body for Lua 5.1, which has neither `continue` nor the `goto`
     *  every other Lua lowers it to.
     *
     *  `repeat ... until true` runs its body exactly once, so a `break` inside
     *  it abandons the rest of the body and lands back in the enclosing loop —
     *  which is what `continue` means. The catch is that a *real* `break` in
     *  the same body would now leave only that inner `repeat`, so when the
     *  body has one it sets a flag that the loop checks once the `repeat` is
     *  done, and breaks for real there. A body with no `continue` is left
     *  exactly as it was. */
    private loopBody51(body: L.Block): L.Block {
        if (this.syntax.has("continue") || !hasOwnJump(body.statements, "ContinueStatement")) return body
        const flag = hasOwnJump(body.statements, "BreakStatement") ? this.names.fresh("broke") : undefined
        const once = luau.repeatUntil(rewriteOwnJumps(body.statements, flag), luau.boolean(true))
        if (!flag) return luau.block([once])
        return luau.block([
            luau.local([flag], [luau.boolean(false)]),
            once,
            luau.ifThen(luau.identifier(flag), [luau.breakStatement()]),
        ])
    }

    /** `if c then a else b` as an expression, for Lua 5.1, which has none.
     *
     *  `c and a or b` is the usual stand-in, but it is wrong whenever `a` can
     *  be `false` or `nil`: it then yields `b` even though `c` held. So it is
     *  only used where every branch is written as a value that can be neither,
     *  and anything else becomes a call — one closure, but always the branch
     *  that was written. */
    private ifElse51(node: T.IfElseExpression): L.Expression {
        const clauses = node.clauses.map(c => ({
            condition: this.expression(c.condition),
            body: this.expression(c.body),
        }))
        const alternate = this.expression(node.alternate)

        if (clauses.every(c => alwaysTruthy(c.body))) {
            // Right to left, so `a ? b : c ? d : e` nests as it reads.
            let result = alternate
            for (let i = clauses.length - 1; i >= 0; i--) {
                const { condition, body } = clauses[i]
                // Marked by what each half spans, so the next branch can tell
                // it starts a line below the one before.
                const start = node.clauses[i].condition.line.start
                const held = this.markLines(luau.binary("and", condition, body), start, node.clauses[i].body.line.end)
                result = this.markLines(luau.binary("or", held, result), start, node.alternate.line.end)
            }
            return luau.parenthesized(result)
        }

        const statement: L.IfStatement = {
            type: "IfStatement",
            clauses: clauses.map(c => ({
                type: "IfClause" as const,
                condition: c.condition,
                body: luau.block([luau.returns([c.body])]),
                ...spanOf(node),
            })),
            alternate: luau.block([luau.returns([alternate])]),
            ...spanOf(node),
        }
        const passesVarargs = usesVararg(statement)
        return luau.call(
            luau.parenthesized(luau.functionExpression(luau.functionBody([], [statement], passesVarargs))),
            passesVarargs ? [vararg()] : [],
        )
    }

    /** How a number is written out. Luau takes what was written; Lua 5.1 has
     *  neither digit separators nor binary literals, so `1_000_000` loses its
     *  underscores and `0b1010` becomes the decimal it means. A hex literal
     *  keeps its base — 5.1 reads those. */
    private numberRaw(node: T.NumberLiteral): string {
        if (this.syntax.has("numberLiterals")) return node.raw
        if (/^0[bB]/.test(node.raw)) return String(node.value)
        return node.raw.replace(/_/g, "")
    }

    /** `a // b` for Lua 5.1, which has no floor-division operator. */
    private floorDivide(left: L.Expression, right: L.Expression): L.Expression {
        return luau.call(
            luau.member(this.builtin("math"), "floor"),
            [luau.binary("/", left, luau.parenthesized(right))],
        )
    }

    /** `{ a: 1, b, [k]: v }`. A spread splits the literal into parts that
     *  `assign` copies into one table in order, so a later key still wins. */
    private tableExpression(node: T.TableExpression): L.Expression {
        const parts: L.Expression[] = []
        let current: L.TableField[] = []
        for (const f of node.fields) {
            switch (f.type) {
                case "TableFieldNamed": {
                    const key = f.key.type === "Identifier" ? f.key.name : f.key.value
                    current.push(luau.field(key, this.expression(f.value)))
                    break
                }
                case "TableFieldShorthand":
                    current.push(luau.field(f.name.name, this.reference(f.name)))
                    break
                case "TableFieldComputed":
                    current.push({ type: "TableFieldComputed", key: this.expression(f.key), value: this.expression(f.value) })
                    break
                case "TableFieldSpread":
                    if (current.length) parts.push(luau.table(current))
                    current = []
                    parts.push(this.expression(f.argument))
                    break
                case "TableFieldAccessor":
                    // Kept apart: the object's metatable runs them.
                    break
            }
        }
        let made: L.Expression
        if (parts.length === 0) made = luau.table(current)
        else {
            if (current.length) parts.push(luau.table(current))
            made = luau.call(this.helper("assign"), [luau.table([]), ...parts])
        }
        // `{ get name() { ... }, set name(v) { ... } }`: Lua has no
        // accessors, so the object's metatable reads and writes through them.
        const accessors = node.fields.filter((f): f is Extract<T.TableField, { type: "TableFieldAccessor" }> => f.type === "TableFieldAccessor")
        if (!accessors.length) return made
        const table = (kind: "get" | "set"): L.Expression => luau.table(accessors.filter(f => f.kind === kind).map(f =>
            luau.field(f.key.type === "Identifier" ? f.key.name : f.key.value, luau.functionExpression(this.classFunctionBody(f.func)))))
        return luau.call(this.helper("accessors"), [made, table("get"), table("set")])
    }

    /** `[1, ...xs, 2]`. Without a spread it is a Luau sequence; with one, the
     *  runs of plain elements and the spread arrays are joined by `concat`. */
    private arrayExpression(node: T.ArrayExpression): L.Expression {
        const { items: elements, many } = packs(this.spreadPacks(node.elements), e => this.isPackCall(e))
        // `[a, ...rest]` with `rest` left as `...`: Luau's `{ a, ... }`.
        const end = elements[elements.length - 1]
        if (end?.type === "SpreadElement" && this.isRawRest(end.argument) && !elements.slice(0, -1).some(e => e.type === "SpreadElement")) {
            return this.array(luau.table([
                ...elements.slice(0, -1).map(e => ({ type: "TableFieldPositional" as const, value: this.expression(e) })),
                { type: "TableFieldPositional" as const, value: vararg() },
            ]))
        }
        // A call that returns several values hands over all of them, `[f()]`;
        // any other call is one value, as its type says, even where Luau
        // would take every value it returns.
        if (!elements.some(e => e.type === "SpreadElement")) {
            return this.array(luau.table(elements.map((e, i) => {
                const value = this.expression(e as T.Expression)
                return { type: "TableFieldPositional", value: i < elements.length - 1 || !isCall(e) || many.has(e) ? value : this.keptToOne(value) }
            })))
        }
        const parts: L.Expression[] = []
        let current: T.Expression[] = []
        const flush = (last: boolean): void => {
            if (!current.length) return
            // Only a sequence's last value expands to several; in a run that
            // a spread follows, a call is kept to one value.
            parts.push(luau.table(current.map((e, i) => {
                const value = this.expression(e)
                return { type: "TableFieldPositional", value: i < current.length - 1 || !isCall(e) || (last && many.has(e)) ? value : this.keptToOne(value) }
            })))
            current = []
        }
        for (const element of elements) {
            if (element.type === "SpreadElement") {
                flush(false)
                parts.push(this.expression(element.argument))
            } else {
                current.push(element)
            }
        }
        flush(true)
        return luau.call(this.helper("concat"), parts)
    }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

type Link = T.MemberExpression | T.IndexExpression | T.CallExpression | T.MethodCallExpression

/** `...[a, b]` is the Luau pack `a, b`: a spread array literal is written out
 *  as its values, not built and unpacked. A call last in the literal takes
 *  every value it answers, as it would in the array; Luau only does that for
 *  the last value of a list, so that call is in `many` when it ends up last,
 *  and stays a spread of its own one-element array anywhere else. */
function packs(list: readonly T.Expression[], several: (e: T.Expression) => boolean): { items: T.Expression[]; many: Set<T.Expression> } {
    const items: T.Expression[] = []
    const many = new Set<T.Expression>()
    const add = (elements: readonly T.Expression[]): void => {
        for (const element of elements) {
            if (element.type === "SpreadElement" && element.argument.type === "ArrayExpression") {
                const inner = element.argument.elements
                add(inner)
                const last = inner[inner.length - 1]
                if (last && several(last)) many.add(last)
            } else {
                items.push(element)
            }
        }
    }
    add(list)
    items.forEach((item, i) => {
        if (!many.has(item) || i === items.length - 1) return
        many.delete(item)
        items[i] = { type: "SpreadElement", argument: { type: "ArrayExpression", elements: [item], ...spanOf(item) }, ...spanOf(item) } as T.SpreadElement
    })
    return { items, many }
}

/** An optional chain: the expression under its first `?.` / `?:`, and the
 *  links read from it, innermost first. */
interface Chain {
    base: T.Expression
    links: Link[]
}

function isLink(node: T.Expression): node is Link {
    return node.type === "MemberExpression" || node.type === "IndexExpression"
        || node.type === "CallExpression" || node.type === "MethodCallExpression"
}

function linkObject(node: Link): T.Expression {
    return node.type === "CallExpression" ? node.callee : node.object
}

/** The chain `node` ends, when a `?.` or `?:` is in it. Parentheses end a
 *  chain: `(a?.b).c` reads `.c` from whatever `(a?.b)` gave. */
function optionalChain(node: T.Expression): Chain | undefined {
    const spine: Link[] = []
    for (let e: T.Expression = node; isLink(e); e = linkObject(e)) spine.unshift(e)
    const first = spine.findIndex(link => (link as { optional?: boolean }).optional)
    if (first < 0) return undefined
    return { base: linkObject(spine[first]), links: spine.slice(first) }
}

/** Standard globals whose iteration hands out each item as an array of the
 *  values Lua's own function hands over (`nativeLoop`). */
const NATIVE_ITERATORS: ReadonlySet<string> = new Set(["pairs", "ipairs", "string.gmatch"])

/** `node` without the parentheses around it. */
function unwrapped(node: T.Expression): T.Expression {
    while (node.type === "ParenthesizedExpression") node = node.expression
    return node
}

/** Is there a name `name` anywhere in `node`? A field of that name counts
 *  too: the answer may be yes where it need not be, never no where it is. */
function mentionsName(node: T.BaseNode, name: string): boolean {
    const walk = (value: unknown): boolean => {
        if (!value || typeof value !== "object") return false
        if (Array.isArray(value)) return value.some(walk)
        const record = value as { type?: unknown; name?: unknown }
        if ((record.type === "Identifier" || record.type === "IdentifierPattern") && record.name === name) return true
        return Object.entries(value).some(([key, child]) => key !== "line" && key !== "column" && walk(child))
    }
    return walk(node)
}

/** An assignment target addressed by nothing a value worked out before it
 *  could read out of turn: a name, a pattern, or `t.k` / `t[k]` / `t[1]`
 *  on a name. */
function plainTarget(target: T.AssignmentStatement["target"]): boolean {
    const plain = (e: T.Expression): boolean => {
        const inner = unwrapped(e)
        return inner.type === "Identifier" || inner.type === "StringLiteral" || inner.type === "NumberLiteral"
    }
    if (target.type === "Identifier" || target.type === "ObjectPattern" || target.type === "ArrayPattern") return true
    if (target.type === "MemberExpression") return !target.optional && plain(target.object)
    if (target.type === "IndexExpression") return plain(target.object) && plain(target.index)
    return false
}

/** Does `node` read `...` outside any function of its own? */
type Jump = "return" | "break" | "continue"

/** A `try` being lowered: each way out of it, by kind and label, with the
 *  code its function returns for it — `1` for a `return`, the rest in the
 *  order they are met. */
interface TryFrame {
    exits: Map<string, { kind: Jump; label?: string; code: number }>
    returnsValue: boolean
    /** A `return` of other than one value: all the `pcall` answers are kept. */
    returnsMany: boolean
}

/** A loop being lowered: its label, how many `try`s it is inside, the flags
 *  a `break` or `continue` of it from a loop inside it raises, and the loops
 *  around it a jump from inside it leaves. */
interface LoopFrame {
    label?: string
    tryDepth: number
    breakFlag?: string
    continueFlag?: string
    leaving: Set<LoopFrame>
}

const LOOPS: ReadonlySet<string> = new Set(["WhileStatement", "RepeatStatement", "NumericForStatement", "GenericForStatement"])

function usesVararg(node: unknown): boolean {
    if (Array.isArray(node)) return node.some(usesVararg)
    if (!node || typeof node !== "object") return false
    const record = node as Record<string, unknown>
    if (record.type === "VarargExpression") return true
    if (record.type === "FunctionExpression" || record.type === "LocalFunctionStatement" || record.type === "FunctionStatement") return false
    return Object.values(record).some(usesVararg)
}

/** `tilua_array.filter` as an expression: a name, then a member per dot.
 *  Anything else a library answers with — `tilua_schema["object"]` — is
 *  parsed, so what it reads is seen as read (`SharedRuntime.shake`). */
function calleePath(path: string): L.Expression {
    if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(path)) return parseExpressionFromSource(path)
    const [head, ...rest] = path.split(".")
    return rest.reduce<L.Expression>((value, name) => luau.member(value, name), luau.identifier(head))
}

function spanOf(node: T.BaseNode): L.BaseNode {
    return { line: node.line, column: node.column }
}

/** Can the rest parameter `binding` of a function with `body` stay Luau's
 *  `...`, with no array made of it? Only if every read of it is one Luau's
 *  `...` does itself, in the function's own body (an inner function has no
 *  `...` of the outer one):
 *  - spread, `f(...rest)`, `[...rest]`, `return ...rest`;
 *  - indexed by a number written out, `rest[1]` (`select(1, ...)`), and not
 *    assigned to;
 *  - counted, `rest.length` (`select("#", ...)`);
 *  - taken apart into names, `const [a, b] = rest` (`local a, b = ...`). */
function restStaysVarargs(body: T.Block, binding: { references: readonly T.Identifier[] }, types: TypeAnalysis | undefined): boolean {
    const references = new Set<object>(binding.references)
    if (!references.size) return true
    const found = new Set<object>()
    let ok = true
    const visit = (node: unknown, parent: unknown, grand: unknown): void => {
        if (!ok || !node || typeof node !== "object") return
        if (Array.isArray(node)) {
            for (const item of node) visit(item, parent, grand)
            return
        }
        const record = node as { type?: string }
        if (references.has(node)) {
            found.add(node)
            if (!readAsVarargs(node as T.Identifier, parent as { type?: string } | undefined, grand as { type?: string } | undefined, types)) ok = false
            return
        }
        // An inner function's `...` is its own.
        if (record.type === "FunctionBody" || record.type === "ClassDeclaration" || record.type === "ClassExpression") {
            if (binding.references.some(r => contains(node, r))) ok = false
            return
        }
        for (const [key, child] of Object.entries(node)) {
            if (key === "line" || key === "column") continue
            visit(child, node, parent)
        }
    }
    visit(body, undefined, undefined)
    // A read the walk did not reach (a default, a type) is no read of `...`.
    return ok && found.size === references.size
}

function readAsVarargs(
    node: T.Identifier, parent: { type?: string } | undefined, grand: { type?: string } | undefined, types: TypeAnalysis | undefined,
): boolean {
    if (!parent) return false
    const written = (target: unknown): boolean =>
        (grand?.type === "AssignmentStatement" || grand?.type === "CompoundAssignmentStatement") && (grand as { target: unknown }).target === target
        || grand?.type === "ArrayPatternElement" || grand?.type === "ObjectPatternProperty"
    switch (parent.type) {
        case "SpreadElement":
            return (parent as T.SpreadElement).argument === node
        case "IndexExpression": {
            const index = parent as T.IndexExpression
            return index.object === node && !(index as { optional?: boolean }).optional && !written(index)
                && index.index.type === "NumberLiteral" && Number.isInteger(index.index.value) && index.index.value >= 1
        }
        case "MemberExpression": {
            const member = parent as T.MemberExpression
            return member.object === node && !member.optional && member.property.name === "length"
                && !!types?.lengths.has(member) && !written(member)
        }
        case "VariableDeclaration": {
            const declaration = parent as T.VariableDeclaration
            const target = declaration.name
            return declaration.init === node && target.type === "ArrayPattern" && !target.rest && target.elements.length > 0
                && target.elements.every(e => !!e && !e.default && e.value.type === "IdentifierPattern")
        }
        default:
            return false
    }
}

/** Is `target` somewhere inside `node`? */
function contains(node: unknown, target: object): boolean {
    if (node === target) return true
    if (!node || typeof node !== "object") return false
    if (Array.isArray(node)) return node.some(item => contains(item, target))
    return Object.entries(node).some(([key, child]) => key !== "line" && key !== "column" && contains(child, target))
}

function vararg(): L.VarargExpression {
    return { type: "VarargExpression", line: { start: 0, end: 0 }, column: { start: 0, end: 0 } }
}

/** `select("#", ...)` */
function selectCount(select: L.Expression): L.Expression {
    return luau.call(select, [luau.string("#"), vararg()])
}


/** A call written in the source: what Luau would take every value of where
 *  a list ends. */
function isCall(e: T.Expression): boolean {
    return e.type === "CallExpression" || e.type === "MethodCallExpression"
}

function expandsToMany(e: L.Expression): boolean {
    return e.type === "CallExpression" || e.type === "MethodCallExpression" || e.type === "VarargExpression"
}

/** `a.b.c` as `["a", "b", "c"]`, or `undefined` for anything else. */
/** A lowered `super(...)`: the one thing that calls a base class's `__init`. */
function isSuperInit(statement: L.Statement): boolean {
    return statement.type === "CallStatement" &&
        statement.expression.type === "CallExpression" &&
        statement.expression.callee.type === "MemberExpression" &&
        statement.expression.callee.property.name === "__init"
}

function memberChain(e: L.Expression): string[] | undefined {
    if (e.type === "Identifier") return [e.name]
    if (e.type === "MemberExpression") {
        const base = memberChain(e.object)
        return base && [...base, e.property.name]
    }
    return undefined
}

/** A declaration's target. A member or an index is a leaf only of a
 *  destructuring assignment, never of a declaration. */
function declared(target: T.BindingTarget): T.IdentifierPattern | T.ObjectPattern | T.ArrayPattern {
    if (target.type === "MemberExpression" || target.type === "IndexExpression") {
        throw new Error("a declaration binds names, not a member or an index")
    }
    return target
}

/** Every name a binding target introduces, as its pattern node. */
function identifierPatterns(target: T.BindingTarget): T.IdentifierPattern[] {
    switch (target.type) {
        case "IdentifierPattern": return [target]
        case "MemberExpression":
        case "IndexExpression": return []
        case "ObjectPattern":
            return [...target.properties.flatMap(p => identifierPatterns(p.value)), ...(target.rest ? identifierPatterns(target.rest) : [])]
        case "ArrayPattern":
            return [
                ...target.elements.flatMap(e => (e ? identifierPatterns(e.value) : [])),
                ...(target.rest ? identifierPatterns(target.rest) : []),
            ]
    }
}

/** A name imported from a module library. */
interface LibraryName {
    /** By the names the library exports it under: `z`, `z.string`. */
    readonly name: string
    /** The library, as its index in the analyzer's libraries. */
    readonly library: number
    /** The name the file imported it by: `zod`. */
    readonly module: string
}

/** Where the top level declares the value `name`, as the node its binding records. */
function topLevelDeclaration(
    statements: readonly T.Statement[],
    name: string,
): { type: "ImportStatement" | "Declaration"; node: object } | undefined {
    for (const statement of statements) {
        const declaration = statement.type === "ExportStatement" ? statement.declaration : statement
        if (declaration.type === "VariableDeclaration") {
            const pattern = identifierPatterns(declaration.name).find(p => p.name === name)
            if (pattern) return { type: "Declaration", node: pattern }
        } else if (declaration.type === "FunctionDeclaration" && declaration.name.name === name) {
            return { type: "Declaration", node: declaration.name }
        } else if (declaration.type === "ImportStatement") {
            const local = declaration.defaultImport?.name === name
                ? declaration.defaultImport
                : declaration.specifiers.find(s => s.local.name === name)?.local
            if (local) return { type: "ImportStatement", node: local }
        }
    }
    return undefined
}

/** A readable local name for a required module: `src/shared/util` -> `util`. */
function moduleName(key: string): string {
    const last = key.split("/").filter(Boolean).pop() ?? "module"
    const cleaned = last.replace(/[^A-Za-z0-9_]/g, "_")
    return /^[A-Za-z_]/.test(cleaned) && !luau.LUAU_KEYWORDS.has(cleaned) ? cleaned : `module_${cleaned}`
}

/** Is this value certainly neither `false` nor `nil` — the only two things Lua
 *  treats as false? `0` and `""` are true in Lua, so a literal of any kind but
 *  `false` and `nil` qualifies. Used to tell when `c and a or b` is safe. */
function alwaysTruthy(value: L.Expression): boolean {
    switch (value.type) {
        case "NumberLiteral":
        case "StringLiteral":
        case "InterpolatedStringExpression":
        case "TableExpression":
        case "FunctionExpression":
            return true
        case "BooleanLiteral":
            return value.value
        case "ParenthesizedExpression":
            return alwaysTruthy(value.expression)
        default:
            return false
    }
}

/** The blocks a loop's own `break` and `continue` can stand in: its body, and
 *  any `do` or `if` nested in it. A loop inside it owns its own jumps, and so
 *  does a function, so neither is looked into. */
function ownBlocks(statement: L.Statement): L.Block[] {
    switch (statement.type) {
        case "DoStatement":
            return [statement.body]
        case "IfStatement":
            return [...statement.clauses.map(c => c.body), ...(statement.alternate ? [statement.alternate] : [])]
        default:
            return []
    }
}

/** Does this loop body contain a `break` / `continue` of its own? */
function hasOwnJump(statements: readonly L.Statement[], type: "BreakStatement" | "ContinueStatement"): boolean {
    return statements.some(statement =>
        statement.type === type || ownBlocks(statement).some(b => hasOwnJump(b.statements, type)))
}

/** This loop body with its own jumps rewritten for a `repeat ... until true`
 *  standing in for `continue`: `continue` becomes the `break` that ends that
 *  `repeat`, and a real `break` raises `flag` first so the loop can break once
 *  the `repeat` has been left. */
function rewriteOwnJumps(statements: readonly L.Statement[], flag: string | undefined): L.Statement[] {
    return statements.flatMap((statement): L.Statement[] => {
        if (statement.type === "ContinueStatement") return [luau.breakStatement()]
        if (statement.type === "BreakStatement") {
            return flag
                ? [luau.assign([luau.identifier(flag)], [luau.boolean(true)]), luau.breakStatement()]
                : [statement]
        }
        if (statement.type === "DoStatement") {
            return [luau.doBlock(rewriteOwnJumps(statement.body.statements, flag))]
        }
        if (statement.type === "IfStatement") {
            return [{
                ...statement,
                clauses: statement.clauses.map(c => ({
                    ...c,
                    body: luau.block(rewriteOwnJumps(c.body.statements, flag)),
                })),
                alternate: statement.alternate && luau.block(rewriteOwnJumps(statement.alternate.statements, flag)),
            }]
        }
        return [statement]
    })
}

/** The locals a loop body declares directly in it — the ones a `repeat`'s
 *  `until` can still see. A local inside a nested block goes out of scope with
 *  that block, so the condition could not have read it either way. */
function declaredNames(statements: readonly L.Statement[]): string[] {
    const names: string[] = []
    for (const statement of statements) {
        if (statement.type === "LocalStatement") names.push(...statement.names.map(n => n.name))
        else if (statement.type === "LocalFunctionStatement") names.push(statement.name.name)
    }
    return names
}

/** Does `expression` read `name` anywhere in it? */
function mentions(expression: L.Expression, name: string): boolean {
    let found = false
    const walk = (value: unknown): void => {
        if (found || !value || typeof value !== "object") return
        if (Array.isArray(value)) { for (const item of value) walk(item) ; return }
        const node = value as { type?: unknown; name?: unknown }
        if (node.type === "Identifier" && node.name === name) { found = true; return }
        for (const [key, child] of Object.entries(value)) {
            if (key !== "line" && key !== "column") walk(child)
        }
    }
    walk(expression)
    return found
}

/** Is this a callable — one signature, or an overload set of them? */
function isFunctionType(type: Type): boolean {
    if (type.kind === "function") return true
    return type.kind === "intersection" && type.types.some(t => t.kind === "function")
}

/** Every node under `root`, the root included. */
function allNodes(root: unknown): object[] {
    const out: object[] = []
    const visit = (value: unknown): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) return void value.forEach(visit)
        const record = value as Record<string, unknown>
        if (typeof record.type === "string") out.push(value as object)
        for (const [key, child] of Object.entries(record)) {
            if (key !== "line" && key !== "column") visit(child)
        }
    }
    visit(root)
    return out
}

/** The metamethods a class can write, copied from the class it extends. */
const CLASS_METAMETHODS = [
    "__add", "__sub", "__mul", "__div", "__idiv", "__mod", "__pow", "__unm", "__concat",
    "__len", "__eq", "__lt", "__le", "__call", "__tostring", "__iter",
]
