/**
 * Keeping a function under Luau's limits: 200 locals, and 200 upvalues.
 *
 * A function's locals all live in its registers at once, and Luau (as Lua 5.1)
 * refuses a function with more than 200 of them: "Out of local registers". A
 * module of many top-level declarations, or a bundle's many helpers, gets there
 * easily. So a body whose parameters and top-level declarations come to more
 * than `LOCALS_PER_FUNCTION` keeps that many as locals, and the rest become
 * fields of one table, its own local:
 *
 *     local tilua_locals = {}
 *     local a1 ... local a100
 *     tilua_locals.a101 = ...
 *     local function f() return tilua_locals.a101 end
 *
 * Every read and write of such a local, in the body and in the functions inside
 * it, is a read or write of its field: one local, and one upvalue for a function
 * that reads any of them, however many there are.
 *
 * What a function reads from the functions around it is an upvalue each, and
 * those are limited too: 200 in Luau, 60 in Lua 5.1. A function reading more —
 * one inside a body of many locals, inside another — has the locals of the body
 * it reads most from moved to that body's table as well, until it is under.
 * Only a body's top-level locals can move: a parameter, or a local of a block
 * inside, stays what it is.
 *
 * The body runs once a call, and its table is made at its start, so each call
 * has its own, as it had its own locals. Two locals of one name — the second
 * shadowing the first — are two fields.
 *
 * Nothing is changed in place: the tree is still added to after it is printed
 * (a bundle's line map goes after what it describes), so what is changed is a
 * copy, and `copied(copy, original)` says which node each came from.
 */
import type * as L from "luau-parser"
import * as luau from "./luau.js"

/** How many locals a function keeps before the rest go to its table. */
export const LOCALS_PER_FUNCTION = 100

/** How many upvalues a function may have, in the Lua the output is written in. */
export function upvalueLimit(syntax: "luau" | "lua51" | undefined): number {
    return syntax === "luau" ? 200 : 60
}

/** The name a body's table is given, or the first of it that is free. */
const TABLE = "tilua_locals"

export interface SplitOptions {
    /** The most upvalues a function may have: `upvalueLimit`. */
    readonly upvalues: number
    /** Told of each node copied, and the node it is a copy of. */
    readonly copied?: (copy: object, original: object) => void
}

/** `node`, with what would pass a limit moved into tables: `node` itself when
 *  nothing has to move. */
export function splitLocals<T>(node: T, options: SplitOptions): T {
    if (!mayPass(node, options.upvalues)) return node
    const names = new Set<string>()
    const notes: [object, object][] = []
    const out = copy(node, names, notes)
    const analysis = new Analysis()
    analysis.node(out as L.Node)
    if (!analysis.decide(options.upvalues)) return node
    for (const [copied, original] of notes) options.copied?.(copied, original)
    analysis.rewrite(names)
    return out
}

/** How many locals `statement` declares where it is. */
function declared(statement: L.Statement): number {
    if (statement.type === "LocalStatement") return statement.names.length
    if (statement.type === "LocalFunctionStatement") return 1
    return 0
}

function bodyCount(statements: readonly L.Statement[], params: number): number {
    return statements.reduce((sum, s) => sum + declared(s), params)
}

/** Could anything under `root` pass a limit: a body declare more than it may
 *  keep, or a function read more than `upvalues` locals of the functions
 *  around it? It reads no more of them than those functions have, all told, so
 *  that is what is counted: `false` is an answer, without the copy a closer
 *  look takes, and `true` only a reason to look. */
function mayPass(root: unknown, upvalues: number): boolean {
    let tooMany = false
    /** The function being walked: the locals it has itself, and the most the
     *  functions between it and one inside it have; -1 with none inside. */
    let func = { own: 0, below: -1 }
    const visit = (value: unknown): void => {
        if (tooMany || !value || typeof value !== "object") return
        if (Array.isArray(value)) {
            for (const item of value) visit(item)
            return
        }
        const node = value as { type?: string }
        if (node.type === "FunctionBody") {
            const body = node as L.FunctionBody
            tooMany = bodyCount(body.body.statements, body.params.length) > LOCALS_PER_FUNCTION
            const outer = func
            func = { own: 1, below: -1 } // a method's `self`, perhaps
            children(node)
            outer.below = Math.max(outer.below, func.below < 0 ? 0 : func.own + func.below)
            func = outer
            return
        }
        if (node.type === "Program") tooMany = bodyCount((node as L.Program).body.statements, 0) > LOCALS_PER_FUNCTION
        else if (node.type === "TypedIdentifier" || node.type === "FunctionParameter" || node.type === "LocalFunctionStatement") func.own++
        children(node)
    }
    const children = (node: object): void => {
        for (const key in node) {
            if (key !== "line" && key !== "column") visit((node as Record<string, unknown>)[key])
        }
    }
    visit(root)
    return tooMany || (func.below >= 0 && func.own + func.below > upvalues)
}

/** A deep copy that shares no node, noting every name in it, and each node
 *  copied with its original. */
function copy<T>(value: T, names: Set<string>, notes: [object, object][]): T {
    if (!value || typeof value !== "object") return value
    if (Array.isArray(value)) return value.map(item => copy(item, names, notes)) as T
    const out: Record<string, unknown> = {}
    for (const key in value) {
        const child = (value as Record<string, unknown>)[key]
        if (key === "name" && typeof child === "string") names.add(child)
        out[key] = copy(child, names, notes)
    }
    notes.push([out, value as object])
    return out as T
}

/** `node` becomes `replacement`, the same object: what points at it, and what
 *  was noted about it, still does. */
function become(node: object, replacement: object): void {
    const record = node as Record<string, unknown>
    for (const key of Object.keys(record)) if (key !== "line" && key !== "column") delete record[key]
    for (const [key, value] of Object.entries(replacement)) if (key !== "line" && key !== "column") record[key] = value
}

/** A body: a function's, or the chunk's. */
interface Body {
    readonly statements: L.Statement[]
    /** Its parameters, `self` with them. */
    readonly params: number
    /** Each top-level statement that declares, and what it declares. */
    readonly declaring: Map<L.Statement, Binding[]>
    /** The statements whose locals go to its table. */
    readonly moved: Set<L.Statement>
}

/** A function: what it reads from the functions around it, as upvalues. */
interface Func {
    readonly parent?: Func
    readonly captures: Set<Binding>
}

interface Binding {
    readonly owner: Func
    /** A body's top-level local: the body, and the statement declaring it. */
    readonly body?: Body
    readonly statement?: L.Statement
    readonly references: L.Identifier[]
}

interface Scope {
    readonly parent?: Scope
    readonly names: Map<string, Binding>
}

class Analysis {
    private scope: Scope = { names: new Map() }
    private func: Func = { captures: new Set() }
    private readonly funcs: Func[] = []
    private readonly bodies: Body[] = []
    /** `function a.b()` whose `a` may move: it is written as an assignment then. */
    private readonly declarations: { statement: L.FunctionDeclarationStatement; binding: Binding }[] = []

    node(node: L.Node): void {
        if (node.type === "Program") this.body(node.body.statements, 0)
        else if (node.type === "Block") this.block(node)
        else if (node.type === "FunctionBody") this.function(node, false)
        else if ((node.type as string).endsWith("Statement")) this.statement(node as L.Statement)
        else this.expression(node as L.Expression)
    }

    private isMoved(binding: Binding): boolean {
        return binding.body !== undefined && binding.body.moved.has(binding.statement!)
    }

    /** What goes where. False when nothing moves. */
    decide(upvalues: number): boolean {
        // Past the limit of locals, a body's later ones.
        for (const body of this.bodies) {
            let count = body.params
            for (const [statement, bindings] of body.declaring) {
                if (count + bindings.length > LOCALS_PER_FUNCTION) body.moved.add(statement)
                else count += bindings.length
            }
        }
        // Past the limit of upvalues, the locals of the body a function reads
        // most from. Moving never adds one: a function reads a table only
        // where it read a local that went into it.
        const stuck = new Set<Func>()
        const over = (func: Func): boolean => {
            const read = new Set<unknown>()
            for (const binding of func.captures) read.add(this.isMoved(binding) ? binding.body : binding)
            return read.size > upvalues
        }
        for (;;) {
            const func = this.funcs.find(f => !stuck.has(f) && over(f))
            if (!func) break
            const from = new Map<Body, Binding[]>()
            for (const binding of func.captures) {
                if (!binding.body || this.isMoved(binding)) continue
                from.set(binding.body, [...(from.get(binding.body) ?? []), binding])
            }
            const most = [...from.entries()].sort((a, b) => b[1].length - a[1].length)[0]
            if (!most) {
                // What it reads cannot move: Luau will say so.
                stuck.add(func)
                continue
            }
            for (const binding of most[1]) most[0].moved.add(binding.statement!)
        }
        return this.bodies.some(body => body.moved.size > 0)
    }

    /** Each body's moved locals become its table's fields. */
    rewrite(names: Set<string>): void {
        const fresh = (): string => {
            let name = TABLE
            for (let i = 2; names.has(name); i++) name = `${TABLE}${i}`
            names.add(name)
            return name
        }
        for (const body of this.bodies) {
            if (!body.moved.size) continue
            const table = fresh()
            const keys = new Set<string>()
            const field = (binding: Binding, name: string): L.Expression => {
                let key = name
                for (let i = 2; keys.has(key); i++) key = `${name}_${i}`
                keys.add(key)
                for (const reference of binding.references) become(reference, luau.member(luau.identifier(table), key))
                return luau.member(luau.identifier(table), key)
            }
            for (const [statement, bindings] of body.declaring) {
                if (!body.moved.has(statement)) continue
                if (statement.type === "LocalStatement") {
                    const targets = statement.names.map((name, i) => field(bindings[i], name.name))
                    become(statement, luau.assign(targets, statement.init.length ? statement.init : [luau.nil()]))
                } else if (statement.type === "LocalFunctionStatement") {
                    const target = field(bindings[0], statement.name.name)
                    become(statement, luau.assign([target], [luau.functionExpression(statement.func)]))
                }
            }
            body.statements.unshift(luau.local([table], [luau.table([])]))
        }
        // `function moved.a:b()` has no spelling with a field for its base: it
        // is an assignment of a function.
        for (const { statement: s, binding } of this.declarations) {
            if (!this.isMoved(binding)) continue
            let target: L.Expression = s.target.base
            for (const part of s.target.path) target = luau.member(target, part.name)
            // Its parameters as the printer would have written them, and a
            // method's `self` written out.
            let params = s.isMethod && s.func.params[0]?.name === "self" ? s.func.params.slice(1) : s.func.params
            if (s.target.method) {
                target = luau.member(target, s.target.method.name)
                params = [luau.parameter("self"), ...params]
            }
            become(s, luau.assign([target], [luau.functionExpression({ ...s.func, params })]))
        }
    }

    private open(): void {
        this.scope = { parent: this.scope, names: new Map() }
    }

    private close(): void {
        this.scope = this.scope.parent!
    }

    private declare(name: string, body?: Body, statement?: L.Statement): Binding {
        const binding: Binding = { owner: this.func, body, statement, references: [] }
        this.scope.names.set(name, binding)
        if (body && statement) {
            const list = body.declaring.get(statement)
            if (list) list.push(binding)
            else body.declaring.set(statement, [binding])
        }
        return binding
    }

    private reference(node: L.Identifier): Binding | undefined {
        for (let scope: Scope | undefined = this.scope; scope; scope = scope.parent) {
            const binding = scope.names.get(node.name)
            if (!binding) continue
            binding.references.push(node)
            // Each function between here and where it is declared holds it.
            for (let func: Func | undefined = this.func; func && func !== binding.owner; func = func.parent) func.captures.add(binding)
            return binding
        }
        return undefined
    }

    private block(block: L.Block): void {
        this.open()
        this.statements(block.statements)
        this.close()
    }

    private statements(statements: readonly L.Statement[], body?: Body): void {
        for (const statement of statements) this.statement(statement, body)
    }

    private function(func: L.FunctionBody, method: boolean): void {
        const outer = this.func
        this.func = { parent: outer, captures: new Set() }
        this.funcs.push(this.func)
        this.open()
        const self = method && func.params[0]?.name !== "self"
        if (self) this.declare("self")
        for (const param of func.params) this.declare(param.name)
        this.types(func.varargTypeAnnotation)
        this.types(func.returnType)
        for (const param of func.params) this.types(param.typeAnnotation)
        this.body(func.body.statements, func.params.length + (self ? 1 : 0))
        this.close()
        this.func = outer
    }

    private body(statements: L.Statement[], params: number): void {
        const body: Body = { statements, params, declaring: new Map(), moved: new Set() }
        this.bodies.push(body)
        this.statements(statements, body)
    }

    /** Type annotations name types, not locals — except `typeof(x)`. */
    private types(node: unknown): void {
        if (!node || typeof node !== "object") return
        if (Array.isArray(node)) return node.forEach(n => this.types(n))
        const n = node as { type?: string; expression?: L.Expression }
        if (n.type === "TypeofTypeNode") return this.expression(n.expression!)
        for (const key in n) {
            if (key !== "line" && key !== "column") this.types((n as Record<string, unknown>)[key])
        }
    }

    /** `body` is the body it is at the top level of, if it is. */
    private statement(s: L.Statement, body?: Body): void {
        switch (s.type) {
            case "LocalStatement":
                // What it is set to reads the locals before it.
                for (const value of s.init) this.expression(value)
                for (const name of s.names) {
                    this.types(name.typeAnnotation)
                    this.declare(name.name, body, s)
                }
                return
            case "LocalFunctionStatement":
                // The function reads itself.
                this.declare(s.name.name, body, s)
                return this.function(s.func, false)
            case "FunctionDeclarationStatement": {
                const binding = this.reference(s.target.base)
                if (binding) this.declarations.push({ statement: s, binding })
                return this.function(s.func, s.isMethod || s.target.method !== undefined)
            }
            case "AssignmentStatement":
                for (const value of s.values) this.expression(value)
                for (const target of s.targets) this.expression(target)
                return
            case "CompoundAssignmentStatement":
                this.expression(s.value)
                return this.expression(s.target)
            case "CallStatement":
                return this.expression(s.expression)
            case "DoStatement":
                return this.block(s.body)
            case "WhileStatement":
                this.expression(s.condition)
                return this.block(s.body)
            case "RepeatStatement":
                // `until` reads the body's locals.
                this.open()
                this.statements(s.body.statements)
                this.expression(s.condition)
                return this.close()
            case "IfStatement":
                for (const clause of s.clauses) {
                    this.expression(clause.condition)
                    this.block(clause.body)
                }
                if (s.alternate) this.block(s.alternate)
                return
            case "NumericForStatement":
                this.expression(s.start)
                this.expression(s.end)
                if (s.step) this.expression(s.step)
                this.open()
                this.declare(s.variable.name)
                this.statements(s.body.statements)
                return this.close()
            case "GenericForStatement":
                for (const iterator of s.iterators) this.expression(iterator)
                this.open()
                for (const variable of s.variables) this.declare(variable.name)
                this.statements(s.body.statements)
                return this.close()
            case "ReturnStatement":
                for (const argument of s.arguments) this.expression(argument)
                return
            case "TypeAliasStatement":
                return this.types(s.definition)
            case "ExportTypeAliasStatement":
                return this.types(s.alias.definition)
            default:
                return
        }
    }

    private expression(e: L.Expression): void {
        switch (e.type) {
            case "Identifier":
                this.reference(e)
                return
            case "FunctionExpression":
                return this.function(e.func, false)
            case "TableExpression":
                for (const field of e.fields) {
                    if (field.type === "TableFieldComputed") this.expression(field.key)
                    this.expression(field.value)
                }
                return
            case "BinaryExpression":
                this.expression(e.left)
                return this.expression(e.right)
            case "UnaryExpression":
                return this.expression(e.argument)
            case "MemberExpression":
                return this.expression(e.object)
            case "IndexExpression":
                this.expression(e.object)
                return this.expression(e.index)
            case "CallExpression":
                this.expression(e.callee)
                for (const argument of e.arguments) this.expression(argument)
                return
            case "MethodCallExpression":
                this.expression(e.object)
                for (const argument of e.arguments) this.expression(argument)
                return
            case "ParenthesizedExpression":
                return this.expression(e.expression)
            case "TypeAssertionExpression":
                this.expression(e.expression)
                return this.types(e.typeAnnotation)
            case "IfElseExpression":
                for (const clause of e.clauses) {
                    this.expression(clause.condition)
                    this.expression(clause.body)
                }
                return this.expression(e.alternate)
            case "InterpolatedStringExpression":
                for (const part of e.parts) if (part.kind === "expression") this.expression(part.expression)
                return
            default:
                return
        }
    }
}
